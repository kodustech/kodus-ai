import { z } from 'zod';

import { HttpProbeSchema, type HttpProbe, type Probe } from '@libs/runtime/probe/probe.schema';

import type { ProbeHold } from '@libs/runtime/protocol';

import { parsedJson } from './json-text';
import { type JsonPathSegment, parseJsonPath } from './probe-assertions';

// Given requests (docs/runtime/run-path.md step 14): the data a probe's route
// needs before it can show the PR's change, made through the app's own routes.
// An order route that breaks only for a product with no description needs that
// product first; the machine is reset before every round, so the probe alone
// would only ever reach the empty state.
//
// They are control-plane only, kept on the planned probe beside its
// assertions and never in the cell's wire Probe: the worker sends each one as
// an ordinary http probe of its own, after the reset and the ready wait and
// before the probe, on both sides, unrecorded and without evidence capture.
// So they never cover an entry point (the gate reads only the probe's own
// request log) and never fall inside the probe's evidence window.
//
// A value one of them answered (an id the app made) is kept under a name
// (`capture`) and written as {{name}} in the later requests and the probe.
// The same carries a session: an account made through the app's own sign-up,
// its sign-in's token captured and sent as {{name}} in a header. The recorded
// round keeps the planned probe, with {{name}} and not the token.
// A value the redaction masks (a signed token) never reaches this process: the
// cell keeps it and writes it into the later requests itself (protocol
// probe.run hold), so here its {{name}} stays as written and only its name and
// the step that captured it travel.
// Paths are read with the closed subset of probe-assertions.ts: nothing the
// model writes is compiled or evaluated.

export const GIVEN_LIMITS = {
    /** Sign up, sign in, and up to three that create the data: an app with accounts needs the first two before any data. */
    maxRequests: 5,
    maxCaptures: 6,
    /** A captured value, as text: an id or a session token (a signed one carries its claims, over 256 characters), never a document. */
    valueChars: 4_096,
} as const;

const VAR_NAME = /^[a-z][a-z0-9_]{0,31}$/;
const PLACEHOLDER = /\{\{([a-z][a-z0-9_]{0,31})\}\}/g;

export const GivenRequestSchema = z.strictObject({
    method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']),
    path: HttpProbeSchema.shape.path,
    headers: HttpProbeSchema.shape.headers,
    body: HttpProbeSchema.shape.body,
    role: HttpProbeSchema.shape.role,
    /** name -> JSON path of this request's answer ("$.id", "$.data.items[0].id"). */
    capture: z.record(z.string().regex(VAR_NAME), z.string().min(1).max(200)).optional(),
});
export type GivenRequest = z.infer<typeof GivenRequestSchema>;

export const GivenSchema = z.array(GivenRequestSchema).min(1).max(GIVEN_LIMITS.maxRequests);
export type Given = z.infer<typeof GivenSchema>;

const WRITTEN_NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const WRITTEN_PLACEHOLDER = /\{\{([A-Za-z][A-Za-z0-9_]{0,63})\}\}/g;
const snakeCase = (name: string) => name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/([A-Z])([A-Z][a-z])/g, '$1_$2').toLowerCase();
const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/**
 * A plan item whose captured names are written as code writes them (teamId), with the names the protocol takes
 * (team_id), in the captures and in every {{name}} of the given requests and the probe. Only a name some given request
 * captures is changed, so a field, a JSON path and any other text stay as written. Two names that would become one
 * are left alone, and the checks refuse them. A valid name is its own result, so a plan checked twice is the same plan.
 */
export function withSnakeCaptures(given: unknown, spec: unknown): { given: unknown; spec: unknown } {
    if (!Array.isArray(given)) return { given, spec };
    const names = [...new Set(given.flatMap((r) => (isRecord(r) && isRecord(r.capture) ? Object.keys(r.capture) : [])))];
    const renamed = new Map(names.filter((n) => !VAR_NAME.test(n) && WRITTEN_NAME.test(n)).map((n) => [n, snakeCase(n)]));
    const after = names.map((n) => renamed.get(n) ?? n);
    if (!renamed.size || new Set(after).size !== after.length) return { given, spec };
    const text = (v: unknown) => (typeof v === 'string' ? v.replace(WRITTEN_PLACEHOLDER, (whole, name: string) => (renamed.has(name) ? `{{${renamed.get(name)}}}` : whole)) : v);
    const request = (r: unknown) => {
        if (!isRecord(r)) return r;
        const out: Record<string, unknown> = { ...r };
        for (const key of ['path', 'body']) if (key in out) out[key] = text(out[key]);
        if (isRecord(out.headers)) out.headers = Object.fromEntries(Object.entries(out.headers).map(([k, v]) => [k, text(v)]));
        if (isRecord(out.capture)) out.capture = Object.fromEntries(Object.entries(out.capture).map(([k, v]) => [renamed.get(k) ?? k, v]));
        return out;
    };
    return { given: given.map(request), spec: request(spec) };
}

