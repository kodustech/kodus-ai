import { Inject, Injectable } from '@nestjs/common';

import { sha256Hex } from '@libs/runtime/contracts/derive-id';
import { createLogger } from '@libs/core/log/logger';
import { RuntimeDefaultBranchPushObservedSchema } from '@libs/runtime/run';

import {
    RUNTIME_CLOCK,
    RUNTIME_ENVIRONMENT_SETUP_READER,
    RUNTIME_GIT_PORT,
    RUNTIME_ORG_REPOSITORIES,
    type RuntimeOrgRepositories,
    RUNTIME_PRODUCT_ENVIRONMENT_STORE,
    RUNTIME_RELEASE_GATE,
    type Clock,
    type ProductEnvironment,
    type ProductEnvironmentStore,
    type RuntimeEnvironmentSetupReader,
    type RuntimeGitPort,
    type RuntimeReleaseGate,
} from '../domain/ports';
import { isSetupInFlight, latestSetupAskedAt, PUSH_SETUP_IDLE_MS, pushSetupSpacingMs, RUNTIME_PUSH_SETUP_CONFIG, RUNTIME_PUSH_SETUP_LEDGER, setupShaOf, type PushSetupConfig, type PushSetupLedger } from '../domain/push-setup';
import { RuntimeEnvironmentMembers } from './environment-members.service';
import { RuntimeSetupRequester } from './runtime-setup-requester.service';

/** The actor of a setup no person asked for: a push to the default branch. */
const PUSH_SETUP_REQUESTER = { uuid: 'kodus-default-branch-push' };

// The ledger has one pending revision per environment. A configuration-only
// push must still be compared with the configuration after the cron takes over.
const CONFIG_PREFIX = 'git:';
// Both roles follow the same branch tip, so one SHA covers both revisions.
const SHARED_PREFIX = 'both:';

// pending_sha holds 64 characters. A tagged secondary tip uses 63 and is
// resolved only against the members of this environment, never the primary.
function memberTip(repositoryId: string, shared: boolean, sha: string): string {
    return (shared ? 's:' : 'm:') + sha256Hex(repositoryId, 20) + ':' + sha;
}

function revisionOf(pending: string): string {
    return pending.slice(pending.lastIndexOf(':') + 1);
}

export type PushSetupSkip =
    | 'invalid_event'
    | 'team_mismatch'
    | 'missing_connection'
    | 'ambiguous_repository'
    | 'connection_mismatch'
    | 'not_enabled'
    | 'not_default_branch'
    | 'unreadable_head'
    /** A setup of the environment is queued or running (or another replica took the commit): the newest commit waits for it. */
    | 'coalesced'
    /** The environment's setup already is at the commit. */
    | 'already_at_sha'
    /** The environment's setups for today are spent: the commit is dropped; "Set up again" still works. */
    | 'budget_spent'
    /** The latest setup was asked for less than pushSetupSpacingMs ago: the newest commit waits as pending for the drain. */
    | 'spaced'
    /** Nothing used the environment for PUSH_SETUP_IDLE_MS and its latest setup is newer than that: the newest commit waits as pending. */
    | 'idle';

/** Skips that leave the commit pending: the drain asks for it later. */
const WAITS: ReadonlySet<PushSetupSkip> = new Set(['coalesced', 'spaced', 'idle']);

export type PushSetupOutcome = { action: 'requested'; environmentId: string; sha: string } | { action: 'skipped'; reason: PushSetupSkip; environmentId?: string };

/**
 * docs/runtime/fork-from-checkpoint.md R6: a push to the default branch of a repository that is in a Runtime
 * environment sets that environment up again, so its template is rebuilt and a main baseline suite run is requested
 * for the commit (fleet/template/template-rebuild.ts picks the new active setup up).
 *
 * The push event only says that something happened: that the branch is the default one and what commit it holds are
 * read from the Git API (ADR-057). A PR, a fork, a tag or another branch never gets here (a fork is another
 * repository, which is in no environment). Pushes are coalesced per environment through the ledger: the newest commit
 * is kept as pending, and one setup is asked for it when none is queued or running; the cron drains what a running
 * setup held back. Setups started this way are counted per environment per UTC day (API_RUNTIME_PUSH_SETUP_DAILY_LIMIT)
 * and spread over it (pushSetupSpacingMs after the latest setup asked for, whoever asked); a manual "Set up again" is
 * never counted nor held. The setup itself is the one the screen asks for (RuntimeSetupRequester),
 * so it is budgeted and blocked like any other.
 */
