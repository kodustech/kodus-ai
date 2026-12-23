import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';
import { outsideSuitePaths, workflowPaths } from './suite-ci-paths';
import { servingSetup } from '@libs/runtime/run/environment-setup';
import { EnvironmentBindingInputs } from './environment-binding-inputs.service';
import { Inject, Injectable, Optional } from '@nestjs/common';

import { createLogger } from '@libs/core/log/logger';
import { OUTBOX_MESSAGE_REPOSITORY_TOKEN, type IOutboxMessageRepository } from '@libs/core/workflow/domain/contracts/outbox-message.repository.contract';
import { RUNTIME_RUN_TARGET_STORE_TOKEN, type RunTarget, type RunTargetStore } from '@libs/runtime-publish/domain/run-target';
import { sha256, uuidV5From } from '@libs/runtime/contracts/derive-id';
import { RuntimeCommandName, runtimeCommandOutboxMessage } from '@libs/runtime/contracts/runtime-commands';
import { traceparentFor } from '@libs/runtime/telemetry/runtime-telemetry';

import {
    RUNTIME_API_CONFIG,
    RUNTIME_MERGE_UNAVAILABLE_CHECK,
    type RuntimeMergeUnavailableCheck,
    RUNTIME_CLOCK,
    RUNTIME_ENVIRONMENT_SETUP_READER,
    RUNTIME_GIT_PORT,
    RUNTIME_PRODUCT_ENVIRONMENT_STORE,
    RUNTIME_RELEASE_GATE,
    RUNTIME_REPO_TOKEN_ISSUER,
    type Clock,
    type ProductEnvironment,
    type ProductEnvironmentStore,
    type RuntimeApiConfig,
    type RuntimeEnvironmentSetupReader,
    type RuntimeGitPort,
    type RuntimeReleaseGate,
    type RuntimeRepoTokenIssuer,
} from '../domain/ports';
import { RUNTIME_SUITE_READER, type RuntimeSuiteReader } from '../domain/suite';
import { RUNTIME_PLATFORM_RESOLVER, repositoryHintOf, type RuntimePlatformResolver } from './runtime-run-enqueuer.service';
import { botAuthored } from './run-request-builder.service';
import { RuntimeSuiteInputs } from './suite-inputs.service';
import { suiteOfRecipeAt } from './suite-recipe';
import { publishSlotOf } from './publish-slot';
import { decideScope } from '../domain/environment-scope';

export function suiteCiId(env: Pick<ProductEnvironment, 'organizationId' | 'environmentId'>, prNumber: number, headSha: string, askedBy?: string, baseSha?: string, mergeSha?: string): string {
    const revision = mergeSha ? `:merge:${mergeSha}` : '';
    const suffix = askedBy ? `:asked:${askedBy}${revision}` : revision || (baseSha ? `:base:${baseSha}` : '');
    return uuidV5From(sha256(`suite-ci:${env.organizationId}:${env.environmentId}:${prNumber}:${headSha}${suffix}`));
}

export type SuiteCiOutcome =
    | { status: 'requested'; suiteRunId: string }
    | { status: 'skipped'; reason: 'outside_paths' | 'outside_scope' | 'worker_upgrade_required' | 'merge_pending' | 'merge_unavailable' | 'already_requested' | 'not_released' | 'no_pull_request' | 'head_changed' | 'not_open' | 'draft' | 'fork' | 'no_setup' | 'no_suite' };

/**
 * CI mode (docs/runtime/e2e-suites.md sections 2.2, 10.3 and 11): a pull request asks for the repository's own e2e suite, with
 * no Kody verdict, no probes and no PR comment, only the suite's check. The product reads what the Runtime may not: the PR's
 * head and files from the Git API (ADR-057, never the webhook), the recipe at the template's commit (how many claims, so how
 * many download tokens: the cell revokes a token once it fetched with it) and writes the publish target the check is written
 * under (`runtime_run_targets`, keyed by the suite run id) before the command. The same push is the same suite run (its id derives
 * from the PR and the head, plus the base when approvals are enabled), so a trigger delivered twice starts one. A fork is not offered CI mode: its code waits for a maintainer.
 */
