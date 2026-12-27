import { ConflictException, Inject, Injectable, Optional } from '@nestjs/common';

import { createLogger } from '@libs/core/log/logger';
import {
    RUNTIME_SKIPPED_TRIGGER_REPLY_TOKEN,
    type SkippedTriggerReplyOutcome,
    type SkippedTriggerReplyPublisher,
} from '@libs/runtime-publish/application/skipped-trigger-reply';
import { isAnsweredSkip, type SkippedSetupState } from '@libs/runtime-publish/domain/render-skipped-trigger';
import { RuntimePullRequestObservedSchema, type RuntimePullRequestObserved } from '@libs/runtime/run';

import { deterministicUuid } from '../../domain/deterministic-id';
import { decideForkRun } from '../../domain/fork-policy';
import { decideRun, effectiveRuntimeMode, type RepositoryTriggerSettings } from '../../domain/trigger-rules';
import { askedRunsReached, askedRunsReachedDetail } from '../asked-runs';
import { membersOr, RuntimeEnvironmentMembers, type EnvironmentMembership } from '../environment-members.service';
import { RuntimePoolController } from '../pool-controller.service';
import {
    RUNTIME_ENVIRONMENT_SETUP_READER,
    RUNTIME_GIT_PORT,
    RUNTIME_PRODUCT_ENVIRONMENT_STORE,
    RUNTIME_RELEASE_GATE,
    RUNTIME_RUN_PROJECTION_STORE,
    RUNTIME_SETTINGS_STORE,
    RUNTIME_REVIEW_SETTINGS,
    RUNTIME_API_CONFIG,
    type RuntimeApiConfig,
    type RuntimeReviewPreference,
    type RuntimeReviewSettingsReader,
    repositoryAccessProblemOf,
    type ProductEnvironmentStore,
    type PullRequestDiff,
    type PullRequestHead,
    type RepositoryAccessProblem,
    type RunProjectionReader,
    type RuntimeEnvironmentSetupReader,
    type RuntimeReleaseGate,
    type RuntimeGitPort,
    type RuntimeRepositorySettingsRecord,
    type RuntimeSettingsStore,
} from '../../domain/ports';
import { BaseEnvironmentChangedException, BasePredatesRecipeException, EnvironmentNotPreparedException, RuntimeRunRequestBuilder } from '../run-request-builder.service';
import { RuntimeSuiteCiTrigger } from '../suite-ci-trigger.service';
import { RuntimePullRequestDescriptions } from '../pr-author-description.service';
import { NoGitConnectionForRunException, RuntimeRunEnqueuer } from '../runtime-run-enqueuer.service';
import { isAgentAuthor } from '../agent-author';
import { decideScope } from '../../domain/environment-scope';
import { runtimeEnvironmentNameKey } from '@libs/common/utils/codeManagement/codeCommentMarkers';


/** The environments a `@kody proof` was decided for (a Run enqueued, or one already running on the head). */
function proofEnvironmentsOf(outcome: TriggerOutcome): string[] {
    if (outcome.action !== 'per_environment') return [];
    return outcome.outcomes.filter((o) => o.action === 'enqueued' || (o.action === 'skipped' && o.reason === 'already_running')).map((o) => o.environmentId);
}

/** Whether the PR's author is a bot or a coding agent (agent-author.ts); kept here for its importers. */
export { isAgentAuthor };

export type TriggerOutcome =
    | { action: 'enqueued'; runId: string; trigger: 'pull_request' | 'comment' }
    | { action: 'cancelled'; reason: 'pr_closed' | 'superseded' }
    /** `setup`: for `environment_not_ready`, where the environment's setup stands. `changedFile`: for `base_environment_changed`, the compose file that differs. */
    | { action: 'skipped'; reason: string; detail?: string; setup?: SkippedSetupState; changedFile?: string }
    /** A repository in several environments that trigger on it: one outcome per environment. */
    | { action: 'per_environment'; outcomes: Array<EnvironmentOutcome & { environmentId: string }> };

type EnvironmentOutcome = Exclude<TriggerOutcome, { action: 'per_environment' } | { action: 'cancelled' }>;

/**
 * How often a PR event on a repository whose PR read came back empty may ask
 * the provider whether the connection still reads it, and so how often the
 * warning that it does not is logged, per organization and repository and per
 * process.
 */
export const UNREADABLE_REPOSITORY_WARNING_WINDOW_MS = 30 * 60_000;

/** At most this many remembered repositories: past it, the ones whose window ended, then the oldest, are forgotten. */
const UNREADABLE_REPOSITORY_KEYS_MAX = 1_000;

type Repo = { repositoryId: string; repositoryName: string };
type OrgTeam = { organizationId: string; teamId: string };

/** What the decision read, kept for the answer to a skipped `@kody runtime`. */
interface DecisionFacts {
    orgTeam?: OrgTeam;
    repo?: Repo;
    head?: PullRequestHead | null;
    repoSettings?: RuntimeRepositorySettingsRecord;
    settingsRead?: boolean;
    /** The commenter's permission, once the decision checked it. */
    commenterAllowed?: boolean;
}

/**
 * PR 2: a pull request event becomes a Run, or not. The webhook event only
 * says that something happened; every fact the decision reads (the head, its
 * state, draft, labels, author, the diff, the commenter's permission) comes
 * from the Git API (ADR-057), so a late or out-of-order event can neither
 * cancel the Run of the real head nor start one on a stale fact. A closed PR
 * and a moved head cancel the Runs still live on an older head. A Run starts
 * only on an environment whose setup is ready, once per head unless someone
 * asks again with `@kody runtime`. The runId is derived from what the Run is
 * for, so a redelivered event enqueues the same Run. A `@kody runtime` that
 * starts nothing is answered on the PR with why, once per PR, head and reason,
 * and only to someone who may ask (render-skipped-trigger.ts). A Git
 * connection that cannot serve the repository (RepositoryAccessProblem) is a
 * decision, not a failure: answered when the connection can still post, else
 * logged once, and never retried. A PR event is never answered, so a PR read
 * that came back empty on a connection that no longer reads the repository is
 * logged, at most once per window per repository (warnIfUnreadable).
 */
