import { randomUUID } from 'crypto';

import { Inject, Injectable, Optional } from '@nestjs/common';

import { createLogger } from '@libs/core/log/logger';
import { nulJoinedHex } from '@libs/runtime/contracts/derive-id';

import { decideBudget, setupBudgetLimits, startOfUtcDay } from '../../domain/budget';
import { orgLlmBudget } from '../llm-run-budget';
import {
    type E2eRepairCandidate,
    type E2eRepairConfig,
    type E2eRepairReader,
    type E2eRepairTest,
    groupByError,
    MAX_E2E_REPAIRS_PER_DAY,
    proofOf,
    type RepairPullRequestComments,
    type RepairWorkspace,
    type RepairWorkspaces,
    RUNTIME_E2E_REPAIR_CONFIG,
    RUNTIME_E2E_REPAIR_READER,
    RUNTIME_REPAIR_COMMENTS,
    RUNTIME_REPAIR_WORKSPACES,
} from '../../domain/e2e-repair';
import {
    type Clock,
    type ProductEnvironment,
    type ProductEnvironmentStore,
    RUNTIME_AGENT_RUNNER_FACTORY,
    RUNTIME_API_CONFIG,
    RUNTIME_CLOCK,
    RUNTIME_GIT_PORT,
    RUNTIME_LLM_USAGE_STORE,
    RUNTIME_PRODUCT_ENVIRONMENT_STORE,
    RUNTIME_RELEASE_GATE,
    RUNTIME_LLM_PAYER,
    RUNTIME_SETTINGS_STORE,
    type RuntimeLlmPayerResolver,
    type RuntimeAgentRunnerFactory,
    type RuntimeApiConfig,
    type RuntimeGitPort,
    type RuntimeLlmUsageStore,
    type RuntimeReleaseGate,
    type RuntimeSettingsStore,
} from '../../domain/ports';
import { type RecipeAuthorReceipts, RUNTIME_RECIPE_AUTHOR_RECEIPTS, RUNTIME_SETUP_CALL_COUNTER, type SetupCallCounter } from '../../domain/setup-calls';
import { E2E_REPAIR_LIMITS, E2E_REPAIR_TASK, type E2eRepairAgentResult, repairE2eTest } from './e2e-repair.agent';
import { proofComment, repairBody, repairTitle } from './repair-messages';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
/** One attempt, clone included. */
export const E2E_REPAIR_TIMEOUT_MS = 25 * MINUTE;
const LEASE_MS = E2E_REPAIR_TIMEOUT_MS + 10 * MINUTE;
/** The same failure is not tried again before this: a person who closed the pull request is not asked twice. */
const REMEMBERED_DAYS = 30;
const REMEMBERED_MS = REMEMBERED_DAYS * DAY;
const MAX_TESTS_READ = 200;
/** Every repair an environment can hold: a smaller page, always the newest, would never reach the older ones. */
const MAX_REPAIRS_READ = (REMEMBERED_DAYS + 1) * MAX_E2E_REPAIRS_PER_DAY;
const keysOf = (environment: Pick<ProductEnvironment, 'environmentId'>) => `e2e-repair:${environment.environmentId}:`;

export type E2eRepairAttempt =
    | { outcome: 'pull_request'; prNumber: number; cause: string }
    | { outcome: 'no_fix'; reason: string }
    /** Nothing was decided about the failure: it is tried again on a later tick, within the day's limit. */
    | { outcome: 'skipped'; reason: string };

interface RememberedRepair {
    prNumber?: number;
    tests?: E2eRepairTest[];
}

/**
 * Kody's repair of a test that always fails on main (docs/runtime/e2e-suites.md section 20). One attempt per failure and
 * environment: an agent reads the repository, a deterministic guard refuses any change that hides the failure, and the rest
 * is a pull request a person merges. Its own suite run is then read test by test and said on the pull request.
 */
@Injectable()
export class RuntimeE2eRepair {
    private readonly logger = createLogger(RuntimeE2eRepair.name);

