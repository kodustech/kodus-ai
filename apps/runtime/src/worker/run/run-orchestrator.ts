
import type { EntryPoint } from '@libs/runtime/entry-points';
import { analyzeDiff, type DiffAnalysis } from '@libs/runtime/entry-points/diff-analysis';
import { keepsItsPathAndContent } from '@libs/runtime/entry-points/no-effect';
import { DEFAULT_EXERCISED_LINES_THRESHOLD_PERCENT } from '@libs/runtime/contracts/limits';
import { parseRecipe } from '@libs/runtime/protocol/recipe';
import { EXERCISED_LINES_LIMITS, type ExercisedResult, ExercisedRequestSchema, ExercisedResultSchema } from '@libs/runtime/protocol/messages';
import { exercisedSummaryOf } from '@libs/runtime/run/exercised-lines';
import { isKeptCheckNotRun } from '@libs/runtime/contracts/kept-check';
import { declinedCauseOf, type ReportExercised } from '@libs/runtime/run/run-report';
import type { RunCapacityTimeline, RuntimeRunProjection } from '@libs/runtime/run/run-projection';
import { AcquireRequest, Blocked, buildCacheLogFields, cacheNotReaching, Claim, isBlocked, isCapacityWait, readyDeadlineOf, readyTimeoutMinutes } from '@libs/runtime/environment';
import {
    GateStep,
    LATEST_IMAGE,
    markUnbackedClaims,
} from '@libs/runtime/gate';
import type { BrowserIntent } from '@libs/runtime/contracts/browser-intent';
import type { DeclinedCause, IntentProbe } from '@libs/runtime/contracts/run-plan';
import type { Probe } from '@libs/runtime/probe/probe.schema';
import { exercisedShortfall } from '@libs/runtime/run/exercised-lines';
import { authorTextOf, hasStatedIntent, type IntentAuthorInput, pageTemplatesOf, requestTemplatesOf, servedRoutesOf } from '@libs/runtime/planner/intent-author';
import {
    canTransition,
    decideRunVerdict,
    onlyIntendedLeft,
    onlyUnreachableLeft,
    NOTHING_TO_TEST,
    type BootFacts,
    blockerAliasOf,
    type CheckOptions,
    kindOf,
    proveBoot,
    sealProbe,
    type SideOutcomeKind,
    checkConclusionFor,
    claimShaOf,
    type CommentPhase,
    withMemberTokens,
    isForkApprovalRequired,
    isNewEndpointError,
    isTerminal,
    type Observed,
    ProbeVerdict,
    publishKey,
    reproductionFor,
    RunState,
    RuntimeRunRequested,
    type SuiteStageResult,
    VerdictOutcome,
    VerdictState,
} from '@libs/runtime/run';
import { bootFailureOf, deniedHostsBootFailureOf, type RunBootFailure } from '@libs/runtime/run/boot-failure';
import { testedEntryPointCount } from '@libs/runtime/run/tested-entry-points';
import { prOnlyDeniedHosts } from '@libs/runtime/blockers/catalog';
import { clipChars, redactPatterns } from '@libs/runtime/redaction';
import { ATTR, withRunSpan } from '@libs/runtime/telemetry';
import { safeFailure } from '@libs/runtime/telemetry/failure';

import { BUDGET_CAUSES, type BudgetCause, type ErrorCause, type TimeoutCause } from '@libs/runtime/contracts/enums';
import { RunPlanRequestRefusedError } from '../agent/http-run-plan';
import { LlmBudgetExceededError, LlmProviderQuotaError, LlmUnavailableError } from '../agent/llm-gateway';
import type { AgentInput, AgentPlan } from '../agent/runtime-agent';
import { loginOfRecipe, rolesOfRecipe, type RunRoles, runRolesOf } from './probe-roles';
import { Canary, canaryLeakSite, containsCanary, isCanaryLeak, LeakSite, redactCanaries, redactDeep } from '../canary/canary';
import { acquireWaitingForRoom, capacityWaitReason } from '../env/capacity-wait';
import { classifyIntents, type IntentDecision, intentSourcesOf } from '../intent/intent-classifier';
import { runPlannedTests, TestRun } from '../intent/test-runs';
import { buildComment } from './comment';
import { diagnosisOf } from './run-diagnosis';
import { changesOnlyTheRecipe, memberNotBootedOf, recipeChangedInPr } from './recipe-change';
import { planReuseKey } from './plan-reuse';
import { TEST_PLANNER_VERSION } from '@libs/runtime/planner/test-planner.agent';
import type { ForkApprovals, RunDeps } from './ports';
import { RunLeaseHolds } from './lease-keeper';
import { checkClaimLease, type ClaimLeaseFailed, throwClaimLeaseFailure } from '../env/claim-liveness';
import { isCancellation } from '../workflow-cancellation';
import { type SecurityViolation, SecurityViolationError } from './security-violation';
import { bootProofOf } from './probe-proof';
import { playFirstBaseRound, RunDeadlineError, type RoundOut } from './replay';
import { RUN_CLASSIFY_GRACE_MS, RUN_REPORT_RESERVE_MS, untilDeadline } from './run-deadline';
import { givenWithRunIdentity, type RunIdentityMismatch, runIdentityMismatchOf, runIdentityOf, withRunIdentity } from './run-identity';
import { stableStepId } from './step-id';
import { claimIdFor } from '../../shared/claim-id';
import { externalVerificationPlan } from './external-verification';
import { keptOutcomesOf, type PlayedKeptCheck } from './kept-checks';
import { planReportOf } from './plan-report';
import { bootBlockerOf, coldBuildTimeout, infraBootBlocker, uncoveredByBoot, uncoveredNotCompared, noProbeCauseOf, ownEntryPoints, probeNotSentOf, uncoveredByMemberNotBooted, attributeToNotBootedServices, uncoveredOf, unreachableTargetOf, buildReport, observedOf, replayOf } from './report';
import { buildCacheOf, buildStepsOf, phasesOf } from './build-steps';
import { phase, runEvidence } from './run-helpers';
import { exitedNoteOf, unreachableReason, type UnreachableSide } from './unreachable';
import { attachLoginSessions, noteDroppedLogins, precheckLogins } from './login-sessions';
import { learnLogin } from '../agent/login-learner';
import { workerLoginLoop } from '../agent/login-model-loop';
import { CanaryLeakError } from '../canary/canary';
import { replayIntentProbes, replayKeptChecks, replayProbes } from './replay-probes';
import { observed, settled, settledCleanup } from '../../shared/observability/degrade';
import { type PhaseEstimates, phaseEstimates } from './run-estimates';
import { addTokens, declinedCountsOf, finishedLine, newTally, phaseLine, tallyProbeCounts, type RunTally } from './run-log';
import { type EarlyPlan, type FirstBaseRounds, type FirstSide, planWhileThePrBoots, prBuildBegun } from './early-plan';
import { DEFAULT_SHARD_TIMEOUT_MS } from '../suite/suite-config';
import { RERUN_TIMEOUT_MS } from '../suite/suite-engine';
import { RUNTIME_LIMITS } from '@libs/runtime/health/stuck';
import { openCheckRequest, postsOpenStates } from './open-publications';

// The body of the Run workflow. Every transition and every
// side effect is one step, so DBOS resumes a Run from its last checkpoint.

/** The taxonomy attributes every span of a Run carries (ids on spans, never on metrics). */
export const runSpanAttributes = (req: RuntimeRunRequested) => ({
    [ATTR.runId]: req.runId,
    [ATTR.runAttempt]: req.attempt,
    [ATTR.runTrigger]: req.trigger,
    [ATTR.organizationId]: req.organizationId,
    [ATTR.teamId]: req.teamId,
    [ATTR.repositoryId]: req.repository.id,
    [ATTR.prNumber]: req.pullRequest.number,
    [ATTR.environmentId]: req.environment.environmentId,
});

/** The default of RunDeps.queueTimeoutMs (RUNTIME_QUEUE_TIMEOUT_MS): a Run longer in the queue ends timed_out. */
export const QUEUE_TIMEOUT_MS = 30 * 60_000;
/** How long a Run may wait in the queue on this worker. */
export const queueTimeoutOf = (deps: Pick<RunDeps, 'queueTimeoutMs'>) => deps.queueTimeoutMs ?? QUEUE_TIMEOUT_MS;

/** The 'start' step's checkpoint: when the Run left the queue, how long it waited, and the queue budget it started with. */
export interface RunStart {
    at: string;
    waited: number;
    /** Absent on a checkpoint written before it was kept: the worker's value then. */
    queueTimeoutMs?: number;
}

/** The queue budget a Run decides by: its checkpoint's, never the config of a later process. */
export const runQueueTimeoutOf = (started: RunStart, deps: Pick<RunDeps, 'queueTimeoutMs'>) => started.queueTimeoutMs ?? queueTimeoutOf(deps);
export const RUN_TIMEOUT_MS = 45 * 60_000;
/** What the Run keeps for itself when the e2e suite runs beside it: the time to publish after the suite's deadline. */
export const SUITE_STAGE_MARGIN_MS = 5 * 60_000;
/**
 * What a Run's suite stage may take, counted from the Run's start (docs/runtime/e2e-suites.md 12.1): the PR image's own build and push
 * (the Run's 45 min boot budget, RUN_TIMEOUT_MS: a builder boots 9-29 min and pushes 6-11 on dev), then the shards at their cap and the
 * re-run phase. A flat 40 min cut a suite whose first shard was ready at +35 min.
 */
export const SUITE_STAGE_BUDGET_MS = RUN_TIMEOUT_MS + DEFAULT_SHARD_TIMEOUT_MS + RERUN_TIMEOUT_MS;
/** The hard upper bound of the stage, whatever the sum above (the host's maxRunMinutes is 120). The hub clamps its PR image wait to it too. */
export const SUITE_STAGE_HARD_MS = RUNTIME_LIMITS.suiteStageHardMs;
/** When a Run's suite stage must end: its start plus the budget (never past the hard bound), less the Run's own tail. */
export const suiteDeadlineOf = (runStartedAt: string): string => new Date(Date.parse(runStartedAt) + Math.min(SUITE_STAGE_BUDGET_MS, SUITE_STAGE_HARD_MS) - SUITE_STAGE_MARGIN_MS).toISOString();

export interface RunResult {
    state: RunState;
    verdictState?: VerdictState;
    conclusion?: string;
    title?: string;
}

/** The budget a refusal names, when it is one of the closed causes; anything else leaves the Run's generic error. */
const budgetCauseOf = (e: unknown): BudgetCause | undefined => {
    const scope = (e as { scope?: unknown }).scope;
    return (BUDGET_CAUSES as readonly unknown[]).includes(scope) ? (scope as BudgetCause) : undefined;
};

class RunAbort extends Error {
    constructor(
        readonly state: RunState,
        readonly reason: string,
        /** Written with the Run's end state, in the same step (a boot blocker the Run page shows). */
        readonly patch?: Partial<RuntimeRunProjection>,
    ) {
        super(reason);
    }
}

const unresolvedImage = (c: Claim): boolean => !c.manifest.imageId?.trim() || c.manifest.imageId === LATEST_IMAGE;

/**
 * The side ran an image build of its own: it names no prepared image (the cell built it from the recipe), or its boot's
 * build steps say some ran with no cache. A side that booted from the environment's template did neither.
 */
const builtItsImages = (c: Claim): boolean => unresolvedImage(c) || (c.timing?.buildSteps ? c.timing.buildSteps.done > c.timing.buildSteps.cached : false);

/**
 * Both sides came up, and neither names a prepared image, on two cells: no
 * bake pins them to one environment, so the Run does not test; it says what
 * is missing and what to do, the setup again, instead of "could not finish,
 * run again" (demo-shop #2 on the dev cell). On one cell both sides were built
 * cold by it from the recipe at their commits (coldPair). One side without an
 * image while the other has one is a fault, not this.
 */
export const ENVIRONMENT_NOT_PREPARED = {
    kind: 'platform',
    signature: 'environment_not_prepared',
    message: 'the cell that took this Run has no prepared image of the environment; the environment has to be set up again',
} as const;

/**
 * Both sides built cold by the one cell that took them: a Run host the fleet
 * made from the cell base while the environment's template is not ready
 * (docs/runtime/host-providers.md §8.2, the first Run of an environment, a
 * rebuild, a new cell base), or a cell with no bake yet. The cell built both
 * from the recipe at their commits, so they are one environment, pinned as
 * `latest` (every step result of a cold claim names it). Only when the Run
 * asked for the latest: a requested image that neither side has is not this.
 */
function coldPair(requested: string, base: Claim, pr: Claim): boolean {
    return requested === LATEST_IMAGE && unresolvedImage(base) && unresolvedImage(pr) && !!base.cellId && base.cellId === pr.cellId;
}

/** Resolve aliases from durable acquire outputs, never from a process-local claim cache. */
function acquiredImagePin(requested: string, base: Claim, pr: Claim): string {
    if (coldPair(requested, base, pr)) return LATEST_IMAGE;
    const imageId = base.manifest.imageId;
    if (!imageId?.trim() || imageId === LATEST_IMAGE || !pr.manifest.imageId?.trim() || pr.manifest.imageId === LATEST_IMAGE) {
        throw new RunAbort('errored', 'the acquired claims did not resolve a concrete environment image');
    }
    if (imageId !== pr.manifest.imageId) {
        throw new RunAbort('errored', 'the base and PR claims acquired different environment images');
    }
    if (requested !== LATEST_IMAGE && requested !== imageId) {
        throw new RunAbort('errored', 'the acquired environment image differs from the requested image');
    }
    return imageId;
}

/** What a state transition and a publication touch. */
type RecordDeps = Pick<RunDeps, 'step' | 'projection' | 'events' | 'metrics' | 'now'>;
type PublishDeps = Pick<RunDeps, 'step' | 'projection' | 'events' | 'publisher' | 'now' | 'log'>;

export async function transition(
    deps: RecordDeps,
    req: Pick<RuntimeRunRequested, 'runId' | 'organizationId'> & { attempt?: number; trigger?: string },
    to: RunState,
    patch: Record<string, unknown> = {},
): Promise<boolean> {
    return deps.step(`state:${to}`, async () => {
        const current = await deps.projection.get(req.runId);
        const from = current?.state ?? 'queued';
        if (from !== to && !canTransition(from, to)) return false;
        const at = deps.now().toISOString();
        // A stop that ended the Run since the read above wins: nothing of this move is written, said or counted (v-core N6).
        const moved = await deps.projection.moveState(req.runId, { state: to, ...patch, ...(isTerminal(to) ? { finishedAt: at } : {}) });
        if (!moved) return false;
        await deps.events.append(req.organizationId, req.runId, { type: 'state', at, data: { state: to, ...patch } }, `${req.attempt ?? 1}:state:${to}`);
        deps.metrics.recordRunState(to, { orgId: req.organizationId, trigger: req.trigger });
        return true;
    });
}

const withObserved = <S extends 'base' | 'pr'>(side: S, o: Observed | undefined) => (o ? ({ [side]: o } as Partial<Record<S, Observed>>) : {});

/** `renewed`: a second claim for a side whose first claim could not live to the Run's end (renewShortLived). */
/** One side's acquire key: what the hub knows its claim (and its claim.progress) by. */
const acquireKey = (req: RuntimeRunRequested, side: 'base' | 'pr', renewed = false) => `${req.runId}:${side}:${req.attempt}${renewed ? ':renewed' : ''}`;

export function acquireRequest(req: RuntimeRunRequested, side: 'base' | 'pr', renewed = false, canaries: Canary[] = [], cold = false): AcquireRequest {
    return {
        organizationId: req.organizationId,
        environmentId: req.environment.environmentId,
        runId: req.runId,
        imageId: req.environment.imageId,
        // The primary's commit for the side: the PR's own, unless the PR is in another repository of the workspace.
        ref: { side, sha: claimShaOf(req, side) },
        consumer: 'runtime',
        idempotencyKey: `${acquireKey(req, side, renewed)}${cold ? ':cold' : ''}`,
        // A base built cold takes no bake and no pool machine: it confirms a PR's boot failure (confirmedByColdBase).
        ...(cold ? { skipBake: true } : {}),
        // What the setup measured for its boot: a Run of a heavy environment waits for it (readyTimeoutMinutes).
        ...(req.environment.setupBootMs ? { setupBootMs: req.environment.setupBootMs } : {}),
        ...(req.environment.recipe ? { recipe: req.environment.recipe } : {}),
        ...(req.environment.size ? { size: req.environment.size } : {}),
        // Planted by the cell in both sides' workloads: a sighting anywhere halts the Run.
        ...(canaries.length ? { canaries: canaries.map((c) => ({ slot: c.slot, value: c.value })) } : {}),
        // The Run's drawn hostname, seed user and domain (S-36): the same on both sides.
        identity: runIdentityOf(req),
        // The PR side of a fork runs code nobody in the org wrote, and a bot's (Dependabot, Renovate, an App) code nobody in the
        // org reviewed: neither gets the org's secrets or approved egress hosts. A bot's PR needs no maintainer approval to run.
        ...(side === 'pr' && unreviewedPullRequest(req) ? { forkPullRequest: true } : {}),
    };
}

/** A fork's PR (code nobody in the org wrote) or a bot's (code nobody in the org reviewed). */
const unreviewedPullRequest = (req: RuntimeRunRequested): boolean => req.pullRequest.fork || req.pullRequest.authorIsBot === true;

/** waitedMs: how long the side waited for room on a cell before its claim was answered. */
/**
 * roundSnapshotId: the claim's round snapshot (claim.snapshot round), taken in
 * the acquire's own step once the claim was ready (RunDeps.roundSnapshots); a
 * replay or test reset names it. Absent: resets go back to the compose volumes.
 */
type Booted = {
    claim: Claim | Blocked;
    readyAt: string;
    waitedMs?: number;
    roundSnapshotId?: string;
    /** When the side first asked for room, when the cell admitted it and how many rounds that took (the capacity timeline). */
    waitedFrom?: string;
    admittedAt?: string;
    rounds?: number;
};
type AcquireTry = Booted | { error: string };

/** Until when a side may wait for room on a cell (epoch ms), and where a wait is shown. */
interface RoomBudget {
    until: number;
    noCapacityWait?: boolean;
    onWait: (side: 'base' | 'pr', w: { blocked: Blocked; waitedMs: number }) => Promise<void>;
}

/** The claims whose acquire ran in this process, by the Run's request: a resumed workflow reads its acquire from the record. */
const startedHere = new WeakMap<RuntimeRunRequested, Set<string>>();
const noteStarted = <C extends Claim | Blocked>(req: RuntimeRunRequested, claim: C): C => {
    if (!isBlocked(claim)) startedHere.set(req, (startedHere.get(req) ?? new Set<string>()).add(claim.claimId));
    return claim;
};

/**
 * One acquire as one durable step; a thrown error (lost cell) comes back as
 * a value. A claim refused for room (no slot, no memory) is asked again
 * inside the same step until it is admitted or the budget ends:
 * nothing started, so the step only returns once the cell answered.
 */
