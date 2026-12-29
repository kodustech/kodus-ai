import { createHash } from 'crypto';

import { ERRORED_ON_BASE, type ReconAnswer, RUN_PLAN_LIMITS, type PlannedProbe } from '@libs/runtime/contracts/run-plan';
import type { EntryPoint } from '@libs/runtime/entry-points';
import { type EnvironmentRuntime, isEnvError } from '@libs/runtime/environment';
import { acknowledgedOnly, emptyJsonAnswer, refusedJsonAnswer } from '@libs/runtime/gate/gate';
import { effectiveCompare, normalizeFields, notJsonBodyFields } from '@libs/runtime/gate/probe-fields';
import type { Probe } from '@libs/runtime/probe';
import type { EvidenceRequest, ProbeHold } from '@libs/runtime/protocol';
import { redactPatterns } from '@libs/runtime/redaction';

import { type Canary, CanaryLeakError, containsCanary, redactCanaries } from '../canary/canary';
import { playGiven } from '../run/given';
import { prepareRole, type RunRoles } from '../run/probe-roles';
import { isSecurityViolation } from '../run/security-violation';
import type { BrowserRehearsal } from './plan-recon-browser';

// The reconnaissance pass (planner-eval.md fix 2, P2 and P8): before the
// replay, each http probe of the plan goes once to the base machine, and what
// it answered (status, media type, the start of the body) shows whether the
// request reaches the app at all and whether its compared fields can show a
// change. A plan with a doubt gets one more planner round to fix its paths
// and its compare, never its expected status: taking the status from base
// would hide every bug base already has, so the worker keeps the status the
// planner first predicted for each probe id.
//
// No reset before or after: the replay resets each side before every round,
// so whatever a probe changes on base here is gone before anything is
// compared.

/** Given request i, try t of a probe's reconnaissance: its own step number, past the probe's own sends (0 and 1). */
const GIVEN_STEP_BASE = 100;
/** The step number of a probe's own role read in its reconnaissance (past the sends and the given requests'). */
const ROLE_STEP = 99;

export const RECON_LIMITS = {
    /** One request per probe (two for a GET, to see whether the body varies), at most this long each. */
    timeoutMs: 15_000,
} as const;

/** A cell opens a page only for a step that asks for the browser capture. No upload goes with it: the rehearsal keeps no screenshot. */
const BROWSER_PLAY: EvidenceRequest = { capture: ['browser'] };

const HTML = /^text\/html\b/i;
const JSON_TYPE = /\bjson\b/i;

const headerOf = (headers: Record<string, string>, name: string) => Object.entries(headers).find(([k]) => k.toLowerCase() === name)?.[1];
const digest = (body: string) => createHash('sha256').update(body).digest('hex');
/** What the gate compares of a body that is not JSON (an HTML page's text and markup, any other body's digest), or the body's digest. */
const comparedBody = (r: { headers: Record<string, string>; body: string }) => {
    try {
        JSON.parse(r.body);
        return digest(r.body);
    } catch {
        return JSON.stringify(notJsonBodyFields(r.headers, r.body));
    }
};
const requestOf = (p: PlannedProbe) => (p.probe.spec.kind === 'http' ? `${p.probe.spec.method} ${p.probe.spec.path}`.slice(0, 1_100) : p.probe.spec.kind);

/** A doubt as the contract takes it: a longer one (a recipe with many roles, a long failure) is clipped, never sent to be refused. */
const doubtOf = (text: string): string => (text.length <= RUN_PLAN_LIMITS.reconDoubtChars ? text : `${text.slice(0, RUN_PLAN_LIMITS.reconDoubtChars - 1)}…`);

/**
 * What the reconnaissance read of an answer beyond what the planner is sent: base's whole body selected nothing (the gate's
 * empty-answer rule on the fields it compares), so base and the PR would compare two empty answers; or it refused the
 * request in the body of a 2xx (the gate's rule too).
 */
type ReadAnswer = Omit<ReconAnswer, 'doubts'> & { emptyOnBase?: boolean; refusedOnBase?: boolean; acknowledgedOnBase?: boolean };

/** A test account that did not sign in will not in the replay either: the plan has to get in another way. */
const ACCOUNT_UNUSABLE = 'Do not name this role again in this plan: sign up and sign in with given requests, as the app does';

