import { captureFrom, type Given, givenProbeOf, givenRequestText, type GivenVars, probeWithGiven } from '@libs/runtime/contracts/probe-given';
import { type EnvError, type EnvironmentRuntime, isEnvError } from '@libs/runtime/environment';
import type { Probe } from '@libs/runtime/probe';

import { isSecurityViolation } from './security-violation';

// A probe's given requests (contracts/probe-given.ts), played on one side's
// machine after its reset: each one as an http probe of its own, unrecorded
// and without evidence capture, so neither its request log (entry-point
// coverage) nor its logs and db effects (the evidence window starts at the
// probe) ever count. What they answered decides only whether the probe can be
// sent at all, and with which captured values.

/** A gateway or an app still starting answers these: the given request is sent again, as the warm-up sends a cold route. */
const STARTING = new Set([502, 503, 504]);
export const GIVEN_MAX_TRIES = 3;
export const GIVEN_INTERVAL_MS = 1_000;

export type GivenPlayed =
    /** Every given request answered 2xx: the probe to send, with the captured values written in. */
    | { probe: Probe }
    /** One did not, or a value it should have answered is missing: the probe is not sent. `failure` says which and how. */
    | { failure: string; imageId: string }
    /** The link or the machine failed: the round ends as that error, as a failed reset does. */
    | { error: EnvError };

export async function playGiven(args: {
    env: EnvironmentRuntime;
    claimId: string;
    probe: Probe;
    given: Given;
    /** The step id of try `t` of given request `i`: derived from the round's, so a resumed workflow reuses it. */
    stepIdOf: (i: number, t: number) => string;
    sleep: (ms: number) => Promise<void>;
}): Promise<GivenPlayed> {
    const vars: GivenVars = {};
    // The image the machine answered on: the gate checks a round against the Run's pin.
    let imageId = '';
    for (let i = 0; i < args.given.length; i++) {
        const r = args.given[i];
        const toSend = givenProbeOf(args.probe, args.given, i, vars);
        if (!toSend) return { failure: `given request ${i + 1} (${givenRequestText(r)}) could not be written: a value it uses was not captured`, imageId };
        let status: number | undefined;
        let body = '';
        for (let t = 0; t < GIVEN_MAX_TRIES; t++) {
            const out = await args.env.probe(args.claimId, toSend, args.stepIdOf(i, t));
            if (isSecurityViolation(out) || isEnvError(out)) return { error: out };
            imageId = out.imageId;
            status = out.http?.status;
            body = out.http?.body ?? '';
            if (status === undefined || !STARTING.has(status)) break;
            if (t < GIVEN_MAX_TRIES - 1) await args.sleep(GIVEN_INTERVAL_MS);
        }
        if (status === undefined || status < 200 || status > 299) return { failure: `given request ${i + 1} (${givenRequestText(r)}) answered ${status ?? 'nothing'}`, imageId };
        const captured = captureFrom(r, body);
        if ('missing' in captured) return { failure: `given request ${i + 1} (${givenRequestText(r)}) answered ${status} without a value for ${captured.missing} at ${r.capture?.[captured.missing]}`, imageId };
        Object.assign(vars, captured.vars);
    }
    const probe = probeWithGiven(args.probe, vars);
    return probe ? { probe } : { failure: 'the probe could not be written: a value it uses was not captured', imageId };
}
