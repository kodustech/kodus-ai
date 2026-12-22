import { Inject, Injectable, Optional } from '@nestjs/common';
import { metrics, type Meter } from '@opentelemetry/api';

import type { PlatformType } from '@libs/core/domain/enums/platform-type.enum';
import { createLogger } from '@libs/core/log/logger';
import type { RunProjectionReader, RuntimePullRequestObserved } from '@libs/runtime/run';

import { RUNTIME_EXTERNAL_STOP_READER, type ExternalStopReader } from '../domain/external-findings';
import {
    RUNTIME_ENVIRONMENT_SETUP_READER,
    RUNTIME_GIT_PORT,
    RUNTIME_PRODUCT_ENVIRONMENT_STORE,
    RUNTIME_RUN_PROJECTION_STORE,
    RUNTIME_SETTINGS_STORE,
    type AutomaticRepositoriesReader,
    type AutomaticRepositoryRow,
    type AutomaticRepositoryCursor,
    type OpenPullRequestSummary,
    type ProductEnvironmentStore,
    type RuntimeEnvironmentSetupReader,
    type RuntimeGitPort,
} from '../domain/ports';
import {
    RECONCILED_PLATFORMS,
    RUNTIME_RECONCILED_HEAD_STORE,
    RUNTIME_WEBHOOK_RECONCILER_CONFIG,
    type ReconciledHeadKey,
    type ReconciledHeadStore,
    type WebhookReconcilerConfig,
} from '../domain/webhook-reconciler';
import { RUNTIME_SUITE_READER, type RuntimeSuiteReader } from '../domain/suite';
import { RuntimeSuiteCiTrigger } from './suite-ci-trigger.service';
import { suiteCiId } from './suite-requester.service';
import { RuntimeEnvironmentMembers } from './environment-members.service';
import { RUNTIME_PLATFORM_RESOLVER, repositoryHintOf, type RuntimePlatformResolver } from './runtime-run-enqueuer.service';
import { RuntimePullRequestTriggerUseCase, type TriggerOutcome } from './use-cases/pull-request-trigger.use-case';

/** Rows of automatic repositories read per tick, every organization together. */
const MAX_AUTOMATIC_REPOSITORIES = 2_000;
/** A PR's Runs read to tell whether its head already ran (the trigger reads the same page). */
const RUNS_PER_PULL_REQUEST = 50;
/** Failed reads of one org named in its log line; `count` carries the rest. */
const MAX_LOGGED_UNREADABLE = 20;

export const RECONCILER_STARTED_METRIC = 'runtime.reconciler.started';
export const RECONCILER_HANDED_METRIC = 'runtime.reconciler.handed';
export const RECONCILER_SKIPPED_METRIC = 'runtime.reconciler.skipped';

/** Why a listed PR was not handed to the trigger, or how a tick stopped short. */
export type ReconcilerSkip =
    | 'draft'
    | 'no_updated_at'
    | 'outside_window'
    | 'too_recent'
    | 'already_ran'
    | 'already_reconciled'
    | 'merge_pending'
    | 'runs_unreadable'
    | 'org_cap'
    | 'tick_cap'
    | 'repository_cap'
    | 'deadline'
    | 'org_stopped'
    | 'stop_unknown'
    | 'platform_not_reconciled'
    | 'platform_unreadable'
    | 'environment_unreadable'
    | 'setup_unreadable'
    | 'members_unreadable'
    | 'listing_unsupported'
    | 'listing_failed';

export interface WebhookReconcilerMetrics {
    /** Runs the trigger enqueued for a head the reconciler handed it. */
    started(count: number, organizationId: string): void;
    /** A head handed to the trigger: what it decided (`enqueued`, `skipped:<reason>`, `failed`). */
    handed(outcome: string): void;
    skipped(reason: ReconcilerSkip, count?: number): void;
}

export const RUNTIME_WEBHOOK_RECONCILER_METRICS = Symbol.for('RuntimeApi.WebhookReconcilerMetrics');

/** The reconciler's counters. The product worker registers no meter provider yet: the per-tick log line carries the same counts. */
export class OtelWebhookReconcilerMetrics implements WebhookReconcilerMetrics {
    private readonly startedRuns;
    private readonly handedHeads;
    private readonly skippedHeads;