/** One the machine did not finish: the Run signs in again before the replay, so the plan may keep the role. */
const ACCOUNT_RETRIED = 'Kody tries this sign-in again before the replay: keep the role, or sign up and sign in with given requests';
const accountDoubt = (f: { failure: string; retried?: true }): string => `${f.failure}. ${f.retried ? ACCOUNT_RETRIED : ACCOUNT_UNUSABLE}`;

/** How an app refuses a record that is already there: a conflict, a validation, or an error it did not handle. */
const mayAlreadyExist = (status: number | undefined): boolean => status !== undefined && ([400, 409, 422].includes(status) || status >= 500);

/** The doubts one answer raises about its probe; empty when the probe reached the app and its fields can show a change. */
export function reconDoubts(p: PlannedProbe, a: ReadAnswer, entryPoints: Pick<EntryPoint, 'id' | 'added'>[], roleNames: readonly string[] = []): string[] {
    if (a.error) return [`base gave no answer (${a.error}): the request may not reach the app`];
    const doubts: string[] = [];
    // A route the PR adds is absent on base by design; anything else answering 404 or 405 is a path or a method the app does not serve.
    const added = entryPoints.some((e) => e.id === p.entryPoint && e.added);
    if ((a.status === 404 || a.status === 405) && !added) doubts.push(`base answered ${a.status}: the app may serve this route under another path (a mount prefix) or method`);
    // Refused before the handler: the replay would compare two refusals and learn nothing about the change.
    if (a.status === 401 || a.status === 403)
        doubts.push(
            // Short enough for the contract's reconDoubtChars with the role names last: a longer doubt made the API refuse the planner call.
            `base answered ${a.status}: refused before the handler, so no changed code ran; send the credential it expects (the probe's "role" or its middleware's header) and expect the handler's status, or take another route to the same code, or cannotProve; ${
                roleNames.length ? `the recipe declares these roles: ${roleNames.join(', ')}` : 'the recipe declares no role'
            }`,
        );
    // The app validated the input and refused it: the handler, and so the changed code, never ran, and the replay would compare two refusals. The planner's own
    // prediction decides: a probe planned to expect the 4xx is a negative test, not a bad request.
    if ((a.status === 400 || a.status === 422) && p.assertions?.status !== a.status)
        doubts.push(
            `base answered ${a.status}: the input was refused before the handler ran; read the validator and the body it answered, send a valid request (body, content-type, the probe's "role" or credential) and keep your expected status`,
        );
    // The app errored on the request itself: base and the PR would answer the same 5xx and the changed code is never compared
    // (the gate leaves it inconclusive). The planner reads the body base answered and fixes the payload, unless it predicted the error.
    if (a.status !== undefined && a.status >= 500 && p.assertions?.status !== a.status)
        doubts.push(`${ERRORED_ON_BASE} (${a.status}) before it showed any behavior: read the body it answered and the handler, fix the payload (fields, ids the given steps create, "role") and keep your expected status; if this error is what the pull request changes, submit the probe as it is`);
    // Predicted or not, the same 5xx on both sides compares nothing (the gate leaves it inconclusive too).
    if (a.status !== undefined && a.status >= 500 && p.assertions?.status === a.status)
        doubts.push(`base answered the ${a.status} you expect: both sides will, whatever the changed code does; if the pull request changes this error, expect the status it gives; else make what the request needs with given, take another route, or cannotProve`);
    const html = !!a.contentType && HTML.test(a.contentType);
    const json = !!a.contentType && JSON_TYPE.test(a.contentType);
    if (html) doubts.push('base answered an HTML page: if this is an API route, the request reached the web app instead (a missing mount prefix); if it is a page, it is compared by its visible text and the shape of its markup');
    if (a.varies && !json) doubts.push('two identical requests got different bodies on base (an HTML page: different text or markup): a compare of that body cannot show a change here');
    if (a.bodyIncludesOnBase === false) doubts.push("assertions.bodyIncludes is not in base's body: write the text base shows");
    // A filter, a status set or a date window over data that is not there: both sides answer nothing and the change never shows.
    if (a.emptyOnBase)
        doubts.push(
            'base answered an empty result (no item, zero counts): base and the PR would compare two empty answers; create what the request selects with given (an item the changed condition keeps and one it drops, dated inside its window) or match seeded data',
        );
    // The write went through and its answer says no more: a bug in what it wrote answers the same.
    if (a.acknowledgedOnBase)
        doubts.push(
            `base only acknowledged the request (${a.status}, no content): both sides will, whatever the changed code did with it; move this request to "given" and make the probe the request or the sql query that reads what it changed, with data the changed lines act on, or cannotProve`,
        );
    // A refusal the probe names is what it tests.
    if (a.refusedOnBase && !p.assertions?.bodyIncludes)
        doubts.push(
            `base answered ${a.status}, but its body says the request was refused, so the changed code may not have run: read why and the code behind it, make what it asks for with given, or cannotProve; if the refusal is what you test, name its text in assertions.bodyIncludes`,
        );
    const compare = effectiveCompare(p.probe);
    if (!json && !html && a.status !== undefined && a.status < 400 && compare.includes('json') && !p.assertions?.bodyIncludes && (a.bodyStart ?? '') !== '')
        doubts.push('the body is not JSON, so it is compared only by its digest');
    return doubts.slice(0, 5).map(doubtOf);
}