async function tryAcquire(
    deps: RunDeps,
    req: RuntimeRunRequested,
    side: 'base' | 'pr',
    attempt: number | 'renewed',
    room?: RoomBudget,
    /** Awaited inside the step before anything is sent (the PR's first acquire waits for the base's to start: baseStarted). */
    before?: () => Promise<void>,
): Promise<AcquireTry> {
    // Derived again here, never a step's input or output: a DBOS checkpoint never holds a canary.
    const request = acquireRequest(req, side, attempt === 'renewed', deps.canaries.forRun(req));
    try {
        return await deps.step(`acquire:${side}:${attempt}`, async () => {
            await before?.();
            const env = await creditedEnv(deps, req, request);
            const waitedFrom = deps.now().toISOString();
            if (!room || room.noCapacityWait) {
                const claim = noteStarted(req, await env.acquire(request));
                return withRound(deps, req, side, attempt, { claim, readyAt: deps.now().toISOString(), waitedFrom, ...(isCapacityWait(claim) ? {} : { admittedAt: waitedFrom }), rounds: 1 });
            }
            const r = await acquireWaitingForRoom(env, request, {
                until: room.until,
                now: deps.now,
                signal: deps.cancellationSignal?.(),
                ...(deps.sleep ? { sleep: deps.sleep } : {}),
                onWait: (w) => room.onWait(side, w),
            });
            const admittedAt = isCapacityWait(r.claim) ? undefined : new Date(Date.parse(waitedFrom) + r.waitedMs).toISOString();
            return withRound(deps, req, side, attempt, { claim: noteStarted(req, r.claim), readyAt: deps.now().toISOString(), ...(r.rounds > 1 ? { waitedMs: r.waitedMs } : {}), waitedFrom, ...(admittedAt ? { admittedAt } : {}), rounds: r.rounds });
        });
    } catch (e) {
        if (isCancellation(e)) throw e;
        return { error: (e as Error)?.message ?? 'unknown error' };
    }
}

/**
 * The acquire as this execution of its step sends it. A claim whose boot round
 * the hub recorded before this execution began (the worker restarted while the
 * step waited, or the step runs again after a lost cell) waits only what is
 * left of its ready wait, counted from that round's start (readyDeadlineOf), and
 * is boot_timeout once it passed: a hub that starts a new round waits a fresh
 * ready wait (claim-deadlines.ts readyWaitMs), so without this a restart during
 * a 15-minute PR build gave the boot up to 30 minutes more. Read once, before
 * the first call: a claim this execution itself started keeps the hub's wait.
 */
async function creditedEnv(deps: RunDeps, req: RuntimeRunRequested, request: AcquireRequest): Promise<Pick<RunDeps['env'], 'acquire'>> {
    if (!deps.claims.hardExpiryOf) return deps.env;
    const claimId = claimIdFor(req.organizationId, request.idempotencyKey);
    const hard = await settled(deps.claims.hardExpiryOf(req.organizationId, claimId), 'claim_hard_expiry_read', { runId: req.runId, claimId });
    if (!hard) return deps.env;
    const readyBy = readyDeadlineOf(hard, request.consumer, request.ref.side, request.setupBootMs);
    deps.log?.info({ msg: 'run.acquire.ready_credited', runId: req.runId, side: request.ref.side, claimId, readyBy: new Date(readyBy).toISOString() });
    return { acquire: (r) => deps.env.acquire(r, { readyBy }) };
}

/**
 * The side's round snapshot, inside its acquire step: in the same step, so a
 * resumed workflow replays the same steps in the same order and reads the
 * round from the acquire's checkpoint (a workflow checkpointed before rounds
 * existed has none and resets compose volumes). Taken before the agent plans
 * or explores, so every reset goes back to the state at first ready; readyAt
 * stays the boot's own. A cell that keeps no snapshots, or refuses this one,
 * leaves the side without a round.
 */
async function withRound(deps: RunDeps, req: RuntimeRunRequested, side: 'base' | 'pr', attempt: number | 'renewed', b: Booted): Promise<Booted> {
    if (!deps.roundSnapshots || !deps.env.snapshotRound || isBlocked(b.claim)) return b;
    const r = await deps.env.snapshotRound(b.claim.claimId, stableStepId(req.runId, req.attempt, `round:${side}:${attempt}`));
    if ('code' in r) {
        // A cell that keeps no memory snapshots (gVisor) answers snapshot_unavailable for every Run: not a warning. Every reset of
        // the side is then a full compose restart; a lost link (transport_lost) is told apart from it.
        deps.log?.info({ msg: 'run.round.none', runId: req.runId, side, claimId: b.claim.claimId, code: r.code, ...(r.code === 'snapshot_unavailable' ? { cause: r.cause, ...(r.refusal ? { refusal: r.refusal } : {}) } : {}) });
        return b;
    }
    deps.log?.info({ msg: 'run.round', runId: req.runId, side, claimId: b.claim.claimId, ms: r.ms });
    return { ...b, roundSnapshotId: r.id };
}

/** How long the PR's first acquire waits for the base's claim to start on a cell before it is sent anyway. */
export const BASE_FIRST_MAX_MS = 20_000;
/** How often the base's claim.progress is read meanwhile. */
export const BASE_FIRST_POLL_MS = 1_000;

/**
 * The base's claim is admitted before the PR's (review P5). A cell's memory
 * admission counts a booting claim at its whole size (the setup's, 12 GB on
 * the dev cell), so two sides sent at once race for it: when the PR wins, the
 * base waits for the PR's whole build (demo-shop #6: 33 s), and
 * the plan, which starts from the base, cannot overlap that build. A base
 * from the bake is ready in seconds, so with the base first the PR waits
 * those seconds and the plan runs beside its build; with room for both the
 * PR goes out as soon as the base started. Done inside the PR's step: its
 * place among the steps does not change.
 *
 * Resolves when the base's claim reports any phase (the cell took it), when
 * its acquire answered, or after BASE_FIRST_MAX_MS (a base still waiting for
 * room: the PR then waits behind it in the cell's line). An environment that
 * reports no progress sends both at once, as before.
 */
async function baseStarted(deps: RunDeps, req: RuntimeRunRequested, base: Promise<unknown>): Promise<void> {
    const progress = deps.env.progress?.bind(deps.env);
    if (!progress) return;
    let baseEnded = false;
    const done = base.then(
        () => void (baseEnded = true),
        () => void (baseEnded = true),
    );
    const until = Date.now() + BASE_FIRST_MAX_MS;
    const key = acquireKey(req, 'base');
    while (!baseEnded && Date.now() < until) {
        const p = await settled(progress({ organizationId: req.organizationId, idempotencyKey: key }), 'acquire_progress', { runId: req.runId }, null);
        if (p?.phases.length) return;
        await waitOrSettled(Math.min(BASE_FIRST_POLL_MS, Math.max(0, until - Date.now())), done);
    }
}

/** Waits ms, or less when early settles; never leaves a timer behind. */
async function waitOrSettled(ms: number, early: Promise<unknown>): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([new Promise<void>((resolve) => (timer = setTimeout(resolve, ms))), early]);
    clearTimeout(timer);
}

/**
 * Boots base and PR at the same time: both first rounds start together,
 * in a fixed order, so a resumed workflow replays the same steps; inside its
 * step the PR's first acquire is sent once the base's started (baseStarted). A lost cell
 * gets one more try per side, one side after the other; a second loss is `errored`.
 * A side that waited for room past the budget ends the Run `timed_out`, as a
 * Run that waited too long in the queue: nothing of it was tested or failed.
 * Each side's claim is kept leased as soon as it is bound (onBound), while
 * the other side may still wait for room.
 */
async function bootBoth(
    deps: RunDeps,
    req: RuntimeRunRequested,
    room: RoomBudget | undefined,
    onBound: (claim: Claim) => void,
    onFirst?: (first: { base: Promise<AcquireTry>; pr: Promise<AcquireTry> }) => void,
): Promise<Record<'base' | 'pr', Booted>> {
    const bound = (r: AcquireTry): AcquireTry => {
        if ('claim' in r && !isBlocked(r.claim)) onBound(r.claim);
        return r;
    };
    const base = tryAcquire(deps, req, 'base', 1, room).then(bound);
    const pr = tryAcquire(deps, req, 'pr', 1, room, () => baseStarted(deps, req, base)).then(bound);
    // Right after the two first acquires, in the same tick: a step it starts has a fixed place.
    onFirst?.({ base, pr });
    const first = await Promise.all([base, pr]);
    const out: Partial<Record<'base' | 'pr', Booted>> = {};
    for (const [i, side] of (['base', 'pr'] as const).entries()) {
        let r = first[i];
        if ('error' in r) r = bound(await tryAcquire(deps, req, side, 2, room));
        if ('error' in r) throw new RunAbort('errored', `cell lost twice while acquiring the ${side} machine: ${r.error}`, { errorCause: 'cell_lost' });
        out[side] = r;
    }
    for (const side of ['base', 'pr'] as const) {
        const r = out[side]!;
        if (isCapacityWait(r.claim)) throw room.noCapacityWait ? new RunAbort('errored', 'reserved capacity is unavailable; Run again', { errorCause: 'no_capacity' }) : waitedPastBudget(deps, req, side, r.claim, r.waitedMs ?? 0, capacityOf(out));
    }
    return { base: out.base!, pr: out.pr! };
}

/**
 * A side that waited for room past its budget: the Run ends timed_out (nothing
 * of it was tested or failed), and the Run page shows the last refusal as its
 * boot card (no_capacity, org_capacity), with the projection's capacityWait
 * kept for the numbers. Written with the end state, no step of its own.
 */
function waitedPastBudget(deps: RunDeps, req: RuntimeRunRequested, side: 'base' | 'pr', blocked: Blocked, waitedMs: number, capacity?: RunCapacityTimeline): RunAbort {
    const first = blocked.blockers[0];
    const canaries = deps.canaries.forRun(req);
    const clean = (text: string) => redactCanaries(redactPatterns(text).text, canaries);
    const patch: Partial<RuntimeRunProjection> = {
        timeoutCause: 'capacity',
        ...(first ? { bootFailure: bootFailureOf({ side, blocker: first, at: deps.now().toISOString(), clean }) } : {}),
        ...(capacity ? { capacity } : {}),
    };
    return new RunAbort('timed_out', capacityWaitReason(side, blocked, waitedMs), Object.keys(patch).length ? patch : undefined);
}

/**
 * How each side's wait for room was spent, from the worker's own clock: when it first asked, when the cell admitted
 * it, the rounds it took and when its acquire answered. When the fleet was asked for a host and when it was ready
 * (hostRequestedAt, hostReadyAt) are the hub's and the fleet's to know: the worker is told neither, so they stay unset.
 */
export function capacityOf(sides: Partial<Record<'base' | 'pr', Booted>>): RunCapacityTimeline | undefined {
    const out: RunCapacityTimeline = {};
    for (const side of ['base', 'pr'] as const) {
        const b = sides[side];
        if (!b?.waitedFrom) continue;
        const claim = b.claim;
        const cellId = isBlocked(claim) ? claim.capacity?.cellId : claim.cellId;
        out[side] = {
            waitedFrom: b.waitedFrom,
            ...(b.admittedAt ? { admittedAt: b.admittedAt } : {}),
            waitedMs: Math.max(0, Math.round(b.waitedMs ?? 0)),
            ...(b.rounds ? { rounds: b.rounds } : {}),
            readyAt: b.readyAt,
            ...(cellId ? { cellId } : {}),
            ...(isCapacityWait(claim) && claim.blockers[0] ? { lastRefusal: claim.blockers[0].signature } : {}),
        };
    }
    return Object.keys(out).length ? out : undefined;
}

/**
 * A claim's machines are destroyed at its hardExpiresAt (60 min from its
 * acquire), whatever the renewals say. The Run's 45 min count from when both
 * sides had room (roomAt), so after a long wait for one side (over 15 min) the
 * side that booted first would be destroyed before the Run ends. That side is
 * given back and booted again on a fresh claim (a baked image or a pool
 * machine: seconds), whose ceiling covers the Run; its first boot still
 * stands for the boot times the Run reports. Only when both sides booted.
 */
async function renewShortLived(
    deps: RunDeps,
    req: RuntimeRunRequested,
    booted: Record<'base' | 'pr', Booted>,
    roomAt: string,
    room: RoomBudget,
    leases: RunLeaseHolds,
    beforeRelease?: (side: 'base' | 'pr') => Promise<void>,
): Promise<Record<'base' | 'pr', Booted>> {
    if (isBlocked(booted.base.claim) || isBlocked(booted.pr.claim)) return booted;
    const runEnd = Date.parse(roomAt) + RUN_TIMEOUT_MS;
    const out = { ...booted };
    for (const side of ['base', 'pr'] as const) {
        const first = out[side].claim as Claim;
        if (Date.parse(first.hardExpiresAt) >= runEnd) continue;
        if (room.noCapacityWait) throw new RunAbort('errored', 'reserved claims cannot cover this Run; Run again', { errorCause: 'no_capacity' });
        await beforeRelease?.(side);
        leases.drop(first.claimId);
        await deps.step(`release:${side}:short-lived`, async () => {
            await deps.env.release(first.claimId).catch((e) => deps.onReleaseFailed?.(first.claimId, e as Error));
            deps.log?.info({ msg: 'run.claim.renewed', runId: req.runId, side, claimId: first.claimId, hardExpiresAt: first.hardExpiresAt, runEndsAt: new Date(runEnd).toISOString() });
        });
        const r = await tryAcquire(deps, req, side, 'renewed', room);
        if ('error' in r) throw new RunAbort('errored', `cell lost while booting the ${side} machine again: ${r.error}`, { errorCause: 'cell_lost' });
        if (isCapacityWait(r.claim)) throw waitedPastBudget(deps, req, side, r.claim, r.waitedMs ?? 0);
        if (isBlocked(r.claim)) throw new RunAbort('errored', `the ${side} machine could not boot again: ${r.claim.blockers.map((b) => `${b.kind}:${b.signature}`).join(', ')}`, { errorCause: 'boot_failed' });
        leases.add(r.claim.claimId);
        if (r.waitedMs) await deps.step(`booting:room:${side}:renewed`, async () => deps.projection.upsert(req.runId, { phase: 'booting', capacityWait: null }));
        const { roundSnapshotId: _old, ...kept } = out[side];
        out[side] = { ...kept, claim: { ...r.claim, ...(first.timing ? { timing: first.timing } : {}) }, ...(r.roundSnapshotId ? { roundSnapshotId: r.roundSnapshotId } : {}) };
    }
    return out;
}

/**
 * Where a Run's wait for room shows: the projection's phase is
 * `capacity` with what the cell said (memory needed and free, claims ahead),
 * and one `phase` event per side when it starts waiting.
 */
function roomBudget(deps: RunDeps, req: RuntimeRunRequested, started: RunStart, noCapacityWait = false): RoomBudget {
    const announced = new Set<string>();
    return {
        noCapacityWait,
        // What is left of the Run's queue budget: a Run never waits for room longer than it may wait in the queue,
        // nor longer than RUNTIME_CAPACITY_WAIT_MAX_MS.
        until: Date.parse(started.at) + Math.min(deps.capacityWaitMaxMs ?? QUEUE_TIMEOUT_MS, Math.max(0, runQueueTimeoutOf(started, deps) - started.waited)),
        onWait: async (side, w) => {
            const at = deps.now().toISOString();
            const b = w.blocked.blockers[0];
            const capacityWait = {
                side,
                since: new Date(Date.parse(at) - w.waitedMs).toISOString(),
                // The last refusal: the sweeper counts the Run's 45 min from no earlier than this.
                at,
                signature: b?.signature ?? 'no_capacity',
                message: (b?.message ?? '').slice(0, 300),
                ...(w.blocked.capacity ?? {}),
            };
            await deps.projection.upsert(req.runId, { phase: 'capacity', capacityWait });
            if (announced.has(side)) return;
            announced.add(side);
            await deps.events.append(req.organizationId, req.runId, { type: 'phase', at, data: { phase: 'capacity', ...capacityWait } }, `${req.attempt}:phase:capacity:${side}`);
        },
    };
}

/**
 * What every end of a Run goes through (a verdict, a timeout, an error, a stop): its claims released through the hub (a
 * failed release is reported and left to the reaper) and its demand for hosts ended, so the fleet retires them at once.
 * Each is tried on its own: a release that throws never keeps the demand alive.
 */
/** The workload rows a Run keeps: a bounded handful, each one line (the hub already redacted them). */
const WORKLOAD_STATES_MAX = 8;
const WORKLOAD_SIGNATURE_MAX = 120;
const WORKLOAD_MESSAGE_MAX = 240;

/**
 * What the cell told the hub about the Run's claims' workloads, put on the Run (`workloadStates`) before the claims go: a service
 * OOM-killed or exited shows as red checks and nothing else, so the Run page names it. Best effort: a failed read or write degrades.
 */
async function recordWorkloadStates(deps: RunDeps, organizationId: string, runId: string): Promise<void> {
    if (deps.claims.workloadStatesOfRun === undefined) return;
    const rows = await settled(deps.claims.workloadStatesOfRun(organizationId, runId, WORKLOAD_STATES_MAX), 'run_workload_states', { runId });
    if (!rows?.length) return;
    const oneLine = (text: string, max: number) => redactPatterns(text).text.replace(/\s+/g, ' ').trim().slice(0, max);
    const workloadStates = rows
        .filter((r) => r.side === 'base' || r.side === 'pr')
        .slice(0, WORKLOAD_STATES_MAX)
        .map((r) => ({ side: r.side as 'base' | 'pr', signature: oneLine(r.signature, WORKLOAD_SIGNATURE_MAX), message: oneLine(r.message, WORKLOAD_MESSAGE_MAX) }));
    if (workloadStates.length === 0) return;
    await settled(deps.projection.upsert(runId, { workloadStates }), 'run_workload_states', { runId });
}

export async function releaseClaims(deps: RunDeps, organizationId: string, runId: string): Promise<void> {
    await deps.step('claims:release', async () => {
        await recordWorkloadStates(deps, organizationId, runId);
        try {
            for (const c of await deps.claims.forRun(organizationId, runId)) {
                await deps.env.release(c.claimId).catch((e) => deps.onReleaseFailed?.(c.claimId, e as Error));
            }
        } finally {
            await deps.claims.endDemand?.(organizationId, runId).catch((e) => deps.log?.warn({ msg: 'run.demand_end_failed', runId, error: (e as Error).name }));
        }
    });
}

/** What the Run learned on the way, for the structured report (product screen 7). */
export interface PublishContext {
    steps: GateStep[];
    bootMs?: number;
    blockedOutbound?: Array<{ host: string; port?: number }>;
    dependencyChangeUntested?: boolean;
    stoppedEarly?: boolean;
    /** The cell reported one side's code exfiltrating: the Run halts as a failing check. */
    securityViolation?: SecurityViolation;
}

/**
 * What the check of this Run reads besides its verdict: a security violation, the org's choice for a partly tested Run,
 * and how many of the PR's entry points the projection's probes compared (the count the lists and the Run page read).
 */
const checkOptionsOf = (
    req: Partial<Pick<RuntimeRunRequested, 'partlyTestedCheck'>>,
    ctx: Pick<PublishContext, 'securityViolation'>,
    projection: Pick<RuntimeRunProjection, 'findings' | 'probes'> | null | undefined,
): CheckOptions => ({
    securityViolation: !!ctx.securityViolation,
    ...(req.partlyTestedCheck ? { partlyTestedCheck: req.partlyTestedCheck } : {}),
    testedEntryPoints: testedEntryPointCount([...(projection?.findings ?? []), ...(projection?.probes ?? [])]),
});