    constructor(meter: Meter = metrics.getMeter('kody-runtime-api')) {
        this.startedRuns = meter.createCounter(RECONCILER_STARTED_METRIC, { description: 'Runs the lost-webhook reconciler started' });
        this.handedHeads = meter.createCounter(RECONCILER_HANDED_METRIC, { description: 'Pull request heads the reconciler handed to the trigger, by outcome' });
        this.skippedHeads = meter.createCounter(RECONCILER_SKIPPED_METRIC, { description: 'Pull requests the reconciler left alone, by reason' });
    }

    started(count: number) {
        // No organization attribute: one series per org would be unbounded.
        if (count > 0) this.startedRuns.add(count);
    }

    handed(outcome: string) {
        this.handedHeads.add(1, { outcome });
    }

    skipped(reason: ReconcilerSkip, count = 1) {
        if (count > 0) this.skippedHeads.add(count, { reason });
    }
}

export interface ReconcileTickSummary {
    enabled: boolean;
    organizations: number;
    repositories: number;
    pullRequests: number;
    handed: number;
    started: number;
    skipped: Partial<Record<ReconcilerSkip, number>>;
}

/** A repository the reconciler lists, and each automatic environment it triggers, with the earliest PR update that environment answers for. */
interface Target {
    /** Source settings rows. Several environments can share a member, and one row can expand to several targets. */
    sources: Set<AutomaticRepositoryRow>;
    connectionKey?: string;
    organizationId: string;
    teamId: string;
    repositoryId: string;
    repositoryName: string;
    /** environmentId → the earliest `updatedAt` (ms) a webhook of that environment could have started a Run at. */
    floors: Map<string, number>;
    suiteEnvironmentId?: string;
    suiteEnabledSince?: number;
    suiteByBase?: boolean;
    suiteMerge?: boolean;
}

const targetKey = (teamId: string, repositoryId: string, repositoryName: string) => JSON.stringify([teamId, repositoryId, repositoryName]);

const startedIn = (outcome: TriggerOutcome) =>
    outcome.action === 'enqueued' ? 1 : outcome.action === 'per_environment' ? outcome.outcomes.filter((o) => o.action === 'enqueued').length : 0;

const outcomeLabel = (outcome: TriggerOutcome) => {
    if (outcome.action === 'skipped') return `skipped:${outcome.reason}`;
    if (outcome.action === 'cancelled') return `cancelled:${outcome.reason}`;
    if (outcome.action === 'per_environment') return startedIn(outcome) > 0 ? 'enqueued' : 'skipped:per_environment';
    return 'enqueued';
};

/**
 * Lost webhooks (docs/runtime/webhook-reconciler.md): a pull request
 * event that never reached the product never became a Run. Each tick lists
 * the open PRs of every repository an automatic environment (mode `rules`,
 * setup active) triggers on, and hands the trigger a PR whose head has no Run
 * in one of those environments, as the webhook would have. An explicitly
 * enabled suite can be recovered separately, even with on-request Proofs.
 * It hands no Proof to the trigger:
 *
 * - for a platform whose webhooks write no Runtime event (RECONCILED_PLATFORMS);
 * - for an org whose Runtime is stopped, or whose stop cannot be read;
 * - for a draft, or a PR updated within the grace (its webhook may be on its way);
 * - for a PR not updated since the window, the settings' last change or the
 *   setup's activation: its head was pushed when no webhook would have run it;
 * - for a head that has any Run in that environment, cancelled ones included
 *   (superseded, stopped, closed): a head is never run twice;
 * - for a head already handed once (the ledger, shared by replicas and restarts).
 *
 * The trigger then reads the PR from the Git API and applies every rule as for
 * a webhook (fork policy, draft, rules, agent authors, new pushes), and its
 * Run id is derived from the head, so a Run is started at most once per head.
 */
@Injectable()
export class RuntimeWebhookReconciler {
    private readonly logger = createLogger(RuntimeWebhookReconciler.name);
    /** Where the next tick starts among the organizations, so a capped tick does not always favour the same ones. */
    private orgOffset = 0;
    private after: AutomaticRepositoryCursor = {};
    private readonly resumePr = new Map<string, { target: string; number: number }>();
    private readonly visitedMembers = new Map<string, Set<string>>();