/** The answer for a probe that is not sent at all, with why; `clean` masks what its own request says. */
export const notSentAnswer = (p: PlannedProbe, why: string, clean: (text: string) => string): ReconAnswer => ({ probeId: clean(p.probe.id).slice(0, 128), request: clean(requestOf(p)).slice(0, 1_100), doubts: [doubtOf(why)] });

export interface ReconResult {
    answers: ReconAnswer[];
    /** The cell saw the base's code exfiltrate during a recon request. */
    securityViolation?: string;
}

/**
 * Sends each http probe of the plan to the base claim once (a GET twice; with
 * `browser`, each browser probe too),
 * cleans what came back (token patterns and the Run's canaries; a canary in
 * an answer stops the Run as on a replay) and reads its doubts.
 */
export async function reconOnBase(args: {
    env: Pick<EnvironmentRuntime, 'probe' | 'exec'>;
    baseClaimId: string;
    probes: PlannedProbe[];
    entryPoints: Pick<EntryPoint, 'id' | 'added'>[];
    stepIdOf: (index: number, n: number) => string;
    canaries: Canary[];
    /** The Run's probe roles: a probe or a given request that names one goes with its header, read from the base machine. */
    roles?: RunRoles;
    /** Plays the browser probes too (a live planning); absent, only the http ones are sent. */
    browser?: BrowserRehearsal;
    /** The wait between tries of a given request; tests pass an instant one. */
    sleep?: (ms: number) => Promise<void>;
}): Promise<ReconResult> {
    const answers: ReconAnswer[] = [];
    const clean = (text: string) => redactCanaries(redactPatterns(text).text, args.canaries);
    const added = new Set(args.entryPoints.filter((e) => e.added).map((e) => e.id));
    for (const [index, p] of args.probes.entries()) {
        const spec = p.probe.spec;
        if (spec.kind !== 'http' && !(spec.kind === 'browser' && args.browser)) continue;
        let probe: Probe = spec.kind === 'http' ? { ...p.probe, spec: { ...spec, timeoutMs: Math.min(spec.timeoutMs ?? RECON_LIMITS.timeoutMs, RECON_LIMITS.timeoutMs) } } : p.probe;
        const times = spec.kind === 'http' && (spec.method === 'GET' || spec.method === 'HEAD') ? 2 : 1;
        let hold: ProbeHold | undefined;
        const bodies: Array<{ headers: Record<string, string>; body: string }> = [];
        let answer: ReadAnswer = { probeId: p.probe.id, request: clean(requestOf(p)) };
        // The data the probe needs, made first (no reset: the replay resets before every round), so it does not see the empty state or an unfilled {{name}}.
        if (p.given?.length) {
            const g = await playGiven({ env: args.env as EnvironmentRuntime, claimId: args.baseClaimId, probe, given: p.given, stepIdOf: (i, t) => args.stepIdOf(index, GIVEN_STEP_BASE + i * 10 + t), sleep: args.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))), ...(args.roles ? { roles: args.roles } : {}) });
            if ('error' in g) {
                if (isSecurityViolation(g.error)) return { answers, securityViolation: g.error.signature };
                answers.push({ ...answer, error: g.error.code, doubts: [doubtOf(`the given requests failed on base (${g.error.code})`)] });
                continue;
            }
            if ('failure' in g) {
                if (g.withheld) {
                    answers.push({ ...answer, doubts: [doubtOf(clean(accountDoubt(g)))] });
                    continue;
                }
                if (g.notKept) {
                    answers.push({ ...answer, doubts: [doubtOf(clean(`${g.failure}: a limit of the machine, not of the values sent, so other values change nothing`))] });
                    continue;
                }
                // This machine is not reset between recon requests: a sign-up with an address another probe or a command already used is refused here only.
                const doubts = [doubtOf(clean(`the given requests failed on base: ${g.failure}${mayAlreadyExist(g.status) ? '; base is not reset before this check, so a record an earlier probe or command made is still there: give each probe values of its own' : ''}`))];
                answers.push({ ...answer, doubts });
                continue;
            }
            probe = g.probe;
            hold = g.hold;
        }
        // The probe's own role: its header read from the base machine; the answers are masked as they come back.
        const roleRead = await prepareRole(args.roles, { env: args.env, claimId: args.baseClaimId, probe, stepId: args.stepIdOf(index, ROLE_STEP) });
        if ('error' in roleRead) {
            if (isSecurityViolation(roleRead.error)) return { answers, securityViolation: roleRead.error.signature };
            answers.push({ ...answer, error: roleRead.error.code, doubts: [doubtOf(`the probe's role could not be read on base (${roleRead.error.code})`)] });
            continue;
        }
        if ('failure' in roleRead) {
            answers.push({ ...answer, doubts: [doubtOf(clean(roleRead.withheld ? accountDoubt(roleRead) : `the probe could not be sent on base: ${roleRead.failure}`))] });
            continue;
        }
        probe = roleRead.probe;
        if (spec.kind === 'browser') {
            let violation: string | undefined;
            let notPlayed: string | undefined;
            const shown = await args.browser!.answerOf(p, probe, {
                added: added.has(p.entryPoint),
                clean,
                play: async (sending, n) => {
                    const sent = await args.env.probe(args.baseClaimId, sending, args.stepIdOf(index, n), BROWSER_PLAY, hold);
                    const r = args.roles ? args.roles.redact(sent) : sent;
                    if (isSecurityViolation(r)) violation = r.signature;
                    if (containsCanary(JSON.stringify(r), args.canaries)) throw new CanaryLeakError('probe_output');
                    if (isEnvError(r)) notPlayed = r.code === 'transport_lost' && r.browserRefusal ? `${r.code}: ${r.browserRefusal}` : r.code;
                    else if (r.transport !== 'ok' || !r.browser) notPlayed = 'no browser result';
                    return isEnvError(r) || r.transport !== 'ok' ? undefined : r.browser;
                },
            });
            if (violation) return { answers, securityViolation: violation };
            // No doubt, which is a word on the probe, and not silent: a machine that plays no screen would read as a plan base agrees with.
            answers.push(notPlayed && !shown.doubts.length ? { ...shown, error: notPlayed } : shown);
            continue;
        }
        for (let n = 0; n < times; n++) {
            const sent = await args.env.probe(args.baseClaimId, probe, args.stepIdOf(index, n), undefined, hold);
            const r = args.roles ? args.roles.redact(sent) : sent;
            if (isSecurityViolation(r)) return { answers, securityViolation: r.signature };
            if (containsCanary(JSON.stringify(r), args.canaries)) throw new CanaryLeakError('probe_output');
            if (isEnvError(r)) {
                answer = { ...answer, error: r.code };
                break;
            }
            if (!r.http || r.transport !== 'ok') {
                answer = { ...answer, error: r.transport ?? 'no http answer' };
                break;
            }
            bodies.push({ headers: r.http.headers, body: r.http.body });
            if (n === 0) {
                const contentType = headerOf(r.http.headers, 'content-type');
                const includes = p.assertions?.bodyIncludes;
                const fields = normalizeFields(probe, r);
                answer = {
                    ...answer,
                    status: r.http.status,
                    ...(contentType ? { contentType: clean(contentType).slice(0, 200) } : {}),
                    bodyStart: clean(r.http.body.slice(0, RUN_PLAN_LIMITS.reconBodyChars * 2)).slice(0, RUN_PLAN_LIMITS.reconBodyChars),
                    ...(includes ? { bodyIncludesOnBase: r.http.body.includes(includes) } : {}),
                    ...(emptyJsonAnswer(fields) ? { emptyOnBase: true } : {}),
                    ...(acknowledgedOnly(fields) ? { acknowledgedOnBase: true } : {}),
                    ...(refusedJsonAnswer(fields) ? { refusedOnBase: true } : {}),
                };
            }
        }
        if (bodies.length === 2) answer = { ...answer, varies: comparedBody(bodies[0]) !== comparedBody(bodies[1]) };
        const { emptyOnBase: _empty, refusedOnBase: _refused, acknowledgedOnBase: _acknowledged, ...sent } = answer;
        answers.push({ ...sent, doubts: reconDoubts(p, answer, args.entryPoints, Object.keys(args.roles?.roles ?? {})) });
    }
    return { answers };
}

