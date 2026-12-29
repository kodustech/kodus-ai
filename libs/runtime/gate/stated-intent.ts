import { PARTIAL_BODY_SUCCESS_REASON, STATUS_ONLY_SUCCESS_REASON } from '@libs/runtime/contracts/enums';
import { parsedJson } from '@libs/runtime/contracts/json-text';
import {
    evaluateIntentAssertion,
    type IntentAnswer,
    type IntentAssertion,
    intentAssertionReads,
    intentAssertionText,
    isRouteInvariant,
    KODY_SUMMARY_SOURCE,
    orderable,
    parseEveryPath,
    type StatedIntent,
} from '@libs/runtime/contracts/probe-assertions';
import { requestMatchesEntryPoint, routeShapeOf } from '@libs/runtime/entry-points/coverage';
import type { Probe, ProbeResult } from '@libs/runtime/probe/probe.schema';

import type { FindingKind, GateStep, Verdict } from './gate';
import { HTML_MARKUP_FIELD } from './html-fields';
import { clearsServerError, LATEST_IMAGE } from './gate';
import { isReworded, type Rewording, rewordingsOf } from './reworded-message';
import { withoutPlaces } from './varying-leaves';
import { isPathUnder, type LeafChange, type LeafDescribedBy, type LeafChangeSet, leafChanges, LEAF_MENTIONS_MAX, leafPathOf } from '@libs/runtime/run/leaf-changes';

// The intent oracle's verdict (docs/runtime/intent-oracle.md §7, §8): what the
// PR says it does, as closed assertions the intent author quoted from its
// text, checked on the PR side's rounds. Pure: the assertions were written
// before the Run tested anything, and only fields the observer produced
// decide. A failed assertion is an intent mismatch (advisory); a passed one
// may explain a difference from main, never a 5xx, never a field it does not
// read.

/** The assertions of one intent probe and the sentence they quote. */
export interface StatedIntentCheck {
    probeId: string;
    intent: StatedIntent;
    assertions: IntentAssertion[];
    /** Written for another request of the route (`statedIntentChecksFor`): it may explain this one, never flag it. */
    lent?: boolean;
    /** From a rule-only intent (never played, its request needs data made first): always lent, never counted as played. */
    ruleOnly?: true;
    /** The messages its sentence says the PR rewords (reworded-message.ts): they only ever explain. */
    rewordings?: Rewording[];
}

/** What one intent probe's assertions did on the PR side's rounds. */
export interface StatedIntentResult {
    probeId: string;
    quote: string;
    source: StatedIntent['source'];
    /** Assertions checked, those that held on every PR round, and those no round could evaluate (never a failure, never held). */
    assertions: number;
    held: number;
    inconclusive: number;
    /** Of `inconclusive`, the assertions the app's authentication refused (401/403) before the request reached what the text describes. */
    authBlocked?: number;
    /** PR rounds the assertions were checked on. */
    rounds: number;
    /** Each assertion that failed, on the first PR round it failed. */
    failures: Array<{ assertion: string; expected: string; received: string }>;
    /** Lent by a rule-only intent: it explained, it was not played. */
    ruleOnly?: true;
}

type VerdictLike = { verdict: Verdict; reason: string; findingKind?: FindingKind; differingFields?: string[]; maskedFields?: string[]; intendedChange?: unknown };

/** A value of the answer, as the comment can carry it. */
const VALUE_CHARS = 200;
const cut = (s: string) => (s.length > VALUE_CHARS ? `${s.slice(0, VALUE_CHARS - 1)}…` : s);

const isPlainObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

const parsed = parsedJson;

const requestOf = (body: string | undefined) => {
    const r = parsed(body);
    return r.ok ? { request: r.value } : {};
};

/** The PR's answer from the observer's raw result: what an intent probe's own rounds expect (GateStep.expectedHolds). */
export function intentAnswerOfResult(result: Pick<ProbeResult, 'http'>, requestBody?: string): IntentAnswer | undefined {
    if (!result.http) return undefined;
    const body = parsed(result.http.body);
    return { status: result.http.status, body: body.ok ? { json: true, value: body.value } : { json: false, text: result.http.body }, ...requestOf(requestBody) };
}

/**
 * The same answer read back from a round's compared fields (probe-fields.ts
 * `flatten`): `json` holds a root that is not an object (an array, a scalar,
 * `{}`) or `not_json`; otherwise each `json.a.b` is one value, its JSON.
 */
export function intentAnswerOfFields(fields: Record<string, string>, requestBody?: string): IntentAnswer {
    const status = /^\d{3}$/.test(fields.status ?? '') ? Number(fields.status) : undefined;
    const withStatus = status !== undefined ? { status } : {};
    if ('json' in fields) {
        const root = fields.json === 'not_json' ? ({ ok: false } as const) : parsed(fields.json);
        // A body that is not JSON keeps only an HTML page's visible text among its fields.
        const text = fields['html.text'] !== undefined ? { text: fields['html.text'] } : {};
        return { ...withStatus, body: root.ok ? { json: true, value: root.value } : { json: false, ...text }, ...requestOf(requestBody) };
    }
    const keys = Object.keys(fields).filter((k) => k.startsWith('json.'));
    if (!keys.length) return { ...withStatus, body: { json: false }, ...requestOf(requestBody) };
    // Null-prototype objects: a key the app answers (`__proto__`) is only a key.
    const root: Record<string, unknown> = Object.create(null);
    for (const key of keys) {
        const parts = key.slice('json.'.length).split('.');
        let at = root;
        for (const part of parts.slice(0, -1)) {
            if (!isPlainObject(at[part])) at[part] = Object.create(null);
            at = at[part] as Record<string, unknown>;
        }
        const leaf = parsed(fields[key]);
        at[parts[parts.length - 1]] = leaf.ok ? leaf.value : fields[key];
    }
    return { ...withStatus, body: { json: true, value: root }, ...requestOf(requestBody) };
}

