import { decideProbe, GateDecision, type GateOptions, GateStep, StabilityPolicy, type StatedIntentCheck, stoppedOnTheWayAt } from '@libs/runtime/gate';
import { withoutPlaces } from '@libs/runtime/gate/varying-leaves';
import { EnvironmentRuntime, isEnvError } from '@libs/runtime/environment';
import type { ProbeOutcome } from '@libs/runtime/environment';
import { type Probe, WARMUP_PROBE_SUFFIX } from '@libs/runtime/probe';
import type { ProbeHold } from '@libs/runtime/protocol';
import type { ProbeAssertions } from '@libs/runtime/contracts/probe-assertions';
import type { Given } from '@libs/runtime/contracts/probe-given';
import { laneOf, type ReplayLane, type ReplayLanes, replayLanesOf } from '@libs/runtime/run/replay-lanes';
import { type ResponseDiff, responseDiffOf, type ResponseSample, statusChangeOf, agreedClientErrorOf, responseTextSample } from '@libs/runtime/run/response-diff';
import { redactPatterns } from '@libs/runtime/redaction';

import { Canary, CanaryLeakError, containsCanary, redactCanaries, redactDeep } from '../canary/canary';
import { answered, exitedMessage, type ReadyTarget, RUN_READY_INTERVAL_MS, STARTING_STATUSES, waitUntilReady } from '../env/ready-check';
import { checkClaimLease, type ClaimLeaseFailed, throwClaimLeaseFailure } from '../env/claim-liveness';
import type { StepRunner } from './ports';
import { playGiven } from './given';
import { untilDeadline } from './run-deadline';
import { prepareRole, type RunRoles } from './probe-roles';
import { toGateStep } from './probe-fields';
import { type BrowserBaseline, checkUploadedRefs, envErrorEvidence, evidenceRequestOf, putStepOutput as putEvidence, type RunEvidence } from './run-evidence';
import { isSecurityViolation, SecurityViolationError } from './security-violation';
import { stableStepId } from './step-id';
import { unreachableRound, unreachableSideOf, type UnreachableSide } from './unreachable';
import { throwIfStopped } from '../../shared/errors';

// Replay (ADR-050): every round starts from the same state (machine.reset by
// the cell, outside the guest), base twice and the PR once, plus what the gate
// asks for. Each round is one durable step, so a resumed workflow never runs
// a round that nobody recorded.
//
// The two sides are separate claims on separate machines, so a base round and
// a PR round run side by side: a batch of two base rounds and one PR round
// takes two rounds of wall time, not three. When a probe's gate asks one side
// again, the other side starts the next probe's rounds (replaySequence), and
// each probe is still decided on its own rounds, in plan order. Each pair starts
// its steps base first, in one synchronous call, so a durable runner numbers
// them the same way on every execution; results are applied base first, as one
// after the other would.

export interface ReplayResult {
    decision: Extract<GateDecision, { kind: 'verdict' }>;
    steps: GateStep[];
    /** Main and the PR on one clock, from the first healthy round of each side; absent when a side has none. */
    lanes?: ReplayLanes;
    /** What the two answers differ in, field by field, from the same rounds as the lanes; absent when they match or a side has none. */
    responseDiff?: ResponseDiff;
    statusChange?: { base: number; pr: number };
    /** Both sides answered this same 4xx: the request never got past validation or authentication. */
    sameClientError?: number;
    /** A side whose app did not answer after its reset on the last rounds (this probe's and the earlier ones'): the replay stopped here, with no verdict. */
    unreachable?: UnreachableSide;
}

/** What the cell captures around every probe round (EVIDENCE-CAPTURE-DESIGN); the hub trims it to the cell's features. */
const ROUND_CAPTURE = ['logs', 'db', 'outbound'] as const;
/** A browser probe's round: the runner's artifacts and the back end of the same window (ADR-071). */
const BROWSER_ROUND_CAPTURE = ['logs', 'outbound', 'browser'] as const;

/**
 * The clock a browser probe's page reads when neither the probe nor the Run says when. A Run says it:
 * each side's page reads the moment that side's app was ready, the same on every round.
 */
export const BROWSER_DEFAULT_CLOCK = '2030-01-01T00:00:00.000Z';
const DAY_MS = 86_400_000;

/**
 * After a reset (and a passing ready check) the app can still be cold for the
 * probe's own route: a cache that just restarted, a function not loaded yet.
 * Round 1 then fails on a side whose rounds 2 and 3 answer. So an HTTP probe is
 * sent first, unrecorded and without evidence capture, until the app answers
 * under 500 (a 404 or 405 counts: the route's code is loaded). At most
 * WARMUP_MAX_TRIES sends, WARMUP_INTERVAL_MS apart: tune them here.
 */
export const WARMUP_MAX_TRIES = 3;
/** Between two warm-up sends. */
export const WARMUP_INTERVAL_MS = 1_000;

/**
 * What try i of the warm-up sends, or undefined when the probe is not an HTTP one. A read-only
 * request is sent as it is. A write is never sent: OPTIONS on the same URL stands in for it (HEAD
 * on every second try, for a route that only answers one of them), without its body.
 */
export function warmupOf(probe: Probe, i: number): Probe | undefined {
    const spec = probe.spec;
    if (spec.kind !== 'http') return undefined;
    const id = `${probe.id.slice(0, 128 - WARMUP_PROBE_SUFFIX.length)}${WARMUP_PROBE_SUFFIX}`;
    if (['GET', 'HEAD', 'OPTIONS'].includes(spec.method)) return { ...probe, id };
    const { body: _body, ...rest } = spec;
    return { ...probe, id, spec: { ...rest, method: i % 2 === 0 ? 'OPTIONS' : 'HEAD' } };
}

