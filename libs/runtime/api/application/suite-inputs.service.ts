import { servingSetup } from '@libs/runtime/run/environment-setup';
import { Inject, Injectable } from '@nestjs/common';

import { SUITE_MAIN_BEHIND_MAX } from '@libs/runtime/contracts/runtime-commands';
import type { RuntimeRunRequested } from '@libs/runtime/run';
import { createLogger } from '@libs/core/log/logger';
import type { SuitePrSelection } from '@libs/runtime/contracts/suite-pr-selection';
import type { RecipePrSelection } from '@libs/runtime/protocol/recipe';
import { mainSpecsOfTree, PR_SELECTION_LIMITS, selectPrSpecs } from '@libs/runtime/suite';

import {
    RUNTIME_API_CONFIG,
    RUNTIME_ENVIRONMENT_SETUP_READER,
    RUNTIME_GIT_PORT,
    RUNTIME_REPO_TOKEN_ISSUER,
    type PullRequestDiff,
    type RepoCheckout,
    type RuntimeApiConfig,
    type RuntimeEnvironmentSetupReader,
    type RuntimeGitPort,
    type RuntimeRepoTokenIssuer,
} from '../domain/ports';
import { SUITE_TOKENS_BESIDE_SHARDS } from '@libs/runtime/protocol/recipe';
import { sealForRuntime } from './secret-sealer';
import { suiteOfRecipeAt, type SuiteSetup } from './suite-recipe';
import { isCommitSha } from '@libs/runtime/contracts/commit-sha';

interface SuiteRepo {
    organizationId: string;
    teamId: string;
    repositoryId: string;
    repositoryName: string;
}

/** What the product reads for a suite that the Runtime may not read itself, as a request carries it. */
export type SuiteRunInputs = NonNullable<RuntimeRunRequested['suite']>;

/**
 * The product's side of the suite's inputs (docs/runtime/e2e-suites.md sections 10.2 and 11), shared by CI mode and Run mode: the
 * PR's files from the Git API diff and the sealed download tokens, one per claim (the cell revokes a token once it fetched with
 * it: the spec listing, each shard of the recipe's ceiling, the fresh host and the main host). `forRun` builds the whole `suite`
 * section of a Run request, or nothing when the environment's recipe declares no suite.
 */
@Injectable()
export class RuntimeSuiteInputs {
    private readonly logger = createLogger(RuntimeSuiteInputs.name);

    constructor(
        @Inject(RUNTIME_GIT_PORT) private readonly git: Pick<RuntimeGitPort, 'readFileAtCommit' | 'compareWithMain' | 'listFileSizesAtCommit' | 'readFilesAtCommit'>,
        @Inject(RUNTIME_REPO_TOKEN_ISSUER) private readonly repoTokens: RuntimeRepoTokenIssuer,
        @Inject(RUNTIME_API_CONFIG) private readonly config: RuntimeApiConfig,
        @Inject(RUNTIME_ENVIRONMENT_SETUP_READER) private readonly setups: Pick<RuntimeEnvironmentSetupReader, 'get'>,
    ) {}

    /**
     * The files the PR changed (a rename is both paths) and those it removed (a rename's old path included), or nothing when the diff
     * was cut: unknown is never a short list. No removal is no field.
     */
    changesOf(diff: PullRequestDiff): { changedFiles?: string[]; removedFiles?: string[] } {
        if (diff.truncated) return {};
        return {
            changedFiles: [...new Set(diff.files.flatMap((f) => [f.path, ...(f.previousPath ? [f.previousPath] : [])]))].sort(),
            ...(diff.removedFiles?.length ? { removedFiles: [...diff.removedFiles].sort() } : {}),
        };
    }