@Injectable()
export class RuntimeSuiteRequester {
    private readonly logger = createLogger(RuntimeSuiteRequester.name);

    constructor(
        @Inject(RUNTIME_PRODUCT_ENVIRONMENT_STORE) private readonly environments: Pick<ProductEnvironmentStore, 'get'> & Partial<Pick<ProductEnvironmentStore, 'listByRepository'>>,
        @Inject(RUNTIME_GIT_PORT) private readonly git: Pick<RuntimeGitPort, 'getPullRequestHead' | 'getPullRequestDiff' | 'readFileAtCommit' | 'compareWithMain' | 'listFileSizesAtCommit' | 'readFilesAtCommit'>,
        @Inject(RUNTIME_REPO_TOKEN_ISSUER) private readonly repoTokens: RuntimeRepoTokenIssuer,
        @Inject(OUTBOX_MESSAGE_REPOSITORY_TOKEN) private readonly outbox: Pick<IOutboxMessageRepository, 'create'>,
        @Inject(RUNTIME_CLOCK) private readonly now: Clock,
        @Inject(RUNTIME_API_CONFIG) private readonly config: RuntimeApiConfig,
        @Inject(RUNTIME_ENVIRONMENT_SETUP_READER) private readonly setups: Pick<RuntimeEnvironmentSetupReader, 'get'>,
        @Inject(RUNTIME_RUN_TARGET_STORE_TOKEN) private readonly targets: Pick<RunTargetStore, 'record'>,
        @Inject(RUNTIME_PLATFORM_RESOLVER) private readonly platforms: RuntimePlatformResolver,
        @Optional() @Inject(RUNTIME_RELEASE_GATE) private readonly release?: RuntimeReleaseGate,
        @Optional() @Inject(RuntimeSuiteInputs) inputs?: RuntimeSuiteInputs,
        @Inject(EnvironmentBindingInputs) private readonly bindings?: EnvironmentBindingInputs,
        @Optional() @Inject(RUNTIME_SUITE_READER) private readonly suites?: Pick<RuntimeSuiteReader, 'exists'>,
        @Inject(RUNTIME_MERGE_UNAVAILABLE_CHECK) private readonly mergeCheck?: RuntimeMergeUnavailableCheck,
    ) {
        this.inputs = inputs ?? new RuntimeSuiteInputs(git, repoTokens, config, setups);
    }

    private readonly inputs: RuntimeSuiteInputs;