export async function publish(
    deps: PublishDeps,
    req: Pick<RuntimeRunRequested, 'runId' | 'attempt' | 'organizationId' | 'correlationId'> &
        Partial<Pick<RuntimeRunRequested, 'requestedAt' | 'trigger' | 'partlyTestedCheck'>> & { headSha: string },
    state: RunState,
    verdict?: VerdictOutcome | { verdictState: 'could_not_boot' },
    reason?: string,
    /** The Run's canaries: nothing published may carry one. */
    canaries: Canary[] = [],
    ctx: PublishContext = { steps: [] },
): Promise<string[]> {
    return deps.step('publish', async (): Promise<string[]> => {
        const at = deps.now().toISOString();
        const stored = await deps.projection.get(req.runId);
        const computed = checkConclusionFor(state, verdict as any, reason, { ...checkOptionsOf(req, ctx, stored), ...(stored?.timeoutCause ? { timeoutCause: stored.timeoutCause } : {}) });
        const check = { ...computed, title: redactCanaries(computed.title, canaries) };
        await deps.projection.upsert(req.runId, { publishStartedAt: at, check });
        // Simulation and external verification have no publication authority or product target.
        if (req.trigger === 'simulate' || req.trigger === 'external_finding') {
            await deps.events.append(req.organizationId, req.runId, { type: 'published', at, data: { conclusion: check.conclusion, title: check.title, ...(req.trigger === 'simulate' ? { simulated: true } : { verificationOnly: true }) } }, `${req.attempt}:published`);
            return [];
        }
        const current = await deps.projection.get(req.runId);
        // Always the structured report: the publisher refuses free text. A stopped
        // Run has no request at hand; its projection says when it was requested.
        const requestedAt = req.requestedAt ?? current?.requestedAt ?? at;
        const diagnosis = diagnosisOf(current, state, verdict?.verdictState, requestedAt, at, ctx.bootMs);
        // An errored Run's causeText names only its closed cause ("llm unavailable"): the line carries the reason it
        // ended with (free of canaries, and of credential patterns here), so an operator reads which call failed and how without the database.
        const failure = state === 'errored' && reason ? { reason: redactPatterns(reason).text.slice(0, 500) } : {};
        deps.log?.info({ msg: 'run.diagnosis', runId: req.runId, state, cause: diagnosis.cause, verdict: diagnosis.verdict, causeText: diagnosis.causeText, fix: diagnosis.fix, phases: diagnosis.phases, notes: diagnosis.notes.map((n) => n.code), ...failure });
        const report = redactDeep(
                  buildReport({
                      req: { requestedAt, trigger: req.trigger, headSha: req.headSha },
                      state,
                      verdictState: verdict?.verdictState ?? current?.verdictState,
                      probes: current?.probes ?? [],
                      steps: ctx.steps,
                      uncovered: current?.uncoveredEntryPoints ?? [],
                      blockedOutbound: ctx.blockedOutbound,
                      dependencyChangeUntested: ctx.dependencyChangeUntested,
                      unreachableOnly: !!verdict && 'unreachableOnly' in verdict && verdict.unreachableOnly === true,
                      intendedOnly: !!verdict && 'intendedOnly' in verdict && verdict.intendedOnly === true,
                      bootMs: ctx.bootMs,
                      commands: ctx.steps.length || undefined,
                      cellOwner: current?.cellOwner,
                      securityEvent: state === 'halted' && !ctx.securityViolation,
                      securityViolation: ctx.securityViolation,
                      stoppedEarly: ctx.stoppedEarly,
                      recipeChangedInPr: current?.recipeChangedInPr,
                      recipeChangedInMember: current?.recipeChangedInMember,
                      uncoveredDetail: current?.uncovered,
                      bootFailure: current?.bootFailure,
                      noRuntimeEffect: current?.noRuntimeEffect,
                      coldBuild: current?.coldBuild,
                      undeliveredAccounts: current?.undeliveredAccounts,
                      filesOfOtherEnvironments: current?.filesOfOtherEnvironments,
                      budgetCause: current?.budgetCause,
                      providerQuota: current?.providerQuota,
                      timeoutCause: current?.timeoutCause,
                      exercised: current?.exercised,
                      keptChecks: current?.keptChecks,
                      intentChecks: current?.intentChecks,
                      partlyTestedCheck: req.partlyTestedCheck,
                      diagnosis,
                      changeIntent: current?.plan?.changeIntent,
                      scenarios: new Map((current?.reproduction?.probes ?? []).map((p) => [p.probeId, p.purpose])),
                      replays: new Map((current?.reproduction?.probes ?? []).flatMap((p) => { const r = replayOf(p); return r ? [[p.probeId, r] as const] : []; })),
                  }),
                  canaries,
              );
        const summary = redactCanaries(
            verdict && 'findings' in verdict
                ? buildComment({
                      check,
                      findings: verdict.findings,
                      intended: verdict.intendedFindings,
                      uncovered: verdict.uncoveredEntryPoints,
                      probes: (await deps.projection.get(req.runId))?.probes ?? [],
                      headSha: req.headSha,
                      securityEvent: state === 'halted',
                      recipeChangedInPr: current?.recipeChangedInPr,
                      recipeChangedInMember: current?.recipeChangedInMember,
                      exercised: current?.exercised?.summary,
                  })
                : `### Kody Runtime · ${check.title}`,
            canaries,
        );
        await deps.publisher.request({
            runId: req.runId,
            attempt: req.attempt,
            kind: 'check',
            key: publishKey(req.runId, req.attempt, 'check'),
            correlationId: req.correlationId,
            check: { status: 'completed', conclusion: check.conclusion, title: check.title, summary },
            report,
        });
        // superseded and cancelled close the check without a new comment.
        if (state !== 'superseded' && state !== 'cancelled') {
            await deps.publisher.request({
                runId: req.runId,
                attempt: req.attempt,
                kind: 'comment',
                key: publishKey(req.runId, req.attempt, 'comment'),
                correlationId: req.correlationId,
                // The product renders the comment from the report; the text is the fallback.
                report,
            });
        }
        const published = ['check', ...(state !== 'superseded' && state !== 'cancelled' ? ['comment'] : [])];
        await deps.projection.upsert(req.runId, { published });
        await deps.events.append(req.organizationId, req.runId, { type: 'published', at, data: { conclusion: check.conclusion, title: check.title } }, `${req.attempt}:published`);
        return published;
    });
}

/**
 * The check a fork shows while it waits for a maintainer: check only, under its own key
 * `runId:attempt:check:awaiting_approval`. It does not mark publishing as started, so a stop
 * still finalizes the Run, and the final verdict moves the same check run with `runId:attempt:check`.
 */
async function publishAwaitingApproval(deps: PublishDeps, req: RuntimeRunRequested): Promise<void> {
    if (req.trigger === 'external_finding') return;
    await deps.step('publish:awaiting_approval', async () => {
        const check = checkConclusionFor('awaiting_approval');
        const report = buildReport({
            req: { requestedAt: req.requestedAt, trigger: req.trigger, headSha: req.pullRequest.headSha },
            state: 'awaiting_approval',
            probes: [],
            steps: [],
            uncovered: [],
        });
        await deps.publisher.request({
            runId: req.runId,
            attempt: req.attempt,
            kind: 'check',
            key: publishKey(req.runId, req.attempt, 'check', 'awaiting_approval'),
            correlationId: req.correlationId,
            check: { status: 'completed', conclusion: check.conclusion, title: check.title, summary: `### Kody Runtime · ${check.title}` },
            report,
        });
        await deps.events.append(
            req.organizationId,
            req.runId,
            { type: 'published', at: deps.now().toISOString(), data: { kind: 'check', phase: 'awaiting_approval', conclusion: check.conclusion, title: check.title } },
            `${req.attempt}:published:awaiting_approval`,
        );
    });
}

/** Where the canary was seen goes to the projection, the stream and a metric; the value never does. */
/** The cell reported exfiltration on one side's claim: projection, stream and metric name the side and the alert kind, never the host. */
async function securityViolationEvent(deps: RunDeps, req: RuntimeRunRequested, v: SecurityViolation): Promise<void> {
    await deps.step('security:violation', async () => {
        const at = deps.now().toISOString();
        await deps.projection.upsert(req.runId, { securityEvent: { kind: 'exfiltration', where: v.side, signature: v.signature, at } });
        await deps.events.append(req.organizationId, req.runId, { type: 'security', at, data: { kind: 'exfiltration', side: v.side, signature: v.signature } }, `${req.attempt}:security:violation`);
        deps.metrics.recordSecurityEvent({ orgId: req.organizationId, kind: 'exfiltration', where: v.side });
    });
}

async function securityEvent(deps: RunDeps, req: RuntimeRunRequested, where: LeakSite): Promise<void> {
    await deps.step('security', async () => {
        const at = deps.now().toISOString();
        await deps.projection.upsert(req.runId, { securityEvent: { kind: 'canary', where, at } });
        await deps.events.append(req.organizationId, req.runId, { type: 'security', at, data: { kind: 'canary', where } }, `${req.attempt}:security`);
        deps.metrics.recordSecurityEvent({ orgId: req.organizationId, kind: 'canary', where });
    });
}

/**
 * The PR comment while the Run works (product screen 6): one publish per phase,
 * under `runId:attempt:comment:<phase>`, editing the same comment. Best effort:
 * a failed progress update never fails the Run, and a simulation posts nothing.
 */
async function progress(
    deps: RunDeps,
    req: RuntimeRunRequested,
    startedAt: string,
    phase: CommentPhase,
    data: { bootMs?: number; applyMs?: number; tested?: { done: number; total: number }; regressions?: number; estimates?: PhaseEstimates } = {},
): Promise<void> {
    if (req.trigger === 'simulate' || req.trigger === 'external_finding') return;
    await deps.step(`publish:progress:${phase}`, async () => {
        await deps.publisher
            .request({
                runId: req.runId,
                attempt: req.attempt,
                kind: 'comment',
                key: publishKey(req.runId, req.attempt, 'comment', phase),
                correlationId: req.correlationId,
                progress: { phase, requestedAt: req.requestedAt, startedAt, ...(req.trigger ? { trigger: req.trigger } : {}), ...data },
            })
            .catch((e) => deps.log?.warn({ msg: 'run.progress_publish_failed', runId: req.runId, phase, error: safeFailure(e) }));
    });
}

/**
 * The check the Run showed as queued (open-publications.ts, at enqueue) moves to in progress once it boots, under
 * the key its verdict closes. A redelivered queued check after this is a lower status of the same key: never applied.
 */
async function checkInProgress(deps: RunDeps, req: RuntimeRunRequested): Promise<void> {
    if (!postsOpenStates(req)) return;
    await deps.step('publish:check:in_progress', async () => {
        await deps.publisher
            .request(openCheckRequest(req, 'in_progress'))
            .catch((e) => deps.log?.warn({ msg: 'run.check_open_publish_failed', runId: req.runId, error: safeFailure(e) }));
    });
}

/** Recent Run phase estimates are only needed when this Run posts progress. */
async function estimatesFor(deps: RunDeps, req: RuntimeRunRequested): Promise<PhaseEstimates | undefined> {
    if (req.trigger === 'simulate' || req.trigger === 'external_finding') return undefined;
    // Estimates only shape the progress comment: unreadable, the comment goes without them.
    return deps.step('estimates', async () =>
        settled(phaseEstimates(deps.projection, { runId: req.runId, organizationId: req.organizationId, environmentId: req.environment.environmentId }), 'phase_estimates', { runId: req.runId }),
    );
}

export interface RunOptions {
    /** Internal admission wrapper only: already granted resources must not wait in execution. */
    noCapacityWait?: boolean;
    admissionRef?: import('../../shared/admission/admission-contract').AdmissionRef;
    /**
     * A fork PR runs only after a maintainer approved its head: the
     * approval gate workflow (RunEngineService) waits off the queue and sets this.
     */
    forkApproved?: boolean;
    /** When the Run entered the fair queue (the approval time for a fork); defaults to requestedAt. */
    queuedAt?: string;
    /** Called once the Run's state, comment and check are final and before the workflow waits for its e2e suite, which may go on past it. */
    onRunEnded?: () => Promise<void>;
}

/** A span around one part of the Run, under the Run's correlation id. */
type RunSpan = (name: string) => <T>(fn: () => Promise<T>) => Promise<T>;

/**
 * What every phase of one Run shares: the request, its deps and what the Run
 * has learned so far (the publish context and the tally run.finished says).
 * Only step outputs fill it, so a replay rebuilds the same scope.
 */
export interface RunScope {
    req: RuntimeRunRequested;
    deps: RunDeps;
    opts: RunOptions;
    span: RunSpan;
    startedAt: RunStart;
    canaries: Canary[];
    /** The probe roles the base recipe declares (probe-roles.ts); absent: none. Holds the Run's role values, never persisted. */
    roles?: RunRoles;
    ctx: PublishContext;
    tally: RunTally;
    /** Renewals of the Run's claims, from each side's boot until the Run ends (lease-keeper.ts). */
    leases: RunLeaseHolds;
    reportingAt?: number;
    /** When both sides had room: the machines' 45 minutes (RUN_TIMEOUT_MS) count from here. Set once booted. */
    roomAt?: string;
    /** When the Run's time to test is up (epoch ms): roomAt (or the start) plus RUN_TIMEOUT_MS less RUN_REPORT_RESERVE_MS, derived from durable records when testing starts. */
    deadlineAt?: number;
    /** The plan the agent makes while the PR side boots (early-plan.ts); absent once taken or dropped, or when the plan is given. */
    early?: { result: Promise<EarlyPlan>; abort: AbortController };
    /** The first base rounds played with that plan while the PR built (early-plan.ts), once the plan is taken. */
    firstBaseRounds?: FirstBaseRounds;
    /** The e2e suite stage, started as soon as the Run is admitted and settled after the Run ends (startSuiteStage, settleSuiteStage); absent when there is none to run. */
    suite?: { result: Promise<SuiteStageResult | undefined>; abort: AbortController };
    /** finishRun ran (the Run's state, comment and check are final): the workflow may now only wait for its suite. */
    finished?: boolean;
    /** What the diff's parsers read, once per Run in the step `diff:analysis` (diffAnalysisOf). */
    diff?: DiffAnalysis;
}

/** Both sides as their acquires answered, and how long each took from when both had room. */
interface BootedSides {
    booted: Record<'base' | 'pr', Booted>;
    base: Claim | Blocked;
    pr: Claim | Blocked;
    baseMs: number;
    applyMs: number;
}

/** Both sides up, on one pinned image: what the tests run against. */
export interface ReadySides {
    base: Claim;
    pr: Claim;
    pinnedImageId: string;
    /** Each side's round snapshot (Booted.roundSnapshotId), which its resets name. */
    rounds: { base?: string; pr?: string };
    /** When each side's app was ready, as its acquire's own step recorded it. */
    readyAt: { base: number; pr: number };
    baseMs: number;
    applyMs: number;
    /**
     * The two claims did not carry the same drawn identity (S-36): the probes
     * that use its tokens are inconclusive and the Run is partly tested at best.
     */
    identityMismatch?: RunIdentityMismatch;
}

/** What the test phase found; partial when a canary or a security violation stopped it early. */
export interface TestedRun {
    entryPoints: EntryPoint[];
    dependency: EntryPoint[];
    verdictEntryPoints: string[];
    plan: AgentPlan;
    verdicts: ProbeVerdict[];
    allSteps: GateStep[];
    testRuns: TestRun[];
    classified: ProbeVerdict[];
    leak?: LeakSite;
    testingAt: number;
    /** What the kept-check phase did with each kept check of the request (kept-checks.ts), in request order. */
    kept: PlayedKeptCheck[];
    /** The probes the intent author wrote from the PR's text (docs/runtime/intent-oracle.md), and what the oracle did. */
    intentProbes: IntentProbe[];
    /** Rule-only intents (checkIntentProbes `rules`): never played, only lent to planned probes of their route. */
    intentRules: IntentProbe[];
    /** Browser intent checks (checkIntentProbes `browserIntents`): what the author's text says a page shows, read on the planned browser probes of that page. */
    browserIntents: BrowserIntent[];
    intentChecks?: NonNullable<RuntimeRunProjection['intentChecks']>;
    /** A side whose app did not answer after its reset on the last rounds: the replay stopped and the Run ends partly tested (unreachable.ts). */
    unreachable?: UnreachableSide;
    /** The replay reached the Run's deadline (RunDeadlineError): the round in flight was left and no other started; the Run ends with what was decided. */
    pastDeadline?: boolean;
}

/** The step 'start' (when the Run left the queue) and the Run's canaries, derived again on every replay. */
async function startRun(req: RuntimeRunRequested, deps: RunDeps, opts: RunOptions, span: RunSpan): Promise<RunScope> {
    const startedAt = await deps.step('start', async () => {
        const now = deps.now();
        const waited = now.getTime() - Date.parse(opts.queuedAt ?? req.requestedAt);
        deps.metrics.recordQueueWait(waited, { orgId: req.organizationId, trigger: req.trigger });
        await deps.projection.upsert(req.runId, { startedAt: now.toISOString() });
        // The queue budget is checkpointed with the start: a Run recovered after a restart with another
        // RUNTIME_QUEUE_TIMEOUT_MS takes the same branches and step names (v-core N8).
        return { at: now.toISOString(), waited, queueTimeoutMs: queueTimeoutOf(deps) };
    });

    // The Run's canaries. Derived, not stored: the step records only which slots exist,
    // so the values never reach a DBOS checkpoint, the projection or the stream.
    await deps.step('canaries', async () => ({ slots: deps.canaries.forRun(req).map((c) => c.slot) }));
    const canaries = deps.canaries.forRun(req);
    // A fork's or a bot's diff steers the planner, and what a probe answers reaches the Run's report, which the PR's author
    // reads: such a Run lends no role, so no admin answer from the base side reaches them. Its probes run anonymous.
    const declared = rolesOfRecipe(req.environment.recipe?.content);
    // The test user's login is withheld the same way: a fork's or a bot's probe never signs in.
    const login = loginOfRecipe(req.environment.recipe?.content);
    const withheld = (!!declared || !!req.configuredRoles || !!req.configuredLogins || !!login) && unreviewedPullRequest(req);
    if (withheld) deps.log?.info({ msg: 'run.roles.withheld', runId: req.runId, reason: req.pullRequest.fork ? 'fork' : 'bot_author' });
    const roles = withheld ? undefined : runRolesOf(declared, req.configuredRoles, login, req.configuredLogins);
    if (roles?.loginOverrides.length) deps.log?.info({ msg: 'run.roles.login_wins', runId: req.runId, roles: roles.loginOverrides });
    return { req, deps, opts, span, startedAt, canaries, ...(roles ? { roles } : {}), ctx: { steps: [] }, tally: newTally(), leases: new RunLeaseHolds(deps.leases) };
}

/** Why a side did not boot, for the Run page and one line of the comment: token patterns and canaries redacted. */
function bootFailureFor(run: RunScope, side: 'base' | 'pr', claim: Blocked, at: string): { bootFailure?: RunBootFailure } {
    const first = claim.blockers[0];
    if (!first) return {};
    const alias = blockerAliasOf(first);
    const fork = side === 'pr' && run.req.pullRequest.fork === true;
    return { bootFailure: bootFailureOf({ side, blocker: first, at, clean: (text) => redactCanaries(redactPatterns(text).text, run.canaries), ...(alias ? { alias } : {}), ...(fork ? { fork } : {}) }) };
}

/** Ends the Run: its final state, the check and the comment, the claims given back and run.finished. */
async function finishRun(run: RunScope, state: RunState, verdict?: VerdictOutcome | { verdictState: 'could_not_boot' }, rawReason?: string, patch?: Partial<RuntimeRunProjection>): Promise<RunResult> {
    const { deps, req, canaries, ctx, tally, startedAt } = run;
    run.leases.stop();
    run.finished = true;
    // A halt for safety (a leak, a security violation) stops the suite too; any other end leaves it to its own end and its own check.
    if (state === 'halted' || ctx.securityViolation) run.suite?.abort.abort();
    const reason = rawReason === undefined ? undefined : redactCanaries(rawReason, canaries);
    const verdictState = verdict?.verdictState;
    const moved = await transition(deps, req, state, { ...(verdictState ? { verdictState } : {}), ...(reason ? { reason } : {}), ...patch });
    if (!moved) {
        const current = await deps.projection.get(req.runId);
        return { state: current?.state ?? state };
    }
    tally.published = (await publish(deps, { ...req, headSha: req.pullRequest.headSha }, state, verdict, reason, canaries, ctx)) ?? [];
    await releaseClaims(deps, req.organizationId, req.runId);
    await deps.step('log:finished', async () => {
        const at = deps.now().getTime();
        // Inside the step, so a replayed Run never counts its duration twice.
        deps.metrics.recordRunDuration(at - Date.parse(startedAt.at), { orgId: req.organizationId, state, trigger: req.trigger });
        if (verdictState) deps.metrics.recordRunVerdict(verdictState, { orgId: req.organizationId, trigger: req.trigger });
        // The blocker the Run page shows (bootFailure), counted once with the Run's end.
        const failure = (await deps.projection.get(req.runId))?.bootFailure;
        if (failure) deps.metrics.recordBlocker(failure, { orgId: req.organizationId, consumer: 'runtime' });
        const reportMs = run.reportingAt === undefined ? undefined : at - run.reportingAt;
        if (reportMs !== undefined) deps.log?.info(phaseLine(req, 'reporting', reportMs));
        deps.log?.info(finishedLine(req, { state, verdictState, totalMs: at - Date.parse(startedAt.at) }, { ...tally, reportMs }));
    });
    // The probes the published check counted (publish reads the same projection), so the result names the Run as the check does.
    const probed = await deps.projection.get(req.runId);
    const check = checkConclusionFor(state, verdict as any, reason, { ...checkOptionsOf(req, ctx, probed), ...(patch?.timeoutCause ? { timeoutCause: patch.timeoutCause } : {}) });
    return { state, verdictState, conclusion: check.conclusion, title: check.title };
}