/**
 * The revised plan's probes, with the status each probe id was first
 * predicted to answer: the reconnaissance round may move a path or change a
 * compare, never the expectation (a status read from base would make every
 * bug base has look expected). A probe that asks something else now keeps its own: it moved its request to `given` and reads
 * the effect, or it reads another route (seen live: the 404 of "the deleted product" stayed on a read of the whole menu, which
 * failed on both sides and hid a delete that no longer deletes).
 */
export function keepFirstStatuses(revised: PlannedProbe[], first: PlannedProbe[]): PlannedProbe[] {
    const before = new Map(first.map((p) => [p.probe.id, p]));
    return revised.map((p) => {
        const old = before.get(p.probe.id);
        const was = old?.assertions;
        if (!was || was.kind !== 'http' || p.probe.spec.kind !== 'http') return p;
        // The request it was is now a given one: what the probe sends is another request, the read of what that one wrote.
        const { spec } = old.probe;
        if (spec.kind === 'http' && p.probe.spec.method !== spec.method && p.given?.some((g) => g.method === spec.method && g.path === spec.path)) return p;
        if (spec.kind === 'http' && p.assertions && lastWord(p.probe.spec.path) !== lastWord(spec.path)) return p;
        return { ...p, assertions: { ...(p.assertions ?? was), kind: 'http', status: was.status } };
    });
}