/**
 * The probe as the cell plays it: a browser probe always on a fixed clock, set to when its side's app was ready. The app's
 * data is seeded a little before that, so a screen that lists "the last 30 days" finds it (a made-up date showed an empty
 * list on both sides), "5 minutes ago" reads the same on both, and a clock on the page moves as the boots did
 * (gate/seeded-clock.ts).
 */
function probeToPlay(probe: Probe, side: 'base' | 'pr', readyAt: ReplayArgs['readyAt']): Probe {
    if (probe.spec.kind !== 'browser' || probe.spec.clock) return probe;
    return { ...probe, spec: { ...probe.spec, clock: readyAt ? pageClockOf(side, readyAt) : BROWSER_DEFAULT_CLOCK } };
}

/** The PR's page stays on main's day (UTC, the browser's zone): apps ready one before and one after midnight showed two dates of today. */
function pageClockOf(side: 'base' | 'pr', readyAt: NonNullable<ReplayArgs['readyAt']>): string {
    const dayStart = Math.floor(readyAt.base / DAY_MS) * DAY_MS;
    return new Date(Math.min(Math.max(readyAt[side], dayStart), dayStart + DAY_MS - 1)).toISOString();
}

/** The screenshots a healthy baseline round uploaded, by the step that took each. */
function baselineShots(result: ProbeOutcome, refs: Array<{ type: string }>): BrowserBaseline['shots'] {
    const uploaded = new Set(refs.map((r) => r.type));
    return (result.browser?.steps ?? [])
        .filter((s) => s.kind === 'screenshot' && s.ok && s.screenshot !== undefined && uploaded.has(`screenshot-${s.screenshot}`))
        .map((s) => ({ step: s.index, screenshot: s.screenshot! }));
}

/** The Run's time to test was up before a round ended: thrown by the replay, the Run ends with what it decided. */
export class RunDeadlineError extends Error {
    constructor() {
        super('the Run reached its time limit');
        this.name = 'RunDeadlineError';
    }
}

/**
 * What one round recorded: the gate's step and what the replay applies from it, a claim that could not run it, or the
 * Run's deadline reached before it ended (recorded in the round's step, so a resumed workflow stops at the same round).
 */
export type RoundOut = ClaimLeaseFailed | { pastDeadline: true } | { gate: GateStep; leaked: boolean; violation?: string; lane?: ReplayLane; text?: ResponseSample['text']; baseline?: BrowserBaseline };

export interface ReplayArgs {
    /** workflowID and attempt: the stepId of each round is derived from them, so a retried step keeps it. */
    run: { runId: string; attempt: number };
    /** Index of the probe in the plan; two probes with the same id still get distinct steps. */
    index: number;
    probe: Probe;
    assertions?: ProbeAssertions;
    /** The requests that make the data the probe needs, played before it on every round of both sides (worker/run/given.ts). */
    given?: Given;
    /** The Run's probe roles (probe-roles.ts): a probe or a given request that names one is sent with its header, read from the side's machine. */
    roles?: RunRoles;
    /** An intent probe's quoted assertions: what each round expects (gate/stated-intent.ts). */
    intent?: StatedIntentCheck[];
    securityOf?: (claimId: string) => Promise<string | undefined>;
    claims: { base: string; pr: string };
    pinnedImageId: string;
    /** When each side's app was ready (GateOptions.readyAt). */
    readyAt?: GateOptions['readyAt'];
    /** Each side's round snapshot: its resets restore it instead of the compose volumes. */
    rounds?: { base?: string; pr?: string };
    env: EnvironmentRuntime;
    step: StepRunner;
    maxRoundsPerSide?: number;
    /**
     * The probe's stability policy from its history (gate/stability.ts): how many base
     * rounds it starts with and the fields known to vary on the base. Absent: the table's
     * default, two base rounds and nothing known.
     */
    stability?: Pick<StabilityPolicy, 'baseRounds' | 'knownUnstableFields'>;
    onStep?: (s: GateStep) => Promise<void>;
    /** The Run's canaries: one in the observer's result stops the replay (ADR-043). */
    canaries?: Canary[];
    /**
     * Where each round's evidence goes, at {orgId}/{runId}/{side}/{stepId}/output (§8): the
     * observer's result, or why the round has none (the reset or the probe failed).
     */
    evidence?: RunEvidence;
    /**
     * The setup's ready check: after the reset the round asks it until the app
     * answers (or its wait passes), then sends the probe. The reset takes the
     * project down and compose up does not wait for the app to listen again.
     */
    ready?: ReadyTarget;
    now?: () => number;
    sleep?: (ms: number) => Promise<void>;
    /**
     * The probe's first base round, already played (playFirstBaseRound) while
     * the PR side still built: applied as base round 1, so the first batch is
     * the base's second round beside the PR's first.
     */
    firstBaseRound?: RoundOut;
    /** The claims whose app already answered under 500 in this replay: a 5xx after a later reset is that app's behavior, not a start under way. */
    answeredClaims?: Set<string>;
    /** The 5xx each claim's ready check ended on in this replay (its steady state): the one gateway status a later reset may call stable. */
    steadyErrors?: Map<string, number>;
    /**
     * The gateway status (502, 503, 504) each claim's ready check waited out to its deadline without accepting it as stable: a start that is
     * slower than the wait looks the same. Only a second such wait on the same status makes it the app's steady state (steadyErrors).
     */
    startingErrors?: Map<string, number>;
    /**
     * When the Run's time is up (epoch ms), derived by the caller from durable facts (the Run's start), never read from the
     * process clock at replay. A round that starts, or is still going, at or after it ends `pastDeadline`.
     */
    deadlineAt?: number;
    /** The Run's cancellation (read at each call): a stopped Run's round throws it before another call to the machine or a write of evidence. */
    cancellation?: () => AbortSignal | undefined;
    /** The rounds already recorded for earlier probes, in order: a side unreachable across probes stops the replay (unreachable.ts). */
    prior?: readonly GateStep[];
}