/** Whether every assertion of every check holds on one raw answer; undefined without an HTTP answer. */
export function statedIntentHolds(result: Pick<ProbeResult, 'http'>, checks: readonly StatedIntentCheck[], requestBody?: string): boolean | undefined {
    const answer = intentAnswerOfResult(result, requestBody);
    if (!answer) return undefined;
    const outcomes = checks.flatMap((c) => c.assertions.map((a) => outcomeOf(c, a, answer).outcome));
    if (outcomes.includes('failed')) return false;
    return outcomes.includes('inconclusive') ? undefined : true;
}

const isClientError = (status: number | undefined) => status !== undefined && status >= 400 && status < 500;
const isAuthRefusal = (status: number | undefined) => status === 401 || status === 403;

/**
 * A sentence that says the request needs no authentication ("no longer requires a login", "public", "anonymous",
 * "without a token"): a 401/403 to it contradicts what it states. Never a sentence that says a login is needed
 * ("signed-in users", "with a valid token") or that some request is refused: a 401 there is the guard the text keeps.
 */
const NO_AUTH_CLAIM =
    /\b(?:no longer|not|never|doesn't|does not|don't|do not|won't|without)\s+(?:require|requires|requiring|need|needs|needing|ask(?:s|ing)? for)\s+(?:a\s+|an\s+|any\s+)?(?:log[- ]?in|sign[- ]?in|auth\w*|tokens?|credentials?|session)\b|\bwithout\s+(?:a\s+|an\s+|any\s+)?(?:log[- ]?in|logging in|sign[- ]?in|signing in|auth\w*|tokens?|credentials?|session)\b|\bno\s+(?:log[- ]?in|sign[- ]?in|auth\w*|tokens?|credentials?)\s+(?:is\s+|are\s+)?(?:required|needed)\b|\b(?:un|non-?)authenticated\b|\banonymous(?:ly)?\b|\bpublicly\b|\b(?:is|are|now|made|becomes?|stays?)\s+public\b|\bpublic\s+(?:route|endpoint|api|access)\b/i;
/** A sentence that also says some request is refused ("Unauthenticated requests are refused with 401") keeps the guard: it is no claim that none is needed. */
const REFUSAL_WORDING = /\b(?:refus|reject|den(?:y|ies|ied)|forbid|redirect|block)\w*|\b40[13]\b/i;
export const claimsNoAuth = (quote: string) => NO_AUTH_CLAIM.test(quote) && !REFUSAL_WORDING.test(quote);

/** Where the request went on main and how it was sent, as a 401/403 to an assertion is read (`outcomeOf`). */
type AuthContext = {
    /** Main answered the request past its authentication: a PR 401/403 is then a change of its own. */
    mainReached: boolean;
    /** The probe carried a declared role or credential: a 401/403 is the app refusing it, never a missing credential. */
    credentialed: boolean;
    /**
     * The PR answered an HTML page on every round to a request no entry point of the diff backs: the app's page server
     * answered (a single-page app serves its index for any path), not the route the text names. Nothing is decided.
     * So is the same 404/405 on every round of both sides of such a request, and a page on every round of both sides
     * where the text reads a field of the route's JSON answer.
     */
    pageServed?: boolean;
};
const SERVED: AuthContext = { mainReached: true, credentialed: false };

type Outcome = { outcome: 'held' | 'failed' | 'inconclusive'; expected: string; received: string; authBlocked?: true };

/**
 * One assertion on one answer, as the oracle reads it. An expression that
 * cannot be computed is inconclusive. On an answer the app refused (4xx), an
 * assertion other than the status is inconclusive unless the probe asserts a
 * 4xx itself (the refusal is what the text describes, kr-shop #13): a field of
 * a refusal says nothing about a request the text did not mean to refuse
 * (kr-shop #8), and a 2xx the probe asserts is what fails.
 */
function outcomeOf(check: StatedIntentCheck, a: IntentAssertion, answer: IntentAnswer, auth: AuthContext = SERVED): Outcome {
    const r = evaluateIntentAssertion(a, answer);
    if (auth.pageServed) return { outcome: 'inconclusive', expected: r.expected, received: r.received };
    // A 401/403 to a check that states nothing about authentication is the app's guard answering before the
    // behavior the text describes: the request tested nothing (never a mismatch). A claim of its own 401/403 is
    // decided by it. A claim that the request succeeds (2xx) is decided by it where main reached the handler,
    // where the probe carried a declared credential, or where the sentence says no login is needed; elsewhere
    // main refused it too, and the 2xx is the shape of every probe, not what the text describes.
    const succeeds = (x: IntentAssertion) => x.kind === 'status' && x.status >= 200 && x.status < 300;
    const decidesSuccess = auth.mainReached || auth.credentialed || claimsNoAuth(check.intent.quote);
    const authAsserted = check.assertions.some((x) => (x.kind === 'status' && isAuthRefusal(x.status)) || (decidesSuccess && succeeds(x)));
    if (isAuthRefusal(answer.status) && !authAsserted && !auth.credentialed) return { outcome: 'inconclusive', expected: r.expected, received: r.received, authBlocked: true };
    const refusalAsserted = check.assertions.some((x) => x.kind === 'status' && isClientError(x.status));
    if (a.kind !== 'status' && isClientError(answer.status) && !refusalAsserted) return { outcome: 'inconclusive', expected: r.expected, received: r.received };
    return { outcome: r.inconclusive ? 'inconclusive' : r.held ? 'held' : 'failed', expected: r.expected, received: r.received };
}

const healthy = (s: GateStep) => s.transport === 'ok' && s.vmHealth === 'ok' && !s.timedOut;

/** The PR rounds the assertions are checked on: every observer round of the PR, healthy, with its request sent (no given request failed before it) and on one pinned image; else none. */
export function prRounds(steps: GateStep[], pinnedImageId: string): GateStep[] {
    const pr = steps.filter((s) => s.executor === 'observer' && s.side === 'pr').sort((a, b) => a.round - b.round);
    if (!pr.length || !pr.every((s) => healthy(s) && s.given === undefined)) return [];
    const images = new Set(pr.map((s) => s.imageId));
    const pinned = pinnedImageId === LATEST_IMAGE ? images.size === 1 : images.size === 1 && images.has(pinnedImageId);
    return pinned ? pr : [];
}

function evaluate(check: StatedIntentCheck, answers: IntentAnswer[], auth: AuthContext): StatedIntentResult {
    const failures: StatedIntentResult['failures'] = [];
    let held = 0;
    let inconclusive = 0;
    let authBlocked = 0;
    for (const a of check.assertions) {
        const outcomes = answers.map((answer) => outcomeOf(check, a, answer, auth));
        const failed = outcomes.find((o) => o.outcome === 'failed');
        if (failed) failures.push({ assertion: cut(intentAssertionText(a)), expected: cut(failed.expected), received: cut(failed.received) });
        else if (outcomes.some((o) => o.outcome === 'inconclusive')) {
            inconclusive++;
            if (outcomes.some((o) => o.authBlocked)) authBlocked++;
        } else held++;
    }
    return {
        probeId: check.probeId,
        quote: check.intent.quote,
        source: check.intent.source,
        assertions: check.assertions.length,
        held,
        inconclusive,
        ...(authBlocked ? { authBlocked } : {}),
        rounds: answers.length,
        failures,
        ...(check.ruleOnly ? { ruleOnly: true as const } : {}),
    };
}

const isBodyField = (f: string) => f === 'json' || f.startsWith('json.') || f.startsWith('html.') || f.startsWith('body.');

/**
 * Whether a field that differs is read by a passed assertion. A status that
 * changed to a refusal (4xx) as asserted carries its body with it: the PR
 * refuses as its text says, and a refusal's body says nothing next to main's
 * (kr-shop #14, 201 → 400). Any other asserted status explains the status
 * only: a success's body is data the status says nothing about, so main
 * `400 {error}` and the PR `200 {total: 52}` under a held `status: 200`
 * leave the body a finding.
 * A path through an array index reads one element, never the whole array: it
 * reads no field here, and `describedLeaf` reads it for the leaf it names.
 */
function fieldReader(differing: string[], checks: readonly StatedIntentCheck[]): (field: string) => boolean {
    const reads = checks.flatMap((c) => c.assertions.map(intentAssertionReads));
    const status = reads.some((r) => r.status);
    const refusalHeld = checks.some((c) => c.assertions.some((a) => a.kind === 'status' && isClientError(a.status)));
    const carriesBody = refusalHeld && differing.includes('status');
    const fields = [
        ...reads
            .flatMap((r) => r.paths)
            .filter((p) => p.every((s) => typeof s === 'string'))
            .map((p) => ['json', ...p].join('.')),
        ...explainedArrays(checks),
    ];
    return (f) => (f === 'status' ? status : isBodyField(f) && (carriesBody || fields.some((p) => f === p || f.startsWith(`${p}.`))));
}

const isSuccess = (status: number) => status >= 200 && status < 300;

/**
 * A request main answered otherwise and the PR now serves (2xx on every round)
 * with the status its text states, where what the text says does not prove the
 * body that changed with it. A correct PR (kr-shop #18: main 400, the PR 201
 * with the new order) and a regression (main 400 `{error}`, the PR 200
 * `{total: 52}`) answer this same shape under a bare `status`, so it is
 * neither a finding nor a described change: it is not proven. Nothing reads
 * the body: STATUS_ONLY_SUCCESS_REASON. Where main answered no 2xx and held
 * assertions read part of the body (`$.quantity == 1`), the rest unread:
 * PARTIAL_BODY_SUCCESS_REASON (a 2xx main keeps its finding). Undefined
 * otherwise.
 */
function unprovenSuccess(
    differing: readonly string[],
    fieldRead: (f: string) => boolean,
    checks: readonly StatedIntentCheck[],
    steps: readonly GateStep[],
    rounds: readonly GateStep[],
): string | undefined {
    if (!differing.includes('status') || !fieldRead('status')) return undefined;
    if (!rounds.every((s) => isSuccess(Number(s.fields.status)))) return undefined;
    if (!checks.some((c) => c.assertions.some((a) => a.kind === 'status' && isSuccess(a.status)))) return undefined;
    if (!differing.every((f) => f === 'status' || isBodyField(f))) return undefined;
    if (readPathsOf(checks).length === 0) return STATUS_ONLY_SUCCESS_REASON;
    const bases = steps.filter((s) => s.executor === 'observer' && s.side === 'base' && s.transport === 'ok' && s.vmHealth === 'ok' && !s.timedOut);
    return bases.length > 0 && bases.every((s) => !isSuccess(Number(s.fields.status))) ? PARTIAL_BODY_SUCCESS_REASON : undefined;
}

function readsEveryDifference(differing: string[], checks: readonly StatedIntentCheck[]): boolean {
    const read = fieldReader(differing, checks);
    return differing.length > 0 && differing.every(read);
}

/**
 * Every path the passed assertions read, array indexes included, in the
 * leaves' spelling (`applinks.details[0].appIDs`), and the arrays an `every`
 * with a length or "only" explains whole. Never a substring: a leaf is read
 * when it is such a path or below it by whole segments.
 */
function readPathsOf(checks: readonly StatedIntentCheck[]): string[] {
    const paths = checks.flatMap((c) => c.assertions.flatMap((a) => intentAssertionReads(a).paths)).map((p) => leafPathOf(p));
    const arrays = explainedArrays(checks).map((f) => (f === 'json' ? '$' : f.slice('json.'.length)));
    return [...new Set([...paths, ...arrays])];
}

const isDescribed = (leaf: LeafChange, reads: readonly string[]) => reads.some((p) => p === '$' || isPathUnder(leaf.path, p));

const isJsonField = (f: string) => f === 'json' || f.startsWith('json.');
const isContainer = (text: string | undefined) => {
    const v = text === undefined ? { ok: false as const } : parsed(text);
    return v.ok && v.value !== null && typeof v.value === 'object';
};

/**
 * The leaves behind a finding's differing JSON fields (leaf-changes.ts), split
 * by what the passed assertions read. Only when every differing field is a
 * JSON field and one of them holds an object or an array; else undefined (the
 * finding keeps its field-level line). `fieldRead` fields are described whole
 * and are not walked. The leaves come from the first healthy observer round of
 * each side, the ones the Response tab reads; a leaf the base's own rounds
 * disagree on is left out.
 */
function leafSetOf(
    differing: readonly string[],
    fieldRead: (f: string) => boolean,
    steps: readonly GateStep[],
    reads: readonly string[],
    masked: readonly string[],
    clean?: (text: string) => string,
    spelled?: (leaf: LeafChange) => boolean,
): LeafChangeSet | undefined {
    const unread = differing.filter((f) => !fieldRead(f) && !masked.includes(f));
    if (!unread.length || !differing.every(isJsonField)) return undefined;
    const observer = steps.filter((s) => s.executor === 'observer' && s.transport === 'ok' && s.vmHealth === 'ok' && !s.timedOut).sort((a, b) => a.round - b.round);
    const bases = observer.filter((s) => s.side === 'base');
    const pr = observer.find((s) => s.side === 'pr');
    if (!bases.length || !pr) return undefined;
    if (!unread.some((f) => isContainer(bases[0].fields[f]) || isContainer(pr.fields[f]))) return undefined;
    const leaves: LeafChange[] = [];
    let truncated = false;
    // A time or an id main's list varies on (varying-leaves.ts) is no change in any of its entries.
    const [firstBase, firstPr] = [bases[0], pr].map((s) => withoutPlaces(s.fields, masked));
    for (const f of unread) {
        const prefix = f === 'json' ? '' : f.slice('json.'.length);
        const exclude = bases.slice(1).flatMap((b) => leafChanges(bases[0].fields[f], b.fields[f], { prefix }).leaves.map((l) => l.path));
        const out = leafChanges(firstBase[f], firstPr[f], { prefix, exclude, ...(clean ? { clean } : {}) });
        leaves.push(...out.leaves);
        truncated ||= out.truncated;
    }
    if (!leaves.length) return undefined;
    // The diff describes a leaf only when the description names none: once it names the leaves it means,
    // a sibling the diff also changes is not covered by that sentence (a typo in the same object stays the finding).
    const describedBy = (l: LeafChange): LeafDescribedBy | undefined => (isDescribed(l, reads) ? 'description' : !reads.length && spelled?.(l) ? 'diff' : undefined);
    const by = leaves.map((l) => ({ l, by: describedBy(l) }));
    return {
        undescribed: by.filter((x) => !x.by).map((x) => x.l),
        described: by.filter((x) => x.by).map((x) => ({ ...x.l, by: x.by })),
        mentions: reads.slice(0, LEAF_MENTIONS_MAX),
        truncated,
    };
}

/**
 * The leaves of a `behavior_change` finding that no assertion decided on (no
 * stated intent, or one that failed): all undescribed, so the finding names
 * `details[0].paths[0]` and not only `json.applinks.details`. Undefined for
 * anything else, and when its fields are not JSON.
 */
export function leavesOfFinding(decision: VerdictLike, steps: readonly GateStep[], clean?: (text: string) => string, spelled?: (leaf: LeafChange) => boolean): LeafChangeSet | undefined {
    if (decision.verdict !== 'finding' || decision.findingKind !== 'behavior_change') return undefined;
    return leafSetOf(decision.differingFields ?? [], () => false, steps, [], decision.maskedFields ?? [], clean, spelled);
}

const keysOnly = (p: readonly unknown[]): p is string[] => p.every((s) => typeof s === 'string');
const ONLY = /\bonly\b/i;

/**
 * The arrays whose whole value passed assertions explain: an `every` states
 * what each element is, and the size is stated too, by a length assertion on
 * the same array or by a sentence that says "only" (a filter, kr-shop #10).
 * An `every` alone without "only" explains no array; neither does a length.
 */
function explainedArrays(checks: readonly StatedIntentCheck[]): string[] {
    const lengths = new Set(
        checks
            .flatMap((c) => c.assertions.filter((a) => a.kind === 'equals').map((a) => intentAssertionReads(a).paths[0]))
            .filter((p) => p.length > 0 && p[p.length - 1] === 'length')
            .map((p) => JSON.stringify(p.slice(0, -1))),
    );
    const out: string[] = [];
    for (const c of checks) {
        for (const a of c.assertions) {
            for (const array of intentAssertionReads(a).arrays ?? []) {
                if (keysOnly(array) && (lengths.has(JSON.stringify(array)) || ONLY.test(c.intent.quote))) out.push(['json', ...array].join('.'));
            }
        }
    }
    return out;
}

/** One field's value, the same on every round given, as canonical JSON elements of an array; else undefined. */
function arrayOn(field: string, steps: readonly GateStep[]): string[] | undefined {
    let out: string[] | undefined;
    for (const s of steps) {
        const v = parsed(s.fields[field]);
        if (!v.ok || !Array.isArray(v.value)) return undefined;
        const elements = v.value.map((x) => JSON.stringify(sortedKeys(x)));
        if (out && JSON.stringify(out) !== JSON.stringify(elements)) return undefined;
        out = elements;
    }
    return out;
}

/**
 * The differing arrays the PR only reorders as its text states (kr-shop #40,
 * "returns order 2 first, then order 1"): on every round the PR answers main's
 * very elements in another order, and a passed assertion reads every position,
 * or states the order by a field no two elements share ("cheapest first").
 * A changed element, a missing one or a position the text leaves open is not
 * explained.
 */
function reorderedAsStated(differing: string[], steps: readonly GateStep[], prRoundSteps: readonly GateStep[], checks: readonly StatedIntentCheck[]): string[] {
    const base = steps.filter((s) => s.executor === 'observer' && s.side === 'base');
    if (!base.length) return [];
    const reads = checks.flatMap((c) => c.assertions.flatMap((a) => intentAssertionReads(a).paths));
    const orders = checks.flatMap((c) => c.assertions.flatMap((a) => (a.kind === 'sorted' ? [parseEveryPath(a.path)!] : [])));
    return differing.filter((f) => {
        if (f !== 'json' && !f.startsWith('json.')) return false;
        const at = f === 'json' ? [] : f.slice('json.'.length).split('.');
        const pr = arrayOn(f, prRoundSteps);
        const main = arrayOn(f, base);
        if (!pr || !main || pr.length < 2 || pr.length !== main.length) return false;
        if (JSON.stringify([...pr].sort()) !== JSON.stringify([...main].sort())) return false;
        const positionRead = (i: number) => reads.some((p) => p.length > at.length && at.every((seg, k) => p[k] === seg) && p[at.length] === i);
        // A held `sorted` leaves no position open only when its field tells every element apart: with a tie, the text does not say which comes first.
        const orderStated = orders.some((o) => {
            if (JSON.stringify(o.array) !== JSON.stringify(at)) return false;
            const values = pr.map((e) => o.element.reduce<any>((v, seg) => v?.[seg], JSON.parse(e)));
            // Read as `sorted` reads them: two spellings of one instant are a tie.
            const keys: Array<number | string | undefined> = orderable(values) ?? values.map((v) => JSON.stringify(v));
            return keys.every((k) => k !== undefined) && new Set(keys).size === keys.length;
        });
        return orderStated || pr.every((_, i) => positionRead(i));
    });
}

/** Main answered past its authentication: any status but 401/403, and but 404/405 on a route the diff adds; a round with no status never. */
const mainReachedHandler = (status: string | undefined, addedByDiff: boolean) =>
    /^\d{3}$/.test(status ?? '') && !['401', '403'].includes(status!) && !(addedByDiff && ['404', '405'].includes(status!));

/** The reason of a check whose route is not served here: the app's pages answered both sides. */
const INTENT_PAGE_SERVED = "the app's page server answered both sides with a page: the route the pull request's text names is not served in this environment";
/** The reason of an intent probe the app's authentication refused (report.ts reads it as not authenticated). */
export const INTENT_AUTH_REFUSED = "the app refused this PR's request with 401/403 before what the pull request's text describes";

/**
 * Why an intent probe that failed its stated refusal proves nothing, or undefined when it does. The author writes the
 * request from the text alone: one with a field too many or too few is refused for that, alike on both sides, before
 * what the text is about. Only when the PR did answer the stated status to a planned request of the same route
 * (`onRoute`, main answering another): with no such answer, the refusal may be all the PR does, and stays a mismatch.
 */
export function refusedForAnotherReason(assertions: readonly IntentAssertion[], steps: readonly GateStep[], onRoute: ReadonlyArray<{ base: number; pr: number }>): string | undefined {
    const refusal = (status: number) => status >= 400 && status < 500;
    const [stated, ...others] = new Set(assertions.map((a) => (a.kind === 'status' && !a.anyOfClass ? a.status : 0)));
    if (others.length || !refusal(stated) || !onRoute.some((c) => c.pr === stated && c.base !== stated)) return undefined;
    const answered = steps.filter((s) => s.executor === 'observer' && healthy(s));
    if (!(['base', 'pr'] as const).every((side) => answered.some((s) => s.side === side))) return undefined;
    const [got, ...more] = new Set(answered.map((s) => Number(s.fields.status)));
    if (more.length || !refusal(got) || got === stated) return undefined;
    return `both sides refused this request with ${got}, for something else in it; another request to this route got the ${stated} the text describes`;
}

/** Verdicts an intent mismatch may stand in for: a comparison that found no failure of its own. */
const MISMATCH_OVER: ReadonlySet<Verdict> = new Set<Verdict>(['not_reproduced', 'pre_existing', 'new_endpoint', 'inconclusive']);

/**
 * The verdict once the PR's stated intent is checked on the PR side's rounds:
 * - an assertion fails on a round and `mismatch` (an intent probe): `intent_mismatch`,
 *   in place of a comparison that found nothing failing (never over a 5xx, a lost
 *   machine or an error on a new endpoint, which stay findings);
 * - every assertion held on every round, the decision is a `behavior_change`, the
 *   PR answered no 5xx and the assertions read every differing field:
 *   `described_change`;
 * - the same, but what is read is a 2xx status the PR changed to and the body
 *   that changed with it is read by nothing, or (main answered no 2xx) only in
 *   part: `inconclusive` (`unprovenSuccess`);
 * - otherwise the decision as it was. `mismatch` false (a planned probe of the same
 *   request) only ever explains: its own regression stands when an assertion fails.
 */
export function decideStatedIntent<D extends VerdictLike>(
    decision: D,
    steps: GateStep[],
    checks: readonly StatedIntentCheck[],
    opts: {
        mismatch: boolean;
        pinnedImageId: string;
        requestBody?: string;
        clean?: (text: string) => string;
        spelled?: (leaf: LeafChange) => boolean;
        /** The entry point the probe's requests covered (`coverageOf`): `unmapped` is no change of this diff, so nothing there is a described change. */
        entryPoint: string;
        /** That entry point is a route the diff adds: main's 404/405 there never reached a handler. Absent: read from a `new_endpoint` decision. */
        addedByDiff?: boolean;
        /** The probe carried a declared role or credential (`spec.role`, a credential header). */
        credentialed?: boolean;
    },
): { decision: D; statedIntents: StatedIntentResult[]; leaves?: LeafChangeSet } {
    const rounds = prRounds(steps, opts.pinnedImageId);
    if (!rounds.length || !checks.length) return { decision, statedIntents: [] };
    const answers = rounds.map((s) => intentAnswerOfFields(s.fields, opts.requestBody));
    // Main reached the handler: it answered past its authentication (any status but 401/403), and a 404/405 is the
    // handler's own only on a route main has (one the diff adds has none). A PR 401/403 is then an auth change, never "not tested".
    const added = opts.addedByDiff ?? decision.verdict === 'new_endpoint';
    const mainReached = steps.some((s) => s.executor === 'observer' && s.side === 'base' && mainReachedHandler(s.fields.status, added));
    // An HTML page on every round of both sides to a request no entry point of the diff backs is the page server's
    // answer (the index a single-page app serves for any path, main's the same page but for its bundle's hash): the
    // request never reached the route the text names, so its status and body decide no assertion. Main must have
    // answered the page too: an HTML answer the PR alone gives (an error page where main answered JSON) still decides.
    const base = steps.filter((s) => s.executor === 'observer' && s.side === 'base');
    const html = (s: GateStep) => HTML_MARKUP_FIELD in s.fields;
    // Nor did one that every round of both sides refused with the very same 404/405: nothing this diff is known to
    // change answers there (a stand-in that does not serve the route, a path the text spells without its prefix).
    // Main's unhealthy rounds answered nothing; at least one healthy round must have refused it.
    const refusedAlike = () => {
        const all = [...rounds, ...base.filter(healthy)];
        if (all.length === rounds.length || !all.every((s) => ['404', '405'].includes(s.fields.status!))) return false;
        return new Set(all.map((s) => JSON.stringify(Object.entries(s.fields).sort(([a], [b]) => (a < b ? -1 : 1))))).size === 1;
    };
    const allHtml = base.length > 0 && rounds.every(html) && base.every(html);
    // A route the diff changes may answer a page itself. Not where the text reads a field of its JSON answer: a page on
    // every round of both sides is then the page server's (an environment that serves the app without its API).
    const readsJsonField = checks.some((c) => c.assertions.some((a) => 'path' in a && a.path !== '$'));
    const apiNotServed = allHtml && opts.entryPoint !== 'unmapped' && readsJsonField;
    const pageServed = apiNotServed || (opts.entryPoint === 'unmapped' && base.length > 0 && (allHtml || refusedAlike()));
    const auth: AuthContext = { mainReached, credentialed: opts.credentialed === true, ...(pageServed ? { pageServed } : {}) };
    // A lent rule that does not hold here is about its own example's value ("9 keyboards: total = subtotal",
    // kr-shop #16): it says nothing of this request, so it neither flags nor explains.
    const differing = decision.differingFields ?? [];
    const reworded = (f: string, cs: readonly StatedIntentCheck[]) => isReworded(f, cs.flatMap((c) => c.rewordings ?? []), base, rounds);
    // A lent sentence with nothing but a rewording counts only where it explains a field.
    const says = (c: StatedIntentCheck) => c.assertions.length > 0 || differing.some((f) => reworded(f, [c]));
    const evaluated = checks.map((c) => ({ c, r: evaluate(c, answers, auth) })).filter(({ c, r }) => !c.lent || (r.failures.length === 0 && r.inconclusive === 0 && says(c)));
    if (!evaluated.length) return { decision, statedIntents: [] };
    const kept = evaluated.map(({ c }) => c);
    const statedIntents = evaluated.map(({ r }) => r);
    const pr5xx = rounds.some((s) => Number(s.fields.status) >= 500);
    const { findingKind: _kind, intendedChange: _intended, ...rest } = decision;
    // Nor does the same page twice say the route answers as before.
    if (apiNotServed && MISMATCH_OVER.has(decision.verdict)) return { decision: { ...rest, verdict: 'inconclusive', reason: INTENT_PAGE_SERVED } as D, statedIntents };
    if (statedIntents.some((r) => r.failures.length)) {
        const overridable = MISMATCH_OVER.has(decision.verdict) || (decision.verdict === 'finding' && decision.findingKind === 'behavior_change' && !pr5xx);
        if (!opts.mismatch || !overridable) return { decision, statedIntents };
        return { decision: { ...rest, verdict: 'intent_mismatch', reason: "an assertion quoted from the pull request's own text fails on this PR" } as D, statedIntents };
    }
    // The intent probe's own request was refused by the app's authentication (401/403) before what its text describes,
    // and main never reached the handler either: it tested nothing. Only over a verdict that found no failure of its own:
    // a gate finding (a status or a body that changed) is never set aside for it, and where main reached the handler
    // the PR's 401/403 is an auth change of its own.
    if (opts.mismatch && !mainReached && statedIntents.some((r) => r.authBlocked) && MISMATCH_OVER.has(decision.verdict)) {
        return { decision: { ...rest, verdict: 'inconclusive', reason: INTENT_AUTH_REFUSED } as D, statedIntents };
    }
    // A request no entry point of the diff backs reached none of its changes: a difference there is not one the PR describes.
    if (opts.entryPoint === 'unmapped') return { decision, statedIntents };
    // Kody's own summary says what the code does, so what it says never explains a difference from main:
    // its assertions may flag a mismatch (above) and nothing more.
    const explaining = kept.filter((c) => c.intent.source !== KODY_SUMMARY_SOURCE);
    if (!explaining.length) return { decision, statedIntents };
    // An assertion no round could evaluate explains nothing.
    const allHeld = statedIntents.every((r) => r.inconclusive === 0);
    const reordered = reorderedAsStated(differing, steps, rounds, explaining);
    const notReordered = differing.filter((f) => !reordered.includes(f));
    const assertionReads = fieldReader(notReordered, explaining);
    const fieldRead = (f: string) => assertionReads(f) || reworded(f, explaining);
    const explains = differing.length > 0 && (notReordered.length === 0 || notReordered.every(fieldRead));
    const isFinding = decision.verdict === 'finding' && decision.findingKind === 'behavior_change' && !pr5xx && allHeld;
    if (isFinding && explains) {
        return { decision: { ...rest, verdict: 'described_change', reason: "every difference from main is what the pull request's own text says, and it held on every PR round" } as D, statedIntents };
    }
    if (!isFinding || differing.length === 0 || reordered.length > 0) return { decision, statedIntents };
    // The fields are compared whole: a path through an array index reads one leaf of one, so the leaves decide.
    const leaves = leafSetOf(notReordered, fieldRead, steps, readPathsOf(explaining), decision.maskedFields ?? [], opts.clean, opts.spelled);
    if (leaves && !leaves.undescribed.length && !leaves.truncated) {
        return { decision: { ...rest, verdict: 'described_change', reason: "every difference from main is what the pull request's own text says, and it held on every PR round" } as D, statedIntents };
    }
    // A success whose body the text does not prove: not proven either way. Never over a change the diff already marks intended, nor
    // where main answered 5xx on every round: nothing that worked broke, and the text naming the new status takes nothing from that.
    const unproven = decision.intendedChange || clearsServerError(steps) ? undefined : unprovenSuccess(differing, fieldRead, explaining, steps, rounds);
    if (unproven) return { decision: { ...rest, verdict: 'inconclusive', reason: unproven } as D, statedIntents };
    return leaves ? { decision, statedIntents, leaves } : { decision, statedIntents };
}

const sortedKeys = (v: unknown): unknown =>
    Array.isArray(v) ? v.map(sortedKeys) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortedKeys((v as any)[k])])) : v;