    constructor(
        @Inject(RUNTIME_WEBHOOK_RECONCILER_CONFIG)
        private readonly config: WebhookReconcilerConfig,
        @Inject(RUNTIME_SETTINGS_STORE)
        private readonly automatic: AutomaticRepositoriesReader,
        @Inject(RUNTIME_PRODUCT_ENVIRONMENT_STORE)
        private readonly environments: Pick<ProductEnvironmentStore, 'findByRepository' | 'get'>,
        private readonly members: RuntimeEnvironmentMembers,
        @Inject(RUNTIME_ENVIRONMENT_SETUP_READER)
        private readonly setups: RuntimeEnvironmentSetupReader,
        @Inject(RUNTIME_RUN_PROJECTION_STORE)
        private readonly runs: Pick<RunProjectionReader, 'list'>,
        @Inject(RUNTIME_GIT_PORT)
        private readonly git: Pick<RuntimeGitPort, 'listOpenPullRequests' | 'getPullRequestHead'>,
        @Inject(RUNTIME_PLATFORM_RESOLVER)
        private readonly platforms: RuntimePlatformResolver & {
            connectionIdFor(scope: { organizationId: string; teamId: string }, repo: ReturnType<typeof repositoryHintOf>): Promise<string | undefined>;
        },
        @Inject(RUNTIME_RECONCILED_HEAD_STORE)
        private readonly ledger: ReconciledHeadStore,
        @Inject(RuntimePullRequestTriggerUseCase)
        private readonly trigger: Pick<RuntimePullRequestTriggerUseCase, 'execute'>,
        @Optional()
        @Inject(RUNTIME_EXTERNAL_STOP_READER)
        private readonly stops?: ExternalStopReader,
        @Optional()
        @Inject(RUNTIME_WEBHOOK_RECONCILER_METRICS)
        private readonly metrics: WebhookReconcilerMetrics = new OtelWebhookReconcilerMetrics(),
        @Optional()
        @Inject(RUNTIME_SUITE_READER)
        private readonly suites?: Pick<RuntimeSuiteReader, 'exists' | 'hasCiForHead'>,
        @Optional()
        @Inject(RuntimeSuiteCiTrigger)
        private readonly suiteCi?: Pick<RuntimeSuiteCiTrigger, 'onPullRequest'>,
    ) {}