    /**
     * Where the PR stands against main, from the platform's compare API (one call; the count, never the commits): the true merge base
     * of `mainSha` and the PR's head, and how many main commits are past it, cut at `SUITE_MAIN_BEHIND_MAX` (the classifier only needs
     * to know up to the baseline's reach plus one). A platform with no compare, commits it does not know or a Git API that fails give
     * nothing: the caller keeps the base the PR was opened against and claims no drift, which is the Runtime's own at-least-one.
     */
    async standingOf(repo: SuiteRepo, mainSha: string, headSha: string): Promise<{ mergeBase?: string; mainBehind?: number }> {
        if (!this.git.compareWithMain) return {};
        try {
            const answer = await this.git.compareWithMain({ ...repo, main: mainSha, head: headSha });
            if (!answer || answer === 'unsupported_platform' || !isCommitSha(answer.mergeBase)) return {};
            // A merge base that is not main's own has at least one main commit past it, whatever the count says.
            const behind = answer.mergeBase === mainSha ? 0 : Math.max(1, answer.behindBy);
            return { mergeBase: answer.mergeBase, mainBehind: Math.min(behind, SUITE_MAIN_BEHIND_MAX) };
        } catch {
            return {};
        }
    }

    /**
     * Main's spec files with their sizes, from the repository's tree at `mainSha` (one Git API call): the engine then needs no
     * listing host, which on an environment with no ready template would build main cold only to list files. Nothing when the
     * platform has no tree here, the call fails or more specs match than a command carries: the listing host lists them.
     */
    async mainSpecsOf(repo: SuiteRepo, mainSha: string, suite: { specs: string; cwd?: string }): Promise<{ mainSpecs?: Array<{ path: string; sizeBytes: number }> }> {
        if (!this.git.listFileSizesAtCommit) return {};
        try {
            const tree = await this.git.listFileSizesAtCommit({ ...repo, sha: mainSha });
            if (tree === 'unsupported_platform') return {};
            const specs = mainSpecsOfTree(tree, { glob: suite.specs, ...(suite.cwd !== undefined ? { cwd: suite.cwd } : {}) });
            return specs ? { mainSpecs: specs } : {};
        } catch {
            return {};
        }
    }

    /**
     * The specs the recipe's `suite.pr_selection` picks for a pull request (docs/runtime/e2e-suites.md section 6.3): the suite's spec
     * files at the PR head (the tree), their headers and the area map read there in one batched read, and the pure selection over the
     * PR's changed files. Nothing (logged with why) when the recipe has no rule, the changed files are unknown, the platform cannot
     * list or batch-read, a read fails, the map is missing or invalid, the suite is past the size caps, or nothing is selected: the
     * worker then selects as it does without one, which never runs fewer specs.
     */
    async prSelectionOf(
        repo: SuiteRepo,
        headSha: string,
        suite: { specs: string; cwd?: string; prSelection?: RecipePrSelection },
        changedFiles: readonly string[] | undefined,
    ): Promise<{ prSelection?: SuitePrSelection }> {
        const rule = suite.prSelection;
        if (!rule) return {};
        const skip = (reason: string, extra: Record<string, unknown> = {}) => {
            this.logger.log({ message: 'Runtime suite PR selection not applied; the worker selects', context: RuntimeSuiteInputs.name, metadata: { organizationId: repo.organizationId, repositoryId: repo.repositoryId, reason, ...extra } });
            return {};
        };
        if (!changedFiles) return skip('changes_unknown');
        if (!this.git.listFileSizesAtCommit || !this.git.readFilesAtCommit) return skip('unsupported_platform');
        try {
            const tree = await this.git.listFileSizesAtCommit({ ...repo, sha: headSha });
            if (tree === 'unsupported_platform') return skip('unsupported_platform');
            const specs = mainSpecsOfTree(tree, { glob: suite.specs, ...(suite.cwd !== undefined ? { cwd: suite.cwd } : {}) });
            if (!specs || specs.length === 0) return skip('no_specs');
            if (specs.length > PR_SELECTION_LIMITS.specs) return skip('too_many_specs', { specs: specs.length });
            if (specs.some((x) => x.sizeBytes > PR_SELECTION_LIMITS.specBytes)) return skip('spec_too_large');
            const prefix = suite.cwd ? `${suite.cwd.replace(/\/+$/, '')}/` : '';
            const pathOf = (spec: string) => `${prefix}${spec}`;
            const paths = [...specs.map((x) => pathOf(x.path)), ...(rule.areas ? [rule.areas.file] : [])];
            const files = await this.git.readFilesAtCommit({ ...repo, paths, sha: headSha, maxBytes: Math.max(PR_SELECTION_LIMITS.specBytes, PR_SELECTION_LIMITS.mapBytes) });
            if (files === 'unsupported_platform') return skip('unsupported_platform');
            const sources: Array<{ path: string; source: string }> = [];
            for (const x of specs) {
                const text = files.get(pathOf(x.path));
                if (typeof text !== 'string') return skip('spec_unread');
                sources.push({ path: x.path, source: text });
            }
            const map = rule.areas ? files.get(rule.areas.file) : undefined;
            const picked = selectPrSpecs({ rule, specs: sources, changed: changedFiles, ...(typeof map === 'string' ? { areaMap: map } : {}) });
            // The map was read and no area matched: say why, since only the specs that always run are left (or none at all).
            if (picked.noArea) {
                this.logger.log({ message: 'Runtime suite PR selection touched no area', context: RuntimeSuiteInputs.name, metadata: { organizationId: repo.organizationId, repositoryId: repo.repositoryId, reason: picked.noArea.reason, changed: picked.noArea.changed, underRoot: picked.noArea.underRoot, root: rule.areas?.root ?? '' } });
            }
            if ('error' in picked) return skip(picked.error);
            this.logger.log({ message: 'Runtime suite PR selection applied', context: RuntimeSuiteInputs.name, metadata: { organizationId: repo.organizationId, repositoryId: repo.repositoryId, selected: picked.specs.length, total: picked.total, areas: picked.areas.length } });
            return { prSelection: { specs: picked.specs, total: picked.total, ...(picked.always ? { always: picked.always } : {}), areas: picked.areas.slice(0, 500) } };
        } catch (error) {
            return skip('read_failed', { error: error instanceof Error ? error.message : String(error) });
        }
    }