const canonicalBody = (body: string | undefined) => {
    if (body === undefined || body === '') return '';
    const r = parsed(body);
    return r.ok ? JSON.stringify(sortedKeys(r.value)) : body;
};

/** One request: method, path with its query, target and JSON body (key order aside). Headers aside: the assertions read the planned probe's own answers. */
export function sameHttpRequest(a: Probe, b: Probe): boolean {
    if (a.spec.kind !== 'http' || b.spec.kind !== 'http') return false;
    return (
        a.spec.method === b.spec.method &&
        a.spec.path === b.spec.path &&
        a.spec.target.service === b.spec.target.service &&
        a.spec.target.port === b.spec.target.port &&
        canonicalBody(a.spec.body) === canonicalBody(b.spec.body)
    );
}

/** An intent probe as the checks read it (contracts/run-plan.ts IntentProbe). */
type IntentProbeLike = { probe: Probe; intent: StatedIntent; intentAssertions: IntentAssertion[] };

/** The checks of one intent probe for a planned request, with the messages its sentence says the PR rewords there. */
const checkOf = (p: IntentProbeLike, planned: Probe, assertions = p.intentAssertions): StatedIntentCheck => {
    const rewordings = rewordingsOf(p.intent, p.intentAssertions, p.probe, planned);
    return { probeId: p.probe.id, intent: p.intent, assertions, ...(rewordings.length ? { rewordings } : {}) };
};