    /** One pass. `deadline` (ms): no PR is handed to the trigger after it. */
    async tick(now: Date = new Date(), deadline = Number.POSITIVE_INFINITY): Promise<ReconcileTickSummary> {
        const summary: ReconcileTickSummary = { enabled: this.config.enabled, organizations: 0, repositories: 0, pullRequests: 0, handed: 0, started: 0, skipped: {} };
        if (!this.config.enabled) return summary;
        const skip = (reason: ReconcilerSkip, count = 1) => {
            summary.skipped[reason] = (summary.skipped[reason] ?? 0) + count;
            this.metrics.skipped(reason, count);
        };

        const rows = await this.automatic.listAutomaticAcrossOrganizations(MAX_AUTOMATIC_REPOSITORIES, this.after);
        const processed = new Set<AutomaticRepositoryRow>();
        const rowKey = (row: AutomaticRepositoryRow) => JSON.stringify([row.organizationId, row.repositoryId, row.suiteOnlyEnvironmentId, row.updatedAt]);
        const page = new Set(rows.map(rowKey));
        for (const key of this.visitedMembers.keys()) if (!page.has(key)) this.visitedMembers.delete(key);
        const byOrg = new Map<string, typeof rows>();
        for (const row of rows) {
            const group = byOrg.get(row.organizationId);
            if (group) group.push(row);
            else byOrg.set(row.organizationId, [row]);
        }
        for (const org of this.resumePr.keys()) if (!byOrg.has(org)) this.resumePr.delete(org);
        const orgs = [...byOrg.keys()];
        const start = orgs.length ? this.orgOffset % orgs.length : 0;
        this.orgOffset = start + 1;
        const ordered = [...orgs.slice(start), ...orgs.slice(0, start)];

        let repositoriesLeft = this.config.repositoriesPerTick;
        /** Set when the tick's cap or deadline is reached: no other organization is read. */
        let over = false;
        for (const organizationId of ordered) {
            if (over) break;
            summary.organizations++;
            const group = byOrg.get(organizationId)!;
            for (const row of group) processed.add(row);
            const stopped = await this.isStopped(organizationId);
            if (stopped !== false) {
                skip(stopped === true ? 'org_stopped' : 'stop_unknown');
                continue;
            }
            const targets = await this.targetsOf(organizationId, group, now, skip);
            let handedInOrg = 0;
            const platformOf = new Map<string, Promise<PlatformType | null | 'unreadable'>>();
            let index = 0;
            orgLoop: for (; index < targets.length; index++) {
                const target = targets[index];
                const platformKey = targetKey(target.teamId, target.repositoryId, target.repositoryName);
                if (repositoriesLeft <= 0 || Date.now() > deadline) {
                    skip(repositoriesLeft <= 0 ? 'repository_cap' : 'deadline');
                    over = true;
                    break;
                }
                // Per repository: a team with two Git connections resolves to none by org and team alone.
                if (!platformOf.has(platformKey)) {
                    const teamId = target.teamId;
                    platformOf.set(
                        platformKey,
                        this.platforms.findTypeIntegration({ organizationId, teamId }, repositoryHintOf({ id: target.repositoryId, fullName: target.repositoryName })).catch((error: unknown) => {
                            // Once per repository and tick (the promise is shared): an unreadable platform is not one the reconciler skips by design.
                            this.logger.warn({
                                message: 'Runtime reconciler: the platform of a repository could not be read; it waits for a later tick',
                                context: RuntimeWebhookReconciler.name,
                                error: error instanceof Error ? error : undefined,
                                metadata: { organizationId, teamId, repositoryId: target.repositoryId },
                            });
                            return 'unreadable' as const;
                        }),
                    );
                }
                const platform = await platformOf.get(platformKey)!;
                if (platform === 'unreadable') {
                    skip('platform_unreadable');
                    continue;
                }
                if (!platform || !RECONCILED_PLATFORMS.includes(platform)) {
                    skip('platform_not_reconciled');
                    continue;
                }
                // A platform alone can still mean two installations on different hosts. Pin the unique
                // connection selected for this team and repository, or leave the head for a later tick.
                const integrationId = await this.platforms.connectionIdFor(
                    { organizationId, teamId: target.teamId },
                    repositoryHintOf({ id: target.repositoryId, fullName: target.repositoryName }),
                );
                if (!integrationId) {
                    skip('platform_unreadable');
                    continue;
                }
                const identity = JSON.stringify([platformKey, platform, integrationId]);
                target.connectionKey = identity;
                // A primary with more triggering members than one tick can list must resume at its unread member.
                if ([...target.sources].every((row) => this.visitedMembers.get(rowKey(row))?.has(identity))) continue;
                repositoriesLeft--;
                summary.repositories++;
                const listed = await this.listOpen(target, integrationId);
                if (listed === 'unsupported' || listed === 'failed') {
                    skip(listed === 'unsupported' ? 'listing_unsupported' : 'listing_failed');
                    continue;
                }
                // Resume by number, not list position. A closed PR or a changed connection starts a fresh scan.
                const resume = this.resumePr.get(organizationId);
                const startAt = resume?.target === identity ? listed.findIndex((pr) => pr.number === resume.number) : -1;
                if (resume?.target === identity) this.resumePr.delete(organizationId);
                for (const pr of startAt > 0 ? [...listed.slice(startAt), ...listed.slice(0, startAt)] : listed) {
                    summary.pullRequests++;
                    const candidate = { ...pr, mergeSha: undefined as string | undefined };
                    const reason = await this.leaveAlone(target, candidate, now);
                    if (reason && reason !== 'missing_suite') {
                        skip(reason);
                        continue;
                    }
                    if (handedInOrg >= this.config.perOrgPerTick) {
                        this.resumePr.set(organizationId, { target: identity, number: pr.number });
                        skip('org_cap');
                        break orgLoop;
                    }
                    if (summary.handed >= this.config.perTick || Date.now() > deadline) {
                        this.resumePr.set(organizationId, { target: identity, number: pr.number });
                        skip(summary.handed >= this.config.perTick ? 'tick_cap' : 'deadline');
                        over = true;
                        break orgLoop;
                    }
                    const key: ReconciledHeadKey = { organizationId, repositoryId: target.repositoryId, prNumber: pr.number, headSha: pr.headSha };
                    // The Proof may already have a settled claim. Namespace the independent suite claim by its deterministic ID.
                    if (reason === 'missing_suite' && target.suiteEnvironmentId) {
                        key.headSha = 'suite:' + suiteCiId({ organizationId, environmentId: target.suiteEnvironmentId }, pr.number, pr.headSha, undefined, target.suiteByBase ? candidate.baseSha : undefined, candidate.mergeSha);
                    }
                    const attempt = await this.ledger.claim(key);
                    if (attempt === null) {
                        skip('already_reconciled');
                        continue;
                    }
                    handedInOrg++;
                    summary.handed++;
                    summary.started += await this.hand(target, candidate, key, attempt, now, reason === 'missing_suite' ? target.suiteEnvironmentId : undefined);
                }
            }
            // A break at a cap or deadline leaves this target (possibly part way through its PRs) and the rest unread.
            for (const target of targets.slice(index)) {
                for (const row of target.sources) processed.delete(row);
            }
            for (const target of targets.slice(0, index)) {
                if (!target.connectionKey) continue;
                for (const row of target.sources) {
                    if (processed.has(row)) continue;
                    const key = rowKey(row);
                    const visited = this.visitedMembers.get(key) ?? new Set<string>();
                    visited.add(target.connectionKey);
                    this.visitedMembers.set(key, visited);
                }
            }
        }
        for (const row of processed) this.visitedMembers.delete(rowKey(row));
        this.advance(rows, processed);
        return summary;
    }