/**
 * What ends a Run before anything boots, decided from the request alone: a
 * fork without an approval of this head, a PR whose every changed file is
 * a recipe file the claims replace with the base's (the PR side would boot as
 * main does, so nothing boots and the Run says so), or a PR whose every
 * change is a comment, layout or documentation by its parser
 * (nothing_to_test: no request reaches a change, so no machine is paid for).
 */
async function endBeforeBoot(run: RunScope, opts: { planGiven: boolean }): Promise<RunResult | undefined> {
    if (isForkApprovalRequired(run.req) && !run.opts.forkApproved) return finishRun(run, 'cancelled', undefined, 'fork PR without an approval');
    if (changesOnlyTheRecipe(run.req)) return finishRun(run, 'partly_tested', decideRunVerdict({ entryPoints: [], probes: [] }), 'the PR changes only the recipe, which the Run takes from the base');
    // Every changed file is a comment, layout or documentation change, by its parser: nothing a request reaches changed, so nothing boots.
    // A given plan (an external finding's) is tested as given.
    const analysis = await diffAnalysisOf(run);
    const unchanged = opts.planGiven ? undefined : analysis.noRuntimeEffect;
    if (unchanged) {
        const { deps, req } = run;
        await deps.step('no-runtime-effect', async () => deps.projection.upsert(req.runId, { noRuntimeEffect: unchanged }));
        return finishRun(run, 'nothing_to_test', NOTHING_TO_TEST, `the PR changes nothing that runs: ${unchanged.map((f) => f.file).join(', ').slice(0, 400)}`);
    }
    // A member's PR the recipe boots nothing of: its routes would reach another repository's service. Nothing boots; its paths stay untested, and why.
    const notBooted = memberNotBootedOf(run.req);
    if (notBooted) {
        const { deps, req } = run;
        const ids = await deps.step('uncovered:member-not-booted', async () => {
            const ids = behaviorEntryPointIds(analysis);
            await deps.projection.upsert(req.runId, { uncoveredEntryPoints: ids, uncovered: uncoveredByMemberNotBooted(ids, notBooted) });
            return ids;
        });
        return finishRun(run, 'partly_tested', decideRunVerdict({ entryPoints: ids, probes: [] }), `the recipe does not boot ${notBooted}`);
    }
    return undefined;
}

/** booting: base and PR at the same time, the wait for room apart from boot time, and each side's boot phases. */
async function bootSides(run: RunScope, planEarly: boolean): Promise<BootedSides> {
    const { deps, req, startedAt, leases, tally, ctx, canaries } = run;
    const bootingAt = await deps.step('booting:at', async () => deps.now().toISOString());
    await transition(deps, req, 'booting', { bootingAt });
    const estimates = await estimatesFor(deps, req);
    await progress(deps, req, startedAt.at, 'booting', estimates ? { estimates } : {});
    await checkInProgress(deps, req);
    const room = roomBudget(deps, req, startedAt, run.opts.noCapacityWait);
    let mainUp: Promise<boolean> = Promise.resolve(false);
    const firstBoot = await run.span('runtime.run.boot')(() =>
        bootBoth(deps, req, room, (c) => leases.add(c.claimId), (first) => {
            if (planEarly) startEarlyPlan(run, first);
            mainUp = announceMainUp(run, first.base, bootingAt, estimates);
        }),
    );
    // A wait for room is not boot time: the machines' clock (and the 45 min limit) starts once both had room.
    const waitedMs = Math.max(firstBoot.base.waitedMs ?? 0, firstBoot.pr.waitedMs ?? 0);
    const roomAt = new Date(Date.parse(bootingAt) + waitedMs).toISOString();
    run.roomAt = roomAt;
    if (waitedMs > 0) {
        await deps.step('booting:room', async () => {
            await deps.projection.upsert(req.runId, { phase: 'booting', bootingAt: roomAt, capacityWait: null, capacityWaitMs: waitedMs });
            deps.log?.info(phaseLine(req, 'capacity', waitedMs));
        });
    }
    // A base given back for a fresh claim is not explored on by a plan still running: that plan stops here.
    const booted = await renewShortLived(deps, req, firstBoot, roomAt, room, leases, async (side) => {
        if (side === 'base') await stopEarlyPlan(run);
    });
    const base = booted.base.claim;
    const pr = booted.pr.claim;
    const baseMs = Math.max(0, Date.parse(booted.base.readyAt) - Date.parse(roomAt));
    const bootMs = Math.max(baseMs, Date.parse(booted.pr.readyAt) - Date.parse(roomAt));
    const applyMs = bootMs - baseMs;
    tally.bootMs = baseMs;
    if (!isBlocked(base)) tally.applyMs = applyMs;
    const capacity = capacityOf(firstBoot);
    await deps.step('log:booted', async () => {
        if (capacity) await deps.projection.upsert(req.runId, { capacity });
        deps.log?.info(phaseLine(req, 'booting', baseMs, { ready: !isBlocked(base) }));
        if (!isBlocked(base)) deps.log?.info(phaseLine(req, 'applying', applyMs, { ready: !isBlocked(pr) }));
    });
    // Said as soon as main was up (announceMainUp); here only when that did not happen.
    const announced = await mainUp;
    if (!isBlocked(base) && !announced) await progress(deps, req, startedAt.at, 'applying', { bootMs: baseMs, ...(estimates ? { estimates } : {}) });
    // "Booted in" on the comment only when both sides booted: a side the cell answered as blocked (a boot_timeout
    // after 30 min of a cold build, demo-calcom#2) never booted, whatever time it took to say so.
    if (!isBlocked(base) && !isBlocked(pr)) ctx.bootMs = bootMs;
    // The environment's time to ready (Environment Health p50/p90) counts only boots that finished.
    // Each side's boot phases as its cell measured them (claim.ready.timing), for the Run page.
    if (!isBlocked(base) && !isBlocked(pr)) {
        const bootTiming = { ...(base.timing ? { base: phasesOf(base.timing) } : {}), ...(pr.timing ? { pr: phasesOf(pr.timing) } : {}) };
        // Where each side's builds spent their time, from a cell whose hub accepted the steps.
        const buildSteps = [buildStepsOf('base', base.timing, canaries), buildStepsOf('pr', pr.timing, canaries)].filter((b) => b !== undefined);
        tally.buildSteps = buildSteps;
        // What the build cache did on each side (claim.ready timing.buildSteps.buildCache), apart from the phases and the steps.
        const buildCache = [...buildCacheOf('base', base.timing, canaries), ...buildCacheOf('pr', pr.timing, canaries)];
        await deps.step('boot:time', async () =>
            deps.projection.upsert(req.runId, {
                bootMs,
                phaseMs: { boot: baseMs, apply: applyMs },
                ...(base.timing || pr.timing ? { bootTiming } : {}),
                ...(buildSteps.length ? { buildSteps } : {}),
                ...(buildCache.length ? { buildCache } : {}),
                ...coldBuildOf({ base, pr }),
            }),
        );
    }
    await alarmWhenCacheNotReaching(deps, req, { base, pr });
    return { booted, base, pr, baseMs, applyMs };
}

/**
 * ALARM: a side whose build was granted the environment's build cache, whose environment has a ready template, and whose
 * build imported none of it (`not_found`, or never asked: `off`). The cache the template should have seeded is not reaching
 * the Run: the PR build pays for it in minutes, and nothing else says so (docs/runtime/build-cache.md "Signals"). Only a log:
 * the Run goes on. A template that cannot be read says so and raises nothing.
 */
export async function alarmWhenCacheNotReaching(deps: Pick<RunDeps, 'step' | 'templates' | 'log'>, req: Pick<RuntimeRunRequested, 'runId' | 'organizationId' | 'environment'>, sides: { base: Claim | Blocked; pr: Claim | Blocked }): Promise<void> {
    if (!deps.templates) return;
    const missed = (['base', 'pr'] as const).flatMap((side) => {
        const c = sides[side];
        return !isBlocked(c) && c.cacheGranted === true && cacheNotReaching(c.timing?.buildSteps?.buildCache) ? [{ side, claim: c }] : [];
    });
    if (!missed.length) return;
    const templates = deps.templates;
    const ready = await deps.step('boot:cache_template', async () => {
        try {
            return await templates.hasReady(req.organizationId, req.environment.environmentId);
        } catch (e) {
            deps.log?.warn({ msg: 'run.build_cache_template_unread', runId: req.runId, error: safeFailure(e) });
            return false;
        }
    });
    if (!ready) return;
    for (const { side, claim } of missed) {
        deps.log?.warn({ msg: 'run.build_cache_not_reaching', alarm: true, runId: req.runId, orgId: req.organizationId, environmentId: req.environment.environmentId, side, claimId: claim.claimId, ...buildCacheLogFields(claim.timing?.buildSteps?.buildCache) });
    }
}

/**
 * The side whose builds ran with no cache because its cell had evicted the
 * environment's build state (the hub's Claim/Blocked buildStateEvictedAt),
 * the PR's first: the comment says a new setup restores it, instead of a slow
 * pull request or a machine out of resources.
 */
function coldBuildOf(sides: { base: Claim | Blocked; pr: Claim | Blocked }): { coldBuild?: { side: 'base' | 'pr'; cause: 'build_state_evicted'; evictedAt: string } } {
    for (const side of ['pr', 'base'] as const) {
        const at = sides[side].buildStateEvictedAt;
        if (at) return { coldBuild: { side, cause: 'build_state_evicted', evictedAt: at } };
    }
    return {};
}

/** The behavior entry points of the diff (never a dependency surface): what a Run that tests nothing leaves untested. */
const behaviorEntryPointIds = (analysis: DiffAnalysis) => analysis.entryPoints.filter((e) => e.kind !== 'dependency_surface').map((e) => e.id);

/**
 * What the diff's parsers read (whether it changes nothing that runs, its
 * entry points, its changed executable lines), once per Run, in one durable
 * step: a recovered or replayed Run reads the checkpoint and parses nothing
 * again. The parse gives the event loop back as it goes (diff-analysis.ts,
 * p1-performance P12: five synchronous passes held the runtime-worker for up
 * to a minute on a large diff).
 */
async function diffAnalysisOf(run: RunScope): Promise<DiffAnalysis> {
    if (run.diff) return run.diff;
    const { deps, req } = run;
    run.diff = await deps.step('diff:analysis', async () => {
        const analysis = await analyzeDiff(req.diff, {
            recipe: recipeChangedInPr(req),
            truncated: req.diffTruncated,
            maxExercisedFiles: EXERCISED_LINES_LIMITS.files,
            maxExercisedLinesPerFile: EXERCISED_LINES_LIMITS.linesPerFile,
        });
        if (analysis.overBudget.length) deps.log?.warn({ msg: 'run.diff_parse_budget', runId: req.runId, parsedChars: analysis.parsedChars, filesPastBudget: analysis.overBudget.length });
        return analysis;
    });
    return run.diff;
}

/**
 * Every behavior entry point of the diff stays untested, and the page and the
 * comment name why: the boot blocker's kind and, for missing_env, the variable
 * (never a value).
 */
async function couldNotBoot(run: RunScope, booted: BootedSides, blocked: Blocked): Promise<RunResult> {
    const { deps, req } = run;
    const analysis = await diffAnalysisOf(run);
    await deps.step('uncovered:boot', async () => {
        const ids = behaviorEntryPointIds(analysis);
        await deps.projection.upsert(req.runId, {
            uncoveredEntryPoints: ids,
            uncovered: uncoveredByBoot(ids, bootBlockerOf(blocked.blockers, blocked.buildStateEvictedAt)),
            ...bootFailureFor(run, 'base', blocked, booted.booted.base.readyAt),
            ...coldBuildOf(booted),
        });
    });
    return finishRun(run, 'could_not_boot', { verdictState: 'could_not_boot' }, blocked.blockers.map((b) => `${b.kind}:${b.signature}`).join(', '));
}

/**
 * What the boot decided: both sides up on one pinned image, or the Run's end.
 * A claim the cell saw exfiltrate during the boot halts the Run (not
 * could_not_boot); a base that did not boot is could_not_boot; a PR the cell
 * could not start is partly tested, never a finding; a PR that does not boot
 * while the base does is a regression.
 */
async function settleBoot(run: RunScope, b: BootedSides): Promise<ReadySides | { finished: RunResult }> {
    const { deps, req, ctx } = run;
    const { booted, base, pr } = b;
    // No test runs: a plan made while the PR booted is never used, and what it spent shows on the Run.
    if (isBlocked(base) || isBlocked(pr)) await dropEarlyPlan(run);
    const bootViolation = (['base', 'pr'] as const)
        .map((side) => ({ side, b: booted[side].claim }))
        .map(({ side, b }) => (isBlocked(b) ? { side, blocker: b.blockers.find((x) => x.kind === 'security_violation') } : { side, blocker: undefined }))
        .find((x) => x.blocker);
    if (bootViolation?.blocker) {
        ctx.securityViolation = { side: bootViolation.side, signature: bootViolation.blocker.signature };
        await securityViolationEvent(deps, req, ctx.securityViolation);
        return { finished: await finishRun(run, 'halted', undefined, `security violation on the ${bootViolation.side} claim`) };
    }
    if (isBlocked(base)) return { finished: await couldNotBoot(run, b, base) };
    // Before anything compares the sides (a PR boot failure included): two machines of different cell bases (a pool apply
    // between their hosts) differ in the cell's own proxy, observer and drivers, and that is no difference of the PR.
    // A blocked PR names the cell it was booting on (held only when kept for a diagnosis).
    const prCellId = isBlocked(pr) ? (pr.cellId ?? pr.held?.cellId) : pr.cellId;
    const bases = await differentCellBases(run, 'boot:cell-bases', base.cellId, prCellId);
    if (bases) return { finished: await mixedCellBases(run, b, { base: bases[0], pr: bases[1] }) };
    // What the records say about each side, once: the proof of the boot and the cause the Run names are decided from the same facts.
    const sideFacts = (c: Claim | Blocked, extra: Partial<BootFacts> = {}): BootFacts => ({
        claimId: isBlocked(c) ? (c.held?.claimId ?? '') : c.claimId,
        imageId: isBlocked(c) ? '' : (c.manifest.imageId ?? ''),
        infra: false,
        timedOutOnly: false,
        deniedEgress: false,
        coldBase: 'none',
        ...extra,
    });
    if (isBlocked(pr) && infraBootBlocker(pr)) {
        // The cell or the hub, not the PR: a fault one of them declared about itself (report.ts
        // infraBootBlocker). Never a finding against the PR; its paths stay untested, and why.
        const kind = kindOf(proveBoot('pr', 'blocked', sideFacts(pr, { infra: true })));
        return { finished: await prBootNotAttributed(run, b, pr, `the cell could not start the PR's machine (${pr.blockers.map((x) => `${x.kind}:${x.signature}`).join(', ')}); not attributed to the PR`, kind) };
    }
    if (isBlocked(pr)) {
        // The proxy's own record of what it denied the PR's claims and not the base's (never the PR's output): a
        // host the PR needs and no approval opens to it is a host to approve, never a regression (owner decision D7).
        // Two copies of that record: the hub's rows (egress.blocked) and the failure bundle's deniedEgress of the PR claim.
        const denied = await deps.step('egress:pr-boot', async () =>
            prOnlyDeniedHosts([...(await deps.claims.deniedEgressOfRun(req.organizationId, req.runId)), ...bundleDeniedOf(pr)]),
        );
        if (denied.length) return { finished: await prBootDenied(run, b, pr, denied, kindOf(proveBoot('pr', 'blocked', sideFacts(pr, { deniedEgress: true })))) };
        // The base booted from prepared images and the PR was still building its own when the wait ran out: the time
        // measures our cache, not the PR (report.ts coldBuildTimeout). Facts of the cell, the hub and the worker only.
        if (coldBuildTimeout(pr, { baseBuilt: builtItsImages(base) })) {
            return {
                finished: await prBootNotAttributed(
                    run,
                    b,
                    pr,
                    "the PR's images were still building from scratch when the wait ran out; the base started from prepared images; not attributed to the PR",
                    kindOf(proveBoot('pr', 'blocked', sideFacts(pr, { timedOutOnly: true }))),
                    true,
                ),
            };
        }
        // A base that booted from the bake never ran the build the PR failed: the comparison is fair only once a base built
        // cold from the recipe has booted too. The PR's output decides nothing (infraBootBlocker); the cold base's boot does.
        // A base that built its own images is that comparison already.
        let coldBase: BootFacts['coldBase'] = unresolvedImage(base) ? 'boots' : 'none';
        if (!unresolvedImage(base)) {
            const cold = await confirmedByColdBase(run, prCellId);
            coldBase = cold;
            if (cold === 'fails') return { finished: await prBootNotAttributed(run, b, pr, 'the base fails to build here too; not attributed to the PR', kindOf(proveBoot('pr', 'blocked', sideFacts(pr, { coldBase: cold })))) };
            // Without a base built the same way that booted there is no comparison: a side that only ran out of time says
            // how long our build took (dev 2026-11-28), and any other failure may be a cold start only a fresh build pays
            // (dev 2026-11-30: an emulator's load timeout on a cold disk). Both were published as "1 regression".
            if (cold === 'unknown') {
                const slow = timedOutOnly(pr);
                return {
                    finished: await prBootNotAttributed(
                        run,
                        b,
                        pr,
                        slow
                            ? "the PR's boot ran out of time and no base built the same way could be tried; not attributed to the PR"
                            : 'the PR did not start and no base built the same way could be tried to compare; not attributed to the PR',
                        kindOf(proveBoot('pr', 'blocked', sideFacts(pr, { timedOutOnly: slow, coldBase: cold }))),
                    ),
                };
            }
        }
        const boot: ProbeVerdict = {
            probeId: 'boot',
            entryPoint: 'boot',
            verdict: 'finding',
            findingKind: 'pr_destabilizes_machine',
            reason: `the PR does not boot while the base does: ${pr.blockers.map((x) => x.signature).join(', ')}`,
            // Sealed by records: a PR boot that only ran out of time, or with no cold base to compare, is not a regression.
            proof: bootProofOf(sideFacts(base, { coldBase }), sideFacts(pr, { timedOutOnly: timedOutOnly(pr), coldBase })),
        };
        const v = decideRunVerdict({ entryPoints: ['boot'], probes: [boot] });
        const decided = v.findings[0] ?? v.unproven?.[0] ?? boot;
        await deps.step('verdict:boot', async () => deps.projection.upsert(req.runId, { probes: [decided], findings: v.findings, ...bootFailureFor(run, 'pr', pr, booted.pr.readyAt) }));
        return { finished: await finishRun(run, v.verdictState === 'regression' ? 'regression' : 'partly_tested', v) };
    }
    // The cell holds no bake of the environment: the setup has to run again there.
    if (unresolvedImage(base) && unresolvedImage(pr) && !coldPair(req.environment.imageId, base, pr))
        return { finished: await couldNotBoot(run, b, { status: 'blocked', blockers: [{ ...ENVIRONMENT_NOT_PREPARED }], cellId: base.cellId }) };
    // Both final acquire outputs are durable: recovery derives the same pin before any LLM or probe.
    const pinnedImageId = acquiredImagePin(req.environment.imageId, base, pr);
    await deps.step('image:pin', async () => deps.projection.upsert(req.runId, { imageId: pinnedImageId }));
    // Both claims are bound and kept leased since each one's boot (bootBoth), never past their hard ceiling.
    await deps.step('cell-owner', async () => deps.projection.upsert(req.runId, { cellOwner: base.cellOwner }));
    const rounds = { ...(booted.base.roundSnapshotId ? { base: booted.base.roundSnapshotId } : {}), ...(booted.pr.roundSnapshotId ? { pr: booted.pr.roundSnapshotId } : {}) };
    // The probes are played with the base's identity on both sides (S-36): a PR cell that set none, or another, skews them.
    const identityMismatch = runIdentityMismatchOf(base, pr);
    if (identityMismatch) deps.log?.warn({ msg: 'run.identity_mismatch', runId: req.runId, mismatch: identityMismatch, baseCellId: base.cellId, prCellId: pr.cellId });
    return { base, pr, pinnedImageId, rounds, readyAt: { base: Date.parse(booted.base.readyAt), pr: Date.parse(booted.pr.readyAt) }, baseMs: b.baseMs, applyMs: b.applyMs, ...(identityMismatch ? { identityMismatch } : {}) };
}

