import type { GateStep, StatedIntentCheck } from '@libs/runtime/gate';
import { expectedHolds, normalizeFields } from '@libs/runtime/gate/probe-fields';
import type { EnvError, ProbeOutcome } from '@libs/runtime/environment';
import type { BrowserRefusal } from '@libs/runtime/contracts/enums';
import type { Probe, ProbeResult } from '@libs/runtime/probe';
import type { ProbeAssertions } from '@libs/runtime/contracts/probe-assertions';

// The gate step of one observer round: its result's compared fields
// (gate/probe-fields.ts) and whether the probe's expectation held, or the
// environment error that stood in for a result.

/** The first service the cell found exited on a round that got no answer: its exit code and the tail of its log. */
/** The exited service the round names: the one the probe calls when it is among them (marked public), else the first. */
function exitedOf(result: EnvError, publicService?: string): Pick<GateStep, 'exited'> {
    const services = 'services' in result ? (result.services ?? []) : [];
    const mine = publicService ? services.find((x) => x.name === publicService) : undefined;
    const shown = mine ?? services[0];
    return shown ? { exited: { name: shown.name, exitCode: shown.exitCode, logTail: shown.logTail.slice(-10), ...(mine ? { public: true } : {}) } } : {};
}

/**
 * Why the probe's browser rounds could not play, from the category the cell named on a lost round: the PR side's first, else the
 * base's (the PR's is what the developer can change). Undefined when no round carries one (an older cell, or a probe that played).
 */
export function browserRefusalOf(steps: readonly GateStep[]): BrowserRefusal | undefined {
    return steps.find((s) => s.side === 'pr' && s.browserRefusal)?.browserRefusal ?? steps.find((s) => s.browserRefusal)?.browserRefusal;
}

/**
 * The pages a browser probe stood on, as the requests that would serve them. A single-page app opens `/counter/menu` from
 * `/` without asking for it, so the request log alone says no probe reached that page.
 */
const pagesOf = (result: ProbeResult) => (result.browser?.steps ?? []).flatMap((s) => (s.ok && s.page ? [{ method: 'GET', route: s.page }] : []));

export function toGateStep(args: {
    probe: Probe;
    assertions?: ProbeAssertions;
    /** An intent probe's quoted assertions: its expectation (gate/stated-intent.ts). */
    intent?: readonly StatedIntentCheck[];
    side: 'base' | 'pr';
    round: number;
    stepId: string;
    result: ProbeOutcome | EnvError;
    /** This round is the browser probe's baseline (the screenshots every other round is diffed against). */
    baselineRound?: boolean;
    /** What the ready check answered right before the probe (GateStep.readyStatus). */
    readyStatus?: number;
    /** The round got past its reset (GateStep.afterReset). */
    afterReset?: boolean;
    /** The ready check found the app exited before the probe was sent (GateStep.exitedBeforeProbe). */
    exitedBeforeProbe?: boolean;
    /** The service the probe calls (the ready check's target): an exit of it is the app's, any other a sidecar's. */
    publicService?: string;
    /** The writes its given requests made (GateStep.givenWrites). */
    givenWrites?: GateStep['givenWrites'];
    /** The probe's given requests failed on this round (worker/run/given.ts): the probe was never sent. */
    given?: { failure: string; imageId: string; /** The failure is the sign-in of a role the Run withholds (GateStep.signInWithheld). */ withheld?: boolean };
}): GateStep {
    const { probe, side, round, stepId, result } = args;
    if (args.given) {
        // A healthy round that answered only this: no request log (a given request that failed covers no route), no expectation.
        return {
            stepId,
            probeId: probe.id,
            side,
            round,
            executor: 'observer',
            imageId: args.given.imageId,
            transport: 'ok',
            vmHealth: 'ok',
            timedOut: false,
            fields: { given: args.given.failure },
            expectedHolds: false,
            given: args.given.failure,
            ...(args.given.withheld ? { signInWithheld: true } : {}),
            ...(round === 1 ? { warmup: true } : {}),
            requests: [],
        };
    }
    if ('code' in result) {
        return {
            stepId,
            probeId: probe.id,
            side,
            round,
            executor: 'observer',
            imageId: '',
            transport: result.code === 'transport_lost' || result.code === 'cell_unavailable' ? 'lost' : 'ok',
            vmHealth: result.code === 'vm_unhealthy' ? result.vmHealth : 'ok',
            timedOut: result.code === 'timeout',
            fields: {},
            expectedHolds: false,
            ...(round === 1 ? { warmup: true } : {}),
            ...exitedOf(result, args.publicService),
            ...(result.code === 'transport_lost' && result.browserRefusal ? { browserRefusal: result.browserRefusal } : {}),
            ...(args.afterReset ? { afterReset: true } : {}),
            ...(args.exitedBeforeProbe ? { exitedBeforeProbe: true } : {}),
            ...(result.code === 'cell_unavailable' ? { cellFault: true } : {}),
            ...(args.readyStatus !== undefined ? { readyStatus: args.readyStatus } : {}),
        };
    }
    return {
        stepId,
        probeId: probe.id,
        side,
        round,
        executor: result.executor,
        imageId: result.imageId,
        transport: result.transport,
        // From step.result: an OOM or crash on the PR side is what pr_destabilizes_machine reads.
        vmHealth: result.vmHealth ?? 'ok',
        timedOut: false,
        fields: normalizeFields(probe, result, { baselineRound: args.baselineRound }),
        expectedHolds: expectedHolds(probe, result, args.assertions, args.intent),
        // Round 1 follows the side's first reset: the gate may set it aside when only it differs (GateStep.warmup).
        ...(round === 1 ? { warmup: true } : {}),
        requests: [...(result.requests ?? []).map((r) => ({ method: r.method, route: r.route })), ...pagesOf(result)],
        ...(args.givenWrites?.length ? { givenWrites: args.givenWrites } : {}),
        ...(args.readyStatus !== undefined ? { readyStatus: args.readyStatus } : {}),
        ...(args.afterReset ? { afterReset: true } : {}),
    };
}