/** The check of an intent probe played on its own request; its rewordings count only when no sentence of the route failed (`routeFailedFor`). */
export const ownIntentCheckFor = (p: IntentProbeLike): StatedIntentCheck => checkOf(p, p.probe);

const withoutRewordings = (check: StatedIntentCheck, drop: boolean): StatedIntentCheck => {
    if (!drop) return check;
    const { rewordings: _, ...rest } = check;
    return rest;
};

/** A whole `{{name}}` segment: a value the request needs made first (a cart's id), written by the intent author. */
const PLACEHOLDER = /^\{\{[^/{}]+\}\}$/;

/**
 * The route shape of an intent probe's path, as `routeShapeOf` reads a concrete
 * one, with each whole `{{name}}` segment read as one path parameter: it then
 * matches `POST /carts/:id/items` (a parameter takes any one segment) and never
 * a literal segment (`/carts/mine/items`) or another depth.
 */
export function intentRouteOf(path: string): string {
    return routeShapeOf(path)
        .split('/')
        .map((s) => (PLACEHOLDER.test(s) ? ':id' : s))
        .join('/');
}

const queryKeys = (path: string) => [...new Set(new URLSearchParams(path.split('?')[1] ?? '').keys())].sort().join('&');
const bodyKeys = (body: string | undefined) => {
    const r = parsed(body);
    if (body === undefined || body === '') return '';
    return r.ok && isPlainObject(r.value) ? JSON.stringify(Object.keys(r.value).sort()) : undefined;
};