/**
 * A PR side that stopped the boot and is not attributed to the PR: partly tested, every behavior entry point untested
 * with the PR's boot blocker as the cause, and the reason says why it is not the PR's.
 */
async function prBootNotAttributed(run: RunScope, b: BootedSides, pr: Blocked, reason: string, proofKind: SideOutcomeKind, coldBuildTimedOut = false): Promise<RunResult> {
    const { deps, req } = run;
    deps.log?.info({ msg: 'run.boot.not_attributed', runId: req.runId, proofKind });
    const blocker = bootBlockerOf(pr.blockers, pr.buildStateEvictedAt, coldBuildTimedOut);
    const analysis = await diffAnalysisOf(run);
    const ids = await deps.step('uncovered:pr-boot', async () => {
        const ids = behaviorEntryPointIds(analysis);
        await deps.projection.upsert(req.runId, { uncoveredEntryPoints: ids, uncovered: uncoveredByBoot(ids, blocker), ...bootFailureFor(run, 'pr', pr, b.booted.pr.readyAt), ...coldBuildOf(b) });
        return ids;
    });
    return finishRun(run, 'partly_tested', decideRunVerdict({ entryPoints: ids, probes: [] }), reason);
}

/**
 * A side that did not answer after its reset on the last rounds, the app dead or stuck on that machine: the replay stopped, and
 * the Run ends partly tested with no finding (the same end as a PR boot that is not attributed), every behavior entry point not
 * reached, and a reason that names the side and what the cell read of the service that exited. A finding an earlier probe already
 * made stays: that Run reports normally (the entry points the replay never reached read as not reached).
 */
async function sideUnreachable(run: RunScope, t: TestedRun, u: UnreachableSide): Promise<RunResult> {
    const { deps, req, canaries } = run;
    deps.log?.info({ msg: 'run.replay.side_unreachable', runId: req.runId, side: u.side, rounds: u.rounds });
    // What the probes decided before the cutoff (a probe both sides answered the same settles its entry point). The Run does not wait for
    // the repository's e2e suite: it goes on beside the Run and publishes its own check (docs/runtime/e2e-suites.md 10.2).
    const probes = redactDeep(t.classified.map(sealProbe), canaries);
    const { own, ofOthers } = answeredEntryPoints(run, t);
    const decided = decideRunVerdict({ entryPoints: own, probes });
    // The Run stopped early: it is never a green one, whatever the probes before the cutoff settled.
    const verdict = decided.verdictState === 'no_regressions' ? { ...decided, verdictState: 'partly_tested' as const, forcedNeutral: [...decided.forcedNeutral, 'a side stopped answering'] } : decided;
    await deps.step('uncovered:unreachable', async () => {
        await deps.projection.upsert(req.runId, {
            // What was tested before the cutoff is said, as on any other Run.
            probes,
            uncoveredEntryPoints: verdict.uncoveredEntryPoints,
            uncovered: uncoveredOf(probes, verdict.uncoveredEntryPoints, true),
            ...(ofOthers.length ? { filesOfOtherEnvironments: ofOthers } : {}),
        });
    });
    const clean = (text: string) => redactCanaries(redactPatterns(text).text, run.canaries);
    return finishRun(run, verdict.verdictState === 'regression' ? 'regression' : 'partly_tested', verdict, unreachableReason(u, clean));
}

/** The entry points this Run answers for, and the changed files left to the repository's other environments (ownEntryPoints). */
function answeredEntryPoints(run: RunScope, t: TestedRun): ReturnType<typeof ownEntryPoints> {
    const probed = new Set([...t.plan.probes.map((p) => p.entryPoint), ...t.classified.map((p) => p.entryPoint)]);
    const untestedDependencies = t.dependency.filter((d) => !probed.has(d.id)).map((d) => d.match.file);
    return ownEntryPoints(t.verdictEntryPoints, probed, run.req.environment.filesOfOtherEnvironments, untestedDependencies);
}

/** The fixed phrase of a Run whose time ended with checks left, on one that would otherwise be green. */
const TIME_ENDED_PHRASE = "the Run's time ended before every check played";

/** A probe of the Run was decided, one way or the other: enough for the Run to end with a verdict once its time is over. */
const decidedSome = (t: TestedRun) => t.verdicts.some((v) => v.verdict !== 'inconclusive' && v.verdict !== 'blocker');

/**
 * The Run's time to test ended before any probe was decided: it ends timed_out as the sweeper ends one (cause ran_too_long,
 * reason `45 min`), with the undecided probes on the page. One that decided some ends with their verdict (reportVerdict).
 */
async function ranTooLong(run: RunScope, t: TestedRun): Promise<RunResult> {
    const { deps, req, canaries } = run;
    deps.log?.info({ msg: 'run.replay.past_deadline', runId: req.runId, decided: t.verdicts.length });
    // It does not wait for its e2e suite, which publishes its own check.
    const probes = redactDeep(t.classified.map(sealProbe), canaries);
    return finishRun(run, 'timed_out', undefined, `${Math.round(RUN_TIMEOUT_MS / 60_000)} min`, { timeoutCause: 'ran_too_long', ...(probes.length ? { probes } : {}) });
}

/** What a cold base's acquire says about a PR's boot failure when it is none of these: the claim never started. */
const INCONCLUSIVE_COLD_SIGNATURES = new Set([
    'skip_bake_unsupported',
    'cell_unavailable',
    'cell_lost',
    'admission_ticket_invalid',
    'admission_ticket_required',
    // Refused before anything started (no host could be made, no cell of that size, isolation, backend or memory): nothing ran.
    'host_unavailable',
    'backend_unavailable',
    'size_unavailable',
    'isolation_unavailable',
    'memory_unavailable',
    'pair_unavailable',
    'no_cell',
    // The repository's source could not be staged for the hub (the product, the forge, the store, the ticket expired): nothing was sent to a cell.
    'source_unavailable',
    'source_expired',
    // No connected cell takes the commits of a SHA-256 repository.
    'sha256_commits_unsupported',
]);

/**
 * The base built cold, to settle a PR boot failure the base's own boot cannot: a base that booted from the bake never ran
 * the build the PR failed. A second base claim on the environment builds from the recipe at the base commit (no bake, no
 * pool machine, no shared image) and is released as soon as it answers; it is never baked, never seeds a cache. In one
 * durable step, so a replay asks nothing again. `fails`: it did not boot either, so the PR's failure is not the PR's;
 * `boots`: the PR's failure stands; `unknown`: nothing was learned (a cell that cannot, no room before the Run's room ended,
 * a lost cell), so the verdict is the one it was. A refusal for room is waited out first (dev 2026-11-30: it answered
 * `unknown` at once, so no PR boot failure was ever attributed).
 */
/** Every blocker of the side is the hub's boot timeout: a fact about time only (no exit, no error of the build). */
const timedOutOnly = (side: Blocked): boolean => side.blockers.length > 0 && side.blockers.every((x) => x.signature === 'boot_timeout');

async function confirmedByColdBase(run: RunScope, prCellId: string | undefined): Promise<'fails' | 'boots' | 'unknown'> {
    const { deps, req } = run;
    return deps.step('confirm:base-cold', async () => {
        let claim: Claim | Blocked;
        try {
            // On a fleet of perRun hosts the cold base has a host to wait for (its own key when the pair is split, runSideOf):
            // a refusal for room is a wait, as for the sides. The end comes from the Run's own clock (durable: this step starts
            // again on a replay), never from now: the Run's ceiling less the boot a cold base needs. No time left, nothing asked.
            const until = Date.parse(run.roomAt ?? run.startedAt.at) + RUN_TIMEOUT_MS - readyTimeoutMinutes('runtime', 'base', req.environment.setupBootMs) * 60_000;
            if (until <= deps.now().getTime()) return 'unknown' as const;
            const waited = await acquireWaitingForRoom(deps.env, acquireRequest(req, 'base', false, deps.canaries.forRun(req), true), {
                until,
                // A cell lost while it built is an answer of its own (`unknown`), never a wait.
                cellLostWaitMs: 0,
                now: deps.now,
                signal: deps.cancellationSignal?.(),
                ...(deps.sleep ? { sleep: deps.sleep } : {}),
            });
            claim = waited.claim;
        } catch (e) {
            if (isCancellation(e)) throw e;
            deps.log?.warn({ msg: 'run.cold_base.unanswered', runId: req.runId, error: (e as Error)?.message });
            return 'unknown' as const;
        }
        if (!isBlocked(claim)) {
            const booted = claim;
            // A cold base on another cell base than the PR's (a pool apply before its host was made) is no comparison either.
            // A base that cannot be read is no comparison either: unknown, never a regression on a guess.
            let mixed: readonly [string, string] | undefined | 'unread';
            try {
                mixed = await readDifferentCellBases(run, booted.cellId, prCellId);
            } catch (e) {
                deps.log?.warn({ msg: 'run.cold_base.cell_base_unread', runId: req.runId, error: (e as Error)?.message });
                mixed = 'unread';
            } finally {
                await deps.env.release(booted.claimId).catch((e) => deps.onReleaseFailed?.(booted.claimId, e as Error));
            }
            if (mixed === 'unread') return 'unknown' as const;
            if (mixed) {
                deps.log?.warn({ msg: 'run.cold_base.cell_base_mismatch', runId: req.runId, coldCellBase: mixed[0], prCellBase: mixed[1] });
                return 'unknown' as const;
            }
            return 'boots' as const;
        }
        const unanswered = claim.blockers.some((x) => INCONCLUSIVE_COLD_SIGNATURES.has(x.signature) || x.kind === 'security_violation' || x.kind === 'capacity');
        return unanswered || isCapacityWait(claim) ? ('unknown' as const) : ('fails' as const);
    });
}

/**
 * The cell bases of two cells of the Run's claims when the fleet recorded both and they differ (runtime_hosts.cell_base of each
 * cell's host): a pool apply between the two hosts put them on different cells. Undefined when they match, when either is
 * unknown (a cell that is no fleet host, a host made before the base was recorded), or when the deps cannot read them.
 */
async function readDifferentCellBases(run: RunScope, a: string, b: string | undefined): Promise<readonly [string, string] | undefined> {
    const { deps, req } = run;
    if (!b || a === b || !deps.claims.cellBasesOf) return undefined;
    const bases = await deps.claims.cellBasesOf(req.organizationId, [a, b]);
    const [ba, bb] = [bases[a], bases[b]];
    return ba && bb && ba !== bb ? ([ba, bb] as const) : undefined;
}

/** readDifferentCellBases as one durable step: a replayed Run reads the same answer. */
async function differentCellBases(run: RunScope, name: string, a: string, b: string | undefined): Promise<readonly [string, string] | undefined> {
    if (!b || a === b || !run.deps.claims.cellBasesOf) return undefined;
    return (await run.deps.step(name, async () => (await readDifferentCellBases(run, a, b)) ?? null)) ?? undefined;
}

/**
 * The base and the PR ran on machines of different cell bases: nothing they did can be compared, so the Run says nothing of
 * the PR. Partly tested with no finding (whatever the PR's boot did), every behavior entry point inconclusive, and a reason that
 * asks for the Run again (the next one gets two hosts of the pool's one base). The bases go to the log, not to the PR.
 */
async function mixedCellBases(run: RunScope, b: BootedSides, bases: { base: string; pr: string }): Promise<RunResult> {
    const { deps, req } = run;
    deps.log?.warn({ msg: 'run.boot.cell_base_mismatch', runId: req.runId, baseCellBase: bases.base, prCellBase: bases.pr });
    await dropEarlyPlan(run);
    const analysis = await diffAnalysisOf(run);
    const ids = await deps.step('uncovered:cell-bases', async () => {
        const ids = behaviorEntryPointIds(analysis);
        await deps.projection.upsert(req.runId, { uncoveredEntryPoints: ids, uncovered: uncoveredNotCompared(ids), ...coldBuildOf(b) });
        return ids;
    });
    const decided = decideRunVerdict({ entryPoints: ids, probes: [] });
    const verdict = { ...decided, verdictState: 'partly_tested' as const, forcedNeutral: [...decided.forcedNeutral, CELL_BASES_DIFFER] };
    return finishRun(run, 'partly_tested', verdict, `${CELL_BASES_DIFFER} (a cell update reached one side's machine and not the other's): nothing was compared; run it again`);
}

const CELL_BASES_DIFFER = 'the base and the PR ran on different cell versions';

/** The hosts the PR claim's failure bundle says the proxy denied it (the cell's own record, never its log); a platform-denied host is no host to approve. */
const bundleDeniedOf = (pr: Blocked): Array<{ side: 'pr'; host: string }> =>
    pr.blockers.flatMap((b) => (b.bundle?.deniedEgress ?? []).filter((d) => !d.platform).map((d) => ({ side: 'pr' as const, host: d.host })));

/**
 * A PR side the egress proxy stopped while the base booted: partly tested,
 * with every behavior entry point blocked by the denied host, the "approve
 * this host" card as the boot failure, and a check that needs action
 * whatever the org's fallback (decideRunVerdict prEgressDenied).
 */
async function prBootDenied(run: RunScope, b: BootedSides, pr: Blocked, hosts: string[], proofKind: SideOutcomeKind): Promise<RunResult> {
    const { deps, req } = run;
    deps.log?.info({ msg: 'run.boot.egress_denied', runId: req.runId, proofKind });
    const analysis = await diffAnalysisOf(run);
    const ids = await deps.step('uncovered:pr-egress', async () => {
        const ids = behaviorEntryPointIds(analysis);
        const first = pr.blockers[0] ?? { kind: 'external_service', signature: 'external_service:egress', message: '' };
        const alias = blockerAliasOf(first);
        const bootFailure = deniedHostsBootFailureOf({
            blocker: first,
            hosts,
            at: b.booted.pr.readyAt,
            clean: (text) => redactCanaries(redactPatterns(text).text, run.canaries),
            ...(alias ? { alias } : {}),
            ...(req.pullRequest.fork === true ? { fork: true } : {}),
        });
        const blocker = { kind: bootFailure.kind };
        await deps.projection.upsert(req.runId, { uncoveredEntryPoints: ids, uncovered: uncoveredByBoot(ids, blocker), bootFailure, ...coldBuildOf(b) });
        return ids;
    });
    return finishRun(run, 'partly_tested', decideRunVerdict({ entryPoints: ids, probes: [], prEgressDenied: hosts }), `the egress proxy denied the PR's machine ${hosts.join(', ')}; not attributed to the PR`);
}

/** The agent's plan (or the external finding's), once both claims are still alive. */
async function planProbes(
    run: RunScope,
    ready: ReadySides,
    behavior: TestedRun['entryPoints'],
    providedPlan: AgentPlan | undefined,
    securityOf: (claimId: string) => Promise<string | undefined>,
): Promise<AgentPlan> {
    const { deps, req, tally } = run;
    const { base, pr } = ready;
    await phase(deps, req, 'agent', { entryPoints: behavior.map((e) => e.id) });
    // The plan made while the PR booted, when there is one; else planned now, as before.
    const early = run.early;
    run.early = undefined;
    const made = early ? await early.result : undefined;
    // A plan stopped after some rounds answered still spent their tokens.
    if (made?.kind === 'aborted') addTokens(tally, made.spent);
    if (made?.kind === 'planned' && made.firstBaseRounds) run.firstBaseRounds = made.firstBaseRounds;
    const planned =
        made?.kind === 'planned'
            ? made.plan
            : await run.span('runtime.run.agent')(() =>
                  deps.step('agent:plan', async (): Promise<AgentPlan | ClaimLeaseFailed> => {
                      for (const side of ['base', 'pr'] as const) {
                          const claimFailure = await checkClaimLease(deps.env, side === 'base' ? base.claimId : pr.claimId, 'runtime', { side, securityOf });
                          if (claimFailure) return { claimFailure };
                      }
                      if (providedPlan) return providedPlan;
                      return planOrReuse(run, base, behavior, () => deps.agent.plan(agentPlanInput(run, base, behavior, deps.cancellationSignal?.())));
                  }),
              );
    if ('claimFailure' in planned) throwClaimLeaseFailure(planned.claimFailure);
    // The marker survives DBOS JSON checkpoint recovery; throw outside its step.
    if (planned.securityViolation) throw new SecurityViolationError(planned.securityViolation.side, planned.securityViolation.signature);
    const explored = planned.exploration ?? [];
    // The output's head goes to the plan block only: `exploration` stays what ran and how it ended.
    const exploration = explored;
    addTokens(tally, planned.usage);
    // The planner's own count; reportVerdict adds the intent probes and kept checks (tallyProbeCounts).
    tally.probesPlanned = planned.probes.length;
    tally.plannerProbesPlanned = planned.probes.length;
    tally.explored = planned.explored;
    tally.exploreFailed = exploration.filter((c) => c.failed).length;
    if (exploration.length) await deps.step('agent:exploration', async () => deps.projection.upsert(req.runId, { exploration }));
    const plan = planReportOf(planned, run.canaries);
    await deps.step('agent:plan:report', async () => deps.projection.upsert(req.runId, { plan }));
    return planned;
}

/**
 * The Run's plan: an earlier Run's accepted plan for the same head, base,
 * environment, entry points and planner version (plan-reuse.ts), else a new
 * one, keyed so a later Run can take it. Inside the plan step, so a resumed
 * workflow reads what it chose.
 */