/** What a round needs from the replay's arguments. */
type RoundArgs = Pick<ReplayArgs, 'run' | 'index' | 'probe' | 'assertions' | 'given' | 'intent' | 'securityOf' | 'claims' | 'pinnedImageId' | 'readyAt' | 'rounds' | 'env' | 'canaries' | 'roles' | 'evidence' | 'ready' | 'now' | 'sleep' | 'answeredClaims' | 'steadyErrors' | 'startingErrors' | 'deadlineAt' | 'cancellation'>;

/** The step name of one round: the same whether the replay or playFirstBaseRound plays it, so its stepId and evidence are the same. */
const roundName = (args: Pick<RoundArgs, 'index' | 'probe'>, side: 'base' | 'pr', round: number) => `probe:${args.index}:${args.probe.id}:${side}:${round}`;

/**
 * The body of one round (one durable step of the replay): the side's claim
 * lease, the reset, the ready wait, the probe, its evidence and canary checks.
 * knownBaseline: the browser baseline known when the round starts;
 * keepsLines: whether the lines of a body that is not JSON are kept (the side's first two healthy rounds: the gate sets aside at most the first).
 */
async function playRoundBody(args: RoundArgs, side: 'base' | 'pr', round: number, knownBaseline: BrowserBaseline | undefined, keepsLines: boolean): Promise<RoundOut> {
    const { probe, claims } = args;
    // Every call to the machine and every write of evidence first asks whether the Run was stopped: a stopped Run's round writes nothing.
    const stopped = args.cancellation;
    const env = new Proxy(args.env, {
        get(target, key, receiver) {
            const value = Reflect.get(target, key, receiver);
            return typeof value === 'function'
                ? (...a: unknown[]) => {
                      throwIfStopped(stopped);
                      return value.apply(target, a);
                  }
                : value;
        },
    });
    const putStepOutput = async (...a: Parameters<typeof putEvidence>) => {
        throwIfStopped(stopped);
        return putEvidence(...a);
    };
    const now = args.now ?? Date.now;
    const sleep = args.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    const browser = probe.spec.kind === 'browser';
    const toPlay = probeToPlay(probe, side, args.readyAt);
    const clean = (text: string) => redactCanaries(redactPatterns(text).text, args.canaries ?? []);
    const masked = <T,>(out: T): T => (args.roles ? args.roles.redact(out) : out);
    const name = roundName(args, side, round);
    const stepId = stableStepId(args.run.runId, args.run.attempt, name);
    const head = (id: string) => ({ probeId: probe.id, side, round, stepId: id });
    const claimFailure = await checkClaimLease(env, claims[side], 'runtime', { side, securityOf: args.securityOf });
    if (claimFailure) return { claimFailure };
    // A side without a round resets as before: the call names no round at all.
    const snapshotId = args.rounds?.[side];
    args.roles?.invalidateSessions(claims[side]);
    const reset = await (snapshotId ? env.reset(claims[side], args.pinnedImageId, snapshotId) : env.reset(claims[side], args.pinnedImageId));
    if (isSecurityViolation(reset)) return { gate: toGateStep({ probe, side, round, stepId, result: { code: 'transport_lost', stepId } }), leaked: false, violation: reset.signature };
    if (reset && 'code' in reset) {
        if (args.evidence) await putStepOutput(args.evidence, { runId: args.run.runId, side, stepId }, { ...head(stepId), stage: 'reset', error: envErrorEvidence(reset) });
        return { gate: toGateStep({ probe, side, round, stepId, result: reset }), leaked: false };
    }
    // Inside the round's step: a resumed workflow reads the round and never waits again.
    // What the health path answered is kept on the round: the gate reads it before it calls a route absent on main.
    let readyStatus: number | undefined;
    if (args.ready) {
        const readiness = await waitUntilReady({
            env,
            claimId: claims[side],
            target: args.ready,
            who: { id: 'run-ready', purpose: 'the app answers again after the reset' },
            stepIdOf: (i) => stableStepId(args.run.runId, args.run.attempt, `${name}:ready:${i}`),
            // A PR that breaks the health path itself still gets compared.
            acceptStableError: true,
            answeredBefore: args.answeredClaims?.has(claims[side]) === true,
            ...(args.steadyErrors?.has(claims[side]) ? { steadyStatus: args.steadyErrors.get(claims[side]) } : {}),
            intervalMs: RUN_READY_INTERVAL_MS,
            ...(args.deadlineAt !== undefined ? { deadlineAt: args.deadlineAt } : {}),
            now,
            sleep,
            ...(stopped ? { cancellation: stopped } : {}),
        });
        // The reset or the wait used up the Run's time: the probe would measure an app still starting.
        if (readiness.pastDeadline) return { pastDeadline: true };
        const last = readiness.last;
        if (last && !isEnvError(last) && last.http) readyStatus = last.http.status;
        if (readiness.ready && readyStatus !== undefined && readyStatus < 500) {
            args.answeredClaims?.add(claims[side]);
            args.steadyErrors?.delete(claims[side]);
            args.startingErrors?.delete(claims[side]);
        } else if (readyStatus !== undefined && readyStatus >= 500 && !readiness.exited) {
            // It accepted this 5xx as stable, or waited out its deadline on it: that is what this app answers. Except a gateway status
            // (502, 503, 504) it only waited out: a start slower than the wait answers it the same way, so it is the app's steady state
            // only once a second wait ended on it too (an app that always answers 500 is still not waited for twice).
            const waitedOut = readiness.stableError === undefined && STARTING_STATUSES.has(readyStatus);
            if (waitedOut && args.startingErrors?.get(claims[side]) !== readyStatus) {
                args.startingErrors?.set(claims[side], readyStatus);
            } else {
                args.steadyErrors?.set(claims[side], readyStatus);
            }
        }
        // The app died: the probe would reach nothing. The round ends as a lost transport with what the cell read of the service.
        if (readiness.exited) {
            const lost = { code: 'transport_lost' as const, stepId, services: [readiness.exited] };
            if (args.evidence) await putStepOutput(args.evidence, { runId: args.run.runId, side, stepId }, { ...head(stepId), stage: 'ready', error: { ...envErrorEvidence(lost), reason: exitedMessage(args.ready, readiness.exited) } });
            return { gate: toGateStep({ probe, side, round, stepId, result: lost, afterReset: true, exitedBeforeProbe: true }), leaked: false };
        }
    }
    // The data the probe needs, made on this side's fresh machine (contracts/probe-given.ts). A given
    // request that does not answer 2xx ends the round without the probe: the gate reads why.
    let sent = toPlay;
    let hold: ProbeHold | undefined;
    let givenWrites: GateStep['givenWrites'];
    if (args.given?.length) {
        const g = await playGiven({ env, claimId: claims[side], probe: toPlay, given: args.given, stepIdOf: (i, t) => stableStepId(args.run.runId, args.run.attempt, `${name}:given:${i}:${t}`), sleep, ...(args.roles ? { roles: args.roles } : {}) });
        if ('error' in g) {
            if (isSecurityViolation(g.error)) return { gate: toGateStep({ probe, side, round, stepId, result: { code: 'transport_lost', stepId } }), leaked: false, violation: g.error.signature };
            if (args.evidence) await putStepOutput(args.evidence, { runId: args.run.runId, side, stepId }, { ...head(stepId), stage: 'given', error: envErrorEvidence(g.error) });
            return { gate: toGateStep({ probe, side, round, stepId, result: g.error }), leaked: false };
        }
        if ('failure' in g) {
            if (args.evidence) await putStepOutput(args.evidence, { runId: args.run.runId, side, stepId }, { ...head(stepId), stage: 'given', error: { code: 'given_failed', reason: g.failure } });
            return { gate: toGateStep({ probe, side, round, stepId, result: { code: 'transport_lost', stepId }, given: { failure: g.failure, imageId: g.imageId, ...(g.withheld ? { withheld: true } : {}) } }), leaked: false };
        }
        sent = g.probe;
        hold = g.hold;
        givenWrites = g.writes;
    }
    // The probe's own role: its header read from this side's machine, the copy sent without `role`. The recorded round keeps the planned probe.
    const roleRead = await prepareRole(args.roles, { env, claimId: claims[side], probe: sent, stepId: stableStepId(args.run.runId, args.run.attempt, `${name}:role`) });
    if ('error' in roleRead) {
        if (isSecurityViolation(roleRead.error)) return { gate: toGateStep({ probe, side, round, stepId, result: { code: 'transport_lost', stepId } }), leaked: false, violation: roleRead.error.signature };
        if (args.evidence) await putStepOutput(args.evidence, { runId: args.run.runId, side, stepId }, { ...head(stepId), stage: 'role', error: envErrorEvidence(roleRead.error) });
        return { gate: toGateStep({ probe, side, round, stepId, result: roleRead.error }), leaked: false };
    }
    if ('failure' in roleRead) {
        if (args.evidence) await putStepOutput(args.evidence, { runId: args.run.runId, side, stepId }, { ...head(stepId), stage: 'role', error: { code: 'given_failed', reason: roleRead.failure } });
        return { gate: toGateStep({ probe, side, round, stepId, result: { code: 'transport_lost', stepId }, given: { failure: roleRead.failure, imageId: args.pinnedImageId, ...(roleRead.withheld ? { withheld: true } : {}) } }), leaked: false };
    }
    sent = roleRead.probe;
    // Cold after the reset for this route: send it unrecorded until it answers, then measure. A round that
    // fails after the warm-up still counts as it is: the warm-up only skips the first cold answers.
    // A write is warmed with OPTIONS/HEAD, not with itself: when those already find the app exited, it died before the probe was
    // sent, so the round cannot say the app crashed on the probe's request.
    // Only the service the probe calls counts: a sidecar or a finished one-shot that exited says nothing about the app.
    let exitedBeforeProbe = false;
    const target = probedService(probe) ?? args.ready?.service;
    if (warmupOf(sent, 0)) {
        for (let i = 0; i < WARMUP_MAX_TRIES; i++) {
            const request = warmupOf(sent, i)!;
            const warm = masked(await env.probe(claims[side], request, stableStepId(args.run.runId, args.run.attempt, `${name}:warm:${i}`), undefined, hold));
            if (isSecurityViolation(warm)) return { gate: toGateStep({ probe, side, round, stepId, result: { code: 'transport_lost', stepId } }), leaked: false, violation: warm.signature };
            // Sticky until a warm-up answers: a later lost link without services does not clear an exit already seen.
            const sawExit = isEnvError(warm) && 'services' in warm && !!target && !!warm.services?.some((x) => x.name === target) && request.spec.kind === 'http' && sent.spec.kind === 'http' && request.spec.method !== sent.spec.method;
            exitedBeforeProbe = answered(warm) ? false : exitedBeforeProbe || sawExit;
            if (answered(warm)) break;
            if (i < WARMUP_MAX_TRIES - 1) await sleep(WARMUP_INTERVAL_MS);
        }
    }
    // Issued here, right before the probe, so a grant lives the probe's timeout and not the reset's.
    const at = { runId: args.run.runId, side, stepId };
    const capture = browser ? [...BROWSER_ROUND_CAPTURE] : [...ROUND_CAPTURE];
    // Masked the moment it comes back, before the security check, the canary check or the evidence read it.
    const raw = masked(await env.probe(claims[side], sent, stepId, evidenceRequestOf(args.evidence, at, capture, probe.spec.timeoutMs, knownBaseline, probe.evidence), hold));
    if (isSecurityViolation(raw)) return { gate: toGateStep({ probe, side, round, stepId, result: { code: 'transport_lost', stepId } }), leaked: false, violation: raw.signature };
    // The checkpoint keeps only the redacted result; the value never reaches a GateStep.
    let leaked = !!args.canaries?.length && containsCanary(JSON.stringify(raw), args.canaries);
    let result = leaked ? redactDeep(raw, args.canaries!) : raw;
    if (!('code' in result) && result.evidence) {
        // The artifacts the cell uploaded are read back for canaries before anyone can open them (ADR-043).
        const checked = await checkUploadedRefs(args.evidence, at, result.evidence.refs, args.canaries, args.roles ? (t) => args.roles!.redactText(t) : undefined);
        leaked ||= checked.leaked;
        // The rows themselves travel only in the db artifact, never in the checkpoint.
        const { sample: _rows, ...db } = result.evidence.db ?? ({} as NonNullable<typeof result.evidence.db>);
        result = { ...result, evidence: { ...result.evidence, refs: checked.refs, ...(result.evidence.db ? { db } : {}) } };
    }
    // The first healthy base round of a browser probe is the baseline: its screenshots are `same` by definition.
    const isBaseline = browser && side === 'base' && !knownBaseline && !('code' in result) && result.transport === 'ok' && (result.vmHealth ?? 'ok') === 'ok' && !!result.browser?.steps?.length;
    const gate = toGateStep({ publicService: target, ...(givenWrites ? { givenWrites } : {}), ...(exitedBeforeProbe ? { exitedBeforeProbe: true } : {}), probe, assertions: args.assertions, intent: args.intent, side, round, stepId: 'stepId' in result ? result.stepId : stepId, result, baselineRound: isBaseline, readyStatus, afterReset: true });
    // Inside the step: a resumed workflow does not write it twice. Only the redacted result, never a canary;
    // a round without one says why, so the Run page never links to nothing.
    // A leak found once the Run was stopped is told, not written: the refused write would lose it.
    if (args.evidence && !(leaked && stopped?.()?.aborted)) {
        const body = 'code' in result ? { ...head(gate.stepId), stage: 'probe', error: envErrorEvidence(result) } : { ...head(gate.stepId), result };
        await putStepOutput(args.evidence, { runId: args.run.runId, side, stepId: gate.stepId }, body);
    }
    // A lane only from a round that answered on a healthy machine: it shows what the app did, not a lost link.
    const lane = !('code' in result) && result.transport === 'ok' && (result.vmHealth ?? 'ok') === 'ok' ? laneOf({ side, round, stepId: gate.stepId, result, probe }) : undefined;
    // A body that is not JSON has no fields to diff: the lines of the side's first two healthy rounds are kept, cleaned and cut.
    const text = lane && keepsLines && !('code' in result) && result.http && gate.fields.json === 'not_json' ? responseTextSample(result.http.body, clean) : undefined;
    const nextBaseline = isBaseline && !('code' in result) ? { stepId: gate.stepId, shots: baselineShots(result, result.evidence?.refs ?? []) } : undefined;
    return { gate, leaked, ...(lane ? { lane } : {}), ...(text ? { text } : {}), ...(nextBaseline ? { baseline: nextBaseline } : {}) };
}

