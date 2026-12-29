import { createHash } from 'crypto';

import { httpExpectedHolds, type ProbeAssertions } from '@libs/runtime/contracts/probe-assertions';
import type { Probe, ProbeResult } from '@libs/runtime/probe/probe.schema';

import { CUT_BODY_FIELD } from './gate';
import { htmlFields, isHtmlResponse } from './html-fields';
import { type StatedIntentCheck, statedIntentHolds } from './stated-intent';

// Normalizes an observer result into the compared fields of the gate: the
// fields the probe asked for in `compare`, plus a floor per kind the agent
// cannot drop (an HTTP probe always compares status and body, a SQL probe
// its row count), so a narrow `compare` cannot hide a regression.

const COMPARE_FLOOR: Partial<Record<Probe['spec']['kind'], Probe['compare']>> = {
    http: ['status', 'json'],
    sql: ['db_count'],
    // A browser probe always compares its closed outcomes: each
    // step's pass or fail and what it read, and the pixel diffs.
    browser: ['pixels'],
};

/**
 * Share of a screenshot's pixels that may change (beyond the cell's
 * per-channel tolerance) before it reads as a different screen: 0.1 %, a
 * few words of text on a 1280x720 page.
 */
export const PIXEL_CHANGE_THRESHOLD = 0.001;

/** A browser step's outcome as one compared token: `ok`, or why it failed (`fail:mismatch`). */
const stepToken = (s: NonNullable<NonNullable<ProbeResult['browser']>['steps']>[number]) => (s.ok ? 'ok' : `fail:${s.error ?? 'error'}`);

/** What a probe really compares: what it asked for plus the floor of its kind. */
export function effectiveCompare(probe: Probe): Probe['compare'] {
    return [...new Set([...(COMPARE_FLOOR[probe.spec.kind] ?? []), ...probe.compare])];
}

/** The deepest object level that gets a field per key; below it a value is compared whole. */
const MAX_FLATTEN_DEPTH = 8;

const isPlainObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

/** JSON with every object's keys sorted, so the same value always reads the same. */
function stableJson(value: unknown): string {
    if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
    if (isPlainObject(value)) return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${stableJson(value[k])}`).join(',')}}`;
    return JSON.stringify(value);
}

/**
 * One field per value of the body. Nothing is dropped: an empty object is
 * the value `{}`, and below MAX_FLATTEN_DEPTH a subtree is one field, its
 * whole JSON, so a change however deep is still a difference.
 */
function flatten(value: unknown, prefix: string, out: Record<string, string>, depth = 0) {
    if (depth > MAX_FLATTEN_DEPTH) {
        out[prefix] = stableJson(value);
        return;
    }
    if (isPlainObject(value)) {
        const keys = Object.keys(value).sort();
        if (!keys.length) out[prefix] = '{}';
        for (const k of keys) flatten(value[k], `${prefix}.${k}`, out, depth + 1);
        return;
    }
    out[prefix] = JSON.stringify(value);
}

/**
 * The browser probe's closed outcomes as fields: `steps`, every
 * step's outcome in order (decisive: the verdict rests on it); `step.N.value`,
 * what an expectText or getAttribute step read; and with `pixels`,
 * `pixels.N` for each screenshot step: whether it changed from main's
 * baseline round over PIXEL_CHANGE_THRESHOLD. The baseline round itself is
 * `same` by definition. A screenshot the cell did not measure has no field;
 * the gate then never calls the screen the same (SCREENSHOT_NOT_COMPARED).
 */
function browserFields(probe: Probe, result: ProbeResult, fields: Record<string, string>, pixels: boolean, baselineRound: boolean) {
    const steps = result.browser?.steps;
    if (!steps?.length) return;
    fields.steps = steps.map(stepToken).join(',');
    for (const s of steps) {
        if ((s.kind === 'expectText' || s.kind === 'getAttribute') && s.value !== undefined) fields[`step.${s.index}.value`] = s.value;
    }
    if (!pixels || probe.spec.kind !== 'browser') return;
    const spec = probe.spec;
    for (const s of steps) {
        if (s.kind !== 'screenshot' || !('screenshot' in (spec.steps[s.index] ?? {})) || s.screenshot === undefined) continue;
        if (baselineRound) {
            fields[`pixels.${s.index}`] = 'same';
            continue;
        }
        const d = result.browser?.pixels?.find((p) => p.screenshot === s.screenshot);
        if (d) fields[`pixels.${s.index}`] = d.sizeDiffers || d.ratio > PIXEL_CHANGE_THRESHOLD ? 'changed' : 'same';
    }
}