@Injectable()
export class RuntimeDefaultBranchPushSetup {
    private readonly logger = createLogger(RuntimeDefaultBranchPushSetup.name);

    constructor(
        @Inject(RUNTIME_PUSH_SETUP_LEDGER)
        private readonly ledger: PushSetupLedger,
        @Inject(RUNTIME_PRODUCT_ENVIRONMENT_STORE)
        private readonly environments: Pick<ProductEnvironmentStore, 'get' | 'listByRecipeRepository'>,
        @Inject(RuntimeEnvironmentMembers)
        private readonly members: RuntimeEnvironmentMembers,
        @Inject(RUNTIME_GIT_PORT)
        private readonly git: Pick<RuntimeGitPort, 'getDefaultBranchHead'>,
        @Inject(RUNTIME_ENVIRONMENT_SETUP_READER)
        private readonly setups: Pick<RuntimeEnvironmentSetupReader, 'get' | 'usedSince'>,
        @Inject(RuntimeSetupRequester)
        private readonly requester: Pick<RuntimeSetupRequester, 'request'>,
        // Required by Nest; made without it, nothing is released (fails closed).
        @Inject(RUNTIME_RELEASE_GATE)
        private readonly release: RuntimeReleaseGate | undefined,
        @Inject(RUNTIME_PUSH_SETUP_CONFIG)
        private readonly config: PushSetupConfig,
        @Inject(RUNTIME_CLOCK)
        private readonly now: Clock,
        @Inject(RUNTIME_ORG_REPOSITORIES) private readonly repositories: RuntimeOrgRepositories,
    ) {}

    /** One push event (the outbox envelope or its payload). A failed setup request throws, so the consumer retries it. */
    async onPush(message: unknown): Promise<PushSetupOutcome[]> {
        const raw = (message as { payload?: unknown })?.payload ?? message;
        const { workflowType: _ignored, ...rest } = (raw ?? {}) as Record<string, unknown>;
        const parsed = RuntimeDefaultBranchPushObservedSchema.safeParse(rest);
        if (!parsed.success) {
            // A malformed event never becomes valid on a retry: drop it instead of dead-lettering it.
            this.logger.warn({
                message: 'Runtime push setup: invalid event dropped',
                context: RuntimeDefaultBranchPushSetup.name,
                metadata: { issues: parsed.error.issues.slice(0, 5).map((i) => `${i.path.join('.')}: ${i.message}`) },
            });
            return [{ action: 'skipped', reason: 'invalid_event' }];
        }
        const ev = parsed.data;
        if (!(await this.release?.isEnabledFor(ev.organizationId))) return [{ action: 'skipped', reason: 'not_enabled' }];

        // The connection identifies both the provider and its server. A legacy
        // recipe can use it only when this team's catalog is unambiguous.
        const catalog = await this.repositories.list(ev.organizationId);
        const connected = catalog.repositories.filter(r => r.repositoryId === ev.repository.id);
        const reject = (reason: PushSetupSkip): PushSetupOutcome[] => {
            this.logger.warn({
                message: 'Runtime push setup: repository identity could not be verified',
                context: RuntimeDefaultBranchPushSetup.name,
                metadata: { organizationId: ev.organizationId, repositoryId: ev.repository.id, reason },
            });
            return [{ action: 'skipped', reason }];
        };
        if (catalog.teamId !== ev.teamId) return reject('team_mismatch');
        if (!ev.integrationId) return reject('missing_connection');
        if (connected.length !== 1) return reject('ambiguous_repository');
        if (connected[0].integrationId !== ev.integrationId) return reject('connection_mismatch');
        const memberships = (await this.members.environmentsOf(ev.organizationId, ev.repository.id)).filter(({ env }) => {
            const source = env.submittedRecipe?.gitSource;
            return env.teamId === ev.teamId &&
                (source?.repositoryId !== ev.repository.id || source.integrationId === undefined || source.integrationId === ev.integrationId);
        });
        const sources = (await this.environments.listByRecipeRepository?.(ev.organizationId, ev.repository.id) ?? []).filter(env => {
            const source = env.submittedRecipe?.gitSource;
            return source && env.organizationId === ev.organizationId && env.teamId === ev.teamId &&
                (source.integrationId === undefined || source.integrationId === ev.integrationId) &&
                source.repositoryId === ev.repository.id &&
                (!source.branch || source.branch === ev.branch);
        });
        if (!memberships.length && !sources.length) return [];

        const repo = { integrationId: ev.integrationId, organizationId: ev.organizationId, teamId: ev.teamId, repositoryId: ev.repository.id, repositoryName: connected[0].repositoryName };
        const targets = new Map<string, { env: ProductEnvironment; isPrimary: boolean; sha: string; configuration?: 'shared' | 'only' }>();
        const out: PushSetupOutcome[] = [];
        const defaultHead = memberships.length || sources.some(env => !env.submittedRecipe?.gitSource?.branch)
            ? await this.git.getDefaultBranchHead(repo) : undefined;
        if (defaultHead?.status === 'ok' && defaultHead.branch === ev.branch) {
            for (const { env, member } of memberships) {
                targets.set(env.environmentId, { env, isPrimary: member.role === 'primary', sha: defaultHead.sha });
            }
        }
        if (sources.length) {
            // A webhook never chooses the ref. Only a branch already selected by an editor can trigger a named-branch read.
            const selected = sources.some(env => env.submittedRecipe?.gitSource?.branch);
            const head = defaultHead?.status === 'ok' && defaultHead.branch === ev.branch ? defaultHead
                : selected ? await this.git.getDefaultBranchHead({ ...repo, branch: ev.branch }) : defaultHead;
            if (head?.status === 'ok' && head.branch === ev.branch) {
                for (const env of sources) {
                    if (!env.submittedRecipe?.gitSource?.branch && head !== defaultHead) continue;
                    const member = targets.get(env.environmentId);
                    targets.set(env.environmentId, { env, isPrimary: member?.isPrimary ?? false, sha: head.sha, configuration: member ? 'shared' : 'only' });
                }
            } else if (selected) return [{ action: 'skipped', reason: 'unreadable_head' }];
        }
        if (!targets.size) return [{ action: 'skipped', reason: defaultHead?.status === 'ok' ? 'not_default_branch' : 'unreadable_head' }];
        for (const { env, sha, isPrimary, configuration } of targets.values()) {
            const pending = configuration === 'only' ? CONFIG_PREFIX + sha
                : !isPrimary ? memberTip(ev.repository.id, configuration === 'shared', sha)
                : configuration === 'shared' ? SHARED_PREFIX + sha : sha;
            out.push(await this.settle(env, pending, { repositoryId: ev.repository.id, isPrimary }, 'push'));
        }
        return out;
    }