/** What a round answered that stops the Run whenever it is known, its deadline passed or not. */
const haltsRun = (r: RoundOut) => 'leaked' in r && (r.leaked || r.violation !== undefined);

/**
 * One round, never past the Run's deadline: at it, a round still going (a slow reset, a browser flow) ends `pastDeadline`,
 * as one that has not started does. The round's step records it, so a replay stops at the same place.
 */
function playRound(args: RoundArgs, side: 'base' | 'pr', round: number, knownBaseline: BrowserBaseline | undefined, keepsLines: boolean): Promise<RoundOut> {
    return untilDeadline<RoundOut>(args, (cancellation) => playRoundBody({ ...args, ...(cancellation ? { cancellation } : {}) }, side, round, knownBaseline, keepsLines), () => ({ pastDeadline: true }), haltsRun);
}

/**
 * A probe's first base round, played on its own before the replay (while the
 * PR side still builds, early-plan.ts): the same reset, probe, stepId and
 * evidence as the replay's base round 1. Not a durable step of its own: the
 * caller runs it inside one, and replayProbe applies what it returned
 * (ReplayArgs.firstBaseRound).
 */
export function playFirstBaseRound(args: Omit<RoundArgs, 'claims' | 'readyAt'> & { baseClaimId: string; baseReadyAt?: number }): Promise<RoundOut> {
    const { baseClaimId, baseReadyAt, ...rest } = args;
    // Only the base side plays here: no PR claim is read, nor when the PR's app was ready.
    return playRound({ ...rest, claims: { base: baseClaimId, pr: '' }, ...(baseReadyAt === undefined ? {} : { readyAt: { base: baseReadyAt, pr: baseReadyAt } }) }, 'base', 1, undefined, false);
}