/** Same method and route, the same query keys and the same JSON body keys; values aside (kr-shop #18). */
function sameRequestShape(a: Probe, b: Probe): boolean {
    if (a.spec.kind !== 'http' || b.spec.kind !== 'http' || a.spec.method !== b.spec.method) return false;
    const keys = bodyKeys(a.spec.body);
    return keys !== undefined && keys === bodyKeys(b.spec.body) && queryKeys(a.spec.path) === queryKeys(b.spec.path);
}

/**
 * The intent checks a planned probe gets. An intent probe of the same request
 * gives every assertion it has, and a failure is recorded beside the planned
 * verdict (which keeps its regression). Without one, the intent probes of the
 * same method and route (the planned probe's covered entry point,
 * `GET /orders/:id`) give their rules over response fields (`isRouteInvariant`),
 * and those of the same request shape (`sameRequestShape`) their status too:
 * a sentence quoted for one request may explain another's difference, never
 * flag it (`explainOnly`). A literal `equals` stays with its own request.
 * A probe with an intent probe of its own request still gets the route's rules
 * of the others: one sentence may read `unitPrice` there and another state
 * `total` for every order (kr-shop #12, release v1f). `failed` holds the intent
 * probes whose assertions failed on their own request. `rules` are the
 * rule-only intents (`checkIntentProbes` `rules`): sentences of the PR whose
 * request needs data made first (`/carts/{{cart_id}}/items`), never played;
 * they only ever lend, through the same rules as the others, and their checks
 * carry `ruleOnly`.
 */