    /** Organization rotation can visit rows out of order. Only consume a contiguous prefix of each source. */
    private advance(rows: AutomaticRepositoryRow[], processed: Set<AutomaticRepositoryRow>): void {
        const next = { ...this.after };
        const paused = new Set<keyof AutomaticRepositoryCursor>();
        for (const row of rows) {
            const source = row.suiteOnlyEnvironmentId ? 'suites' : 'rules';
            if (!processed.has(row)) paused.add(source);
            if (paused.has(source)) continue;
            next[source] = { organizationId: row.organizationId, repositoryId: row.repositoryId };
        }
        if (rows.length < MAX_AUTOMATIC_REPOSITORIES && !paused.size) {
            // Wrap the two lists together so a short list cannot take every tick's first slot.
            this.after = {};
            return;
        }
        this.after = next;
    }

    /** true / false, or undefined when the stop cannot be read (which holds the org back). */
    private async isStopped(organizationId: string): Promise<boolean | undefined> {
        if (!this.stops) return false;
        try {
            return await this.stops.isStopped(organizationId);
        } catch {
            return undefined;
        }
    }

    /**
     * The repositories the org's automatic environments trigger on: the
     * primary of each environment whose own settings are `rules` and whose
     * setup is active, and every member that triggers. A repository in two such
     * environments is listed once, with both floors.
     *
     * A read that fails skips that repository for this tick under its own
     * reason, never as "no environment" or "setup not active", and the org's
     * failed reads are logged in one line.
     */
    private async targetsOf(
        organizationId: string,
        rows: AutomaticRepositoryRow[],
        now: Date,
        skip: (reason: ReconcilerSkip) => void,
    ): Promise<Target[]> {
        const targets = new Map<string, Target>();
        const windowFloor = now.getTime() - this.config.windowMs;
        const unreadable: Array<{ repositoryId: string; environmentId?: string; reason: ReconcilerSkip; error: string }> = [];
        const failed = (reason: ReconcilerSkip, repositoryId: string, environmentId: string | undefined) => (error: unknown) => {
            skip(reason);
            unreadable.push({ repositoryId, environmentId, reason, error: error instanceof Error ? error.name : 'error' });
            return 'unreadable' as const;
        };
        for (const row of rows) {
            const lookup = row.suiteOnlyEnvironmentId
                ? this.environments.get(organizationId, row.suiteOnlyEnvironmentId)
                : this.environments.findByRepository(organizationId, row.repositoryId);
            const env = await lookup.catch(failed('environment_unreadable', row.repositoryId, row.suiteOnlyEnvironmentId));
            if (!env || env === 'unreadable' || env.organizationId !== organizationId) continue;
            const setup = await this.setups.get(organizationId, env.environmentId).catch(failed('setup_unreadable', row.repositoryId, env.environmentId));
            if (setup === 'unreadable' || setup?.state !== 'active') continue;
            const floor = Math.max(windowFloor, Date.parse(row.updatedAt) || 0, Date.parse(setup.finishedAt ?? '') || 0);
            // Polling can recover a push, never infer an approval or an opening from an updated PR.
            const recoverSuite = env.suiteCi === true && (env.suiteCiEvents?.includes('synchronize') ?? true);
            if (row.suiteOnlyEnvironmentId) {
                if (env.repositoryId !== row.repositoryId || !recoverSuite || env.environmentId !== row.suiteOnlyEnvironmentId) continue;
                // Never borrow a member's Git connection just because its provider-local id matches.
                const key = targetKey(env.teamId, env.repositoryId, env.repositoryName);
                const target: Target = targets.get(key) ?? {
                    sources: new Set<AutomaticRepositoryRow>(),
                    organizationId, teamId: env.teamId, repositoryId: row.repositoryId, repositoryName: env.repositoryName, floors: new Map(),
                };
                target.suiteEnvironmentId = env.environmentId;
                target.suiteMerge = env.suiteCiPolicy?.merge;
                target.suiteByBase = env.suiteCiEvents?.includes('approved');
                target.suiteEnabledSince = Math.max(floor, Date.parse(env.updatedAt) || 0);
                target.sources.add(row);
                targets.set(key, target);
                continue;
            }
            const repositories = await this.members.list(env).catch(failed('members_unreadable', row.repositoryId, env.environmentId));
            if (repositories === 'unreadable') continue;
            for (const repo of repositories.filter((r) => r.triggers)) {
                const key = targetKey(env.teamId, repo.repositoryId, repo.fullName || repo.repositoryName);
                const target: Target = targets.get(key) ?? {
                    sources: new Set<AutomaticRepositoryRow>(),
                    organizationId,
                    teamId: env.teamId,
                    repositoryId: repo.repositoryId,
                    repositoryName: repo.fullName || repo.repositoryName,
                    floors: new Map<string, number>(),
                };
                if (recoverSuite && repo.repositoryId === env.repositoryId) {
                    target.suiteEnvironmentId = env.environmentId;
                    target.suiteMerge = env.suiteCiPolicy?.merge;
                    target.suiteByBase = env.suiteCiEvents?.includes('approved');
                    target.suiteEnabledSince = Math.max(floor, Date.parse(env.updatedAt) || 0);
                }
                target.floors.set(env.environmentId, floor);
                target.sources.add(row);
                targets.set(key, target);
            }
        }
        if (unreadable.length) {
            this.logger.warn({
                message: 'Runtime reconciler: repositories skipped because a read failed; they are tried again on a later tick',
                context: RuntimeWebhookReconciler.name,
                metadata: { organizationId, count: unreadable.length, unreadable: unreadable.slice(0, MAX_LOGGED_UNREADABLE) },
            });
        }
        return [...targets.values()];
    }