/** The {{names}} a text uses. */
const usedIn = (text: string | undefined): string[] => [...(text ?? '').matchAll(PLACEHOLDER)].map((m) => m[1]);
const usedBy = (r: { path: string; body?: string; headers?: Record<string, string> }) => [...usedIn(r.path), ...usedIn(r.body), ...Object.values(r.headers ?? {}).flatMap(usedIn)];

/**
 * The given requests a sign-in needs: those up to the last one that captures a value these headers use. What comes
 * after makes data for the planned probe alone. Undefined when the headers use no captured value.
 */
export function givenBehind(headers: Record<string, string>, given: Given | undefined): Given | undefined {
    const used = new Set(Object.values(headers).flatMap(usedIn));
    const last = (given ?? []).findLastIndex((r) => Object.keys(r.capture ?? {}).some((name) => used.has(name)));
    return last < 0 ? undefined : given!.slice(0, last + 1);
}

const hasContentType = (headers: Record<string, string> | undefined) =>
    Object.entries(headers ?? {}).filter(([k, v]) => k.toLowerCase() === 'content-type' && v.trim()).length === 1;

/**
 * Why these given requests cannot stand before this probe; undefined when
 * they can. Only an http probe takes them; every {{name}} is captured by an
 * earlier request; every capture path is in the subset; a body has its
 * Content-Type, as the probe's own must.
 */
export function givenProblem(given: Given, probe: Probe): string | undefined {
    if (probe.spec.kind !== 'http') return 'given requests come before an http probe only';
    const known = new Set<string>();
    let captures = 0;
    for (const [i, r] of given.entries()) {
        const unknown = usedBy(r).find((n) => !known.has(n));
        if (unknown) return `given[${i}] uses {{${unknown}}} before a given request captures it`;
        if (r.body && !hasContentType(r.headers)) return `given[${i}]: a nonempty body requires one explicit nonempty Content-Type header`;
        for (const [name, path] of Object.entries(r.capture ?? {})) {
            const segments = parseJsonPath(path);
            if (!segments) return `given[${i}].capture.${name}: "${path}" is not a JSON path like $.id or $.data.items[0].id`;
            // The prompt once wrote the path as "$.json.path" and planners took json for a key: no answer has one, so it never captured.
            if (segments[0] === 'json') return `given[${i}].capture.${name}: "${path}" reads a key named json; a capture path starts at the answer's JSON body, so write "$${path.slice('$.json'.length)}"`;
            known.add(name);
            captures++;
        }
    }
    if (captures > GIVEN_LIMITS.maxCaptures) return `given: at most ${GIVEN_LIMITS.maxCaptures} captured values`;
    const unknown = usedBy(probe.spec).find((n) => !known.has(n));
    if (unknown) return `the probe uses {{${unknown}}} but no given request captures it`;
    return undefined;
}

export type GivenVars = Record<string, string>;
/** name -> the step whose answer carried it: a value the cell keeps, never known here. */
export type GivenHeld = Record<string, string>;

/** What the cell is asked to look for in request `r`'s answer; undefined when it captures nothing. */
export function captureHoldOf(r: GivenRequest): ProbeHold['capture'] {
    const entries = Object.entries(r.capture ?? {});
    if (!entries.length) return undefined;
    return entries.map(([name, path]) => ({ name, path: (parseJsonPath(path) ?? []).map((s) => (typeof s === 'number' ? { index: s } : { key: s })) }));
}

/** The held values a request uses, for the cell to write in; undefined when it uses none. */
export function fillHoldOf(probe: Probe, held: GivenHeld): ProbeHold['fill'] {
    if (probe.spec.kind !== 'http') return undefined;
    const names = [...new Set(usedBy(probe.spec))].filter((n) => Object.hasOwn(held, n));
    return names.length ? names.map((name) => ({ name, from: held[name] })) : undefined;
}

/** Writes the captured values in: URL-encoded in a path, as they are in a body or a header. Undefined when a name has no value. */
function fill(text: string, vars: GivenVars, encode: boolean, held: GivenHeld = {}): string | undefined {
    let missing = false;
    const out = text.replace(PLACEHOLDER, (_m, name: string) => {
        if (!Object.hasOwn(vars, name)) {
            missing = true;
            return '';
        }
        return encode && !Object.hasOwn(held, name) ? encodeURIComponent(vars[name]) : vars[name];
    });
    return missing ? undefined : out;
}