/**
 * The service this probe calls: its own target when it names one, else none (the ready check's service is the fallback).
 * Only the round that sent the probe is given it, so an exit before the probe (ready check, given, role) never reads as the
 * app crashing on this request.
 */
const probedService = (probe: Probe): string | undefined => ('target' in probe.spec ? probe.spec.target?.service : undefined) || undefined;

/** A halt for safety (a leak, a violation): it ends the Run halted, before any other end. */
const isSecurityHalt = (e: unknown) => e instanceof SecurityViolationError || e instanceof CanaryLeakError;

/** What a round's launch returns: its side, its probe's replay and the recorded result. */
type Launched = { probe: ProbeReplay; side: 'base' | 'pr'; out: RoundOut };

/**
 * One probe's rounds and gate decisions, as replaySequence drives them: the
 * same batches, the same rounds in each and the same decisions as one probe
 * replayed alone. Only when a round starts can change, never what the gate is
 * given: it decides on this probe's rounds alone, and only once every earlier
 * probe is decided.
 */
class ProbeReplay {
    readonly roundArgs: RoundArgs;
    readonly maxRounds: number;
    readonly steps: GateStep[] = [];
    readonly rounds = { base: 0, pr: 0 };
    /** The rounds of the current batch not started yet. */
    pending = { base: 0, pr: 0 };
    private readonly lanes: { base?: ReplayLane; pr?: ReplayLane } = {};
    /** What each side answered on its healthy rounds, in order; only the first two keep the lines of a body that is not JSON. */
    private readonly answers: Record<'base' | 'pr', Array<{ round: number; sample: ResponseSample }>> = { base: [], pr: [] };
    /** A browser probe's baseline round (main's first healthy one): every later round diffs its screenshots against it. */
    private baseline: BrowserBaseline | undefined;
    private readonly browser: boolean;
    /** The PR's steps of the current batch: kept after its base steps, as one after the other kept them. */
    private batchPr: GateStep[] = [];
    /** What halts this probe (a lost lease, the deadline, a leak, a violation), thrown once it is the first undecided probe. */
    fault: { error: unknown; side?: 'base' | 'pr' } | undefined;
    private decisions = 0;
    private readonly knownUnstableFields: string[];
    private readonly clean: (text: string) => string;