async function planOrReuse(run: RunScope, base: Claim, behavior: TestedRun['entryPoints'], make: () => Promise<AgentPlan>): Promise<AgentPlan> {
    const { deps, req } = run;
    // Before the key and the planner: an account the machine cannot receive is not one the plan may count on.
    const undelivered = new Set(run.roles?.withholdUndelivered(base));
    const key = planReuseKey({
        headSha: req.pullRequest.headSha,
        baseSha: req.pullRequest.baseSha,
        environmentId: req.environment.environmentId,
        entryPoints: behavior.map((e) => e.id),
        targets: req.environment.expose,
        plannerVersion: TEST_PLANNER_VERSION,
        recipe: req.environment.recipe?.content,
        pullRequest: statedByAuthor(req),
        ...(base.holdsAppSecret ? { holdsAppSecret: true } : {}),
        // The accounts the planner is told (names, never a value or a reference): one added since makes a new plan.
        accounts: {
            roles: Object.entries(req.configuredRoles ?? {})
                .filter(([name]) => !undelivered.has(name))
                .map(([name, r]): [string, string, string, string?] => [name, r.service, r.header, ...(r.scheme ? [r.scheme] : [])] as [string, string, string, string?])
                .sort((a, b) => a[0].localeCompare(b[0])),
            logins: Object.keys(req.configuredLogins ?? {}).filter((name) => !undelivered.has(name)).sort(),
        },
    });
    const past = deps.pastPlans
        ? await deps.pastPlans
              .find({ organizationId: req.organizationId, repositoryId: req.repository.id, prNumber: req.pullRequest.number, runId: req.runId, headSha: req.pullRequest.headSha, baseSha: req.pullRequest.baseSha, environmentId: req.environment.environmentId, key })
              .catch((e: Error) => {
                  deps.log?.warn({ msg: 'run.plan.reuse_failed', runId: req.runId, error: e.message });
                  return undefined;
              })
        : undefined;
    if (past) {
        deps.log?.info({ msg: 'run.plan.reused', runId: req.runId, from: past.runId, probes: past.plan.probes.length });
        // The plan only: what its Run explored, spent or saw on base stays that Run's.
        const { exploration: _e, browserExploration: _b, recon: _r, usage: _u, ...plan } = past.plan;
        return { ...plan, explored: 0, exploration: [], usage: { inputTokens: 0, outputTokens: 0 }, reuseKey: key, plannerVersion: TEST_PLANNER_VERSION, reusedFrom: past.runId };
    }
    const made = await make();
    return { ...made, reuseKey: key, plannerVersion: TEST_PLANNER_VERSION };
}

/** What the planner is told beside the diff: the author's words (statedByAuthor) and the recipe the app boots with. */
function plannerContext(req: RuntimeRunRequested): Pick<Parameters<RunDeps['agent']['plan']>[0], 'pullRequest' | 'howItRuns'> {
    const pullRequest = statedByAuthor(req);
    const { path, content } = req.environment.recipe ?? {};
    const parsed = content ? parseRecipe(content) : undefined;
    const notes = parsed?.ok ? parsed.recipe.notes : undefined;
    return { ...(pullRequest ? { pullRequest } : {}), ...(path && content ? { howItRuns: { recipePath: path, recipe: content, ...(notes ? { notes } : {}) } } : {}) };
}

/** The title and what the author wrote in the description: never Kody's summary, never a linked task (run-plan.ts pullRequest). */
function statedByAuthor(req: RuntimeRunRequested): { title?: string; description?: string } | undefined {
    const title = req.pullRequest.title?.trim();
    const description = authorTextOf(req.pullRequest.description);
    return title || description ? { ...(title ? { title } : {}), ...(description ? { description } : {}) } : undefined;
}

/** What the agent plans from: the diff, the base machine it may explore, the Run's canaries and evidence. */
function agentPlanInput(run: RunScope, base: Claim, behavior: TestedRun['entryPoints'], signal: AbortSignal | undefined): Parameters<RunDeps['agent']['plan']>[0] {
    const { deps, req, canaries } = run;
    if (startedHere.get(req)?.has(base.claimId)) run.roles?.noteStartedHere(base.claimId);
    // The planner's retries stop before the Run's 45 minutes, and before the base machine's hard ceiling.
    const deadline = Math.min(Date.parse(run.roomAt ?? run.startedAt.at) + RUN_TIMEOUT_MS, Date.parse(base.hardExpiresAt));
    return {
        signal,
        ...(Number.isFinite(deadline) ? { deadline } : {}),
        runId: req.runId,
        attempt: req.attempt,
        organizationId: req.organizationId,
        runToken: req.runToken,
        entryPoints: behavior,
        diffSummary: req.diff.map((d) => `--- ${d.path}\n${d.patch}`).join('\n'),
        ...plannerContext(req),
        files: req.diff.flatMap((d) => (d.content ? [{ path: d.path, content: d.content }] : [])),
        baseClaimId: base.claimId,
        canaries,
        // A fork's or a bot's diff steers the planner: it runs no command and no browser on the base machine, which holds the org's secrets.
        ...(unreviewedPullRequest(req) ? { unreviewed: true } : {}),
        ...(base.capabilities ? { baseCapabilities: base.capabilities } : {}),
        ...(base.holdsAppSecret ? { holdsAppSecret: true } : {}),
        ...accessOf(run),
        ...signInOf(run, base),
        targets: req.environment.expose,
        ...(run.roles ? { roles: run.roles } : {}),
        ...(deps.evidence ? { evidence: { ...runEvidence(deps, req, 'exploration')!, canaries } } : {}),
    };
}

const firstSide = (r: AcquireTry): FirstSide => ('claim' in r && !isBlocked(r.claim) ? { ready: r.claim } : {});

/**
 * The base claim's half of acquiredImagePin: a concrete image, the requested
 * one unless the Run asked for the latest. A base that fails it ends the Run
 * before any test (#2505), so nothing is planned on it early.
 */
const baseImagePinned = (requested: string, base: Claim) => {
    const imageId = base.manifest.imageId;
    return !!imageId?.trim() && imageId !== LATEST_IMAGE && (requested === LATEST_IMAGE || requested === imageId);
};

/**
 * Starts the plan made while the PR side boots (early-plan.ts): one step, at
 * its fixed place right after the two first acquires. The entry points are
 * the diff's, as testSides derives them.
 */
/**
 * The PR comment moves to "Started main" when main is up, not when both sides
 * are: a PR that builds for minutes left "Starting main and this pull request
 * … usually ~2 min" on the PR all that time (demo-kodus-ai#1).
 * Started in the same tick as the two first acquires (bootBoth's onFirst), so
 * the step has a fixed place; true when it published.
 */
function announceMainUp(run: RunScope, base: Promise<AcquireTry>, bootingAt: string, estimates: PhaseEstimates | undefined): Promise<boolean> {
    const { deps, req, startedAt } = run;
    if (req.trigger === 'simulate' || req.trigger === 'external_finding') return Promise.resolve(false);
    return deps
        .step('publish:progress:applying:main-up', async () => {
            // base's failure reaches the workflow through bootBoth; only its result matters here.
            const r = await observed(base);
            if (!r || !('claim' in r) || isBlocked(r.claim)) return false;
            const bootMs = Math.max(0, Date.parse(r.readyAt) - Date.parse(bootingAt) - (r.waitedMs ?? 0));
            await deps.publisher
                .request({
                    runId: req.runId,
                    attempt: req.attempt,
                    kind: 'comment',
                    key: publishKey(req.runId, req.attempt, 'comment', 'applying'),
                    correlationId: req.correlationId,
                    progress: { phase: 'applying', requestedAt: req.requestedAt, startedAt: startedAt.at, ...(req.trigger ? { trigger: req.trigger } : {}), bootMs, ...(estimates ? { estimates } : {}) },
                })
                .catch((e) => deps.log?.warn({ msg: 'run.progress_publish_failed', runId: req.runId, phase: 'applying', error: safeFailure(e) }));
            return true;
        })
        .catch(() => false);
}

function startEarlyPlan(run: RunScope, first: { base: Promise<AcquireTry>; pr: Promise<AcquireTry> }): void {
    const { deps, req } = run;
    const abort = new AbortController();
    // Every Run reads its diff before anything boots (endBeforeBoot): the analysis is there.
    if (!run.diff) throw new Error('the diff analysis runs before the early plan');
    const behavior = run.diff.entryPoints.filter((e) => e.kind !== 'dependency_surface');
    const result = deps.step('agent:plan:early', () =>
        planWhileThePrBoots({
            // A thrown acquire (a cancellation, a lost cell) reaches the workflow through bootBoth; here it is no claim.
            base: first.base
                .then(firstSide)
                .then((b): FirstSide => (b.ready && baseImagePinned(req.environment.imageId, b.ready) ? b : {}))
                .catch((): FirstSide => ({})),
            pr: first.pr.then(firstSide).catch((): FirstSide => ({})),
            ...(deps.env.progress
                ? {
                      prBuildStarted: async () => {
                          // Progress is best effort: unreadable reads as "not started yet", so the plan waits for the next look.
                          const p = await settled(deps.env.progress!({ organizationId: req.organizationId, idempotencyKey: acquireKey(req, 'pr') }), 'acquire_progress', { runId: req.runId }, null);
                          return !!p && prBuildBegun(p.phases);
                      },
                  }
                : {}),
            leasesHeld: async (base, pr) => {
                const securityOf = async (claimId: string) => (await deps.claims.securityViolations(req.organizationId, [claimId]))[0]?.signature;
                for (const [side, claim] of [['base', base], ['pr', pr]] as const) {
                    if (claim && (await checkClaimLease(deps.env, claim.claimId, 'runtime', { side, securityOf }))) return false;
                }
                return true;
            },
            plan: (base, signal) => {
                // Read inside the step: the workflow's cancellation is the running step's.
                const cancel = deps.cancellationSignal?.();
                return planOrReuse(run, base, behavior, () => deps.agent.plan(agentPlanInput(run, base, behavior, cancel ? AbortSignal.any([signal, cancel]) : signal)));
            },
            whileThePrBoots: (plan, base, prAnswered, signal) => baseAhead(run, first.base, plan, base, prAnswered, signal),
            signal: abort.signal,
        }),
    );
    // Awaited where it is taken or dropped; never an unhandled rejection meanwhile.
    void observed(result);
    run.early = { result, abort };
}

/**
 * Each planned probe's first base round, in plan order, while the PR side has
 * not answered (early-plan.ts, review P1): on the base claim the early plan
 * explored, its image and its round snapshot, with the stepIds the replay
 * would give them. Stops at the first round the replay must play itself (a
 * claim that failed its lease check, a round that threw) and after a round
 * that halts the Run (a canary, a security violation), which the replay then
 * applies. The replay takes them only on that same claim, image and snapshot.
 */
async function baseAhead(run: RunScope, firstBase: Promise<AcquireTry>, plan: AgentPlan, base: Claim, prAnswered: () => boolean, signal: AbortSignal): Promise<FirstBaseRounds | undefined> {
    const { deps, req, canaries } = run;
    if (!plan.probes.length || !base.manifest.imageId) return undefined;
    // firstBase's failure reaches the workflow through bootBoth.
    const booted = await observed(firstBase);
    const roundSnapshotId = booted && 'claim' in booted ? booted.roundSnapshotId : undefined;
    const baseReadyAt = booted && 'claim' in booted ? Date.parse(booted.readyAt) : undefined;
    const securityOf = async (claimId: string) => (await deps.claims.securityViolations(req.organizationId, [claimId]))[0]?.signature;
    const rounds: RoundOut[] = [];
    for (const [index, planned] of plan.probes.entries()) {
        if (signal.aborted || prAnswered()) break;
        let out: RoundOut;
        try {
            out = await playFirstBaseRound({
                run: { runId: req.runId, attempt: req.attempt },
                index,
                // The Run's drawn identifiers in place of their tokens, as the base claim set them (S-36).
                probe: withRunIdentity(planned.probe, base.identity),
                assertions: planned.assertions,
                ...(planned.given ? { given: givenWithRunIdentity(planned.given, base.identity) } : {}),
                securityOf,
                baseClaimId: base.claimId,
                pinnedImageId: base.manifest.imageId,
                ...(baseReadyAt === undefined ? {} : { baseReadyAt }),
                ...(roundSnapshotId ? { rounds: { base: roundSnapshotId } } : {}),
                env: deps.env,
                canaries,
                ...(run.roles ? { roles: run.roles } : {}),
                ...(req.environment.ready ? { ready: req.environment.ready } : {}),
                ...(deps.evidence ? { evidence: runEvidence(deps, req, 'probe') } : {}),
            });
        } catch {
            break;
        }
        if ('claimFailure' in out || 'pastDeadline' in out) break;
        rounds.push(out);
        if (out.leaked || out.violation) break;
    }
    deps.log?.info({ msg: 'run.replay.base_ahead', runId: req.runId, rounds: rounds.length, probes: plan.probes.length });
    return { claimId: base.claimId, imageId: base.manifest.imageId, ...(roundSnapshotId ? { roundSnapshotId } : {}), rounds };
}

/** Stops the plan made while the PR booted and waits for its step to end; its result, if it planned, stays usable. */
async function stopEarlyPlan(run: RunScope): Promise<void> {
    if (!run.early) return;
    run.early.abort.abort();
    // Waited for only; its failure, if any, reaches the Run where planProbes takes the result.
    await observed(run.early.result);
}

/**
 * The PR side will not be tested: the plan made while it booted is stopped,
 * and a plan it finished is recorded on the Run as unused, with its tokens,
 * so what the overlap cost is never hidden, and with its plan block (what it
 * would have sent, the candidates it was shown, what it could not prove), so
 * a plan with no probe still says why.
 */
async function dropEarlyPlan(run: RunScope): Promise<void> {
    const early = run.early;
    if (!early) return;
    run.early = undefined;
    early.abort.abort();
    // The PR side is not tested: a plan that failed has nothing to record, as one that was stopped.
    const made = await settledCleanup(early.result, 'early_plan_result', { runId: run.req.runId });
    if (made?.kind === 'aborted') addTokens(run.tally, made.spent);
    if (made?.kind !== 'planned') return;
    const { deps, req, tally } = run;
    const usage = made.plan.usage ?? { inputTokens: 0, outputTokens: 0 };
    addTokens(tally, made.plan.usage);
    await deps.step('agent:plan:unused', async () => {
        const unusedPlan = { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, probes: made.plan.probes.length };
        await deps.projection.upsert(req.runId, { unusedPlan, plan: planReportOf(made.plan, run.canaries) });
        deps.log?.info({ msg: 'run.plan.unused', runId: req.runId, ...unusedPlan });
    });
}

/**
 * What the intent author reads (docs/runtime/intent-oracle.md §3): the PR's text, the diff's HTTP routes and the
 * planner's requests to them as templates (their shape only) and the pages and selectors its browser probes read
 * (`pageTemplatesOf`, never the text they expected), never the diff's content.
 */
function intentAuthorInput(req: RuntimeRunRequested, behavior: EntryPoint[], target: { service: string; port: number }, planned: AgentPlan['probes']): IntentAuthorInput {
    const routes = new Map<string, boolean>();
    for (const e of behavior) if (e.kind === 'http_route') routes.set(e.id, (routes.get(e.id) ?? false) || e.added === true);
    return {
        ...(req.pullRequest.title ? { title: req.pullRequest.title } : {}),
        ...(req.pullRequest.description ? { description: req.pullRequest.description } : {}),
        ...(req.pullRequest.linkedTasks?.length ? { linkedTasks: req.pullRequest.linkedTasks } : {}),
        entryPoints: [...routes].map(([id, added]) => ({ id, ...(added ? { added } : {}) })),
        target,
        ...(req.environment.expose.filter((e) => e.kind === 'http').length > 1 ? { severalTargets: true } : {}),
        servedRoutes: servedRoutesOf(planned, [...routes.keys()]),
        ...requestTemplatesIn(planned, [...routes.keys()]),
        ...pageTemplatesIn(planned),
    };
}

const pageTemplatesIn = (planned: AgentPlan['probes']) => {
    const pageTemplates = pageTemplatesOf(planned);
    return pageTemplates.length ? { pageTemplates } : {};
};

const requestTemplatesIn = (planned: AgentPlan['probes'], routes: string[]) => {
    const requestTemplates = requestTemplatesOf(planned, routes);
    return requestTemplates.length ? { requestTemplates } : {};
};

/**
 * The intent author, from the plan on and beside the replay, in the step
 * `intent:author`: probes written from the PR's description and linked tasks.
 * It reads nothing the replay finds, and the replay needs nothing of it before
 * its own probes (replayIntentProbes), so the Run waits for it only there.
 * The org's switch off, no HTTP target, or a PR that states nothing: no step
 * and no turn. A failed turn leaves the Run with its base comparison only.
 */
async function authorIntent(run: RunScope, t: TestedRun, behavior: EntryPoint[], halted: AbortSignal): Promise<void> {
    const { deps, req, tally } = run;
    const none = (state: NonNullable<TestedRun['intentChecks']>['state']) => (t.intentChecks = { state, probes: 0, dropped: 0 });
    const author = deps.intentAuthor;
    if (req.intentChecks === false || !author) return void none('off');
    const target = req.environment.expose.find((e) => e.kind === 'http');
    if (!target) return void none('unavailable');
    const input = intentAuthorInput(req, behavior, { service: target.service, port: target.port }, t.plan.probes);
    if (!hasStatedIntent(input)) return void none('no_stated_intent');
    const out = await run.span('runtime.run.intent_author')(() =>
        deps.step('intent:author', async () => {
            // Read inside the step: the workflow's cancellation is the running step's.
            const cancel = deps.cancellationSignal?.();
            const authored = await author.author(
                input,
                { runId: req.runId, organizationId: req.organizationId, runToken: req.runToken },
                // The repair turn starts only while the Run is neither stopped nor out of time.
                { signal: cancel ? AbortSignal.any([halted, cancel]) : halted, ...(run.deadlineAt !== undefined ? { deadlineAt: run.deadlineAt, now: () => deps.now().getTime() } : {}) },
            );
            // Counts only, from inside the step so a resumed workflow never logs it twice.
            if (authored.status === 'authored' && authored.repair) deps.log?.info({ msg: 'run.intent.repair', runId: req.runId, ...authored.repair });
            return authored;
        }),
    );
    if (out.status !== 'authored') {
        if (out.status === 'unavailable') deps.log?.warn({ msg: 'run.intent.author_unavailable', runId: req.runId, reason: out.reason });
        t.intentChecks = { state: out.status === 'unavailable' ? 'unavailable' : 'no_stated_intent', version: out.version, probes: 0, dropped: 0 };
        return;
    }
    addTokens(tally, out.usage);
    t.intentProbes = out.probes;
    t.intentRules = out.rules ?? [];
    t.browserIntents = out.browserIntents ?? [];
    t.intentChecks = { state: 'checked', version: out.version, probes: out.probes.length, dropped: out.dropped.length };
    // The reasons are the checks' own (checkIntentProbes), never the PR's text: what a later look at a missed bug needs (kr-shop #15).
    deps.log?.info({
        msg: 'run.intent.authored',
        runId: req.runId,
        probes: out.probes.length,
        rules: t.intentRules.length,
        pages: t.browserIntents.length,
        dropped: out.dropped.length,
        ...(out.dropped.length ? { droppedReasons: out.dropped.map((d) => d.reason) } : {}),
        // Numbers only: an answer cut at its budget (cut) or prose (json false) is why a Run got no intent probe.
        ...(out.turns ? { turns: out.turns } : {}),
    });
}

/** What a probe sends, as the classifier reads it: never its headers (a credential may be there), purpose or expectation (the planner read the diff). */
const sentBy = ({ spec }: Probe): unknown =>
    spec.kind === 'http' ? { method: spec.method, path: spec.path, ...(spec.body ? { body: clipChars(spec.body, 2_000) } : {}) } : spec.kind === 'browser' ? { browserSteps: spec.steps } : undefined;

/** As text, credential patterns redacted before it reaches the model. A canary stays: the gateway meets it and stops the Run. */
const redactedText = (value: unknown) => (value === undefined ? undefined : redactPatterns(JSON.stringify(value)).text);

/** The classifier held to its part of the Run's reserve: a turn that has not answered by then leaves the finding `uncertain`, and the Run still publishes. */
function withinReserve({ deps, deadlineAt }: RunScope): RunDeps['intent'] {
    if (deadlineAt === undefined) return deps.intent;
    return {
        classify: (finding, ctx) =>
            untilDeadline<IntentDecision>(
                { deadlineAt: deadlineAt + RUN_CLASSIFY_GRACE_MS, now: () => deps.now().getTime() },
                () => deps.intent.classify(finding, ctx),
                () => ({ intent: 'uncertain', reason: "the Run's time ended before the intent classifier answered", unanswered: true }),
                () => false,
            ),
    };
}

/** A finding the diff already explains is intended: no classifier turn is spent on it. */
const needsIntent = (v: ProbeVerdict) => v.verdict === 'finding' && v.intent !== 'intended';