/** A request with the captured values written in; undefined when one is missing, reads as a held name itself, or the result is no longer a valid request. */
function filled<T extends { path: string; body?: string; headers?: Record<string, string> }>(r: T, captured: GivenVars, held: GivenHeld): T | undefined {
    // A held name is written as itself: the cell puts the value there.
    const vars = { ...captured, ...Object.fromEntries(Object.keys(held).map((n) => [n, `{{${n}}}`])) };
    const path = fill(r.path, vars, true, held);
    const body = r.body === undefined ? undefined : fill(r.body, vars, false);
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(r.headers ?? {})) {
        const value = fill(v, vars, false);
        if (value === undefined) return undefined;
        headers[k] = value;
    }
    if (path === undefined || (r.body !== undefined && body === undefined)) return undefined;
    // The cell writes a held value wherever the request reads its name: a captured value that reads as one adds no place to it.
    const places = (text: string | undefined) => usedIn(text).filter((n) => Object.hasOwn(held, n)).length;
    if (places(path) !== places(r.path) || places(body) !== places(r.body) || Object.entries(headers).some(([k, v]) => places(v) !== places(r.headers?.[k]))) return undefined;
    const out = { ...r, path, ...(r.body !== undefined ? { body } : {}), ...(r.headers ? { headers } : {}) };
    return HttpProbeSchema.shape.path.safeParse(out.path).success && Object.values(headers).every((v) => HttpProbeSchema.shape.headers.safeParse({ x: v }).success) ? out : undefined;
}

/** The id suffix of a given send: never a round of its own. */
export const GIVEN_PROBE_SUFFIX = ':given';

/**
 * Given request i as the cell plays it: an http probe on the probe's own
 * target, with its timeout and the values captured so far. Undefined when a
 * value it needs is missing (an earlier capture found nothing).
 */
export function givenProbeOf(probe: Probe, given: Given, i: number, vars: GivenVars, held: GivenHeld = {}): Probe | undefined {
    if (probe.spec.kind !== 'http') return undefined;
    const r = filled(given[i], vars, held);
    if (!r) return undefined;
    const suffix = `${GIVEN_PROBE_SUFFIX}${i}`;
    const spec: HttpProbe = {
        kind: 'http',
        target: probe.spec.target,
        method: r.method,
        path: r.path,
        ...(r.headers ? { headers: r.headers } : {}),
        ...(r.body !== undefined ? { body: r.body } : {}),
        ...(r.role ? { role: r.role } : {}),
        timeoutMs: probe.spec.timeoutMs,
    };
    return {
        id: `${probe.id.slice(0, 128 - suffix.length)}${suffix}`,
        spec,
        origin: probe.origin,
        purpose: 'prepare the data the probe needs',
        expected: '2xx',
        compare: ['status'],
    };
}

/** The probe with the captured values written in; undefined when one is missing. */
export function probeWithGiven(probe: Probe, vars: GivenVars, held: GivenHeld = {}): Probe | undefined {
    if (probe.spec.kind !== 'http') return probe;
    const spec = filled(probe.spec, vars, held);
    return spec ? { ...probe, spec } : undefined;
}

const resolveAt = (root: unknown, path: JsonPathSegment[]): unknown => {
    let at: unknown = root;
    for (const s of path) {
        if (at === null || typeof at !== 'object') return undefined;
        if (typeof s === 'number' ? !Array.isArray(at) : Array.isArray(at) || !Object.prototype.hasOwnProperty.call(at, s)) return undefined;
        at = (at as any)[s];
    }
    return at;
};

/** A text answer that is one value: never a page, never nothing. The cell reads it the same way (held_values.go bareText). */
const bareText = (body: string): string | undefined => {
    const text = body.trim();
    return text && !text.startsWith('<') ? text : undefined;
};

/**
 * The values request `r` captures from the body it answered, or the name of
 * the first one it could not read: a path that finds
 * nothing (a body that is not JSON has only `$`, its one line of text: a token some routes answer bare), or a value that is not a string or a number (or longer than valueChars).
 * `held` are the names the cell kept: they are not read here. A value the
 * redaction masked and nobody kept is `masked`: its marker is never a value.
 */
export function captureFrom(r: GivenRequest, body: string, held: readonly string[] = []): { vars: GivenVars } | { missing: string } | { masked: string } {
    const entries = Object.entries(r.capture ?? {}).filter(([name]) => !held.includes(name));
    if (!entries.length) return { vars: {} };
    const parsed = parsedJson(body);
    const vars: GivenVars = {};
    for (const [name, path] of entries) {
        const value = parsed.ok ? resolveAt(parsed.value, parseJsonPath(path) ?? []) : path === '$' ? bareText(body) : undefined;
        if ((typeof value !== 'string' && typeof value !== 'number') || String(value).length > GIVEN_LIMITS.valueChars || /[\r\n]/.test(String(value))) return { missing: name };
        if (String(value).includes('[redacted:')) return { masked: name };
        vars[name] = String(value);
    }
    return { vars };
}

/** One line for a given request: what a person reads in the Run's evidence. */
export const givenRequestText = (r: GivenRequest) => `${r.method} ${r.path}`;
