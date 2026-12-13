import { z } from 'zod';

import { HttpProbeSchema, type HttpProbe, type Probe } from '@libs/runtime/probe/probe.schema';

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
// Paths are read with the closed subset of probe-assertions.ts: nothing the
// model writes is compiled or evaluated.

export const GIVEN_LIMITS = {
    maxRequests: 3,
    maxCaptures: 4,
    /** A captured value, as text: an id, never a document. */
    valueChars: 256,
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

/** The {{names}} a text uses. */
const usedIn = (text: string | undefined): string[] => [...(text ?? '').matchAll(PLACEHOLDER)].map((m) => m[1]);
const usedBy = (r: { path: string; body?: string; headers?: Record<string, string> }) => [...usedIn(r.path), ...usedIn(r.body), ...Object.values(r.headers ?? {}).flatMap(usedIn)];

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
            if (!parseJsonPath(path)) return `given[${i}].capture.${name}: "${path}" is not a JSON path like $.id or $.data.items[0].id`;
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

/** Writes the captured values in: URL-encoded in a path, as they are in a body or a header. Undefined when a name has no value. */
function fill(text: string, vars: GivenVars, encode: boolean): string | undefined {
    let missing = false;
    const out = text.replace(PLACEHOLDER, (_m, name: string) => {
        if (!(name in vars)) {
            missing = true;
            return '';
        }
        return encode ? encodeURIComponent(vars[name]) : vars[name];
    });
    return missing ? undefined : out;
}

/** A request with the captured values written in; undefined when one is missing or the result is no longer a valid request. */
function filled<T extends { path: string; body?: string; headers?: Record<string, string> }>(r: T, vars: GivenVars): T | undefined {
    const path = fill(r.path, vars, true);
    const body = r.body === undefined ? undefined : fill(r.body, vars, false);
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(r.headers ?? {})) {
        const value = fill(v, vars, false);
        if (value === undefined) return undefined;
        headers[k] = value;
    }
    if (path === undefined || (r.body !== undefined && body === undefined)) return undefined;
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
export function givenProbeOf(probe: Probe, given: Given, i: number, vars: GivenVars): Probe | undefined {
    if (probe.spec.kind !== 'http') return undefined;
    const r = filled(given[i], vars);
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
export function probeWithGiven(probe: Probe, vars: GivenVars): Probe | undefined {
    if (probe.spec.kind !== 'http') return probe;
    const spec = filled(probe.spec, vars);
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

/**
 * The values request `r` captures from the body it answered, or the name of
 * the first one it could not read: a body that is not JSON, a path that finds
 * nothing, or a value that is not a string or a number (or too long to be an id).
 */
export function captureFrom(r: GivenRequest, body: string): { vars: GivenVars } | { missing: string } {
    const entries = Object.entries(r.capture ?? {});
    if (!entries.length) return { vars: {} };
    const parsed = parsedJson(body);
    if (!parsed.ok) return { missing: entries[0][0] };
    const json = parsed.value;
    const vars: GivenVars = {};
    for (const [name, path] of entries) {
        const value = resolveAt(json, parseJsonPath(path) ?? []);
        if ((typeof value !== 'string' && typeof value !== 'number') || String(value).length > GIVEN_LIMITS.valueChars || /[\r\n]/.test(String(value))) return { missing: name };
        vars[name] = String(value);
    }
    return { vars };
}

/** One line for a given request: what a person reads in the Run's evidence. */
export const givenRequestText = (r: GivenRequest) => `${r.method} ${r.path}`;