export function statedIntentChecksFor(
    planned: { probe: Probe; entryPoint: string },
    intents: readonly IntentProbeLike[],
    failed: ReadonlySet<string> = new Set(),
    rules: readonly IntentProbeLike[] = [],
): { checks: StatedIntentCheck[]; explainOnly: boolean } {
    // A rule-only intent is never a twin, even of the very request it names: it was never played, so it only explains.
    const twins = intents.filter((ip) => sameHttpRequest(planned.probe, ip.probe));
    const routeRules = routeRulesFor(planned, [...intents, ...rules], twins, failed, new Set(rules));
    const routeFailed = routeFailedFor(planned, intents, failed);
    if (twins.length) return { checks: [...twins.map((ip) => withoutRewordings(checkOf(ip, planned.probe), routeFailed)), ...routeRules], explainOnly: false };
    return { checks: routeRules, explainOnly: true };
}

/** The intent probes of a request's method and route. */
function intentsOnRoute(of: { probe: Probe; entryPoint: string }, intents: readonly IntentProbeLike[]): IntentProbeLike[] {
    if (of.probe.spec.kind !== 'http' || of.entryPoint === 'unmapped') return [];
    const { method } = of.probe.spec;
    return intents
        .filter((ip) => ip.probe.spec.kind === 'http' && ip.probe.spec.method === method)
        .filter((ip) => requestMatchesEntryPoint(of.entryPoint, { method, route: intentRouteOf((ip.probe.spec as { path: string }).path) }));
}