@Injectable()
export class RuntimePullRequestTriggerUseCase {
    private readonly logger = createLogger(RuntimePullRequestTriggerUseCase.name);
    /** When each organization's repository last asked for its read diagnosis after an empty PR read on a PR event. */
    private readonly unreadableAsked = new Map<string, number>();

    constructor(
        @Inject(RUNTIME_SETTINGS_STORE)
        private readonly settings: Pick<RuntimeSettingsStore, 'listRepositories'>,
        @Inject(RUNTIME_PRODUCT_ENVIRONMENT_STORE)
        private readonly environments: Pick<ProductEnvironmentStore, 'findByRepository'>,
        @Inject(RUNTIME_RUN_PROJECTION_STORE)
        private readonly runs: Pick<RunProjectionReader, 'findLive' | 'list'>,
        @Inject(RUNTIME_GIT_PORT)
        private readonly git: Pick<RuntimeGitPort, 'getPullRequestHead' | 'getPullRequestDiff' | 'userCanWrite' | 'isOrganizationMember' | 'isCommandByIdentity' | 'repositoryReadAccess' | 'acknowledgeComment'>,
        private readonly requests: RuntimeRunRequestBuilder,
        private readonly enqueuer: RuntimeRunEnqueuer,
        @Inject(RUNTIME_ENVIRONMENT_SETUP_READER)
        private readonly setups: RuntimeEnvironmentSetupReader,
        @Optional()
        @Inject(RuntimePoolController)
        private readonly pool?: Pick<RuntimePoolController, 'onPullRequest'>,
        // Required by Nest; a use case made without it (the older tests) reads the environment the repository is the primary of.
        @Inject(RuntimeEnvironmentMembers)
        private readonly members?: RuntimeEnvironmentMembers,
        // The worker's product publisher; absent, a skipped comment is only logged.
        @Optional()
        @Inject(RUNTIME_SKIPPED_TRIGGER_REPLY_TOKEN)
        private readonly skipReplies?: Pick<SkippedTriggerReplyPublisher, 'answer'>,
        // Required by Nest; a use case made without it starts nothing (fails closed).
        @Inject(RUNTIME_RELEASE_GATE)
        private readonly release?: RuntimeReleaseGate,
        // CI mode (docs/runtime/e2e-suites.md section 11): the PR's own events also ask for the repository's e2e suite, when the deployment turns it on.
        @Optional()
        @Inject(RuntimeSuiteCiTrigger)
        private readonly suiteCi?: Pick<RuntimeSuiteCiTrigger, 'onPullRequest'>,
        // The PR author's description, kept on every event before the code review can replace it (intent-oracle.md).
        @Optional()
        @Inject(RuntimePullRequestDescriptions)
        private readonly descriptions?: Pick<RuntimePullRequestDescriptions, 'remember'>,
        @Inject(RUNTIME_REVIEW_SETTINGS)
        private readonly reviewSettings?: RuntimeReviewSettingsReader,
        @Optional()
        @Inject(RUNTIME_API_CONFIG)
        private readonly config?: Pick<RuntimeApiConfig, 'askedRunsPerPrDay'>,
    ) {}

