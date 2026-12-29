import { captureFrom, captureHoldOf, fillHoldOf, type Given, type GivenHeld, givenProbeOf, givenRequestText, type GivenVars, probeWithGiven } from '@libs/runtime/contracts/probe-given';
import { type EnvError, type EnvironmentRuntime, isEnvError } from '@libs/runtime/environment';
import type { Probe } from '@libs/runtime/probe';
import type { ProbeHold } from '@libs/runtime/protocol';

import { prepareRole, type RunRoles } from './probe-roles';
import { isSecurityViolation } from './security-violation';

// A probe's given requests (contracts/probe-given.ts), played on one side's
// machine after its reset: each one as an http probe of its own, unrecorded
// and without evidence capture, so its logs and db effects (the evidence window
// starts at the probe) never count. What they answered decides only whether the
// probe can be sent at all, and with which captured values. Its writes, as the
// observer logged them, go with the round: a probe planned for the route it
// writes to, and that reads what came of it, tests that route (coverageOf).

/**
 * An app still starting answers these: the given request is sent again, as the warm-up sends a cold route. A write is
 * sent again only on 503 (refused before it ran); a 502 or 504 may come after the app applied it, so only a read retries them.
 */
const STARTING = new Set([502, 503, 504]);
const sendAgain = (method: string, status: number) => STARTING.has(status) && (status === 503 || method === 'GET');
export const GIVEN_MAX_TRIES = 3;
export const GIVEN_INTERVAL_MS = 1_000;

type LoggedRequest = { method: string; route: string };
const isRead = (method: string) => ['GET', 'HEAD', 'OPTIONS'].includes(method.toUpperCase());

export type GivenPlayed =
    /** Every given request answered 2xx: the probe to send, with the captured values written in. `hold`: the ones the cell keeps and writes itself, to send with every send of this probe. */
    | { probe: Probe; hold?: ProbeHold; /** The writes the observer logged (GateStep.givenWrites). */ writes?: LoggedRequest[] }
    /** One did not, or a value it should have answered is missing: the probe is not sent. `failure` says which and how. */
    | { failure: string; imageId: string; /** A given request's role could not sign in (probe-roles.ts `withheld`). */ withheld?: true; /** The Run tries that sign-in again before the replay (RolePrepared). */ retried?: true; /** What the request answered, when that is the failure. */ status?: number; /** The machine did not keep a masked value: other values in the request change nothing. */ notKept?: true }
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
    /** The Run's probe roles: a given request that names one is sent with its header, resolved on this claim (probe-roles.ts). */
    roles?: RunRoles;
}): Promise<GivenPlayed> {
    const vars: GivenVars = {};
    const held: GivenHeld = {};
    const writes: LoggedRequest[] = [];
    // The image the machine answered on: the gate checks a round against the Run's pin.
    let imageId = '';
    for (let i = 0; i < args.given.length; i++) {
        const r = args.given[i];
        const toSend = givenProbeOf(args.probe, args.given, i, vars, held);
        if (!toSend) return { failure: `given request ${i + 1} (${givenRequestText(r)}) could not be written: a value it uses was not captured, or reads as a placeholder itself`, imageId };
        let status: number | undefined;
        let body = '';
        let kept: string[] = [];
        let answeredBy = '';
        let logged: LoggedRequest[] = [];
        const capture = captureHoldOf(r);
        const fill = fillHoldOf(toSend, held);
        const hold: ProbeHold | undefined = capture || fill ? { ...(capture ? { capture } : {}), ...(fill ? { fill } : {}) } : undefined;
        // The header of its role, read from the machine this request goes to; never sent as `role`. Try GIVEN_MAX_TRIES is no send's: its step id is the read's.
        const prepared = await prepareRole(args.roles, { env: args.env, claimId: args.claimId, probe: toSend, stepId: args.stepIdOf(i, GIVEN_MAX_TRIES) });
        if ('error' in prepared) return { error: prepared.error };
        if ('failure' in prepared) return { failure: `given request ${i + 1} (${givenRequestText(r)}): ${prepared.failure}`, imageId, ...(prepared.withheld ? { withheld: true as const } : {}), ...(prepared.retried ? { retried: true as const } : {}) };
        for (let t = 0; t < GIVEN_MAX_TRIES; t++) {
            // Masked the moment it comes back: nothing below reads a role value.
            const sent = await args.env.probe(args.claimId, prepared.probe, args.stepIdOf(i, t), undefined, hold);
            const out = args.roles ? args.roles.redact(sent) : sent;
            if (isSecurityViolation(out) || isEnvError(out)) return { error: out };
            // No answer from a lost link or a machine that went down: the round is unhealthy, which the gate reads as such, never as a given failure.
            if (out.transport !== 'ok') return { error: { code: 'transport_lost', stepId: out.stepId } };
            if (out.vmHealth && out.vmHealth !== 'ok') return { error: { code: 'vm_unhealthy', stepId: out.stepId, vmHealth: out.vmHealth } };
            imageId = out.imageId;
            status = out.http?.status;
            body = out.http?.body ?? '';
            kept = out.held ?? [];
            logged = out.requests ?? [];
            answeredBy = args.stepIdOf(i, t);
            if (status === undefined || !sendAgain(r.method, status)) break;
            if (t < GIVEN_MAX_TRIES - 1) await args.sleep(GIVEN_INTERVAL_MS);
        }
        if (status === undefined || status < 200 || status > 299) return { failure: `given request ${i + 1} (${givenRequestText(r)}) answered ${status ?? 'nothing'}`, imageId, ...(status !== undefined ? { status } : {}) };
        const captured = captureFrom(r, body, kept);
        if ('masked' in captured) return { failure: `given request ${i + 1} (${givenRequestText(r)}) answered ${status} with ${captured.masked} masked, and the machine did not keep it for the next request`, imageId, notKept: true };
        if ('missing' in captured) return { failure: `given request ${i + 1} (${givenRequestText(r)}) answered ${status} without a value for ${captured.missing} at ${r.capture?.[captured.missing]}`, imageId };
        writes.push(...logged.filter((l) => !isRead(l.method)).map(({ method, route }) => ({ method, route })));
        Object.assign(vars, captured.vars);
        // A name captured twice is its last value, wherever that one is.
        for (const name of Object.keys(captured.vars)) delete held[name];
        for (const name of kept) if (name in (r.capture ?? {})) held[name] = answeredBy;
    }
    const probe = probeWithGiven(args.probe, vars, held);
    const fill = probe ? fillHoldOf(probe, held) : undefined;
    return probe ? { probe, ...(fill ? { hold: { fill } } : {}), ...(writes.length ? { writes } : {}) } : { failure: 'the probe could not be written: a value it uses was not captured, or reads as a placeholder itself', imageId };
}