/**
 * Intent: the repository tests the agent named run on both sides as internal
 * evidence, then each finding is classified apart from the agent. It only
 * downgrades. An external finding's plan is never classified: its findings
 * stay uncertain.
 */
async function classifyFindings(run: RunScope, ready: ReadySides, t: TestedRun, providedPlan: AgentPlan | undefined, securityOf: (claimId: string) => Promise<string | undefined>, opts: { tests?: boolean } = {}): Promise<void> {
    const { deps, req, canaries, tally } = run;
    // Not on a Run that stopped early (a side unreachable, the deadline): the repository tests would play on machines that do not answer.
    const tests = opts.tests === false ? [] : (t.plan.tests ?? []);
    if (tests.length) {
        t.testRuns = await runPlannedTests({
            securityOf,
            run: { runId: req.runId, attempt: req.attempt },
            tests,
            pinnedImageId: ready.pinnedImageId,
            rounds: ready.rounds,
            claims: { base: ready.base.claimId, pr: ready.pr.claimId },
            env: deps.env,
            step: deps.step,
            canaries,
            ...(run.roles ? { roles: run.roles } : {}),
            // A fork's or a bot's diff chose these commands: none of them runs on the base machine, which holds the org's secrets.
            ...(unreviewedPullRequest(req) ? { unreviewed: true } : {}),
            ...(run.deadlineAt !== undefined ? { deadlineAt: run.deadlineAt, now: () => deps.now().getTime() } : {}),
            ...(deps.evidence ? { evidence: runEvidence(deps, req, 'test') } : {}),
        });
    }
    const { verdicts } = t;
    if (providedPlan) {
        t.classified = verdicts.map((v) => (v.verdict === 'finding' ? { ...v, intent: 'uncertain' as const } : v));
    } else if (verdicts.some(needsIntent)) {
        t.classified = await run.span('runtime.run.intent')(async () => {
            await phase(deps, req, 'intent', { findings: verdicts.filter(needsIntent).length, tests: t.testRuns.length });
            return classifyIntents({
                verdicts,
                ctx: {
                    runId: req.runId,
                    organizationId: req.organizationId,
                    runToken: req.runToken,
                    diff: req.diff.map((d) => ({ path: d.path, patch: d.patch })),
                    sources: intentSourcesOf(req.pullRequest),
                    requests: new Map([...t.plan.probes, ...t.intentProbes].map((p) => [p.probe.id, redactedText(sentBy(p.probe))])),
                    serverErrors: new Set(t.allSteps.filter((s) => s.side === 'pr' && Number(s.fields.status) >= 500).map((s) => s.probeId)),
                    tests: t.testRuns,
                },
                classifier: withinReserve(run),
                step: deps.step,
                onUsage: (u) => addTokens(tally, u),
            });
        });
    }
}

/**
 * testing: plan, replay and classify. A canary crossing a boundary, or a
 * security violation the cell reported, halts the Run: no more probes and no
 * more LLM calls; the gate closes with the steps already recorded
 * (unverified points stay partly tested).
 */
async function testSides(run: RunScope, ready: ReadySides, providedPlan: AgentPlan | undefined): Promise<TestedRun> {
    const { deps, req, startedAt, ctx } = run;
    // The same 45 min the sweeper counts (runPastLimit), from records a replay reads back: never the process clock. The tests stop
    // RUN_REPORT_RESERVE_MS before it: a Run still testing at the 45 min is cancelled by the sweeper, and what it decided is lost.
    run.deadlineAt = Date.parse(run.roomAt ?? startedAt.at) + RUN_TIMEOUT_MS - RUN_REPORT_RESERVE_MS;
    await transition(deps, req, 'testing');
    const testingAt = await deps.step('testing:at', async () => deps.now().getTime());
    await progress(deps, req, startedAt.at, 'testing', { bootMs: ready.baseMs, applyMs: ready.applyMs });
    // An account either side's machine cannot receive is withheld on both: signed in on one side only would read as a regression.
    run.roles?.withholdUndelivered(ready.base);
    const undelivered = run.roles?.withholdUndelivered(ready.pr) ?? [];
    if (undelivered.length)
        await deps.step('roles:undelivered', async () => {
            deps.log?.warn({ msg: 'run.roles.undelivered', runId: req.runId, accounts: undelivered.length });
            await deps.projection.upsert(req.runId, { undeliveredAccounts: undelivered });
        });
    const { entryPoints } = await diffAnalysisOf(run);
    const behavior = entryPoints.filter((e) => e.kind !== 'dependency_surface');
    const verdicts: ProbeVerdict[] = [];
    const t: TestedRun = {
        entryPoints,
        dependency: entryPoints.filter((e) => e.kind === 'dependency_surface'),
        verdictEntryPoints: behavior.map((e) => e.id),
        plan: { probes: [], tests: [], claims: [], rejected: [], cannotProve: [], explored: 0 },
        verdicts,
        allSteps: [],
        testRuns: [],
        classified: verdicts,
        testingAt,
        kept: [],
        intentProbes: [],
        intentRules: [],
        browserIntents: [],
    };
    const securityOf = async (claimId: string) => (await deps.claims.securityViolations(req.organizationId, [claimId]))[0]?.signature;
    const halt = new AbortController();
    let intent: Promise<void> | undefined;
    try {
        const loginDigest = loginDigestOf(req);
        attachLogins(run, ready.base);
        t.plan = await planProbes(run, ready, behavior, providedPlan, securityOf);
        // An external finding's plan is closed: no intent of the PR's text is checked on it.
        // Its step starts here, before the replay's, so a resumed workflow numbers them alike; it is awaited before its own probes.
        if (!providedPlan) void observed((intent = authorIntent(run, t, behavior, halt.signal)));
        // The kept checks play after the plan's probes (none on an external finding's closed plan): the replay phase counts them.
        if (run.roles && deps.loginScripts) {
            // A role that cannot sign in on either side is withheld on both: its probes are not sent (probe_not_sent, with the closed code).
            // A role only a given request names needs its script too: the request is played (signed in) before the probe.
            const used = t.plan.probes.flatMap((p) => [
                ...[(p as { probe?: { spec?: { role?: string } } }).probe?.spec?.role ?? (p as { spec?: { role?: string } }).spec?.role ?? []].flat(),
                ...((p as { given?: ReadonlyArray<{ role?: string }> }).given ?? []).flatMap((g) => g.role ?? []),
            ]);
            const logins = { roles: run.roles, used, scripts: deps.loginScripts, scope: { organizationId: req.organizationId, environmentId: req.environment.environmentId }, recipeDigest: loginDigest };
            if (!providedPlan) await noteDroppedLogins(logins);
            // Learn first, on the BASE claim only, a role whose stored script is missing or stale; a fork's or a bot's Run has no roles at all.
            if (used.length && (deps.loginModel || deps.loginLoop))
                await learnUsedLogins(run, ready, used, loginDigest);
            if (used.length)
                await precheckLogins({ ...logins, env: deps.env, claims: { base: ready.base.claimId, pr: ready.pr.claimId }, runId: req.runId, attempt: req.attempt, ...(deps.log ? { log: deps.log } : {}),
                    // Each sign-in waits up to its own timeout: a stopped or late Run does not start the next role's.
                    stopped: () => deps.cancellationSignal?.()?.aborted === true || (run.deadlineAt !== undefined && deps.now().getTime() >= run.deadlineAt) });
        }
        await replayProbes(run, ready, t, behavior, securityOf, providedPlan ? 0 : (req.keptChecks?.length ?? 0));
        // A side that never answers stops the replay (the kept checks and intent probes would only wait for it), but what the probes
        // before the cutoff decided is still classified: a finding does not keep its default 'unintended'.
        if (!t.unreachable && !providedPlan) await replayKeptChecks(run, ready, t, securityOf);
        await intent;
        if (!t.unreachable) await replayIntentProbes(run, ready, t, securityOf);
        await classifyFindings(run, ready, t, providedPlan, securityOf, { tests: !t.unreachable });
    } catch (e) {
        // A stopped replay spends no more on the author's turn; what it did is still told in the report.
        halt.abort();
        // Awaited whatever stopped the replay: a rethrown error must not leave its step writing after the Run ended.
        if (intent) await observed(intent);
        if (e instanceof SecurityViolationError) {
            ctx.securityViolation = { side: e.side, signature: e.signature };
        } else if (e instanceof RunDeadlineError) {
            t.pastDeadline = true;
        } else {
            const site = canaryLeakSite(e);
            if (!site) throw e;
            t.leak = site;
        }
        t.classified = verdicts;
        // The Run's own time ended: the findings decided so far are still classified (no planned tests, no more probes), as the report carries them.
        if (t.pastDeadline && verdicts.some(needsIntent)) {
            try {
                await classifyFindings(run, ready, t, providedPlan, securityOf, { tests: false });
            } catch (c) {
                if (isCancellation(c)) throw c;
                deps.log?.warn({ msg: 'run.intent.past_deadline_failed', runId: req.runId, error: (c as Error)?.message });
            }
        }
    }
    // The intent probes and kept checks that reached a verdict, counted apart (probesPlanned sums every kind: tallyProbeCounts).
    const keptIds = new Set(t.kept.flatMap((k) => (k.probeId ? [k.probeId] : [])));
    run.tally.probesIntent = verdicts.filter((v) => v.source === 'intent').length;
    run.tally.probesKept = verdicts.filter((v) => keptIds.has(v.probeId)).length;
    return t;
}

/**
 * After the probes, which of the PR's changed executable lines the PR claim ran (claim.exercised),
 * in one step. Absent when the diff has none or the Run stopped early. A cell that gives no answer
 * (or a malformed one) never fails the Run: the summary reads not measured and the verdict stays.
 */
async function exercisedOnPr(run: RunScope, pr: Claim, ofOthers: readonly { path: string }[]): Promise<ReportExercised | undefined> {
    const { deps, req, ctx } = run;
    if (ctx.stoppedEarly) return undefined;
    // The lines of a file another environment tests are not ones this machine was meant to run.
    const elsewhere = new Set(ofOthers.map((f) => f.path));
    const files = (await diffAnalysisOf(run)).executable.filter((f) => !elsewhere.has(f.path));
    if (!files.length) return undefined;
    // The org's setting the request carries (snapshotted when the Run was asked), else the worker's.
    const threshold = (req.exercisedLinesThresholdPercent ?? deps.exercisedLinesThresholdPercent ?? DEFAULT_EXERCISED_LINES_THRESHOLD_PERCENT) / 100;
    return deps.step('exercised', async () => {
        const request = ExercisedRequestSchema.safeParse({ files });
        let answer: ExercisedResult | undefined;
        if (request.success) {
            try {
                answer = await deps.requestExercised?.(pr, request.data);
            } catch (e) {
                if (isCancellation(e)) throw e;
            }
        }
        const valid = answer ? ExercisedResultSchema.safeParse(answer) : undefined;
        const result = valid?.success ? valid.data : undefined;
        return { summary: exercisedSummaryOf(result, threshold), files: result?.files ?? [] };
    });
}

/** reporting: the egress the cell blocked, the Run's verdict and reproduction, and its end. */
async function reportVerdict(run: RunScope, ready: ReadySides, t: TestedRun): Promise<RunResult> {
    const { deps, req, canaries, ctx, tally, startedAt } = run;
    const { base, pr } = ready;
    const { plan, verdicts, allSteps } = t;
    let leak = t.leak;
    const unverifiedClaims = markUnbackedClaims(plan.claims, allSteps).filter((c) => !c.backedByProbe);
    // Only a leak or a security violation stops the suite; an unreachable side only ends the replay (the suite uses its own hosts).
    // So does the Run's time: what was decided is its verdict, what was not is `not_reached`, and it is never a green one.
    ctx.stoppedEarly = !!leak || !!ctx.securityViolation || !!t.unreachable || !!t.pastDeadline;
    if (t.pastDeadline) deps.log?.info({ msg: 'run.replay.past_deadline', runId: req.runId, decided: t.verdicts.length });
    tallyProbeCounts(tally, { planner: plan.probes.length, intent: t.intentProbes.length, kept: t.kept.length }, verdicts);
    run.reportingAt = await deps.step('reporting:at', async () => {
        const at = deps.now().getTime();
        deps.log?.info(phaseLine(req, 'testing', at - t.testingAt, { probes: tally.probesPlanned ?? 0, decided: tally.probesDecided ?? 0 }));
        return at;
    });
    tally.testMs = run.reportingAt - t.testingAt;
    await progress(deps, req, startedAt.at, 'reporting', {
        bootMs: ready.baseMs,
        applyMs: ready.applyMs,
        tested: { done: plan.probes.length, total: plan.probes.length },
        // The same count the check will show: a finding counts only once its proof backs it.
        regressions: t.classified.map(sealProbe).filter((v) => v.verdict === 'finding' && v.intent !== 'intended' && !isNewEndpointError(v)).length,
    });

    const egress = await deps.step('egress', async () => {
        const hosts = await deps.claims.egressBlocked(req.organizationId, [base.claimId, pr.claimId]);
        // A violation the hub recorded between steps (no step of ours saw it) halts the Run too.
        const violations = await deps.claims.securityViolations(req.organizationId, [base.claimId, pr.claimId]);
        const v = violations[0];
        const violation = v ? { side: (v.claimId === pr.claimId ? 'pr' : 'base') as 'base' | 'pr', signature: v.signature } : undefined;
        return { hosts: redactDeep(hosts, canaries), leaked: containsCanary(JSON.stringify(hosts), canaries), ...(violation ? { violation } : {}) };
    });
    if (egress.leaked) leak ??= 'egress';
    if (egress.violation) ctx.securityViolation ??= egress.violation;
    ctx.blockedOutbound = egress.hosts.filter((e: { phase?: string }) => e.phase === 'test');
    // What the comment is built from must not carry a canary either.
    let probes = t.classified.map(sealProbe);
    if (containsCanary(JSON.stringify(probes), canaries)) {
        leak ??= 'publish';
        probes = redactDeep(probes, canaries);
    }
    const { own, ofOthers } = answeredEntryPoints(run, t);
    // Another environment's Dockerfile or lockfile is that one's to boot, when this Run left its files to it.
    const elsewhere = new Set(ofOthers.map((f) => f.path));
    const dependencies = new Set(t.dependency.filter((d) => !elsewhere.has(d.match.file)).map((d) => d.id));
    ctx.dependencyChangeUntested = dependencies.size > 0 && !verdicts.some((v) => dependencies.has(v.entryPoint));
    // The Run does not wait for the repository's e2e suite: it goes on beside the Run and publishes its own check (docs/runtime/e2e-suites.md
    // 10.2). The verdict is what the probes decide; a halt for safety (a leak, a security violation) stops the suite in finishRun.
    const exercised = await exercisedOnPr(run, pr, ofOthers);
    // Every kept check of the request has an outcome, from the final verdicts (after intent): a halt leaves the rest skipped.
    const kept = req.keptChecks?.length ? keptOutcomesOf(req.keptChecks, t.kept, probes) : undefined;
    const gate = decideRunVerdict({
        entryPoints: own,
        probes,
        blockedOutbound: egress.hosts.filter((e) => e.phase === 'test').length,
        dependencyChangeUntested: ctx.dependencyChangeUntested,
        // A diff the product cut is partly tested at best.
        diffTruncated: req.diffTruncated === true,
        identityMismatch: !!ready.identityMismatch,
        ...(exercised ? { exercised: exercised.summary } : {}),
        ...(kept ? { keptChecksNotRun: kept.filter(isKeptCheckNotRun).length } : {}),
    });
    const decided = t.pastDeadline && gate.verdictState === 'no_regressions' ? { ...gate, verdictState: 'partly_tested' as const, forcedNeutral: [...gate.forcedNeutral, TIME_ENDED_PHRASE] } : gate;
    // Why each entry point stayed uncovered, built once: the projection stores it and the check reads it.
    const uncovered = uncoveredOf(
        probes,
        decided.uncoveredEntryPoints,
        ctx.stoppedEarly,
        (entryPoint) => noProbeCauseOf(plan, entryPoint),
        // The service must be one of the compose services the base machine booted, and the recipe must not expose that port already.
        (entryPoint) => unreachableTargetOf(plan, entryPoint, { booted: base.manifest.services.map((x) => x.name), exposed: req.environment.expose }),
        // The worker's own words (they name a field, a variable or a request, never a value), still redacted like any text that leaves the Run.
        (entryPoint) => {
            const why = probeNotSentOf(plan.probes, allSteps, entryPoint);
            return why === undefined ? undefined : redactCanaries(redactPatterns(run.roles ? run.roles.redactText(why) : why).text, canaries);
        },
        (probeId) => {
            const spec = plan.probes.find((p) => p.probe.id === probeId)?.probe.spec;
            return spec?.kind === 'http' || spec?.kind === 'browser' ? spec.role : undefined;
        },
        (entryPoint) => declinedCauseOf(plan.declinedCauses, entryPoint),
    );
    // Counted from what the report keeps: a file of a service that did not boot carries that cause, not the planner's.
    const reportedUncovered = attributeToNotBootedServices(uncovered, req.environment.services, base.manifest.services.map((x) => x.name));
    tally.declined = declinedCountsOf(reportedUncovered);
    // Only changes no request reaches are left: a neutral check that says to review them as code. The detail must be whole (uncoveredOf keeps 100),
    // and each file must be one the PR edits or adds in place: a renamed or deleted file, or one whose patch cannot be read, never qualifies.
    const inPlace = new Map<string, boolean>();
    for (const f of req.diff) {
        inPlace.set(`unmapped:${f.path}`, inPlace.get(`unmapped:${f.path}`) !== false && keepsItsPathAndContent(f));
        if (f.previousPath) inPlace.set(`unmapped:${f.previousPath}`, false);
    }
    const verdict =
        uncovered.length === decided.uncoveredEntryPoints.length && onlyUnreachableLeft(decided, uncovered, (entryPoint) => inPlace.get(entryPoint) === true && unreachableByPlan(plan.declinedCauses, entryPoint))
            ? { ...decided, unreachableOnly: true as const }
            : // The gate holds only a green Run for its share of changed lines run: "tested" is not said of one below it either.
              !t.pastDeadline && !exercisedShortfall(exercised?.summary) && onlyIntendedLeft(decided, decided.uncoveredEntryPoints.length)
              ? { ...decided, intendedOnly: true as const }
              : decided;
    tally.findings = verdict.findings.length;
    if (ctx.securityViolation) await securityViolationEvent(deps, req, ctx.securityViolation);
    else if (leak) await securityEvent(deps, req, leak);
    // What a developer needs to see each finding on their own machine: the observer
    // probe as sent, secrets and canaries redacted, and the recipe's boot commands.
    const reproduction = reproductionFor({
        findings: verdict.findings,
        probes: [...plan.probes, ...t.intentProbes].map((p) => p.probe),
        // The data a probe's route needs: a person reproducing the finding makes it first, as the replay did.
        givenOf: (id) => plan.probes.find((p) => p.probe.id === id)?.given,
        observed: (f) => ({ ...withObserved('base', observedOf(allSteps, f.baseStepIds)), ...withObserved('pr', observedOf(allSteps, f.prStepIds)) }),
        expose: req.environment.expose,
        recipe: req.environment.recipe,
    });
    // A changed file of a service this environment does not boot says so (after the verdict: it never changes what the gate decided).
    await deps.step('verdict', async () => {
        await deps.projection.upsert(req.runId, {
            probes,
            findings: verdict.findings,
            ...(reproduction ? { reproduction: redactDeep(reproduction, canaries) } : {}),
            uncoveredEntryPoints: verdict.uncoveredEntryPoints,
            uncovered: reportedUncovered,
            ...(ofOthers.length ? { filesOfOtherEnvironments: ofOthers } : {}),
            verdictState: verdict.verdictState,
            ...(exercised ? { exercised } : {}),
            ...(kept ? { keptChecks: kept } : {}),
            ...(t.intentChecks ? { intentChecks: t.intentChecks } : {}),
        });
        await deps.events.append(req.organizationId, req.runId, {
            type: 'verdict',
            at: deps.now().toISOString(),
            data: {
                verdictState: verdict.verdictState,
                findings: verdict.findings.length,
                intended: verdict.intendedFindings.length,
                tests: t.testRuns.length,
                ...(t.intentChecks ? { intent: t.intentChecks.state, describedChanges: verdict.describedChanges?.length ?? 0, intentMismatches: verdict.intentMismatches?.length ?? 0 } : {}),
                uncovered: verdict.uncoveredEntryPoints,
                forcedNeutral: verdict.forcedNeutral,
                unverifiedClaims: unverifiedClaims.length,
                rejectedProbes: plan.rejected.length,
                // How many entry points the agent said it could not prove (its prose stays out of the PR).
                cannotProve: plan.cannotProve.length,
                // Why the agent's probes were refused (schema messages, no repository text).
                ...(plan.rejected.length ? { rejectedReasons: plan.rejected.slice(0, 5).map((r) => r.reason.slice(0, 200)) } : {}),
                ...(leak ? { halted: true } : {}),
            },
        });
    });
    await recordKeptOutcomes(run, kept);
    // halted keeps the computed verdict in verdictState, and the check follows it.
    // A partly tested Run says which side's service exited after its reset (the probes it could not decide carry it too).
    const exitNote = verdict.verdictState === 'partly_tested' ? exitedNoteOf(allSteps, (text) => redactCanaries(redactPatterns(text).text, canaries)) : undefined;
    return finishRun(run, leak || ctx.securityViolation ? 'halted' : verdict.verdictState, verdict, exitNote, t.pastDeadline ? { timeoutCause: 'ran_too_long' } : undefined);
}