    constructor(readonly args: ReplayArgs) {
        this.roundArgs = { ...args, answeredClaims: args.answeredClaims ?? new Set<string>(), steadyErrors: args.steadyErrors ?? new Map<string, number>(), startingErrors: args.startingErrors ?? new Map<string, number>() };
        this.maxRounds = args.maxRoundsPerSide ?? 4;
        this.browser = args.probe.spec.kind === 'browser';
        this.knownUnstableFields = args.stability?.knownUnstableFields ?? [];
        // Token patterns, then the Run's canaries: what the cell's claim redactor left is cleaned again before it is kept.
        this.clean = (text: string) => redactCanaries(redactPatterns(text).text, args.canaries ?? []);
    }

    /** Opens the replay: a first base round played before it counts as base round 1, then the first batch. */
    async open(): Promise<void> {
        if (this.args.firstBaseRound) {
            this.rounds.base = 1;
            await this.absorb('base', this.args.firstBaseRound, true);
        }
        const startBase = Math.min(Math.max(2, this.args.stability?.baseRounds ?? 2), this.maxRounds);
        this.pending = { base: startBase - this.rounds.base, pr: 1 };
    }

    /**
     * Whether this probe has a round of that side to start now. A browser probe's PR round waits for the base round that gives its
     * baseline, as one after the other did: read before any round of the tick starts.
     */
    wants(side: 'base' | 'pr'): boolean {
        if (this.fault || this.pending[side] === 0) return false;
        return !(side === 'pr' && this.browser && !this.baseline && this.pending.base > 0);
    }

    /** The batch is played: every round of it started and recorded. */
    get batchDone(): boolean {
        return this.pending.base === 0 && this.pending.pr === 0;
    }

    /** No round of it was started or played ahead. */
    get untouched(): boolean {
        return this.rounds.base === 0 && this.rounds.pr === 0;
    }

    /** Starts one round's durable step. No await before step(): the step is numbered when this is called, so the caller decides the order. */
    launch(side: 'base' | 'pr'): Promise<Launched> {
        throwIfStopped(this.args.cancellation);
        this.pending[side]--;
        const round = ++this.rounds[side];
        // The baseline this round diffs against, and whether its side has a lane: what is known when it starts.
        const knownBaseline = this.baseline;
        const keepsLines = this.answers[side].length < 2;
        const played = this.args.step(roundName(this.args, side, round), () => playRound(this.roundArgs, side, round, knownBaseline, keepsLines));
        return played.then((out) => ({ probe: this, side, out }));
    }

    /**
     * What a round's recorded result changes, in the order one round after the other would. A result that halts is kept
     * as this probe's fault and nothing after it is applied; it is thrown once every earlier probe is decided.
     */
    async absorb(side: 'base' | 'pr', out: RoundOut, keepNow = side === 'base'): Promise<void> {
        if (this.fault && !haltsRun(out)) return;
        try {
            if ('claimFailure' in out) throwClaimLeaseFailure(out.claimFailure);
            // Thrown from what the step recorded, so a resumed workflow stops at the same round.
            if ('pastDeadline' in out) throw new RunDeadlineError();
            // From the recorded step, so a resumed workflow diffs against the same round.
            if (out.baseline && !this.baseline) this.baseline = out.baseline;
            // From the recorded step, so a resumed workflow replays the recorded leak and halts the same way.
            if (out.violation) throw new SecurityViolationError(side, out.violation);
            if (out.leaked) throw new CanaryLeakError('probe_output');
        } catch (error) {
            this.halt(error, side);
            return;
        }
        const s = out.gate;
        if (out.lane) {
            this.lanes[side] ??= out.lane;
            this.answers[side].push({ round: s.round, sample: { fields: s.fields, ...(out.text ? { text: out.text } : {}) } });
        }
        if (keepNow) await this.keepStep(s);
        else this.batchPr.push(s);
    }

    /** Nothing more of this probe is played or applied: the first halt is kept and thrown when the probe is first undecided. */
    halt(error: unknown, side?: 'base' | 'pr'): void {
        // The Run's time ending says less than what the other side found: a canary or a security violation takes its place.
        if (this.fault?.error instanceof RunDeadlineError && (error instanceof CanaryLeakError || error instanceof SecurityViolationError)) this.fault = undefined;
        this.fault ??= { error, ...(side ? { side } : {}) };
        this.pending = { base: 0, pr: 0 };
    }

    private async keepStep(s: GateStep): Promise<void> {
        this.steps.push(s);
        await this.args.onStep?.(s);
    }