    /**
     * The message as RabbitMQ hands it (the outbox envelope) or the bare payload.
     * `reportFailures: false` is for a caller that logs the failure it is thrown
     * (the reconciler): a store the decision cannot read is then logged once, by it.
     * `closeOnlyWhenConfirmed` is for a `closed` no platform sent (the session
     * sweep): it stops the PR only when the Git API says closed or merged, and a
     * PR it cannot read (a rate limit, a 5xx, a network error) is `pr_state_unknown`.
     */
    async execute(message: unknown, opts: { reportFailures?: boolean; closeOnlyWhenConfirmed?: boolean } = {}): Promise<TriggerOutcome> {
        const raw = (message as { payload?: unknown })?.payload ?? message;
        const { workflowType: _ignored, ...rest } = (raw ?? {}) as Record<string, unknown>;
        const parsed = RuntimePullRequestObservedSchema.safeParse(rest);
        if (!parsed.success) {
            // A malformed event never becomes valid on a retry: drop it here instead of dead-lettering it five times.
            this.logger.warn({
                message: 'Runtime trigger: invalid event dropped',
                context: RuntimePullRequestTriggerUseCase.name,
                metadata: { issues: parsed.error.issues.slice(0, 5).map((i) => `${i.path.join('.')}: ${i.message}`) },
            });
            return { action: 'skipped', reason: 'invalid_event' };
        }
        const ev = parsed.data;
        // The Runtime is an alpha in the feature catalog: an org it is not released to starts nothing and
        // hears nothing, a `@kody runtime` included (no answer advertises it). A close still goes through,
        // so the Runs it accepted before stop with their PR.
        if (ev.event !== 'closed' && !(await this.release?.isEnabledFor(ev.organizationId))) {
            this.logger.log({
                message: 'Runtime trigger: skipped',
                context: RuntimePullRequestTriggerUseCase.name,
                metadata: { organizationId: ev.organizationId, repositoryId: ev.repository.id, prNumber: ev.prNumber, event: ev.event, reason: 'not_enabled' },
            });
            return { action: 'skipped', reason: 'not_enabled' };
        }
        const facts: DecisionFacts = {};
        // A submitted approval is a suite signal only. It must never supersede a Proof.
        if (ev.event === 'approved') {
            const outcome = { action: 'skipped', reason: 'suite_only' } as const;
            // Redeliver the verified event through the queue's bounded retries.
            // Polling the PR alone can never supply the missing approval.
            if (await this.askSuite(ev, facts, outcome) === 'merge_pending') {
                throw new Error('GitHub is still preparing the approved merge commit');
            }
            return outcome;
        }
        let outcome: TriggerOutcome;
        try {
            outcome = await this.decide(ev, facts, opts.closeOnlyWhenConfirmed === true);
        } catch (error) {
            // The broker's consumer and retry handler log only the error's message: the ids are logged here.
            if (error instanceof TriggerReadFailure && opts.reportFailures !== false) {
                this.logger.warn({
                    message: error.message,
                    context: RuntimePullRequestTriggerUseCase.name,
                    error: error.cause instanceof Error ? error.cause : undefined,
                    metadata: error.metadata,
                });
            }
            throw error;
        }
        if (ev.event !== 'comment' && ev.event !== 'closed' && hasSkipReason(outcome, 'pr_not_found')) {
            await this.warnIfUnreadable(ev, facts);
        }
        const metadata = { organizationId: ev.organizationId, repositoryId: ev.repository.id, prNumber: ev.prNumber, event: ev.event, ...outcome };
        let reply: SkippedTriggerReplyOutcome['outcome'] | 'not_posted' | undefined;
        try {
            reply = ev.event === 'comment' ? await this.answerSkipped(ev, outcome, facts) : await this.answerSkippedAutomatic(ev, outcome, facts);
        } catch (error) {
            // The broker retries the event: the decision is idempotent and the answer's key posts it once.
            // Logged here, with the event's ids: the broker's consumer and retry handler log only the error's message.
            if (opts.reportFailures !== false) {
                this.logger.warn({
                    message: 'Runtime trigger: the answer to a skipped trigger was not posted; retrying',
                    context: RuntimePullRequestTriggerUseCase.name,
                    error: error instanceof Error ? error : undefined,
                    metadata,
                });
            }
            throw error;
        }
        this.logger.log({
            message: `Runtime trigger: ${outcome.action}`,
            context: RuntimePullRequestTriggerUseCase.name,
            metadata: { ...metadata, ...(reply ? { reply } : {}) },
        });
        if (ev.event === 'comment' && facts.commenterAllowed === true && startedRun(outcome)) await this.acknowledge(ev, facts);
        await this.askSuite(ev, facts, outcome);
        return outcome;
    }

    /**
     * Proof Flows (the e2e suite, CI mode), after the Run decision and independent of it: whatever it does, the Run's outcome
     * stands, and the Run never starts or stops it. The PR's own events ask for it; a comment only with `@kody proof --all`, from
     * someone the decision found allowed to ask.
     */
    private async askSuite(ev: RuntimePullRequestObserved, facts: DecisionFacts, outcome: TriggerOutcome): Promise<'merge_pending' | void> {
        if (!this.suiteCi || ev.event === 'closed') return;
        if (ev.event === 'comment' && (ev.flows !== true || facts.commenterAllowed !== true)) return;
        try {
            // `@kody proof --all` runs Flows where the Proof runs: each environment it was decided for.
            const proofEnvs = ev.event === 'comment' ? proofEnvironmentsOf(outcome) : [];
            const suites = proofEnvs.length ? await Promise.all(proofEnvs.map((id) => this.suiteCi!.onPullRequest(ev, id))) : [await this.suiteCi.onPullRequest(ev)];
            let pending = false;
            for (const suite of suites) {
                this.logger.log({ message: 'Runtime trigger: suite', context: RuntimePullRequestTriggerUseCase.name, metadata: { organizationId: ev.organizationId, repositoryId: ev.repository.id, prNumber: ev.prNumber, event: ev.event, ...(suite ?? {}) } });
                if (suite?.status === 'skipped' && suite.reason === 'merge_pending') pending = true;
            }
            if (pending) return 'merge_pending';
        } catch (error) {
            this.logger.warn({ message: 'Runtime trigger: the suite CI trigger failed', context: RuntimePullRequestTriggerUseCase.name, error: error instanceof Error ? error : undefined, metadata: { organizationId: ev.organizationId, prNumber: ev.prNumber } });
        }
    }

    /**
     * The answer on the PR to a `@kody runtime` that started no Run: the reason
     * of the only environment, or the first answered one when every environment
     * skipped. Only someone who may ask hears why; a stranger gets silence.
     */
    private async answerSkipped(ev: RuntimePullRequestObserved, outcome: TriggerOutcome, facts: DecisionFacts): Promise<SkippedTriggerReplyOutcome['outcome'] | 'not_posted' | undefined> {
        if (!this.skipReplies) return undefined;
        const skipped = answeredSkipOf(outcome);
        if (!skipped) return 'silent';
        const orgTeam = facts.orgTeam ?? { organizationId: ev.organizationId, teamId: ev.teamId };
        const repo = facts.repo ?? { repositoryId: ev.repository.id, repositoryName: ev.repository.name };
        const settings = facts.settingsRead ? facts.repoSettings : (await this.settings.listRepositories(ev.organizationId)).find((r) => r.repositoryId === ev.repository.id);
        const allowed = facts.commenterAllowed ?? (await this.askPermission(settings, ev, orgTeam, repo));
        // The connection is broken: when it cannot even tell who asked, or cannot post, nothing reaches the PR.
        // One warning, and the event is done: a retry meets the same connection.
        const broken = isAccessProblem(skipped.reason);
        if (broken && allowed === undefined) return this.notPosted(ev, skipped.reason, 'commenter_permission');
        if (allowed !== true) return 'silent';
        const request = {
            organizationId: ev.organizationId,
            teamId: orgTeam.teamId,
            repositoryId: ev.repository.id,
            prNumber: ev.prNumber,
            headSha: facts.head?.headSha ?? ev.headSha,
            reason: skipped.reason,
            ...(skipped.setup ? { setup: skipped.setup } : {}),
            ...((skipped.reason === 'base_predates_recipe' || skipped.reason === 'base_environment_changed') && facts.head?.baseBranch ? { baseBranch: facts.head.baseBranch } : {}),
            ...(skipped.changedFile ? { changedFile: skipped.changedFile } : {}),
        };
        try {
            return (await this.skipReplies.answer(request)).outcome;
        } catch (error) {
            // Any other answer is retried by the broker (execute); a broken connection's is not.
            if (!broken) throw error;
            return this.notPosted(ev, skipped.reason, 'post', error);
        }
    }