    /**
     * What the pushes held back while a setup ran: for each environment with a pending commit, one setup if none is
     * in flight. Called by the cron; never throws for one environment (it is tried again next tick). It reads `limit` at a time
     * and goes on past the ones that wait, which can be many for hours, until `limit` setups were asked for.
     */
    async drain(limit: number): Promise<{ pending: number; requested: number; skipped: number }> {
        const total = { pending: 0, requested: 0, skipped: 0 };
        const seen: string[] = [];
        while (total.requested < limit) {
            const page = await this.ledger.listPending(limit, seen);
            if (!page.length) break;
            seen.push(...page.map((p) => p.environmentId));
            const done = await this.drainPage(page);
            total.pending += page.length;
            total.requested += done.requested;
            total.skipped += done.skipped;
        }
        return total;
    }

    private async drainPage(pending: Awaited<ReturnType<PushSetupLedger['listPending']>>): Promise<{ requested: number; skipped: number }> {
        let requested = 0;
        let skipped = 0;
        for (const p of pending) {
            try {
                const env = await this.environments.get(p.organizationId, p.environmentId);
                if (!env || !(await this.release?.isEnabledFor(p.organizationId))) {
                    await this.ledger.clearPending(p, p.sha);
                    skipped++;
                    continue;
                }
                let repositoryId = env.repositoryId;
                if (/^[sm]:/.test(p.sha)) {
                    const candidates = (await this.members.list(env)).filter(member =>
                        member.role === 'member' && memberTip(member.repositoryId, p.sha.startsWith('s:'), revisionOf(p.sha)) === p.sha);
                    if (candidates.length !== 1) {
                        await this.ledger.clearPending(p, p.sha);
                        skipped++;
                        continue;
                    }
                    repositoryId = candidates[0].repositoryId;
                }
                const outcome = await this.settle(env, p.sha, { repositoryId, isPrimary: repositoryId === env.repositoryId }, 'drain');
                if (outcome.action === 'requested') requested++;
                else if (!WAITS.has(outcome.reason)) skipped++;
            } catch (error) {
                this.logger.error({
                    message: 'Runtime push setup: draining an environment failed',
                    context: RuntimeDefaultBranchPushSetup.name,
                    error: error instanceof Error ? error : undefined,
                    metadata: { organizationId: p.organizationId, environmentId: p.environmentId },
                });
            }
        }
        return { requested, skipped };
    }