/** Stops the suite stage the Run started and waits for its step to end: no step is left running past the workflow. */
async function stopSuiteStage(run: RunScope): Promise<void> {
    const started = run.suite;
    if (!started) return;
    run.suite = undefined;
    started.abort.abort();
    await observed(started.result);
}

/**
 * A Run no longer starts a suite (Proof Flows has its own lifecycle, Gabriel 2026-12-08), so `run.suite` is only ever set by
 * nothing; this stays so a workflow that replays from before the change still stops the stage it started and leaves no step
 * running past the workflow.
 */
async function settleSuiteStage(run: RunScope, cancelled: boolean): Promise<void> {
    const started = run.suite;
    if (!started) return;
    run.deps.log?.info({ msg: 'run.suite_stage_stopped', runId: run.req.runId, cause: cancelled ? 'run_cancelled' : run.ctx.securityViolation ? 'run_halted' : 'run_ended' });
    await stopSuiteStage(run);
    const stage = await observed(started.result);
    // The suite ended itself on a canary in an artifact it kept (its own check fails); the Run no longer waits for
    // it, so the security event it used to raise through the verdict is raised here, once.
    if (!cancelled && !run.ctx.securityViolation && stage?.leaked) await securityEvent(run.deps, run.req, 'exec_output');
}

/** Each kept check's outcome of this Run, in one step (the metric reads them); a simulation records none. */
async function recordKeptOutcomes(run: RunScope, kept: ReturnType<typeof keptOutcomesOf> | undefined): Promise<void> {
    const { deps, req } = run;
    const results = deps.keptCheckResults;
    if (!kept?.length || !results || req.trigger === 'simulate') return;
    const source = new Map((req.keptChecks ?? []).map((k) => [k.keptCheckId, k.sourcePrNumber]));
    const rows = kept.map((o) => ({ keptCheckId: o.keptCheckId, outcome: o.outcome, ...(o.staleReason ? { staleReason: o.staleReason } : {}), sourcePrNumber: source.get(o.keptCheckId)! }));
    const scope = { orgId: req.organizationId, environmentId: req.environment.environmentId, repositoryId: req.repository.id, runId: req.runId, prNumber: req.pullRequest.number };
    await deps.step('kept:record', () => results.record(scope, rows));
}

/**
 * The Run workflow's body: start, the checks before any boot, booting,
 * testing and reporting, each a function of its own. The step ids each phase
 * asks for, and their order, are the workflow's durable contract
 * (run-orchestrator.step-ids.spec.ts).
 */
export async function runRuntimeRun(req: RuntimeRunRequested, deps: RunDeps, opts: RunOptions = {}): Promise<RunResult> {
    const span: RunSpan = (name) => (fn) =>
        withRunSpan(name, req.correlationId, runSpanAttributes(req), () => fn(), req.traceparent);
    return span('runtime.run')(async () => {
        const run = await startRun(req, deps, opts, span);
        const queueTimeoutMs = runQueueTimeoutOf(run.startedAt, deps);
        if (run.startedAt.waited > queueTimeoutMs) return finishRun(run, 'timed_out', undefined, `${Math.round(queueTimeoutMs / 60_000)} min in the queue`, { timeoutCause: 'capacity' });

        let cancelled = false;
        try {
            let providedPlan: AgentPlan | undefined;
            if (req.trigger === 'external_finding' || req.externalVerification) {
                try {
                    providedPlan = externalVerificationPlan(req);
                } catch {
                    throw new RunAbort('skipped', 'external verification metadata or targets are unsupported');
                }
            }
            const ended = await endBeforeBoot(run, { planGiven: !!providedPlan });
            if (ended) return ended;
            // A Run never starts the e2e suite: Proof Flows runs in its own lifecycle (CI mode, `@kody proof --all`), never tied to a
            // Run (Gabriel, 2026-12-08, superseding 2026-12-07). A request from before that still names one is logged and runs without it.
            if (req.suite) run.deps.log?.info({ msg: 'run.suite_section_ignored', runId: req.runId });
            // A given plan (an external finding's) has nothing to make while the PR boots.
            const booted = await bootSides(run, !providedPlan);
            const ready = await settleBoot(run, booted);
            if ('finished' in ready) return ready.finished;
            const tested = await testSides(run, ready, providedPlan);
            if (tested.pastDeadline && !decidedSome(tested)) return await ranTooLong(run, tested);
            if (tested.unreachable && !tested.verdicts.some((v) => v.verdict === 'finding')) return await sideUnreachable(run, tested, tested.unreachable);
            return await reportVerdict(run, ready, tested);
        } catch (e) {
            if (isCancellation(e)) {
                cancelled = true;
                throw e;
            }
            await dropEarlyPlan(run);
            if (e instanceof RunAbort) return finishRun(run, e.state, undefined, e.reason, e.state === 'errored' ? { errorCause: 'internal', ...e.patch } : e.patch);
            // A spent budget is named as such (the planner's refusal carries its scope), not as an unreachable LLM.
            // The closed cause (which budget) is what the comment and the page say; the free-text reason stays internal.
            if (e instanceof LlmBudgetExceededError) {
                const budgetCause = budgetCauseOf(e);
                const patch = { errorCause: 'budget_exceeded' as const, ...(budgetCause ? { budgetCause } : {}) };
                if (typeof (e as { reason?: unknown }).reason === 'string') return finishRun(run, 'errored', undefined, (e as unknown as { reason: string }).reason, patch);
                return finishRun(run, 'errored', undefined, `LLM unavailable: ${e.message}`, patch);
            }
            // The organization's provider has no quota left: its own cause (and when it returns), not an unreachable LLM.
            if (e instanceof LlmProviderQuotaError) return finishRun(run, 'errored', undefined, `LLM provider quota exhausted${e.resetsAt ? ` until ${e.resetsAt}` : ''}`, { errorCause: 'provider_quota', providerQuota: e.resetsAt ? { resetsAt: e.resetsAt } : {} });
            if (e instanceof LlmUnavailableError) return finishRun(run, 'errored', undefined, `LLM unavailable: ${e.message}`, { errorCause: 'llm_unavailable' });
            // Our own API refused the plan request as invalid: a Kodus-side defect, not an outage of the model.
            if (e instanceof RunPlanRequestRefusedError) return finishRun(run, 'errored', undefined, e.message, { errorCause: 'planner_refused' });
            return finishRun(run, 'errored', undefined, (e as Error)?.message ?? 'unknown error', { errorCause: 'internal' });
        } finally {
            // A cancellation (or a throw past finish) ends the renewals too.
            run.leases.stop();
            // Never a step left running past the workflow.
            await stopEarlyPlan(run);
            // The Run's own work is over: its admission slot goes back before it waits for a suite that goes on.
            if (run.finished && !cancelled) await run.opts.onRunEnded?.();
            await settleSuiteStage(run, cancelled);
        }
    });
}

/**
 * The approval gate of a fork PR, run by its own workflow off the
 * fair queue: a fork waiting days for a maintainer never holds a queue slot.
 * The Run to start (with the approval's fresh tokens) when this head is (or
 * becomes) approved; otherwise the Run ends
 * cancelled here.
 */
export async function awaitForkApproval(
    req: RuntimeRunRequested,
    deps: Pick<RunDeps, 'step' | 'projection' | 'events' | 'publisher' | 'metrics' | 'now'> & { approvals: ForkApprovals },
): Promise<{ approved: RuntimeRunRequested } | RunResult> {
    const approved = await deps.step('fork:approved?', () => deps.approvals.has(req.runId, req.pullRequest.headSha));
    if (approved) return { approved: req };
    const waiting = await transition(deps, req, 'awaiting_approval', { reason: 'fork PR: waiting for a maintainer' });
    if (waiting) await publishAwaitingApproval(deps, req);
    // The wait is not a step: DBOS.recv is durable by itself.
    const got = await deps.approvals.wait(req.runId);
    if (got && got.headSha === req.pullRequest.headSha) {
        await transition(deps, req, 'queued');
        // The approval's fresh tokens replace the ones that expired while the Run waited.
        if (!got.tokens) return { approved: req };
        // The approval's fresh tokens replace the Run's; an approval without a PR token drops the stale one.
        const { prRepoToken: _stale, ...rest } = req;
        // A multi-repository Run's other repositories get theirs too: none boots with a token that expired while it waited.
        return {
            approved: withMemberTokens(
                { ...rest, repoToken: got.tokens.repoToken, ...(got.tokens.prRepoToken ? { prRepoToken: got.tokens.prRepoToken } : {}), runToken: got.tokens.runToken },
                got.tokens,
            ),
        };
    }
    const reason = got ? 'approval for another head' : 'no approval';
    const moved = await transition(deps, req, 'cancelled', { reason });
    if (moved) await publish(deps, { ...req, headSha: req.pullRequest.headSha }, 'cancelled', undefined, reason);
    return { state: 'cancelled' };
}

/** Ends a Run the engine stopped (cancel, superseded, timeout): release, state, check. */
export async function finalizeStoppedRun(
    deps: RunDeps,
    run: { runId: string; attempt: number; organizationId: string; correlationId: string; headSha: string },
    state: 'superseded' | 'cancelled' | 'timed_out' | 'errored',
    reason: string,
    /** A timed_out Run: waited for capacity, or ran too long. Absent for any other stop (an expired fork approval). */
    timeoutCause?: TimeoutCause,
    /** An errored stop: why, from the caller's code (the workflow failed, admission had no room). Absent: workflow_failed. */
    errorCause?: ErrorCause,
): Promise<boolean> {
    const current = await deps.step('stopped:read', () => deps.projection.get(run.runId));
    if (!current || isTerminal(current.state) || current.publishStartedAt) return false;
    await releaseClaims(deps, run.organizationId, run.runId);
    const moved = await transition(deps, run, state, { reason, ...(state === 'timed_out' && timeoutCause ? { timeoutCause } : {}), ...(state === 'errored' ? { errorCause: errorCause ?? 'workflow_failed' } : {}) });
    if (!moved) return false;
    const published = (await publish(deps, run, state, undefined, reason)) ?? [];
    await deps.step('log:finished', async () => deps.log?.info(finishedLine(run, { state, verdictState: current.verdictState }, { ...newTally(), published })));
    return true;
}

/**
 * Whether the plan gives this entry point the closed cause `no_request_reaches` and no other: a plan that names it
 * twice with different causes was not sure, and never relaxes a check (run-plan.ts declinedCausesOf).
 */
function unreachableByPlan(causes: readonly DeclinedCause[] | undefined, entryPoint: string): boolean {
    const mine = (causes ?? []).filter((d) => d.entryPoint === entryPoint);
    return mine.length > 0 && mine.every((d) => d.cause === 'no_request_reaches');
}

/** The environment's known way past the app's login, read and kept for a pull request the org reviewed only: an outsider's diff steers its planner. */
function accessOf({ deps, req }: RunScope): Pick<AgentInput, 'access'> {
    const store = deps.knownAccess;
    if (!store || unreviewedPullRequest(req)) return {};
    const scope = { organizationId: req.organizationId, environmentId: req.environment.environmentId };
    const failed = (op: string) => (error: unknown) => {
        deps.log?.warn({ msg: 'run.access.unavailable', runId: req.runId, op, error: error instanceof Error ? error.name : 'unknown' });
        return undefined;
    };
    return {
        access: {
            known: async () => {
                const access = await store.get(scope).catch(failed('get'));
                if (access) deps.log?.info({ msg: 'run.access.known', runId: req.runId, requests: access.given.length });
                return access;
            },
            proved: async (access) => {
                await store.save(scope, access).then(() => deps.log?.info({ msg: 'run.access.proved', runId: req.runId, requests: access.given.length }), failed('save'));
            },
        },
    };
}

/** Whether this Run may learn a login on this base machine; why not is logged. */
function canLearnLogins(run: RunScope, base: Claim): boolean {
    const { deps, req, roles } = run;
    if (!roles || !deps.loginScripts || !(deps.loginModel || deps.loginLoop) || unreviewedPullRequest(req)) return false;
    // A base cell that does not name loginSessions can never open a session (the hub answers unavailable, and left the login
    // bindings out of the claim): learning there would explore and ask the model every Run for a script nothing can check.
    if (base.capabilities?.loginSessions !== 'v1') {
        deps.log?.info({ msg: 'login.learn.skipped', runId: req.runId, reason: 'cell_without_login_sessions' });
        return false;
    }
    // A machine that holds another credential refuses only the looks at the page (Claim.refusesLooks): it signs in, and that is what checks a script.
    return true;
}

/** The planner's sign-in (AgentInput.signIn): inside the plan's own step, so nothing here starts a step. Each account is tried once a Run. */
function signInOf(run: RunScope, base: Claim): Pick<AgentInput, 'signIn'> {
    const { deps, req, roles } = run;
    if (!roles || !roles.sessionRoleNames().length) return {};
    // A script an earlier Run stored opens without learning.
    attachLogins(run, base);
    if (!canLearnLogins(run, base)) {
        roles.noteNoLearning();
        return {};
    }
    return {
        signIn: async (names) => {
            for (const role of names) {
                if (roles.loginTried(role)) continue;
                if (await learnOneLogin(run, base, role, loginDigestOf(req))) return;
                roles.noteLoginTried(role);
                const opened = await roles.ensureSession(deps.env, base.claimId, role, 'plan');
                if ('code' in opened) roles.withholdSession(role, opened);
                deps.log?.info({ msg: 'login.plan.checked', runId: req.runId, role, ...('code' in opened ? { status: 'withheld', code: opened.code } : { status: 'open' }) });
            }
        },
    };
}

const loginDigestOf = (req: RuntimeRunRequested): string => req.environment.setupKey ?? req.environment.imageId;

/** Learned login: the stored script of each login role opens on a claim, with no model (login-sessions.ts). */
function attachLogins({ deps, req, roles }: RunScope, base: Claim): void {
    if (roles && deps.loginScripts && Object.keys(req.configuredLogins ?? {}).length)
        attachLoginSessions({ roles, scripts: deps.loginScripts, scope: { organizationId: req.organizationId, environmentId: req.environment.environmentId }, recipeDigest: loginDigestOf(req), baseClaimId: base.claimId, runId: req.runId, attempt: req.attempt, ...(deps.log ? { log: deps.log } : {}) });
}

/** Learned login, base side: each used login role with no learned script for this recipe digest gets one (login-learner.ts). Never fails the Run. */
async function learnUsedLogins(run: RunScope, ready: ReadySides, used: readonly string[], recipeDigest: string): Promise<void> {
    const { deps, roles } = run;
    if (!roles || !canLearnLogins(run, ready.base)) return;
    const known = new Set(roles.sessionRoleNames());
    for (const role of new Set(used)) {
        if (!known.has(role)) continue;
        // One step per role: the workflow's cancellation is the running step's (DBOS sets it only inside a step, as for the
        // planner), so the Run's stop is read in here; a finished learning is not run again when the workflow resumes.
        // A login the planner's rehearsal tried is not learned twice, and that is read inside the step: only the process that
        // planned knows it, and a resumed Run must ask for the same steps.
        const stopped = await deps.step(`login:learn:${role}`, async () => !roles.loginTried(role) && (await learnOneLogin(run, ready.base, role, recipeDigest)));
        if (stopped) break;
    }
}

/** One role's learning, inside its step. True when the Run is stopped or past its deadline: no role after it is learned. */
async function learnOneLogin(run: RunScope, base: Claim, role: string, recipeDigest: string): Promise<boolean> {
    const { deps, req } = run;
    if (!deps.loginScripts) return false;
    // The Run's stop and its deadline, as the replay reads them: a stopped or late Run learns nothing more, and a learning
    // under way stops its model turns, explorations and sign-ins.
    const cancel = deps.cancellationSignal?.();
    const left = run.deadlineAt === undefined ? undefined : run.deadlineAt - deps.now().getTime();
    if (cancel?.aborted || (left !== undefined && left <= 0)) {
        deps.log?.info({ msg: 'login.learn.skipped', runId: req.runId, role, reason: cancel?.aborted ? 'stopped' : 'deadline' });
        return true;
    }
    const signals = [...(cancel ? [cancel] : []), ...(left !== undefined ? [AbortSignal.timeout(left)] : [])];
    const signal = signals.length ? AbortSignal.any(signals) : undefined;
    const scope = { organizationId: req.organizationId, environmentId: req.environment.environmentId, role };
    // The learner stops on a canary and settles as failed; the Run then halts on it, as on a canary anywhere else.
    let leak: CanaryLeakError | undefined;
    try {
        if (await deps.loginScripts.get(scope, recipeDigest)) return false;
        const canaries = deps.canaries.forRun(req);
        await learnLogin({
            env: deps.env,
            loop: deps.loginLoop
                ? deps.loginLoop({ role, runId: req.runId, attempt: req.attempt, runToken: req.runToken, ...(signal ? { signal } : {}) })
                : workerLoginLoop({ client: deps.loginModel!, runId: req.runId, attempt: req.attempt, runToken: req.runToken, role, ...(signal ? { signal } : {}) }),
            ...(signal ? { signal } : {}),
            store: deps.loginScripts,
            scope,
            recipeDigest,
            baseClaimId: base.claimId,
            runId: req.runId,
            attempt: req.attempt,
            loginPath: req.configuredLogins?.[role]?.loginPath ?? '/login',
            targets: req.environment.expose.filter((e) => e.kind === 'http').map(({ service, port }) => ({ service, port })),
            ...(base.refusesLooks ? { looksRefused: true } : {}),
            // Everything the model reads. The worker holds no value of a configured login, so it cannot mask one: the exploration
            // runs signed out and the cell refuses a placeholder in it (nothing is ever typed), and the cell masks what it returns.
            // What the worker adds is the canary check: a canary in the text stops the learning.
            guard: (text) => {
                if (containsCanary(text, canaries)) throw (leak = new CanaryLeakError('llm_prompt'));
                return text;
            },
            ...(deps.log ? { log: deps.log } : {}),
        });
    } catch (e) {
        if (isCanaryLeak(e)) throw e;
        // Learning never fails the Run: the role is simply not signed in (precheck withholds it).
        deps.log?.info({ msg: 'login.learn.error', runId: req.runId, role, error: e instanceof Error ? e.name : 'error' });
    }
    if (leak) throw leak;
    return false;
}