    /**
     * The answer on the PR to an automatic event (a push, an open) that the repository's rules would have run but whose
     * base moved the environment: without it the PR silently gets no Proof. Only that reason is answered (every other
     * automatic skip is the repository's own choice, or one a comment answers), and once per PR, not on every push.
     * Nobody asked, so no permission is checked: the repository's rules chose to run. A post that fails is logged and the
     * event goes on: a PR that can never take it (a locked conversation, no permission) must not send every push to the
     * dead-letter queue, nor skip Proof Flows for it.
     */
    private async answerSkippedAutomatic(ev: RuntimePullRequestObserved, outcome: TriggerOutcome, facts: DecisionFacts): Promise<SkippedTriggerReplyOutcome['outcome'] | 'not_posted' | undefined> {
        if (!this.skipReplies || ev.event === 'closed') return undefined;
        // Only when no environment ran (another one's Run is the PR's Proof, and "did not run" would be wrong), and found
        // among them all: another environment's own skip listed first must not hide it.
        const outcomes = outcome.action === 'per_environment' ? outcome.outcomes : [outcome];
        const skipped = outcomes.every((o) => o.action === 'skipped') ? outcomes.find((o): o is SkippedOutcome => o.action === 'skipped' && o.reason === 'base_environment_changed') : undefined;
        if (!skipped) return undefined;
        try {
            const answered = await this.skipReplies.answer({
                organizationId: ev.organizationId,
                teamId: (facts.orgTeam ?? { teamId: ev.teamId }).teamId,
                repositoryId: ev.repository.id,
                prNumber: ev.prNumber,
                headSha: facts.head?.headSha ?? ev.headSha,
                reason: skipped.reason,
                oncePerPullRequest: true,
                ...(facts.head?.baseBranch ? { baseBranch: facts.head.baseBranch } : {}),
                ...(skipped.changedFile ? { changedFile: skipped.changedFile } : {}),
            });
            return answered.outcome;
        } catch (error) {
            this.logger.warn({
                message: 'Runtime trigger: the answer to a skipped automatic event was not posted; the event goes on',
                context: RuntimePullRequestTriggerUseCase.name,
                error: error instanceof Error ? error : undefined,
                metadata: { organizationId: ev.organizationId, repositoryId: ev.repository.id, prNumber: ev.prNumber, event: ev.event, reason: skipped.reason },
            });
            return 'not_posted';
        }
    }

    /**
     * A 👀 on the `@kody proof` comment that started a Run: the Run's own comment comes minutes later, after the hosts boot,
     * and until then the asker saw nothing. Best effort: a reaction that fails never retries the event or stops the Run.
     */
    private async acknowledge(ev: RuntimePullRequestObserved, facts: DecisionFacts): Promise<void> {
        if (!this.git.acknowledgeComment || !ev.commentId) return;
        const orgTeam = facts.orgTeam ?? { organizationId: ev.organizationId, teamId: ev.teamId };
        const repo = facts.repo ?? { repositoryId: ev.repository.id, repositoryName: ev.repository.name };
        try {
            await this.git.acknowledgeComment({ ...orgTeam, ...repo, prNumber: ev.prNumber, commentId: ev.commentId });
        } catch (error) {
            this.logger.warn({
                message: 'Runtime trigger: the comment that started a Run was not acknowledged',
                context: RuntimePullRequestTriggerUseCase.name,
                metadata: { organizationId: ev.organizationId, repositoryId: ev.repository.id, prNumber: ev.prNumber, errorName: error instanceof Error ? error.name : 'error' },
            });
        }
    }

    /** The one log of an answer the broken Git connection could not carry; never the platform's message. */
    private notPosted(ev: RuntimePullRequestObserved, reason: string, step: 'commenter_permission' | 'post', error?: unknown): 'not_posted' {
        this.logger.warn({
            message: 'Runtime trigger: the Git connection cannot serve this repository and the comment is not answered; an admin must fix the connection',
            context: RuntimePullRequestTriggerUseCase.name,
            metadata: {
                organizationId: ev.organizationId,
                repositoryId: ev.repository.id,
                prNumber: ev.prNumber,
                reason,
                step,
                ...(error !== undefined ? { errorName: error instanceof Error ? error.name : 'error' } : {}),
            },
        });
        return 'not_posted';
    }