    /** `askedBy`: the comment that asked for it by hand (`@kody proof --all`), a run of its own even on a head CI mode already ran. */
    async requestCi(input: { environment: ProductEnvironment; prNumber: number; askedBy?: string; eventHead?: string; expectedHead?: string; benchmark?: { maxShards: number; reuseRunner: boolean; specs?: string[] } }): Promise<SuiteCiOutcome> {
        const env = input.environment;
        const bench = input.benchmark;
        // A benchmark is new with the worker that reads it, so it carries manualCi without waiting for `revisionCommands`.
        if (bench && (!input.askedBy || !input.expectedHead)) return { status: 'skipped', reason: 'worker_upgrade_required' };
        if (!(await this.release?.isEnabledFor(env.organizationId))) return { status: 'skipped', reason: 'not_released' };
        const orgTeam = { organizationId: env.organizationId, teamId: env.teamId };
        const repo = { repositoryId: env.repositoryId, repositoryName: env.repositoryName };
        const readHead = () => this.git.getPullRequestHead({ ...orgTeam, ...repo, prNumber: input.prNumber });
        let head = await readHead();
        const policy = env.suiteCiPolicy;
        if (policy?.merge && !this.config.revisionCommands) return { status: 'skipped', reason: 'worker_upgrade_required' };
        // GitHub computes its test merge asynchronously after opening or updating a PR.
        for (const delay of [500, 1500, 3000]) {
            if (!policy?.merge || !head?.mergePending || head.draft || head.fork) break;
            await new Promise((resolve) => setTimeout(resolve, delay));
            head = await readHead();
        }
        if (!head) return { status: 'skipped', reason: 'no_pull_request' };
        if (input.eventHead !== undefined && head.headSha !== input.eventHead) return { status: 'skipped', reason: 'head_changed' };
        if (input.expectedHead !== undefined && head.headSha !== input.expectedHead) return { status: 'skipped', reason: 'head_changed' };
        if (head.state && head.state !== 'open') return { status: 'skipped', reason: 'not_open' };
        // No timer on drafts (D13): the suite runs when the pull request turns ready for review.
        if (head.draft) return { status: 'skipped', reason: 'draft' };
        if (head.fork) return { status: 'skipped', reason: 'fork' };
        const mergeSha = policy?.merge ? head.mergeSha : undefined;
        if (policy?.merge && !mergeSha && head.mergePending) return { status: 'skipped', reason: 'merge_pending' };
        const readDiff = () => this.git.getPullRequestDiff({ ...orgTeam, ...repo, prNumber: input.prNumber, headSha: head.headSha, baseSha: head.baseSha });
        // Several environments of one repository: a PR's own events run the suites of the environments it needs
        // (environment-scope.ts), checked before any read of this environment's setup or recipe. Someone who asked
        // (`@kody proof --all`) gets the suite of the environment the Proof ran in.
        const scopedDiff = !input.askedBy && env.scope ? await readDiff() : undefined;
        if (env.scope && scopedDiff && !decideScope(env.scope, scopedDiff).inScope) return { status: 'skipped', reason: 'outside_scope' };
        const suiteRunId = suiteCiId(env, input.prNumber, head.headSha, bench ? `benchmark:${input.askedBy}:${sha256(JSON.stringify(bench))}` : input.askedBy, env.suiteCiEvents?.includes('approved') ? head.baseSha : undefined, mergeSha);
        // Late delivery after webhook recovery: skip expensive Git reads, token issuance and the outbox write.
        // Concurrent events and unavailable reads still use the same DBOS workflow id. The reconciler already
        // checked for an existing run before handing us an expected head.
        if ((!policy?.merge || mergeSha) && this.suites && input.expectedHead === undefined) {
            try {
                if (await this.suites.exists(env.organizationId, suiteRunId)) return { status: 'skipped', reason: 'already_requested' };
            } catch {
                this.logger.warn({ message: 'Runtime suite lookup unavailable, using workflow idempotency', context: RuntimeSuiteRequester.name, metadata: { suiteRunId } });
            }
        }
        // The main side is the commit the environment's template was built from: the setup's.
        const setup = servingSetup(await this.setups.get(env.organizationId, env.environmentId));
        const mainSha = setup?.sha;
        if (!mainSha) return { status: 'skipped', reason: 'no_setup' };
        // The committed recipe's suite, else the one of the recipe the environment booted (suite-recipe.ts environmentRecipeAt).
        const suite = await suiteOfRecipeAt(this.git, { ...orgTeam, ...repo }, mainSha, setup);
        if (!suite) return { status: 'skipped', reason: 'no_suite' };
        const platform = await this.platforms.findTypeIntegration(orgTeam, repositoryHintOf({ id: repo.repositoryId, fullName: repo.repositoryName }));
        if (!platform) return { status: 'skipped', reason: 'no_setup' };

        const diff = scopedDiff ?? (await readDiff());
        if (!input.askedBy && policy) {
            let paths = policy.paths;
            if (policy.workflow) {
                const warn = (reason: string) => this.logger.warn({
                    message: 'Runtime suite workflow unavailable, running without path filtering',
                    context: RuntimeSuiteRequester.name,
                    metadata: { suiteRunId, repositoryId: env.repositoryId, prNumber: input.prNumber, reason },
                });
                const content = await this.git.readFileAtCommit({
                    ...orgTeam, ...repo, sha: head.baseSha, path: policy.workflow, maxBytes: 256 * 1024,
                }).catch(() => {
                    warn('read_failed');
                    return null;
                });
                paths = workflowPaths(content, () => warn('invalid_yaml'));
            }
            if (outsideSuitePaths(paths, diff, head.changedFilesCount)) return { status: 'skipped', reason: 'outside_paths' };
        }
        if (policy?.merge && !mergeSha) {
            if (!bench && platform === PlatformType.GITHUB) {
                await this.mergeCheck?.publish(env, head.headSha);
            }
            return { status: 'skipped', reason: 'merge_unavailable' };
        }
        // A diff the product had to cut says nothing of the files it left out: unknown, so the whole suite runs.
        const { changedFiles, removedFiles } = this.inputs.changesOf(diff);

        // Reads that do not wait for each other: the true merge base and how far main is past it (the compare API; the PR's own base and no
        // count when the platform cannot say), one token per claim (the spec listing, each shard, the fresh host and the main hosts),
        // main's spec files, and the recipe's PR selection read at the PR head (absent, the worker selects as usual).
        const [standing, tokens, { mainSpecs }, { prSelection }] = await Promise.all([
            this.inputs.standingOf({ ...orgTeam, ...repo }, mainSha, mergeSha ?? head.headSha),
            this.inputs.tokensFor({ ...orgTeam, ...repo }, Math.min(suite.shards, bench?.maxShards ?? suite.shards), suiteRunId, { commits: [mainSha, head.headSha, ...(mergeSha ? [mergeSha] : [])], setup }),
            this.inputs.mainSpecsOf({ ...orgTeam, ...repo }, mainSha, suite),
            this.inputs.prSelectionOf({ ...orgTeam, ...repo }, mergeSha ?? head.headSha, suite, changedFiles),
        ]);

        const target: RunTarget = {
            runId: suiteRunId,
            attempt: 1,
            organizationId: env.organizationId,
            teamId: env.teamId,
            repositoryId: env.repositoryId,
            repositoryName: env.repositoryName,
            ...(env.repositoryName.includes('/') ? { repositoryFullName: env.repositoryName } : {}),
            platform,
            pullRequestNumber: input.prNumber,
            headSha: head.headSha,
            fork: false,
        };
        const slot = await publishSlotOf(this.environments, env, env.repositoryId);
        if (slot) target.publishEnvironment = slot;
        if (!bench) await this.targets.record(target);
        const bindings = (await this.bindings?.pin(env, suiteRunId, !botAuthored(head), setup?.configurationRevision))?.suite;
        await this.outbox.create(
            runtimeCommandOutboxMessage(
                RuntimeCommandName.SuiteRequested,
                {
                    suiteRunId,
                    organizationId: env.organizationId,
                    environmentId: env.environmentId,
                    repositoryId: env.repositoryId,
                    ...(env.repositoryName.includes('/') ? { repositoryFullName: env.repositoryName } : {}),
                    mode: 'ci',
                    ...(bench ? { benchmark: { maxShards: bench.maxShards, reuseRunner: bench.reuseRunner }, ...(bench.specs ? { specs: bench.specs } : {}) } : {}),
                    ...(bench || (input.askedBy && this.config.revisionCommands) ? { manualCi: true as const } : {}),
                    ...(setup?.key ? { setupKey: setup.key } : {}),
                    suiteSource: suite.source,
                    prNumber: input.prNumber,
                    prSha: head.headSha,
                    ...(mergeSha ? { mergeSha } : {}),
                    ...(botAuthored(head) ? { prAuthorIsBot: true } : {}),
                    mergeBase: standing.mergeBase ?? head.baseSha,
                    ...(standing.mainBehind !== undefined ? { mainBehind: standing.mainBehind } : {}),
                    mainSha,
                    requestedAt: this.now().toISOString(),
                    key: suiteRunId,
                    traceparent: traceparentFor(suiteRunId),
                    repoToken: tokens[0],
                    ...(bindings ? { bindings } : {}),
                    moreRepoTokens: tokens.slice(1),
                    ...(changedFiles ? { changedFiles } : {}),
                    ...(removedFiles ? { removedFiles } : {}),
                    ...(mainSpecs ? { mainSpecs } : {}),
                    ...(prSelection ? { prSelection } : {}),
                },
                suiteRunId,
            ),
        );
        this.logger.log({ message: 'Runtime suite requested (CI mode)', context: RuntimeSuiteRequester.name, metadata: { organizationId: env.organizationId, environmentId: env.environmentId, prNumber: input.prNumber } });
        return { status: 'requested', suiteRunId };
    }
}