    /**
     * One sealed download token per claim of a suite with `shards` as its ceiling, bound to `sealTo`. With `checkout` (the commits the
     * suite's claims fetch, and the setup whose recipe they boot) each also carries the recipe's submodules at those commits.
     */
    async tokensFor(repo: SuiteRepo, shards: number, sealTo: string, checkout?: RepoCheckout): Promise<string[]> {
        const count = shards + SUITE_TOKENS_BESIDE_SHARDS;
        const input = { ...repo, ...(checkout ? { checkout } : {}) };
        const tokens = this.repoTokens.issueMany ? await this.repoTokens.issueMany(input, count) : [];
        while (tokens.length < count) tokens.push(await this.repoTokens.issue(input));
        return tokens.map((token) => sealForRuntime(this.config, token, sealTo));
    }

    /**
     * The suite section of a Run's request: undefined when the environment was never set up (no main commit), or its recipe at that
     * commit declares no suite, so nothing is minted for a suite that cannot run.
     */
    async forRun(input: { repo: SuiteRepo; environmentId: string; diff: PullRequestDiff; runId: string; headSha: string; servingRecipe?: SuiteSetup }): Promise<SuiteRunInputs | undefined> {
        const setup = input.servingRecipe ?? servingSetup(await this.setups.get(input.repo.organizationId, input.environmentId));
        const mainSha = setup?.sha;
        if (!mainSha) return undefined;
        const suite = await suiteOfRecipeAt(this.git, input.repo, mainSha, setup);
        if (!suite) return undefined;
        const changes = this.changesOf(input.diff);
        // Reads that do not wait for each other.
        const [[repoToken, ...moreRepoTokens], standing, mainSpecs, prSelection] = await Promise.all([
            this.tokensFor(input.repo, suite.shards, input.runId, { commits: [mainSha, input.headSha], setup }),
            this.standingOf(input.repo, mainSha, input.headSha),
            this.mainSpecsOf(input.repo, mainSha, suite),
            this.prSelectionOf(input.repo, input.headSha, suite, changes.changedFiles),
        ]);
        return { mainSha, ...standing, repoToken, moreRepoTokens, ...changes, ...mainSpecs, ...prSelection };
    }
}