    /**
     * A PR event whose PR read came back empty: when the connection no longer
     * reads the repository, an operator must see it, since nothing is answered
     * on a PR event. The provider is asked at most once per window per
     * repository, and the warning carries ids and the reason only.
     */
    private async warnIfUnreadable(ev: RuntimePullRequestObserved, facts: DecisionFacts): Promise<void> {
        if (facts.head !== null || !facts.orgTeam || !facts.repo) return;
        const key = `${ev.organizationId}:${ev.repository.id}`;
        const now = Date.now();
        const asked = this.unreadableAsked.get(key);
        if (asked !== undefined && now - asked < UNREADABLE_REPOSITORY_WARNING_WINDOW_MS) return;
        if (this.unreadableAsked.size >= UNREADABLE_REPOSITORY_KEYS_MAX) {
            for (const [k, at] of this.unreadableAsked) if (now - at >= UNREADABLE_REPOSITORY_WARNING_WINDOW_MS) this.unreadableAsked.delete(k);
            // Still full inside the window: the oldest one is forgotten, at worst asked once more.
            if (this.unreadableAsked.size >= UNREADABLE_REPOSITORY_KEYS_MAX) this.unreadableAsked.delete(this.unreadableAsked.keys().next().value as string);
        }
        this.unreadableAsked.set(key, now);
        if ((await this.readAccessOf(facts.orgTeam, facts.repo)) !== 'denied') return;
        this.logger.warn({
            message: 'Runtime trigger: the Git connection cannot read this repository; its PR events end as pr_not_found until an admin fixes the connection',
            context: RuntimePullRequestTriggerUseCase.name,
            metadata: {
                organizationId: ev.organizationId,
                repositoryId: ev.repository.id,
                prNumber: ev.prNumber,
                event: ev.event,
                reason: 'repository_unreachable' satisfies RepositoryAccessProblem,
            },
        });
    }

    private async decide(ev: RuntimePullRequestObserved, facts: DecisionFacts, closeOnlyWhenConfirmed = false): Promise<TriggerOutcome> {
        const key = { organizationId: ev.organizationId, repositoryId: ev.repository.id, prNumber: ev.prNumber };
        // Every environment the repository is part of, the one it is the primary of first (membership).
        const memberships = await membersOr(this.members, this.environments).environmentsOf(ev.organizationId, ev.repository.id);
        const first = memberships[0];
        const orgTeam: OrgTeam | undefined = first ? { organizationId: ev.organizationId, teamId: first.env.teamId } : undefined;
        const repo: Repo | undefined = first ? { repositoryId: ev.repository.id, repositoryName: first.member.repositoryName } : undefined;
        let served = true;
        if (orgTeam && repo) {
            // Before any Git call: with no connection serving the repository the platform factory throws on the head
            // read, and the event would be retried five times and dead-lettered (review of #2981). A failed lookup
            // still throws, for the broker to retry.
            try {
                await this.enqueuer.platformOf(orgTeam, { id: repo.repositoryId, fullName: repo.repositoryName });
            } catch (e) {
                if (!(e instanceof NoGitConnectionForRunException)) throw e;
                // A close still stops what runs: the cancel needs no Git connection, and the PR is read as unknown below.
                if (ev.event !== 'closed') {
                    Object.assign(facts, { orgTeam, repo, head: null });
                    return { action: 'skipped', reason: 'git_connection_unresolved' };
                }
                served = false;
            }
        }
        const head = orgTeam && repo && served ? await this.git.getPullRequestHead({ ...orgTeam, ...repo, prNumber: ev.prNumber }) : null;
        Object.assign(facts, { orgTeam, repo, head });
        // Read on every event of a repository in an environment, whatever the mode: the `opened` event comes before
        // the code review can replace the body with Kody's summary, and a Run asked later still reads the author's words.
        if (head) await this.descriptions?.remember(key, head.description);
        // Someone asked and the PR read came back empty: a connection that cannot read the repository at all
        // is what the admin must fix, before anything the settings or the environment would say.
        if (!head && ev.event === 'comment' && orgTeam && repo && (await this.readAccessOf(orgTeam, repo)) === 'denied') {
            return { action: 'skipped', reason: 'repository_unreachable' satisfies RepositoryAccessProblem };
        }

        // Cancellation does not depend on the mode: a Run asked by hand stops with its PR too.
        // The PR's state and head come from the Git API, never from the event.
        const live = await this.runs.findLive(key);
        if (head?.state && head.state !== 'open') {
            if (!live.length) {
                // Nothing to stop, but its Runs' previews end with it (docs/runtime/preview-urls.md §5.2), and the
                // sessions that hold its code are removed from their cells (pr-sessions.ts).
                if (ev.event === 'closed') await this.enqueuer.cancel({ ...key, reason: 'pr_closed' });
                return { action: 'skipped', reason: ev.event === 'closed' ? 'nothing_live' : 'pr_not_open' };
            }
            await this.enqueuer.cancel({ ...key, reason: 'pr_closed' });
            return { action: 'cancelled', reason: 'pr_closed' };
        }
        if (ev.event === 'closed') {
            // The API says the PR is open again: a late `closed` cancels nothing.
            if (head) return { action: 'skipped', reason: 'pr_still_open' };
            // A close nobody sent (the sweep) acts only on the API's word: an unread PR may well be open.
            if (closeOnlyWhenConfirmed) return { action: 'skipped', reason: 'pr_state_unknown' };
            // The platform sent the close and the API could not say: stopping machines on a PR that may be
            // closed is the safe side (previews too).
            if (!live.length) {
                await this.enqueuer.cancel({ ...key, reason: 'pr_closed' });
                return { action: 'skipped', reason: 'nothing_live' };
            }
            await this.enqueuer.cancel({ ...key, reason: 'pr_closed' });
            return { action: 'cancelled', reason: 'pr_closed' };
        }
        if (head && live.some((r) => r.headSha !== head.headSha)) {
            await this.enqueuer.cancel({ ...key, reason: 'superseded', headSha: head.headSha });
        }

        const settingsRows = await this.settings.listRepositories(ev.organizationId);
        const settingsOf = (repositoryId: string) => settingsRows.find((r) => r.repositoryId === repositoryId);
        const repoSettings = settingsOf(ev.repository.id);
        Object.assign(facts, { repoSettings, settingsRead: true });
        if (!orgTeam || !repo) {
            const preference = await this.reviewSettings?.load(ev.organizationId, [ev.teamId]);
            const mode = effectiveRuntimeMode(triggerSettings(repoSettings).mode, preference?.(ev.teamId, ev.repository.id));
            return { action: 'skipped', reason: mode === 'off' ? 'off' : 'no_environment' };
        }
        // One Run per environment whose membership of this repository triggers.
        const triggering = memberships.filter((m) => m.member.triggers);
        if (!triggering.length) return { action: 'skipped', reason: 'not_triggering' };

        const enabled = await this.reviewSettings?.load(ev.organizationId, triggering.map(({ env }) => env.teamId));

        // The diff is the PR's, the same for every environment: read once.
        let diff: PullRequestDiff | undefined;
        const diffOf = async (o: OrgTeam, h: PullRequestHead) =>
            (diff ??= await this.git.getPullRequestDiff({ ...o, ...repo, prNumber: ev.prNumber, headSha: h.headSha, baseSha: h.baseSha }));
        const outcomes: Array<EnvironmentOutcome & { environmentId: string }> = [];
        // Two environments can both have this repository as their primary: each Run then needs its own id.
        const sharedPrimary = triggering.filter((m) => m.member.role === 'primary').length > 1;
        // `@kody proof legacy`: the environments the comment names run, whatever their scope; the others stay out.
        const named = ev.event === 'comment' && ev.environments?.length ? new Set(ev.environments) : undefined;
        if (named && !triggering.some(({ env }) => named.has(runtimeEnvironmentNameKey(env.name ?? '')))) {
            return { action: 'skipped', reason: 'environment_not_found' };
        }
        for (const membership of triggering) {
            if (named && !named.has(runtimeEnvironmentNameKey(membership.env.name ?? ''))) {
                outcomes.push({ action: 'skipped', reason: 'environment_not_named', environmentId: membership.env.environmentId });
                continue;
            }
            // The PR repository controls enablement; the environment's primary supplies trigger rules.
            const outcome = await this.decideFor(
                ev,
                membership,
                head,
                settingsOf(membership.env.repositoryId),
                diffOf,
                facts,
                enabled?.(membership.env.teamId, ev.repository.id),
                sharedPrimary,
                !!named,
            );
            outcomes.push({ ...outcome, environmentId: membership.env.environmentId });
        }
        if (outcomes.length === 1) {
            const { environmentId: _id, ...only } = outcomes[0];
            return only as EnvironmentOutcome;
        }
        return { action: 'per_environment', outcomes };
    }