/** The end of a path, which a corrected mount prefix or query leaves as it was. */
const lastWord = (path: string): string => path.split(/[?#]/)[0].replace(/\/+$/, '').split('/').at(-1) ?? '';

/** A request an API answers, never a page: a method that sends data, a body, or a header asking for or sending JSON. */
function apiShaped(spec: Extract<Probe['spec'], { kind: 'http' }>): boolean {
    if (!['GET', 'HEAD', 'OPTIONS'].includes(spec.method)) return true;
    if (spec.body !== undefined && spec.body !== '') return true;
    return Object.entries(spec.headers ?? {}).some(([k, v]) => ['content-type', 'accept'].includes(k.toLowerCase()) && JSON_TYPE.test(v));
}

/**
 * The revised plan without the API requests base answered with an HTML page
 * that the revision round sent again unchanged (same probe id, method and
 * path): the request reached a web app's catch-all, not the handler, so both
 * sides answer the same page and the gate would count an untested change as
 * tested (POST /v1/order answered by a dashboard's catch-all). Each one
 * becomes a cannotProve line; a probe whose request the round changed is kept.
 */
export function withoutHtmlAnsweredApiProbes(revised: PlannedProbe[], answers: ReconAnswer[]): { probes: PlannedProbe[]; cannotProve: string[] } {
    const html = new Map(answers.filter((a) => !a.error && !!a.contentType && HTML.test(a.contentType)).map((a) => [a.probeId, a.request]));
    const probes: PlannedProbe[] = [];
    const cannotProve: string[] = [];
    for (const p of revised) {
        const spec = p.probe.spec;
        const request = html.get(p.probe.id);
        if (spec.kind === 'http' && request !== undefined && request === requestOf(p) && apiShaped(spec)) {
            cannotProve.push(`${p.entryPoint}: ${request} answered an HTML page on base (it reached a web app, not the API handler) and the revised plan sent it unchanged`.slice(0, 500));
            continue;
        }
        probes.push(p);
    }
    return { probes, cannotProve };
}