    /**
     * The batch is played and every earlier probe is decided: its PR steps are kept, then the gate decides on this
     * probe's rounds, with the rounds of the earlier probes for the unreachable cutoff. Undefined: the gate asked for
     * more rounds, now pending.
     */
    async decide(prior: readonly GateStep[]): Promise<ReplayResult | undefined> {
        for (const s of this.batchPr) await this.keepStep(s);
        this.batchPr = [];
        const steps = this.steps;
        // A side that never answered after its resets on the last rounds: more rounds only wait out the ready check again.
        const unreachable = unreachableSideOf([...prior, ...steps]);
        if (unreachable) {
            return {
                decision: { kind: 'verdict', verdict: 'inconclusive', reason: `${unreachable.side === 'pr' ? 'the PR' : 'main'} did not answer after its reset; the replay stopped`, differingFields: [], maskedFields: [] },
                steps,
                unreachable,
            };
        }
        const d = decideProbe(steps, { pinnedImageId: this.args.pinnedImageId, maxRoundsPerSide: this.maxRounds, ...(this.args.readyAt ? { readyAt: this.args.readyAt } : {}), ...(this.knownUnstableFields.length ? { knownUnstableFields: this.knownUnstableFields } : {}), ...this.namesAnswer() });
        if (d.kind === 'verdict') return { decision: d, steps, ...this.lanesOf(d.differingFields), ...this.diffOf(d.differingFields, d.maskedFields, d.coldStart) };
        this.decisions++;
        if (this.decisions < this.maxRounds * 2 + 2 && this.rounds.base + d.base <= this.maxRounds && this.rounds.pr + d.pr <= this.maxRounds) {
            this.pending = { base: d.base, pr: d.pr };
            if (!this.batchDone) return undefined;
        }
        return {
            decision: { kind: 'verdict', verdict: 'inconclusive', reason: 'round limit reached', differingFields: [], maskedFields: [] },
            steps,
            ...this.lanesOf([]),
            ...this.diffOf([], []),
        };
    }

    /** Who said what the body holds, if anyone did: a status alone says nothing of a refusal inside a 200. */
    private namesAnswer(): { namesAnswer?: 'planner' | 'author' } {
        if (this.args.intent?.some((i) => i.assertions.some((a) => a.kind !== 'status'))) return { namesAnswer: 'author' };
        return this.args.assertions?.bodyIncludes ? { namesAnswer: 'planner' } : {};
    }

    /**
     * What the two sides answered, from the first round of each the gate decided on: a cold one it set aside is not what the
     * finding is about. Shown, and read by the intent classifier; the verdict is already decided.
     */
    private diffOf(differing: string[], masked: string[], cold: ReadonlyArray<{ side: 'base' | 'pr'; round: number }> = []): { responseDiff?: ResponseDiff; statusChange?: { base: number; pr: number }; sameClientError?: number } {
        const setAside = new Set(cold.map((c) => `${c.side}:${c.round}`));
        const answerOf = (side: 'base' | 'pr') => this.answers[side].find((a) => !setAside.has(`${side}:${a.round}`))?.sample;
        const [base, pr] = [answerOf('base'), answerOf('pr')];
        if (!base || !pr) return {};
        const shown = (s: ResponseSample) => ({ ...s, fields: withoutPlaces(s.fields, masked) });
        const responseDiff = responseDiffOf({ base: shown(base), pr: shown(pr), differing, masked, clean: this.clean });
        const statusChange = statusChangeOf(base, pr);
        const sameClientError = agreedClientErrorOf(base, pr);
        return { ...(responseDiff ? { responseDiff } : {}), ...(statusChange ? { statusChange } : {}), ...(sameClientError ? { sameClientError } : {}) };
    }

    private lanesOf(differingFields: string[]): { lanes?: ReplayLanes } {
        const { lanes } = this;
        if (!lanes.base || !lanes.pr) return {};
        return { lanes: replayLanesOf(lanes.base, lanes.pr, { responseDiffers: differingFields.length > 0 }) };
    }
}

/**
 * The first steps of browser probes that both sides stopped at on every round. Every round starts from the same reset
 * state, so a later probe that opens with those same steps stops there too: it is settled without a round. A plan often
 * sends several checks through one door (open the page, wait for the list), and each one that finds it shut costs three
 * full browser rounds.
 */
class ShutDoors {
    private readonly reasons = new Map<string, string>();

    private keyOf(args: ReplayArgs, steps: number): string | undefined {
        const { spec } = args.probe;
        return spec.kind === 'browser' ? JSON.stringify([{ ...spec, steps: spec.steps.slice(0, steps) }, args.given]) : undefined;
    }

    learn(args: ReplayArgs, r: ReplayResult): void {
        const at = stoppedOnTheWayAt(r.decision, r.steps);
        const key = at === undefined ? undefined : this.keyOf(args, at);
        if (key) this.reasons.set(key, r.decision.reason);
    }

    /** The decision of a probe that opens with steps known to stop, or undefined: it plays. */
    settle(args: ReplayArgs): ReplayResult | undefined {
        if (this.reasons.size === 0 || args.probe.spec.kind !== 'browser') return undefined;
        for (let n = 1; n <= args.probe.spec.steps.length; n++) {
            const reason = this.reasons.get(this.keyOf(args, n)!);
            if (reason) return { decision: { kind: 'verdict', verdict: 'inconclusive', reason: `${reason}; ${SAME_FIRST_STEPS}`, differingFields: [], maskedFields: [] }, steps: [] };
        }
        return undefined;
    }
}
/** Closes the reason of a probe settled by an earlier one's rounds. */
export const SAME_FIRST_STEPS = 'an earlier check of this Run opened with the same steps and stopped there, so this one was not played';

/**
 * How many probes past the first undecided one may play rounds: a side the first one does not need starts the next
 * probe's rounds instead of waiting idle (with no round snapshot every reset is a full compose restart, about a minute).
 */