    /** Whether this environment runs on the PR's head, and its Run when it does. */
    private async decideFor(
        ev: RuntimePullRequestObserved,
        { env, member }: EnvironmentMembership,
        head: PullRequestHead | null,
        envSettings: RuntimeRepositorySettingsRecord | undefined,
        diffOf: (orgTeam: OrgTeam, head: PullRequestHead) => Promise<PullRequestDiff>,
        facts: DecisionFacts,
        preference?: RuntimeReviewPreference,
        sharedPrimary = false,
        named = false,
    ): Promise<EnvironmentOutcome> {
        const policyMode =
            typeof preference === 'object' && preference !== null
                ? preference.mode
                : undefined;
        const riskActive =
            typeof preference === 'object' && preference !== null
                ? preference.riskAssessmentActive === true
                : false;
        const trigger = triggerSettings(envSettings);
        trigger.mode = effectiveRuntimeMode(trigger.mode, preference);
        if (trigger.mode === 'off') {
            return {
                action: 'skipped',
                reason:
                    preference === false ||
                    policyMode === 'off' ||
                    member.role === 'primary'
                        ? 'off'
                        : 'environment_off',
            };
        }
        const key = { organizationId: ev.organizationId, repositoryId: ev.repository.id, prNumber: ev.prNumber };
        const orgTeam: OrgTeam = { organizationId: ev.organizationId, teamId: env.teamId };
        const repo: Repo = { repositoryId: ev.repository.id, repositoryName: member.repositoryName };
        const ofThis = <T extends { environmentId: string }>(runs: T[]) => runs.filter((r) => r.environmentId === env.environmentId);
        let diff: PullRequestDiff | undefined;
        // Which PRs this environment is for (environment-scope.ts): the repository's mode says when, the scope says which.
        // An environment a comment named runs whatever its scope says. Read before the setup and the pool: a PR outside
        // the scope neither warms this environment's machines nor hears that it is not ready.
        let allowed: boolean | undefined;
        const commenterAllowed = async (): Promise<boolean> => {
            allowed ??= (await this.askPermission(envSettings, ev, orgTeam, repo)) === true;
            facts.commenterAllowed ??= allowed;
            return allowed;
        };
        if (head && env.scope && !named) {
            // Whoever may not ask hears nothing, as below: never a word about this environment's scope.
            if (ev.event === 'comment' && !(await commenterAllowed())) return { action: 'skipped', reason: 'commenter_not_allowed' };
            diff ??= await diffOf(orgTeam, head);
            if (!decideScope(env.scope, diff).inScope) return { action: 'skipped', reason: 'not_in_scope' };
        }
        // A store that cannot be read is not an environment that is not ready: the event fails and is
        // retried (the broker's backoff, or the reconciler's ledger), and the head is never settled on it.
        const setup = await this.setups.get(ev.organizationId, env.environmentId).catch((error: unknown) => {
            throw new TriggerReadFailure(
                'Runtime trigger: the environment setup could not be read; the event is retried',
                { organizationId: ev.organizationId, environmentId: env.environmentId, repositoryId: ev.repository.id, prNumber: ev.prNumber },
                error,
            );
        });
        if (setup?.state !== 'active') return { action: 'skipped', reason: 'environment_not_ready', setup: setupStateOf(setup) };
        // An open PR's event restarts the pool's warm-up (domain/pool.ts onPullRequest). A pool
        // failure never stops the Run: the scheduler catches up within its tick. A fork's
        // event never warms machines: forks run on the fork budget, without the pool (ADR-030).
        if (head?.fork !== true) {
            await this.pool?.onPullRequest(env).catch((error: unknown) =>
                this.logger.error({ message: 'Runtime trigger: pool warm-up failed', context: RuntimePullRequestTriggerUseCase.name, error: error instanceof Error ? error : undefined }),
            );
        }
        if (!head) return { action: 'skipped', reason: 'pr_not_found' };
        // A fork's code runs per the environment's policy (ADR-030): skipped, held for a
        // maintainer's approval of this head (the worker's gate; the approval mints fresh
        // tokens), or started at once. `head.fork` compares the Git API's repo ids (ADR-057).
        const fork = decideForkRun(env.forkPullRequests, head);
        if (fork.start === false) return { action: 'skipped', reason: fork.reason };

        if (ev.event === 'comment') {
            if (!(await commenterAllowed())) return { action: 'skipped', reason: 'commenter_not_allowed' };
            // One count with the Runs asked from Kodus (Run again, Run on this PR); `@kody proof --all` (the suite) is never refused by it.
            if (ev.flows !== true && (await askedRunsReached(this.runs, key, env.environmentId, this.config?.askedRunsPerPrDay))) {
                return { action: 'skipped', reason: 'comment_runs_per_day_reached', detail: askedRunsReachedDetail(this.config?.askedRunsPerPrDay) };
            }
        } else if (ev.event === 'risk_found') {
            if (policyMode !== 'risk') {
                return { action: 'skipped', reason: 'not_risk_policy' };
            }
            if (head.draft === true) return { action: 'skipped', reason: 'draft' };
            const before = ofThis(await this.runs.list({ ...key, limit: 50 }));
            if (before.some((r) => r.headSha === head.headSha)) {
                return { action: 'skipped', reason: 'already_ran_on_head' };
            }
            diff ??= await diffOf(orgTeam, head);
        } else {
            if (policyMode === 'risk') {
                return {
                    action: 'skipped',
                    reason: riskActive
                        ? 'awaiting_risk_assessment'
                        : 'on_request_only',
                };
            }
            if (head.draft === true) return { action: 'skipped', reason: 'draft' };
            const before = ofThis(await this.runs.list({ ...key, limit: 50 }));
            if (before.some((r) => r.headSha === head.headSha)) return { action: 'skipped', reason: 'already_ran_on_head' };
            diff ??= await diffOf(orgTeam, head);
            if (policyMode !== 'automatic') {
                const decision = decideRun(trigger, {
                    changedPaths: diff.files.map((d) => d.path),
                    changedPathsTruncated: diff.truncated,
                    labels: head.labels ?? [],
                    authorIsAgent: isAgentAuthor(head),
                    // The Runtime already ran on another head of this PR.
                    isNewPush: before.some((r) => r.headSha !== head.headSha),
                });
                if (decision.run === false) return { action: 'skipped', reason: decision.reason };
            }
        }

        if (ofThis(await this.runs.findLive(key)).some((r) => r.headSha === head.headSha)) return { action: 'skipped', reason: 'already_running' };

        const triggerKind = ev.event === 'comment' ? 'comment' : 'pull_request';
        // The environment the repository is the only primary of keeps the id it always had; any other adds its own id.
        const scope = member.role === 'primary' && !sharedPrimary ? [] : [env.environmentId];
        const runId =
            triggerKind === 'pull_request'
                ? deterministicUuid('pull_request', ev.organizationId, ev.repository.id, ev.prNumber, head.headSha, ...scope)
                : deterministicUuid('comment', ev.organizationId, ev.repository.id, ev.prNumber, head.headSha, ev.commentId ?? `${ev.observedAt}:${ev.commenter?.id ?? ev.commenter?.login ?? ''}`, ...scope);
        let request;
        try {
            request = await this.requests.build({
                env,
                ...(member.role === 'member' ? { repository: { repositoryId: member.repositoryId, repositoryName: member.repositoryName, fullName: member.fullName } } : {}),
                prNumber: ev.prNumber,
                head,
                trigger: triggerKind,
                diff,
                runId,
                ...(fork.fork ? { forkApprovalRequired: fork.approvalRequired } : {}),
                ...(ev.traceparent ? { traceparent: ev.traceparent } : {}),
            });
        } catch (e) {
            // Not a pinning problem: the environment's own image is not there yet (it can be, on the next comment).
            if (e instanceof EnvironmentNotPreparedException) return { action: 'skipped', reason: 'environment_not_prepared', detail: e.message };
            // The PR's base commit has none of the recipe's compose files: its base cannot boot until the branch is updated.
            if (e instanceof BasePredatesRecipeException) return { action: 'skipped', reason: 'base_predates_recipe', detail: e.message };
            // A compose file of the recipe moved on the base since the branch: the two sides would boot different environments.
            if (e instanceof BaseEnvironmentChangedException) return { action: 'skipped', reason: 'base_environment_changed', detail: e.message, changedFile: e.path };
            // A repository of the environment Kodus cannot pin never becomes valid on a retry of this event.
            if (e instanceof ConflictException) return { action: 'skipped', reason: 'workspace_unresolved', detail: e.message };
            // Nor does a Git connection that cannot give the Runtime its download token (a PAT, no App installation).
            const problem = repositoryAccessProblemOf(e);
            if (problem) return { action: 'skipped', reason: problem };
            throw e;
        }
        try {
            await this.enqueuer.enqueue(request);
        } catch (e) {
            // No Git connection serves the repository: a retry meets the same connections, so the PR hears why instead of
            // the event dying after five silent retries (QA, 2026-12-10).
            if (e instanceof NoGitConnectionForRunException) return { action: 'skipped', reason: 'git_connection_unresolved' };
            throw e;
        }
        return { action: 'enqueued', runId: request.runId, trigger: triggerKind };
    }