/** Whether a sentence of the route failed on its own request: the message of another one then explains nothing there. */
export function routeFailedFor(of: { probe: Probe; entryPoint: string }, intents: readonly IntentProbeLike[], failed: ReadonlySet<string>): boolean {
    return intentsOnRoute(of, intents).some((ip) => failed.has(ip.probe.id));
}

/**
 * The rules over response fields of the other intent probes of the planned
 * probe's method and route, and their status for the same request shape when
 * the text gives that shape one status. When it gives several ("`sofa` is
 * refused with 400 `unknown item`" next to "`keyboard` is still accepted
 * (201)"), the status depends on the value: a status speaks for another value
 * only with the message it quotes, so `laptop` refused with `unknown item` is
 * that refusal (kr-shop #44, release v1l), and a bare status lends nothing.
 * Lent checks that do not hold on the planned answer are dropped there.
 * A status the text states only in words ("is refused", `anyOfClass`) is
 * never lent: it does not say which values it is about.
 * Never when a sentence of the route failed on its own request: a PR that
 * refuses `keyboard` would answer the refusal's message too.
 */
function routeRulesFor(
    planned: { probe: Probe; entryPoint: string },
    intents: readonly IntentProbeLike[],
    twins: readonly IntentProbeLike[],
    failed: ReadonlySet<string>,
    ruleOnly: ReadonlySet<IntentProbeLike>,
): StatedIntentCheck[] {
    const onRoute = intentsOnRoute(planned, intents);
    const sameShape = new Set(onRoute.filter((ip) => sameRequestShape(planned.probe, ip.probe)));
    const statuses = new Set([...sameShape].flatMap((ip) => ip.intentAssertions.flatMap((a) => (a.kind === 'status' ? [a.status] : []))));
    const lendStatus = statuses.size === 1;
    const routeFailed = onRoute.some((ip) => failed.has(ip.probe.id));
    const lendRefusal = statuses.size > 1 && !twins.length && !routeFailed;
    const refusal = (ip: IntentProbeLike) =>
        lendRefusal && sameShape.has(ip) && ip.intentAssertions.some((a) => a.kind === 'status') && ip.intentAssertions.some((a) => a.kind === 'includes');
    const lent = (ip: IntentProbeLike, a: IntentAssertion) =>
        isRouteInvariant(a) || (a.kind === 'status' && !a.anyOfClass && sameShape.has(ip) && (lendStatus || refusal(ip))) || (a.kind === 'includes' && refusal(ip));
    return onRoute
        .filter((ip) => !twins.includes(ip))
        .map((ip) => {
            const check = withoutRewordings(checkOf(ip, planned.probe, ip.intentAssertions.filter((a) => lent(ip, a))), routeFailed);
            return { ...check, lent: true, ...(ruleOnly.has(ip) ? { ruleOnly: true as const } : {}) };
        })
        .filter((c) => c.assertions.length > 0 || c.rewordings);
}