    constructor(
        @Inject(RUNTIME_E2E_REPAIR_CONFIG) private readonly config: E2eRepairConfig,
        @Inject(RUNTIME_API_CONFIG) private readonly api: Pick<RuntimeApiConfig, 'llmBudget' | 'suiteCi'>,
        @Inject(RUNTIME_E2E_REPAIR_READER) private readonly reader: E2eRepairReader,
        @Inject(RUNTIME_REPAIR_WORKSPACES) private readonly workspaces: RepairWorkspaces,
        @Inject(RUNTIME_REPAIR_COMMENTS) private readonly comments: RepairPullRequestComments,
        @Inject(RUNTIME_PRODUCT_ENVIRONMENT_STORE) private readonly environments: Pick<ProductEnvironmentStore, 'get'>,
        @Inject(RUNTIME_GIT_PORT) private readonly git: Pick<RuntimeGitPort, 'getDefaultBranchHead' | 'readFileAtCommit' | 'openPullRequestWithFiles' | 'findOpenPullRequestByBranch'>,
        @Inject(RUNTIME_AGENT_RUNNER_FACTORY) private readonly runners: RuntimeAgentRunnerFactory,
        @Inject(RUNTIME_LLM_USAGE_STORE) private readonly usage: Pick<RuntimeLlmUsageStore, 'reserve' | 'settle' | 'cancel'>,
        @Inject(RUNTIME_SETTINGS_STORE) private readonly settings: Pick<RuntimeSettingsStore, 'getOrganization'>,
        @Inject(RUNTIME_RECIPE_AUTHOR_RECEIPTS) private readonly receipts: Pick<RecipeAuthorReceipts, 'claim' | 'complete' | 'release' | 'answered'>,
        @Inject(RUNTIME_SETUP_CALL_COUNTER) private readonly counter: SetupCallCounter,
        @Inject(RUNTIME_RELEASE_GATE) private readonly release: RuntimeReleaseGate,
        @Inject(RUNTIME_CLOCK) private readonly now: Clock,
        @Optional() @Inject(RUNTIME_LLM_PAYER) private readonly payer?: RuntimeLlmPayerResolver,
    ) {}

    get enabled(): boolean {
        return this.config.environments.length > 0;
    }

    /** Says what the open repairs proved, then makes at most one new attempt, so a tick is bounded. */
    async tick(): Promise<void> {
        const open: Array<{ environment: ProductEnvironment; candidate: E2eRepairCandidate }> = [];
        for (const { organizationId, environmentId } of this.config.environments) {
            // One environment that cannot be read never keeps the others from theirs.
            try {
                if (!(await this.release.isEnabledFor(organizationId))) continue;
                const environment = await this.environments.get(organizationId, environmentId);
                // Without the suite on pull requests nothing would ever prove a repair.
                if (!environment || !(environment.suiteCi ?? this.api.suiteCi)) continue;
                await this.sayProofs(environment);
                const rows = await this.reader.failingOnMain(organizationId, environmentId, environment.repositoryId, MAX_TESTS_READ);
                for (const candidate of groupByError(rows)) open.push({ environment, candidate });
            } catch (error) {
                this.failed('the environment could not be read', { organizationId, environmentId }, error);
            }
        }
        for (const { environment, candidate } of open) if (await this.advance(environment, candidate)) return;
    }

    /** True when it spent this tick's attempt. */
    private async advance(environment: ProductEnvironment, candidate: E2eRepairCandidate): Promise<boolean> {
        const ids = { organizationId: environment.organizationId, environmentId: environment.environmentId };
        const key = `${keysOf(environment)}${nulJoinedHex([ids.organizationId, ids.environmentId, environment.repositoryId, candidate.signature])}`;
        const owner = randomUUID();
        try {
            const claim = await this.claim(key, owner, LEASE_MS);
            if (claim.state !== 'fresh' && claim.state !== 'taken_over') return false;
        } catch (error) {
            this.failed('a repair could not be read', ids, error);
            return false;
        }
        try {
            const now = this.now();
            if (!(await this.counter.take(`e2e-repair\0${ids.environmentId}\0${now.toISOString().slice(0, 10)}`, this.config.perEnvironmentPerDay, new Date(now.getTime() + 2 * DAY)))) {
                await this.receipts.release(key, owner);
                return false;
            }
            const attempt = await this.attempt(environment, candidate, key);
            this.logger.log({ message: 'Runtime e2e repair: attempt', context: RuntimeE2eRepair.name, metadata: { ...ids, tests: candidate.tests.length, ...attempt } });
            if (attempt.outcome === 'skipped') await this.receipts.release(key, owner);
            else await this.receipts.complete(key, owner, { status: 200, body: { ...attempt, tests: candidate.tests } });
        } catch (error) {
            this.failed('the attempt failed', ids, error);
            await this.receipts.release(key, owner).catch((e: unknown) => this.failed('the failure was not given back; its lease ends by itself', ids, e));
        }
        return true;
    }