    /**
     * `@kody runtime`: who may ask (screen 2). Writers and maintainers are
     * checked on the Git API; "anyone in the org" is checked as membership of
     * the integration's org. undefined when the platform could not say (an
     * unknown answer, or a failed call), which denies.
     */
    private async askPermission(settings: RuntimeRepositorySettingsRecord | undefined, ev: RuntimePullRequestObserved, orgTeam: OrgTeam, repo: Repo): Promise<boolean | undefined> {
        const who = settings?.whoCanAsk ?? 'writers';
        if (!ev.commenter?.id && !ev.commenter?.login) return false;
        const identity = { id: ev.commenter.id, login: ev.commenter.login };
        // Denied either way; logged by class only, never the platform's message.
        const failed = (check: string) => (error: unknown) => {
            this.logger.warn({
                message: 'Runtime trigger: the Git API did not answer who may ask; the comment is denied',
                context: RuntimePullRequestTriggerUseCase.name,
                metadata: { organizationId: ev.organizationId, repositoryId: repo.repositoryId, prNumber: ev.prNumber, check, errorName: error instanceof Error ? error.name : 'error' },
            });
            return undefined;
        };
        // Who asked is the webhook's word, and a webhook may not be signed: the comment is read back first.
        if (!ev.commentId) return false;
        const asked = await this.git
            .isCommandByIdentity({ ...orgTeam, ...repo, prNumber: ev.prNumber, commentId: ev.commentId, identity })
            .catch(failed('comment'));
        if (asked !== true) return asked;
        if (who === 'anyone_in_org') {
            return this.git.isOrganizationMember({ ...orgTeam, identity }).catch(failed('organization_member'));
        }
        return this.git.userCanWrite({ ...orgTeam, ...repo, identity }).catch(failed('can_write'));
    }