    private async settle(env: ProductEnvironment, pending: string, repo: { repositoryId: string; isPrimary: boolean }, event: 'push' | 'drain'): Promise<PushSetupOutcome> {
        const key = { organizationId: env.organizationId, environmentId: env.environmentId };
        const at = this.now();
        const record = await this.setups.get(env.organizationId, env.environmentId);
        const inFlight = isSetupInFlight({ productState: env.state, setupRequestedAt: env.setupRequestedAt, record }, at);
        const configurationOnly = pending.startsWith(CONFIG_PREFIX);
        const shared = pending.startsWith(SHARED_PREFIX) || pending.startsWith('s:');
        const sha = revisionOf(pending);
        const bootedAt = configurationOnly ? record?.recipe?.configurationSha : setupShaOf(record, repo.repositoryId, repo.isPrimary);
        const skip = (reason: PushSetupSkip): PushSetupOutcome => ({ action: 'skipped', reason, environmentId: env.environmentId });

        // A manager detached the configuration while its push was waiting.
        if (configurationOnly && !env.submittedRecipe?.gitSource) {
            await this.ledger.clearPending(key, pending);
            return skip('not_enabled');
        }
        // The running setup is enough when it already is at the commit; so is a finished one.
        const configurationMatches = !shared || env.submittedRecipe?.gitSource?.repositoryId !== repo.repositoryId || record?.recipe?.configurationSha === sha;
        if (configurationMatches && bootedAt === sha && (inFlight ? record?.state === 'setting_up' : record?.state === 'active')) {
            await this.ledger.clearPending(key, pending);
            return skip('already_at_sha');
        }
        // A duplicate delivery must not overwrite another repository's pending change.
        if (event === 'push') await this.ledger.markPending(key, pending, at);
        // Queued or running at another commit: the newest commit waits as pending and runs once after it.
        if (inFlight) return skip('coalesced');
        // The day's setups are spread over the day, so a repository that pushes all day does not spend them by mid-morning
        // (or on setups that fail in seconds) and leave its template behind main until the next UTC day. A recipe change
        // is not held: the environment is wrong until it is set up again.
        const spacing = pushSetupSpacingMs(this.config.dailyLimit);
        const lastAsked = latestSetupAskedAt(env.setupRequestedAt, record);
        if (!configurationOnly && configurationMatches && spacing !== null && lastAsked !== undefined && at.getTime() - lastAsked < spacing) {
            if (event === 'drain') return skip('spaced');
            this.logger.log({
                message: 'Runtime push setup: spaced, the commit waits for the drain',
                context: RuntimeDefaultBranchPushSetup.name,
                metadata: { ...key, sha, lastAskedAt: new Date(lastAsked).toISOString(), spacingMs: spacing },
            });
            return skip('spaced');
        }
        // Idle: the commit waits until something uses the environment or its latest setup is old enough, whichever comes first. An
        // environment without a working setup is not held, nor is a recipe change.
        const idleSince = new Date(at.getTime() - PUSH_SETUP_IDLE_MS);
        if (!configurationOnly && configurationMatches && record?.state === 'active' && lastAsked !== undefined && lastAsked > idleSince.getTime()
            && this.setups.usedSince && !(await this.setups.usedSince(env.organizationId, env.environmentId, idleSince))) return skip('idle');

        const claim = await this.ledger.claim(key, at, this.config.dailyLimit);
        if (claim.status === 'none') return skip('coalesced');
        if (claim.status === 'budget_spent') {
            this.logger.warn({
                message: 'Runtime push setup: the environment spent its setups for today, skipped',
                context: RuntimeDefaultBranchPushSetup.name,
                metadata: { ...key, dailyLimit: this.config.dailyLimit, spentToday: claim.spentToday },
            });
            return skip('budget_spent');
        }
        try {
            await this.requester.request(env, PUSH_SETUP_REQUESTER);
        } catch (error) {
            // The setup did not start: its commit and its place in today's count come back, and the cron tries again.
            await this.ledger.restorePending(key, claim.sha, at).catch(() => undefined);
            throw error;
        }
        const requestedSha = revisionOf(claim.sha);
        this.logger.log({
            message: 'Runtime push setup: requested',
            context: RuntimeDefaultBranchPushSetup.name,
            metadata: { ...key, sha: requestedSha, spentToday: claim.spentToday, dailyLimit: this.config.dailyLimit },
        });
        return { action: 'requested', environmentId: env.environmentId, sha: requestedSha };
    }
}