export const REPLAY_PROBES_AHEAD = 1;

/**
 * Replays probes in order and yields each one's result in that order, as replaying them one after the other would:
 * the same rounds, in the same batches, decided by the gate on the same steps. Each side's machine plays one round at
 * a time, so the claim's own state (its ready waits) sees the rounds in the same order. What changes is only when a
 * round starts: while the first undecided probe needs rounds of one side only (the gate asks base or PR again), the
 * other side starts the next probe's rounds (at most REPLAY_PROBES_AHEAD probes ahead).
 *
 * Deterministic for a durable runner: rounds start in ticks; a tick picks at most one round per side from what is
 * recorded (the earliest probe that wants a round of that side), starts them base first in one synchronous call, and
 * waits for every round it started before it applies them, so no step is left running when it throws or yields.
 * After a base round main did not answer, no probe ahead plays: the replay may be about to stop there (unreachable.ts).
 * A round that halts (a lost lease, the deadline, a step that threw) stops the rounds of its probe and of every
 * later one, and is thrown once the probes before it are decided, as one after the other would have reached it.
 * A leak or a violation, in any probe, wins over any other end of the replay (a side found unreachable, another
 * probe's halt): the Run ends halted. The probes before it are still decided, as one after the other would, except
 * that no round starts any more on the claim a violation flagged.
 * The sequence ends after a side found unreachable: the replay stops there.
 */
export async function* replaySequence(probes: readonly ReplayArgs[], opts: { prior?: readonly GateStep[] } = {}): AsyncGenerator<ReplayResult, void, undefined> {
    const prior: GateStep[] = [...(opts.prior ?? [])];
    const open: ProbeReplay[] = [];
    const doors = new ShutDoors();
    let next = 0;
    for (const p of probes) throwIfStopped(p.cancellation);

    // When main did not answer after its last reset (the base's last round played, or the last one of an open probe, such as a
    // first base round played before the replay), the replay may be about to stop (unreachable.ts): no probe ahead is started then.
    let lastBase = [...prior].reverse().find((s) => s.side === 'base');
    const lastBaseOf = (p: ProbeReplay) => [...p.steps].reverse().find((s) => s.side === 'base');
    const mayStop = () => [lastBase, ...open.map(lastBaseOf)].some((s) => !!s && unreachableRound(s));
    const halted = () => open.findIndex((p) => !!p.fault);
    // A leak or a violation recorded by any open probe, even one ahead: the Run must end halted, whatever the probes before it decide.
    const securityHalt = () => open.find((p) => p.fault && isSecurityHalt(p.fault.error))?.fault;
    // A violation flags its side's claim: no round starts there any more, not even one the first undecided probe needs.
    const flagged = () => open.find((p) => p.fault?.error instanceof SecurityViolationError)?.fault;
    /** The earliest open probe that wants a round of that side, never one at or past a probe that halts, and none on a flagged claim. */
    const pick = (side: 'base' | 'pr') => {
        const violation = flagged();
        if (violation && (violation.side === undefined || violation.side === side)) return undefined;
        const stop = mayStop() ? 1 : halted();
        return open.find((p, i) => (stop < 0 || i < stop) && p.wants(side));
    };
    const canOpen = () => next < probes.length && halted() < 0 && !mayStop() && open.length <= REPLAY_PROBES_AHEAD;
    const openNext = async () => {
        const p = new ProbeReplay(probes[next++]);
        open.push(p);
        await p.open();
    };


    while (open.length > 0 || next < probes.length) {
        if (open.length === 0) await openNext();
        // Decide the first undecided probes whose batch is played, in order.
        while (open.length > 0) {
            const head = open[0];
            if (head.fault) throw (securityHalt() ?? head.fault).error;
            // Decided by what earlier probes recorded, so a resumed workflow settles the same probes.
            const known = head.untouched ? doors.settle(head.args) : undefined;
            if (!known && !head.batchDone) break;
            const result = known ?? (await head.decide(prior));
            if (!result) break;
            doors.learn(head.args, result);
            open.shift();
            // The replay stops here: a leak or a violation a probe ahead already recorded still halts the Run.
            const security = result.unreachable ? securityHalt() : undefined;
            if (security) throw security.error;
            prior.push(...result.steps);
            yield result;
            if (result.unreachable) return;
            if (open.length === 0 && next < probes.length) await openNext();
        }
        if (open.length === 0) continue;
        // A side the first undecided probes do not need starts the next probe's rounds.
        let base = pick('base');
        let pr = pick('pr');
        while ((!base || !pr) && canOpen()) {
            await openNext();
            base = pick('base');
            pr = pick('pr');
        }
        // Read before either starts: a browser probe's PR round waits for a base round of this same tick.
        const sides = [...(base ? [{ probe: base, side: 'base' as const }] : []), ...(pr ? [{ probe: pr, side: 'pr' as const }] : [])];
        if (sides.length === 0) {
            // No round starts on a flagged claim: when the first undecided probe needs one there, the halt ends the replay.
            const security = securityHalt();
            if (security) throw security.error;
            continue;
        }
        const settled = await Promise.allSettled(sides.map((x) => x.probe.launch(x.side)));
        for (const [i, r] of settled.entries()) {
            // A round whose step threw (a stopped Run, a step that failed for good) halts its probe like a recorded halt.
            if (r.status === 'rejected') sides[i].probe.halt(r.reason, sides[i].side);
            else {
                await r.value.probe.absorb(r.value.side, r.value.out);
                if (r.value.side === 'base' && 'gate' in r.value.out) lastBase = r.value.out.gate;
            }
        }
    }
}

export async function replayProbe(args: ReplayArgs): Promise<ReplayResult> {
    throwIfStopped(args.cancellation);
    for await (const result of replaySequence([args], { prior: args.prior ?? [] })) return result;
    throw new Error('the replay ended without a decision');
}