    private async listOpen(target: Target, integrationId: string): Promise<OpenPullRequestSummary[] | 'unsupported' | 'failed'> {
        if (!this.git.listOpenPullRequests) return 'unsupported';
        try {
            const listed = await this.git.listOpenPullRequests({
                integrationId,
                organizationId: target.organizationId,
                teamId: target.teamId,
                repositoryId: target.repositoryId,
                repositoryName: target.repositoryName,
            });
            return listed === 'unsupported_platform' ? 'unsupported' : listed;
        } catch {
            return 'failed';
        }
    }

    /** Why this PR is not handed to the trigger, or undefined when one of its environments has no Run on its head. */
    private async leaveAlone(target: Target, pr: OpenPullRequestSummary & { mergeSha?: string }, now: Date): Promise<ReconcilerSkip | 'missing_suite' | undefined> {
        if (pr.draft === true) return 'draft';
        const updated = Date.parse(pr.updatedAt ?? '');
        if (!Number.isFinite(updated)) return 'no_updated_at';
        if (updated > now.getTime() - this.config.graceMs) return 'too_recent';
        const answerable = [...target.floors].filter(([, floor]) => updated >= floor).map(([environmentId]) => environmentId);
        const suiteDue = target.suiteEnabledSince !== undefined && updated >= target.suiteEnabledSince;
        if (!answerable.length && !suiteDue) return 'outside_window';
        try {
            const runs = await this.runs.list({ organizationId: target.organizationId, repositoryId: target.repositoryId, prNumber: pr.number, limit: RUNS_PER_PULL_REQUEST });
            // Any Run on the head counts, whatever its state: a Run cancelled on purpose is never started again.
            const ran = new Set<string>();
            let cancelled = false;
            for (const run of runs) {
                if (run.headSha !== pr.headSha) continue;
                ran.add(run.environmentId);
                if (run.environmentId === target.suiteEnvironmentId && (run.state === 'cancelled' || run.state === 'superseded')) cancelled = true;
            }
            if (!answerable.every((id) => ran.has(id))) return undefined;
            const environmentId = target.suiteEnvironmentId;
            if (!environmentId || !suiteDue || !this.suites || !this.suiteCi) return 'already_ran';
            if (cancelled) return 'already_ran';
            // A base push recomputes GitHub's merge commit. Recovery is for missing PR events only.
            if ((target.suiteMerge || target.suiteByBase) &&
                await this.suites.hasCiForHead(target.organizationId, environmentId, pr.number, pr.headSha)) return 'already_ran';
            if (target.suiteMerge) {
                const current = await this.git.getPullRequestHead({
                    organizationId: target.organizationId, teamId: target.teamId, repositoryId: target.repositoryId,
                    repositoryName: target.repositoryName, prNumber: pr.number,
                });
                if (!current || current.headSha !== pr.headSha) return 'runs_unreadable';
                if (!current.mergeSha && current.mergePending) return 'merge_pending';
                // A confirmed conflict still needs one check. The recovery claim suppresses repeat publications.
                pr.mergeSha = current.mergeSha;
                if (target.suiteByBase) pr.baseSha = current.baseSha;
            }
            if (target.suiteByBase && !pr.baseSha) return 'runs_unreadable';
            if (target.suiteMerge && !pr.mergeSha) return 'missing_suite';
            const id = suiteCiId({ organizationId: target.organizationId, environmentId }, pr.number, pr.headSha, undefined, target.suiteByBase ? pr.baseSha : undefined, pr.mergeSha);
            return (await this.suites.exists(target.organizationId, id)) ? 'already_ran' : 'missing_suite';
        } catch {
            return 'runs_unreadable';
        }
    }