    /** What the integration's own credential can do on the repository; unknown when the port cannot say or fails. */
    private async readAccessOf(orgTeam: OrgTeam, repo: Repo): Promise<'ok' | 'denied' | 'unknown'> {
        if (!this.git.repositoryReadAccess) return 'unknown';
        return this.git.repositoryReadAccess({ ...orgTeam, ...repo }).catch(() => 'unknown' as const);
    }
}

type SkippedOutcome = Extract<TriggerOutcome, { action: 'skipped' }>;

const ACCESS_PROBLEMS: ReadonlySet<string> = new Set<RepositoryAccessProblem | 'git_connection_unresolved'>(['repository_unreachable', 'pat_connection', 'git_connection_unresolved']);

/** Whether a skip reason is the Git connection itself, which no retry fixes. */
const isAccessProblem = (reason: string) => ACCESS_PROBLEMS.has(reason);

/** Whether the outcome started a Run, or any environment's did. */
function startedRun(outcome: TriggerOutcome): boolean {
    if (outcome.action === 'enqueued') return true;
    return outcome.action === 'per_environment' && outcome.outcomes.some((o) => o.action === 'enqueued');
}

/** Whether the outcome, or any environment's, is skipped for that reason. */
function hasSkipReason(outcome: TriggerOutcome, reason: string): boolean {
    if (outcome.action === 'skipped') return outcome.reason === reason;
    return outcome.action === 'per_environment' && outcome.outcomes.some((o) => o.action === 'skipped' && o.reason === reason);
}

/**
 * The skip a comment is answered with: the only environment's, or, when no environment started a Run, the first answered
 * one of an environment the PR needs (its setup, its daily count), and "outside the scope" only when no environment needs it.
 */
function answeredSkipOf(outcome: TriggerOutcome): SkippedOutcome | undefined {
    if (outcome.action === 'skipped') return isAnsweredSkip(outcome.reason) ? outcome : undefined;
    if (outcome.action !== 'per_environment' || outcome.outcomes.some((o) => o.action !== 'skipped')) return undefined;
    const answered = outcome.outcomes.filter((o): o is SkippedOutcome & { environmentId: string } => o.action === 'skipped' && isAnsweredSkip(o.reason));
    return answered.find((o) => o.reason !== 'not_in_scope') ?? answered[0];
}

/** A store the decision could not read: thrown so the event is retried, never decided on a guess. */
export class TriggerReadFailure extends Error {
    override readonly name = 'TriggerReadFailure';

    constructor(
        message: string,
        readonly metadata: Record<string, string | number>,
        cause: unknown,
    ) {
        super(message);
        this.cause = cause;
    }
}

/** Where a setup that is not active stands, as the answer to a skipped comment words it. */
function setupStateOf(setup: { state: string } | null): SkippedSetupState {
    if (setup === null) return 'not_set_up';
    return setup.state === 'blocked' ? 'blocked' : setup.state === 'setting_up' ? 'setting_up' : 'unknown';
}

/** Settings rows written before the mode existed: in the pilot means on request. */
function triggerSettings(r: RuntimeRepositorySettingsRecord | undefined): RepositoryTriggerSettings {
    return {
        mode: r?.mode ?? (r?.pilot ? 'on_request' : 'off'),
        rules: r?.rules ?? [],
        runOnAgentPullRequests: r?.runOnAgentPullRequests ?? false,
        runOnNewPushes: r?.runOnNewPushes ?? false,
    };
}