/** The cell keeps the start of a long answer and sets these: the whole length, and the digest of the whole body. */
const BODY_TRUNCATED_HEADER = 'x-kodus-observer-body-truncated';
const BODY_SHA256_HEADER = 'x-kodus-observer-body-sha256';

/**
 * The digest of the whole body when the cell cut one that is not an HTML page (a long JSON answer no longer parses):
 * a change past the cut is a difference too. A page is compared by the part kept alone.
 */
function cutBodyField(headers: Record<string, string> | undefined, body: string): Record<string, string> {
    const whole = headers?.[BODY_TRUNCATED_HEADER] ? headers[BODY_SHA256_HEADER] : undefined;
    return whole && !isHtmlResponse(headers, body) ? { [CUT_BODY_FIELD]: whole } : {};
}

/**
 * How a body that is not JSON is compared. An HTML page by its visible text
 * and the digest of its tag skeleton (html-fields.ts), so a text change the
 * diff spells out can be explained and markup that differs only per build
 * or per request is set aside; any other body by its digest. What still
 * varies per request is masked by the base rounds.
 */
export function notJsonBodyFields(headers: Record<string, string> | undefined, body: string): Record<string, string> {
    if (isHtmlResponse(headers, body)) return htmlFields(body);
    return { 'body.sha256': createHash('sha256').update(body).digest('hex') };
}

/** Methods that change nothing: sending one again is a poll or a retry. */
const READS: ReadonlySet<string> = new Set(['GET', 'HEAD', 'OPTIONS']);

/** The requests a page made and how each was answered, in one order: which came first and how often a poll repeated both race. A write sent twice is two writes. */
function requestList(network: NonNullable<ProbeResult['browser']>['network']): string[] {
    const lines = network.map((n) => ({ read: READS.has(n.method.toUpperCase()), line: `${n.method} ${n.url} ${n.status}` }));
    return [...new Set(lines.filter((l) => l.read).map((l) => l.line)), ...lines.filter((l) => !l.read).map((l) => l.line)].sort();
}

export function normalizeFields(probe: Probe, result: ProbeResult, opts: { baselineRound?: boolean } = {}): Record<string, string> {
    const fields: Record<string, string> = {};
    const compare = effectiveCompare(probe);
    if (probe.spec.kind === 'browser') browserFields(probe, result, fields, compare.includes('pixels'), !!opts.baselineRound);
    for (const c of compare) {
        if (c === 'status' && result.http) fields.status = String(result.http.status);
        if (c === 'json' && result.http) {
            try {
                flatten(JSON.parse(result.http.body), 'json', fields);
            } catch {
                fields.json = 'not_json';
                Object.assign(fields, notJsonBodyFields(result.http.headers, result.http.body), cutBodyField(result.http.headers, result.http.body));
            }
        }
        if (c === 'lines' && result.http) fields.lines = String(result.http.body.split('\n').length);
        if (c === 'db_count' && result.sql) fields.db_count = String(result.sql.rows.length);
        if (c === 'dom' && result.browser?.dom !== undefined) fields.dom = result.browser.dom;
        if (c === 'network' && result.browser) fields.network = JSON.stringify(requestList(result.browser.network));
        if (c === 'console' && result.browser) fields.console = String(result.browser.console.filter((m) => m.level === 'error').length);
    }
    return fields;
}

/**
 * HTTP assertions are explicit; legacy prose that cannot be demonstrated stays unknown.
 * An intent probe expects what the PR says (stated-intent.ts): every assertion it quotes holds.
 */
export function expectedHolds(probe: Probe, result: ProbeResult, assertions?: ProbeAssertions, intent?: readonly StatedIntentCheck[]): boolean | undefined {
    if (probe.spec.kind === 'http' && intent?.length) {
        const stated = statedIntentHolds(result, intent, probe.spec.body);
        return assertions && stated !== undefined ? stated && httpExpectedHolds(probe, result, assertions) === true : stated;
    }
    if (probe.spec.kind === 'http') return httpExpectedHolds(probe, result, assertions);
    // A browser probe's expectation is its steps: every one passed.
    if (probe.spec.kind === 'browser' && result.browser?.steps?.length) return result.browser.steps.every((s) => s.ok);
    const expected = probe.expected.trim();
    if (/^\d{3}$/.test(expected)) return result.http ? String(result.http.status) === expected : false;
    const body = result.http?.body ?? result.browser?.dom ?? JSON.stringify(result.sql?.rows ?? '');
    return body.includes(expected);
}