    private claim(key: string, owner: string, leaseMs: number) {
        const now = this.now();
        return this.receipts.claim({ key, fingerprint: key, owner, now, leaseUntil: new Date(now.getTime() + leaseMs), expiresAt: new Date(now.getTime() + REMEMBERED_MS) });
    }

    private async attempt(environment: ProductEnvironment, candidate: E2eRepairCandidate, key: string): Promise<E2eRepairAttempt> {
        const orgTeam = { organizationId: environment.organizationId, teamId: environment.teamId };
        const repo = { ...orgTeam, repositoryId: environment.repositoryId, repositoryName: environment.repositoryName };
        if (!this.git.openPullRequestWithFiles) return { outcome: 'skipped', reason: 'no_pull_requests' };
        const branch = `kody/e2e-repair-${key.slice(-12)}`;
        // An attempt that died after opening its pull request.
        const mine = await this.git.findOpenPullRequestByBranch?.({ ...repo, branch });
        if (mine) return { outcome: 'pull_request', prNumber: mine.number, cause: 'recovered' };

        const head = await this.git.getDefaultBranchHead(repo);
        if (head.status !== 'ok') return { outcome: 'skipped', reason: 'no_default_branch' };
        const read = async (path: string, sha: string) => {
            const text = await this.git.readFileAtCommit({ ...repo, path, sha, maxBytes: E2E_REPAIR_LIMITS.fileBytes });
            return text === 'unsupported_platform' ? null : text;
        };
        const agent = await this.runners.forOrganization(orgTeam, { runId: key, task: E2E_REPAIR_TASK, repositoryId: environment.repositoryId, environmentId: environment.environmentId });
        if (!agent) return { outcome: 'skipped', reason: 'no_model' };
        const reservation = await this.reserve(environment, key);
        if (!reservation) return { outcome: 'skipped', reason: 'token_budget' };

        const signal = AbortSignal.timeout(E2E_REPAIR_TIMEOUT_MS);
        let result: E2eRepairAgentResult | undefined;
        let asked = false;
        try {
            const workspace = await this.openWithin(signal, { ...repo, branch: head.branch, sha: head.sha });
            if (!workspace) return { outcome: 'skipped', reason: 'no_sandbox' };
            try {
                asked = true;
                result = await repairE2eTest({
                    runner: agent.runner,
                    source: { grep: (p, path, glob) => workspace.grep(p, path, glob), listDir: (p, d) => workspace.listDir(p, d), readFile: (p) => read(p, head.sha) },
                    candidate,
                    runId: key,
                    maxTokens: reservation.tokens,
                    signal,
                });
            } finally {
                await workspace.close().catch((error: unknown) => this.failed('the sandbox was not closed', { environmentId: environment.environmentId }, error));
            }
        } finally {
            await (
                asked
                    ? this.usage.settle(reservation.reservationId, {
                          // A run that threw, or a provider that reports no usage: what it reserved stays counted.
                          inputTokens: result?.usage.inputTokens ?? reservation.tokens,
                          outputTokens: result?.usage.outputTokens ?? 0,
                          ...(agent.model ? { model: agent.model } : {}),
                      })
                    : this.usage.cancel(reservation.reservationId)
            ).catch((error: unknown) => this.failed('the token budget was not settled', { environmentId: environment.environmentId }, error));
        }
        if (result.status === 'broke') return { outcome: 'skipped', reason: 'agent_failed' };
        if (result.status !== 'fixed') return { outcome: 'no_fix', reason: result.reason };

        // The files are written whole on the branch's newest commit: one that main changed meanwhile would be undone.
        const latest = await this.git.getDefaultBranchHead(repo);
        if (latest.status !== 'ok') return { outcome: 'skipped', reason: 'no_default_branch' };
        if (latest.sha !== head.sha) for (const c of result.draft.changes) if ((await read(c.path, latest.sha)) !== c.before) return { outcome: 'skipped', reason: 'main_moved' };

        const pr = await this.git.openPullRequestWithFiles({
            ...repo,
            baseBranch: head.branch,
            branch,
            title: repairTitle(result.draft),
            body: repairBody(candidate, result.draft),
            commitMessage: repairTitle(result.draft),
            files: result.draft.changes.map((c) => ({ path: c.path, content: c.after })),
        });
        return pr ? { outcome: 'pull_request', prNumber: pr.number, cause: result.draft.cause } : { outcome: 'no_fix', reason: 'the platform refused the pull request' };
    }