    /** Hands the head to the trigger as the webhook would have; the Runs it started. */
    private async hand(target: Target, pr: OpenPullRequestSummary, key: ReconciledHeadKey, attempt: number, now: Date, suiteEnvironmentId?: string): Promise<number> {
        const event: RuntimePullRequestObserved = {
            organizationId: target.organizationId,
            teamId: target.teamId,
            repository: { id: target.repositoryId, name: target.repositoryName },
            prNumber: pr.number,
            // A push: the decision reads every fact from the Git API, never from this event (ADR-057).
            event: 'synchronize',
            headSha: pr.headSha,
            labels: [],
            observedAt: now.toISOString(),
        };
        const metadata = { organizationId: key.organizationId, repositoryId: key.repositoryId, prNumber: key.prNumber, headSha: pr.headSha, attempt };
        let outcome: TriggerOutcome;
        try {
            // This line logs the trigger's failure, with the attempt: the trigger does not log it too.
            if (suiteEnvironmentId && this.suiteCi) {
                const result = await this.suiteCi.onPullRequest(event, undefined, { environmentId: suiteEnvironmentId, headSha: pr.headSha });
                if (result.status === 'skipped' && result.reason === 'failed') throw new Error('Suite request failed');
                const label = result.status === 'requested' ? 'suite_requested' : 'suite_' + result.reason;
                await this.ledger.settle(key, attempt, label);
                this.metrics.handed(label);
                // started counts Proof Runs only.
                return 0;
            }
            outcome = await this.trigger.execute(event, { reportFailures: false });
        } catch (error) {
            // A failure the ledger could not record leaves the claim to be taken over once stale; the line below says which.
            const failureRecorded = await this.ledger.fail(key, attempt, error instanceof Error ? error.name : 'error').then(
                () => true,
                () => false,
            );
            this.metrics.handed('failed');
            this.logger.warn({
                message: 'Runtime reconciler: the trigger failed on a head; it is tried again on a later tick',
                context: RuntimeWebhookReconciler.name,
                error: error instanceof Error ? error : undefined,
                metadata: { ...metadata, failureRecorded },
            });
            return 0;
        }
        const label = outcomeLabel(outcome);
        await this.ledger.settle(key, attempt, label);
        const started = startedIn(outcome);
        this.metrics.handed(label);
        this.metrics.started(started, key.organizationId);
        this.logger.log({
            message: started > 0 ? 'Runtime reconciler: started a Run a webhook did not' : 'Runtime reconciler: a head without a Run, and the trigger started none',
            context: RuntimeWebhookReconciler.name,
            metadata: { ...metadata, outcome: label, started },
        });
        return started;
    }
}