    /** The clone counts in the attempt's time. One that ends after it is closed, never left behind. */
    private async openWithin(signal: AbortSignal, input: Parameters<RepairWorkspaces['open']>[0]): Promise<RepairWorkspace | null> {
        const opening = this.workspaces.open(input);
        let late: () => void = () => undefined;
        const ended = new Promise<never>((_, reject) => signal.addEventListener('abort', (late = () => reject(new Error('the clone took the whole attempt'))), { once: true }));
        try {
            return await Promise.race([opening, ended]);
        } catch (error) {
            if (signal.aborted) void opening.then((w) => w?.close()).catch((e: unknown) => this.failed('a sandbox opened too late was not closed', {}, e));
            throw error;
        } finally {
            signal.removeEventListener('abort', late);
        }
    }

    /** The organization's own token budget, as a setup's: one attempt, within the day. */
    private async reserve(environment: ProductEnvironment, runId: string) {
        const at = this.now();
        const limits = setupBudgetLimits(await orgLlmBudget(this.api, this.settings, environment.organizationId, this.payer));
        return this.usage.reserve({
            usage: { runId, organizationId: environment.organizationId, repositoryId: environment.repositoryId, prNumber: 0, task: E2E_REPAIR_TASK, at },
            orgDayStart: startOfUtcDay(at),
            decide: (spend) => {
                const d = decideBudget(spend, limits);
                const tokens = d.allowed ? Math.min(E2E_REPAIR_LIMITS.maxTokens, d.remaining) : 0;
                return tokens >= E2E_REPAIR_LIMITS.minTokens ? tokens : null;
            },
        });
    }

    /** From what is remembered, not from what fails on main now: a test main stopped failing still gets its answer. */
    private async sayProofs(environment: ProductEnvironment): Promise<void> {
        const ids = { organizationId: environment.organizationId, environmentId: environment.environmentId };
        try {
            for (const { key, outcome } of await this.receipts.answered(keysOf(environment), this.now(), MAX_REPAIRS_READ))
                await this.sayProof(environment, key, (outcome.body ?? {}) as RememberedRepair).catch((error: unknown) => this.failed('a proof was not said', ids, error));
        } catch (error) {
            this.failed('the repairs could not be read', ids, error);
        }
    }

    /** Once per commit of the pull request: whether the repaired tests passed on it. */
    private async sayProof(environment: ProductEnvironment, key: string, repair: RememberedRepair): Promise<void> {
        const { prNumber, tests } = repair;
        if (!prNumber || !tests?.length) return;
        const run = await this.reader.latestOnPullRequest(environment.organizationId, environment.environmentId, environment.repositoryId, prNumber, [...new Set(tests.map((t) => t.spec))]);
        if (!run) return;
        const said = `e2e-repair-proof:${key}:${run.headSha}`;
        const owner = randomUUID();
        const claim = await this.claim(said, owner, 5 * MINUTE);
        if (claim.state !== 'fresh' && claim.state !== 'taken_over') return;
        const proof = proofOf(run, tests);
        // A post that threw may have been created: its claim is kept, and the call that takes it over looks for it first.
        const posted = await this.comments.post({ organizationId: environment.organizationId, teamId: environment.teamId, repositoryId: environment.repositoryId, repositoryName: environment.repositoryName, prNumber, body: proofComment(proof, tests, run.headSha), marker: `<!-- kody-e2e-repair:${nulJoinedHex([said])} -->`, mayBePosted: claim.state === 'taken_over' });
        if (posted) await this.receipts.complete(said, owner, { status: 200, body: { proof } });
        else await this.receipts.release(said, owner);
        this.logger.log({ message: 'Runtime e2e repair: proof', context: RuntimeE2eRepair.name, metadata: { environmentId: environment.environmentId, prNumber, proof, posted } });
    }

    private failed(what: string, metadata: Record<string, unknown>, error: unknown) {
        this.logger.warn({ message: `Runtime e2e repair: ${what}`, context: RuntimeE2eRepair.name, error: error instanceof Error ? error : undefined, metadata });
    }
}
