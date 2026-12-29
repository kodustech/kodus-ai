// The gate is a pure function (ADR-003, ADR-050, ADR-053). It never reads
// text as an instruction: it only compares normalized fields of Steps that the
// observer produced on the pinned image.

import type { BrowserRefusal, FindingKind as SharedFindingKind, ProbeSide, Verdict as SharedVerdict } from '@libs/runtime/contracts/enums';
import { VISUAL_CHANGE_ONLY_REASON } from '@libs/runtime/contracts/enums';
import { parsedJson } from '@libs/runtime/contracts/json-text';
import { redactPatterns } from '@libs/runtime/redaction/redaction';

import type { IntendedChange } from './intended-change';
import { linesDiffer } from './screen-lines';
import { movedWithTheBoot, type ReadyTimes, textMovedWithTheBoot } from './seeded-clock';
import { setAsideVaryingLeaves } from './varying-leaves';

export type { ProbeSide };
/** @deprecated use ProbeSide (the environment's Side also has 'setup'). */
export type Side = ProbeSide;

export interface GateStep {
    stepId: string;
    probeId: string;
    side: ProbeSide;
    round: number;
    executor: 'observer' | 'vm';
    imageId: string;
    transport: 'ok' | 'lost';
    vmHealth: 'ok' | 'oom' | 'crashed' | 'unreachable';
    timedOut: boolean;
    /** Normalized compared fields, e.g. { status: '400', 'json.error': 'cart is empty' }. */
    fields: Record<string, string>;
    /** Whether a demonstrable expectation held; absent when legacy HTTP prose cannot be evaluated. */
    expectedHolds?: boolean;
    /** The observer's request log of this step (S-32): entry-point coverage comes from it. */
    requests?: Array<{ method: string; route: string }>;
    /** The writes among the probe's given requests, as the observer logged them: the route a probe that reads an effect tests (coverageOf). */
    givenWrites?: Array<{ method: string; route: string }>;
    /**
     * The HTTP status the ready check's last try answered right before this
     * round's probe. Absent without a ready check or when it got no answer.
     */
    readyStatus?: number;
    /**
     * The round right after the side's first reset: the app can still be cold for the
     * route (a cache that just restarted, a function not loaded). It stays in the
     * evidence; the gate leaves it out when the warm rounds of the side agree and it
     * alone differs (setAsideColdRounds).
     */
    warmup?: boolean;
    /**
     * The probe's given requests (contracts/probe-given.ts) did not all answer
     * 2xx on this round, so the probe was never sent: which one and how. Its
     * fields hold only `given`; main failing them leaves nothing to compare.
     */
    given?: string;
    /**
     * The round's `given` is the sign-in of the probe's role (a login session the Run withholds on both sides once it fails
     * on either): the probe was not sent for a reason outside the PR's change, so no side's answer is compared.
     */
    signInWithheld?: boolean;
    /** A service the cell found exited when this round got no answer (name, exit code, end of its already redacted log). */
    exited?: { name: string; exitCode: number; logTail: string[]; /** It is the service the probe calls (the ready check's), not a sidecar. */ public?: boolean };
    /** A browser round the cell could not play, and why (a closed category the cell named, never the page's URL). Shown only: no verdict reads it. */
    browserRefusal?: BrowserRefusal;
    /** The round got past its machine.reset: a round whose reset failed never asked whether the app answered. */
    afterReset?: boolean;
    /** The app was found exited by the ready check, before this round's probe was sent: the request did not cause it. */
    exitedBeforeProbe?: boolean;
    /** The round got no answer because the cell could not be reached (cell_unavailable): the platform's fault, never the app not answering. */
    cellFault?: boolean;
}

export type Verdict = SharedVerdict;
export type FindingKind = SharedFindingKind;

export type GateDecision =
    | {
          kind: 'verdict';
          verdict: Verdict;
          reason: string;
          findingKind?: FindingKind;
          differingFields: string[];
          maskedFields: string[];
          /** The cold first rounds the gate set aside because only they differed from the side's warm rounds. */
          coldStart?: Array<{ side: ProbeSide; round: number }>;
          /** The differences the PR's diff spells out (decideIntendedChange): the PR's intended change. */
          intendedChange?: IntendedChange[];
      }
    | { kind: 'more_rounds'; base: number; pr: number; reason: string };

/**
 * The image alias of an environment that was baked: its last bake in the
 * cell, which the cell fixes for each claim when it arrives. Steps then name
 * the concrete image, and the pin is the one they ran on.
 */
export const LATEST_IMAGE = 'latest';

/**
 * The image the steps must all have run on: the pinned one, or for
 * `latest` the image of the first healthy observer step, so base and PR
 * still have to agree on one concrete bake.
 */
export function concretePin(pinned: string, steps: GateStep[]): string {
    if (pinned !== LATEST_IMAGE) return pinned;
    const first = steps
        .filter((s) => s.executor === 'observer' && healthy(s))
        .sort((a, b) => (a.side === b.side ? a.round - b.round : a.side === 'base' ? -1 : 1))[0];
    return first?.imageId ?? pinned;
}

export interface GateOptions {
    pinnedImageId: string;
    maxMaskedFields?: number;
    maxRoundsPerSide?: number;
    /** Fields that differ by build, not by behavior; a difference there is not a finding. */
    isVersionSurface?: (field: string) => boolean;
    /**
     * Fields the verdict rests on (the status, the row count, the whole
     * body): one of them varying between base rounds makes the probe
     * inconclusive instead of being masked away.
     */
    isDecisiveField?: (field: string) => boolean;
    /**
     * Fields earlier Runs saw vary on this probe's base (stability.ts, the
     * runtime_stability history): masked as if this Run's base varied on them.
     * Decisive ones make the probe inconclusive; they count toward the masked
     * ceiling; a PR that differs only on one of them is never decided on it.
     */
    knownUnstableFields?: string[];
    /**
     * Who said what the answer's body holds: the planner (a text in it) or the pull request's own words (more than a status).
     * A refusal such an expectation holds on is what the probe tests; one the planner's does not hold on is its broken request.
     */
    namesAnswer?: 'planner' | 'author';
    /** When each machine's app was ready: what tells a time its data was seeded with from one the PR changed (seeded-clock.ts). */
    readyAt?: ReadyTimes;
}

/**
 * Fields that name the build rather than its behavior: a commit or build
 * id, an ETag, an asset hash. Deliberately narrow: `version` or `hash` in a
 * response body can be behavior and stays compared.
 */
export const isBuildIdentityField = (field: string) =>
    /(^|\.)(sha|commit|commit_?sha|git_?sha|build_?id|etag|asset_?hash)$/i.test(field);

/**
 * A JSON leaf that times the answer itself (`responseTime`, `latencyMs`, `uptime`): a clock reading, which two rounds can
 * repeat by chance and another machine changes. Deliberately narrow, like {@link isBuildIdentityField}: `duration`, `time`
 * or `timeout` can be data of the app (a booking, a setting) and stay compared. An array is one field (probe-fields.ts
 * flatten), so a reading inside one is compared too.
 */
export const isTimingField = (field: string) =>
    /^json(?:\..*)?\.(response_?time|latency|elapsed(_?time)?|uptime)(_?(ms|millis|milliseconds|s|secs?|seconds))?$/i.test(field);
/** No sign: a clock never reads below zero, so a `-1` is the app saying it could not measure, and stays compared. */
const NUMBER = /^\d+(\.\d+)?(e[+-]?\d+)?$/i;

/** Top-level kinds (status, exit, db_count, lines, dom, network, console, json): no dot, no sub-path. */
export const isDecisiveField = (field: string) => !field.includes('.');

/**
 * Fields that measure a round against main's baseline round instead of
 * holding a value (a browser probe's pixel diffs, ADR-017). They count only
 * when every round measured them and every round's step outcomes (`steps`)
 * agree: a screen reached by other steps is a different screen, and the step
 * difference is the finding then. A round the cell could not measure is
 * "not measured", never a difference.
 */
/** The start of the reason of a probe whose given requests failed on main (report.ts reads it for the uncovered reason). */
export const GIVEN_FAILED_ON_MAIN = 'the given requests failed on main, so the probe was never sent there';
/** The start of the reason of a probe whose role could not sign in on a side: the role is withheld, the probe not compared. */
export const SIGN_IN_WITHHELD = 'the sign-in of the probe\'s role failed, so the role is withheld on both sides and the probe was not compared';

/** The start of the reason of a probe refused before its handler on both sides: the same refusal on both, or a route this PR adds that refuses every round with 401/403 while main, ready, has no such route (decideNewEndpoint; report.ts reads it for the uncovered reason). */
export const HANDLER_NOT_REACHED = 'the request was refused before the handler on both sides';
const HANDLER_NOT_REACHED_STATUS = /^\(status (40[1345])\)/;
/** The status of a reason that starts with {@link HANDLER_NOT_REACHED} (`401`, `403`, `404` or `405`), else undefined. */
export const handlerNotReachedStatus = (reason: string): string | undefined =>
    reason.startsWith(`${HANDLER_NOT_REACHED} `) ? HANDLER_NOT_REACHED_STATUS.exec(reason.slice(HANDLER_NOT_REACHED.length + 1))?.[1] : undefined;
/** Reason of a screen whose text is equal and whose pictures were never compared: what the picture alone shows may have changed. */
export const SCREENSHOT_NOT_COMPARED = 'the text and steps are the same, but the screenshots of the two sides could not be compared, so a change only the picture shows would be missed';
/** A browser probe whose first step failed on every round of both sides: the runner never reached the page it tests. */
export const BROWSER_NOT_REACHED = 'the browser never reached the page on either side (its first step failed on every round): the probe tested nothing of the app';
/** The start of the reason of a browser probe every round stopped at the same step for an element that never came. */
export const BROWSER_STOPPED_ON_THE_WAY = 'the browser could not go on, on either side: what a step needs was not on the page, or something was over it';
const browserStoppedReason = (step: number) => `${BROWSER_STOPPED_ON_THE_WAY} (step ${step})`;
/** The step (1-based) both sides stopped at on every round, when that is what the probe was left undecided for. */
export function stoppedOnTheWayAt(d: GateDecision, steps: readonly GateStep[]): number | undefined {
    const at = stoppedAtStep(steps[0]?.fields.steps);
    return at !== undefined && d.kind === 'verdict' && d.reason === browserStoppedReason(at) ? at : undefined;
}
/** Reason of a list that is the same but for a time or an id main repeats in one entry and varies in another: the PR may have changed that one. */
export const LIST_ENTRY_MOVED = 'the answers are the same but for a time or an id that main repeats in one entry of a list and varies in another, so whether the PR changed it is not known';
const REFUSED_BEFORE_HANDLER = new Set(['401', '403', '404', '405']);
/**
 * The start of the reason of a probe both sides answered with an empty JSON result on every round (report.ts can read it
 * for the uncovered reason): no item reached the code under test, so base and PR agree whatever that code does. A filter
 * that ORs its predicates answers [] on an empty store like the right one does; the probe needs data its request selects.
 */
export const EMPTY_ON_BOTH_SIDES = 'both sides answered an empty result on every round, so the probe could not tell the change apart';
const EMPTY_JSON_LEAVES = new Set(['[]', '{}', 'null', '0', '""']);
/**
 * The start of the reason of a probe both sides answered with an acknowledgment alone (a 204, an empty body, `{"success":true}`):
 * the request was taken, and what the changed code did with it is in no compared field. It leaves its entry point to another
 * probe that reads the effect (run-state.ts). The reconnaissance asks the planner for that read on the same rule (plan-recon.ts).
 */
export const ACKNOWLEDGED_ONLY = 'both sides only acknowledged the request, so what it did was not compared';
/** The SHA-256 of the bodies that say no more than the status: none, `OK`, `ok`. */
const ACKNOWLEDGED_BODIES = new Set([
    'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    '565339bc4d33d72817b583024112eb7f5cdf3e5eef0252d6ec1b9c9a94e12bb3',
    '2689367b205c16ce32ed4200942b8b8b1e262dfc70d9bc9fbc77c49699a4f1df',
]);
/** What an envelope says beside its data: how the call went, never what it answered. A `status` with another word is a record's own. */
const ENVELOPE_LEAVES: ReadonlyArray<[field: RegExp, value: RegExp]> = [
    [/^json\.(success|ok|received|accepted|acknowledged)$/i, /^true$/],
    [/^json\.(status|result)$/i, /^("(success|succeeded|ok|accepted|received|queued)"|20\d)$/i],
    [/^json\.(code|status_?code)$/i, /^("(success|ok)"|20\d|0)$/i],
    [/^json\.(error|errors|warnings)$/i, /^(null|""|\[\]|\{\}|false)$/],
];
/** An envelope's data that is a sentence on how the call went ("Webhook processed successfully"). */
const ACKNOWLEDGED_TEXT = /^"[^"]*\b(successfully|received|accepted|queued|enqueued|processed)\b[^"]*"$/i;
const envelopeLeaf = ([field, value]: [string, string]) => ENVELOPE_LEAVES.some(([f, v]) => f.test(field) && v.test(value));
/** What an empty list comes with: its page, its window and its time zone, which the request or a default set. */
const LIST_FRAME: ReadonlyArray<[field: RegExp, value: RegExp]> = [
    [/\.(page|page_?size|per_?page|limit|offset|skip|take)$/i, /^\d+$/],
    [/\.has_?(more|next|prev|previous)(_?page)?$/i, /^false$/],
    [/\.(time_?zone|tz)$/i, /^"[^"]*"$/],
    [/\.(from|to|since|until|start|end|start_?date|end_?date|start_?at|end_?at)$/i, /^"\d{4}-\d\d-\d\d[^"]*"$/],
];
const frameLeaf = ([field, value]: [string, string]) => LIST_FRAME.some(([f, v]) => f.test(field) && v.test(value));
const jsonLeaves = (fields: Record<string, string>) => Object.entries(fields).filter(([k]) => k === 'json' || k.startsWith('json.') || k.startsWith('json['));
/** The leaves that hold what the call answered: without a JSON-RPC frame, an envelope's own words, and the message beside them. */
function contentLeaves(fields: Record<string, string>): [string, string][] {
    const leaves = jsonLeaves(fields);
    const rpc = 'json.jsonrpc' in fields;
    const enveloped = leaves.some(envelopeLeaf);
    return leaves.filter((l) => !envelopeLeaf(l) && !(rpc && (l[0] === 'json.jsonrpc' || l[0] === 'json.id')) && !(enveloped && (l[0] === 'json.message' || (l[0] === 'json.data' && ACKNOWLEDGED_TEXT.test(l[1])))));
}

/**
 * A 2xx answer whose JSON holds no item: the body is [] or {}, or every leaf is an empty list, object, null, "" or 0 with one
 * empty list or object among them, whatever envelope, page or date window it comes in. `{"data":null}` in an envelope is one
 * too. The reconnaissance asks the planner for data on the same rule (plan-recon.ts).
 */
export function emptyJsonAnswer(fields: Record<string, string>): boolean {
    if (!/^2\d\d$/.test(fields.status ?? '')) return false;
    const content = contentLeaves(fields).filter((l) => !frameLeaf(l));
    if (!content.length) return false;
    if (content.length === 1 && content[0][1] === 'null' && /^json(\.data|\.result)?$/.test(content[0][0])) return true;
    return content.every(([, v]) => EMPTY_JSON_LEAVES.has(v)) && content.some(([, v]) => v === '[]' || v === '{}');
}

/** A 2xx answer that says the request was taken and nothing of what it did: no body, `OK`, or an envelope around nothing. */
export function acknowledgedOnly(fields: Record<string, string>): boolean {
    if (!/^2\d\d$/.test(fields.status ?? '')) return false;
    if (fields.json === 'not_json') return ACKNOWLEDGED_BODIES.has(fields['body.sha256'] ?? '');
    return jsonLeaves(fields).some(envelopeLeaf) && contentLeaves(fields).length === 0;
}
/** The reason of a probe both sides refused inside a 2xx answer: the refusal came before what the probe meant to run. */
export const REFUSED_ON_BOTH_SIDES = 'both sides refused the request in the body of a successful answer: send a request the app accepts, or name the refusal it tests in bodyIncludes';
/** Where an answer says how the request went: its root, a JSON-RPC result, and an MCP tool's own result inside it. */
const REFUSED_FLAG = /^json(\.result(\.structuredContent)?)?\.(isError|success|ok|error|errors)(\.[^.]+)?$/;
/** What a JSend envelope holds beside its status; a record has fields of its own. */
const JSEND_FIELD = /^json\.(status|message|code|data)([.[]|$)/;
const REFUSED_WORD: ReadonlyArray<[field: string, words: RegExp]> = [
    // A JSend envelope only: at the root of a record, `status` is its data (a job that failed).
    ['json.status', /^"(error|fail)"$/i],
    ['json.result.structuredContent.status', /^"(error|fail|failed|failure|refused|rejected|denied)"$/i],
];

/**
 * A 2xx answer that says the request was refused: `isError: true`, `success: false`, an `error` with something in it. An
 * MCP server and many APIs answer that way, and it reads as an answer of the changed code when none of it ran. The
 * reconnaissance asks the planner for a request that goes through on the same rule (plan-recon.ts).
 */
export function refusedJsonAnswer(fields: Record<string, string>): boolean {
    if (!/^2\d\d$/.test(fields.status ?? '')) return false;
    if (REFUSED_WORD.some(([field, words]) => words.test(fields[field] ?? '') && (field !== 'json.status' || Object.keys(fields).every((f) => !f.startsWith('json.') || JSEND_FIELD.test(f))))) return true;
    return Object.entries(fields).some(([field, value]) => {
        const [, , , flag, inside] = REFUSED_FLAG.exec(field) ?? [];
        if (flag === 'isError') return !inside && value === 'true';
        if (flag === 'success' || flag === 'ok') return !inside && value === 'false';
        return !!flag && value !== 'false' && !EMPTY_JSON_LEAVES.has(value);
    });
}
/**
 * The start of the reason of a probe whose request errored the same way on both sides against its own expectation (a 5xx,
 * or the input refused with 400/422): the request itself is what broke, so nothing of the change was compared. It is the
 * probe failing, never pre-existing evidence (a malformed payload once hid the change a mirror PR planted).
 */
export const REQUEST_FAILED_BOTH_SIDES = 'the request errored the same way on both sides, against its own expectation';
/** The start of the reason of a probe that expected a server error and got it on both sides: the error came before anything the change does. */
export const ERROR_EXPECTED_BOTH_SIDES = 'both sides answered the same server error, so nothing of the change was compared';
const requestFailedStatus = (status: string | undefined) => status !== undefined && (/^5\d\d$/.test(status) || status === '400' || status === '422');
/** A browser round's `steps` field (`ok` or `fail:<why>` per step, probe-fields.ts) whose first step failed. */
const firstBrowserStepFailed = (steps: string | undefined) => typeof steps === 'string' && steps.startsWith('fail:');

/** The step a round stopped at without reading a text (1-based): its element never came. A text read and not the expected one (`mismatch`) is an answer. */
function stoppedAtStep(steps: string | undefined): number | undefined {
    const outcomes = (steps ?? '').split(',');
    const at = outcomes.findIndex((o) => o.startsWith('fail:'));
    return at < 0 || outcomes[at] === 'fail:mismatch' ? undefined : at + 1;
}

/** What kind of value a JSON field holds, whatever its values: `[{"id":"a1"}]` and `[{"id":"b2"},{"id":"c3"}]` are one shape, `[null]` is another. Undefined for text that is no JSON. */
function shapeOf(field: string | undefined): string | undefined {
    const parsed = parsedJson(field);
    const of = (v: unknown): unknown => {
        if (Array.isArray(v)) return [...new Set(v.map((x) => JSON.stringify(of(x))))].sort();
        if (v !== null && typeof v === 'object') return Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, x]) => [k, of(x)]));
        return v === null ? 'null' : typeof v;
    };
    return parsed.ok ? JSON.stringify(of(parsed.value)) : undefined;
}

/**
 * A name an API gives a key (`address_line_1`, `oauth2Token`), never an id or a date used as one: a map keyed by those differs
 * between two machines and changes nothing.
 */
const isKeyName = (key: string) => /^[A-Za-z_$][\w$-]{0,63}$/.test(key) && (key.match(/\d+/g) ?? []).length < 3;

/** The keys each object of a JSON text carries, by the object's place in it (`[]` for any item of a list); undefined for text that is no JSON. */
function keysByPlace(field: string | undefined): Map<string, Set<string>> | undefined {
    const parsed = parsedJson(field);
    if (!parsed.ok) return undefined;
    const places = new Map<string, Set<string>>();
    const walk = (v: unknown, place: string): void => {
        if (Array.isArray(v)) return v.forEach((x) => walk(x, `${place}[]`));
        if (v === null || typeof v !== 'object') return;
        const keys = places.get(place) ?? new Set<string>();
        places.set(place, keys);
        for (const [k, x] of Object.entries(v)) {
            keys.add(k);
            walk(x, place ? `${place}.${k}` : k);
        }
    };
    walk(parsed.value, '');
    return places;
}

/**
 * The keys only one side's answers carry in a field whose values vary: an id or a date in a list masks the whole list, and the
 * key a PR adds to each item (or drops) went unseen with it. A key counts when every round of one side has it in an object
 * that every round of the other has without it: an empty list, a null in place of the object or a key that comes and goes
 * says nothing.
 */
function keysOfOneSide(field: string, base: readonly GateStep[], pr: readonly GateStep[]): string[] {
    const read = (side: readonly GateStep[]) => side.map((s) => keysByPlace(s.fields[field]));
    const [onMain, onPr] = [read(base), read(pr)];
    if ([...onMain, ...onPr].some((r) => r === undefined)) return [];
    const own = (has: typeof onMain, lacks: typeof onMain, place: string) =>
        [...(has[0]!.get(place) ?? [])].filter((k) => has.every((r) => r!.get(place)?.has(k)) && lacks.every((r) => r!.has(place) && !r!.get(place)!.has(k)));
    const only = (has: typeof onMain, lacks: typeof onMain) =>
        [...has[0]!.keys()].flatMap((place) => {
            // Each side with keys of its own that carry digits: a map each machine keyed by its own ids.
            const numbered = [own(has, lacks, place), own(lacks, has, place)].every((keys) => keys.some((k) => /\d/.test(k)));
            return own(has, lacks, place).filter((k) => isKeyName(k) && !numbered).map((k) => (place ? `${place}.${k}` : k));
        });
    return [...new Set([...only(onPr, onMain), ...only(onMain, onPr)])];
}

/** A key's path as a reason may print it: a segment that is no name (the app's own data used as a key), or that reads as a credential, is `*`, never its text. */
const printablePath = (path: string) =>
    path
        .split('.')
        .map((s) => ((isKeyName(s.replace(/(\[\])+$/, '')) && redactPatterns(s).text === s) || /^(\[\])+$/.test(s) ? s : '*'))
        .join('.');

/** Whether main failed this request with a 5xx on every round and the PR never did: main was already broken here, so the PR regressed nothing. */
export function clearsServerError(steps: readonly GateStep[]): boolean {
    const statuses = (side: ProbeSide) => steps.filter((s) => s.executor === 'observer' && s.side === side).map((s) => Number(s.fields.status));
    const [base, pr] = [statuses('base'), statuses('pr')];
    return base.length > 0 && pr.length > 0 && base.every((s) => s >= 500) && pr.every((s) => s >= 100 && s < 500);
}

export const isMeasureField = (field: string) => field.startsWith('pixels.');

/** The digest of the whole body the cell cut. It says that the answers differ past the cut, never what differs. */
export const CUT_BODY_FIELD = 'body.cut.sha256';
/** Reason of a probe whose kept answers are equal and whose whole answers are not: never "same result", and no one can say what changed. */
export const ANSWER_DIFFERS_PAST_THE_CUT = 'the answer is larger than what Kody keeps to compare, and it differs after that point; ask for a smaller part of it';

const isCutBody = (field: string) => field === CUT_BODY_FIELD;
/** The differing fields that show a change: the digest of a cut body only counts when nothing else differs. */
const shown = (fields: string[]) => (fields.every(isCutBody) ? fields : fields.filter((f) => !isCutBody(f)));

const verdict = (
    v: Verdict,
    reason: string,
    extra: Partial<Extract<GateDecision, { kind: 'verdict' }>> = {},
): GateDecision => ({
    kind: 'verdict',
    verdict: v,
    reason,
    differingFields: [],
    maskedFields: [],
    ...extra,
});

const healthy = (s: GateStep) => s.transport === 'ok' && s.vmHealth === 'ok' && !s.timedOut;
/** A step whose observer answered: transport kept, machine up, no timeout. */
export const healthyStep = healthy;
/** The machine itself failed (not the observer's link to it). */
export const machineLostStep = (s: GateStep) => s.vmHealth !== 'ok' || (s.timedOut && s.transport === 'ok');

/** Why the steps cannot be decided at all, or null. The gate never trusts its caller's bookkeeping. */
function invalidInput(steps: GateStep[], opts: GateOptions, maxRounds: number, maxMasked: number): string | null {
    if (!Number.isInteger(maxRounds) || maxRounds < 2) return 'maxRoundsPerSide must be an integer of at least 2';
    if (!Number.isInteger(maxMasked) || maxMasked < 0) return 'maxMaskedFields must be a non-negative integer';
    if (!opts.pinnedImageId) return 'no image is pinned for the run';
    if (new Set(steps.map((s) => s.probeId)).size > 1) return 'steps of more than one probe were given together';
    const seen = new Set<string>();
    for (const s of steps) {
        if (s.executor !== 'observer') continue;
        if (!Number.isInteger(s.round) || s.round < 1) return `round ${s.round} is not a positive integer`;
        const key = `${s.side}:${s.round}`;
        if (seen.has(key)) return `round ${s.round} of ${s.side} was given twice`;
        seen.add(key);
    }
    return null;
}

/**
 * What a round answered, as the gate compares it: its health, its fields (`without` left out) and whether the expectation held.
 */
const signatureOf = (s: GateStep, without: ReadonlySet<string> = new Set()) =>
    JSON.stringify([healthy(s), Object.fromEntries(Object.entries(s.fields).filter(([f]) => !without.has(f))), s.expectedHolds]);

/** The round gave no answer and its machine is fine: the link to the observer, or a browser round the cell could not measure. */
const linkLost = (s: GateStep) => s.transport === 'lost' && s.vmHealth === 'ok' && !s.timedOut;

/**
 * Sets aside a side's one round lost on the link, when it has others and all of them answered: it says nothing of the app,
 * and it alone made a probe inconclusive. A second one is no accident, and is kept.
 */
function setAsideLostRound(side: GateStep[]): GateStep[] {
    const rest = side.filter((s) => !linkLost(s));
    return rest.length === side.length - 1 && rest.length > 0 && rest.every(healthy) ? rest : side;
}

/**
 * Sets aside a side's cold first round (GateStep.warmup) when the side's other rounds
 * agree with each other and it alone differs. With one other round the side cannot yet
 * tell a stable app from a lucky answer: one more round is asked, within the cap.
 * Warm rounds that disagree are kept as they are: that is variance, not a cold start.
 * A screenshot measure a warm round has none of tells nothing about the cold one: main's first round is the baseline and is
 * always `same`, and rule 1 leaves out a measure any round lacks. Read as a difference, it cost each browser probe a round.
 */
function setAsideColdRound(side: GateStep[], maxRounds: number): { steps: GateStep[]; set?: GateStep; more?: boolean } {
    const cold = side.find((s) => s.warmup === true && s.round === 1);
    const warm = side.filter((s) => s !== cold);
    if (!cold || warm.length === 0) return { steps: side };
    const unmeasured = new Set(Object.keys(cold.fields).filter((f) => isMeasureField(f) && warm.some((s) => !Object.hasOwn(s.fields, f))));
    if (new Set(warm.map((s) => signatureOf(s))).size > 1 || signatureOf(cold, unmeasured) === signatureOf(warm[0], unmeasured)) return { steps: side };
    if (warm.length === 1) return side.length < maxRounds ? { steps: side, more: true } : { steps: side };
    return { steps: warm, set: cold };
}

/**
 * What a browser round records beside its steps: the console's error count and the requests the page made. A real page
 * polls, retries and races its own calls, so both vary between two rounds of the same code. The probe's verdict rests
 * on its steps (what the page showed); these two are compared only while main repeats them, and set aside otherwise.
 */
const BACKGROUND_FIELDS: ReadonlySet<string> = new Set(['console', 'network']);
const isBackgroundOf = (rounds: readonly GateStep[]) => {
    const browser = rounds.some((s) => Object.hasOwn(s.fields, 'steps'));
    return (field: string) => browser && BACKGROUND_FIELDS.has(field);
};

/** Error counts this close, of the larger one, are one page logging a little more or less each time. */
const CONSOLE_NOISE_SHARE = 0.1;

/**
 * Whether two different console counts say nothing: the page logs errors on every round of both sides, and the counts of one
 * side reach the other's, or almost (95, then 94; 95 twice, then 70 and 120). A clean console that gains an error, or 1 error
 * that became 40 or 41, is compared.
 */
function isConsoleNoise(base: readonly GateStep[], pr: readonly GateStep[]): boolean {
    const [onBase, onPr] = [base, pr].map((side) => side.map((s) => Number(s.fields.console)));
    const all = [...onBase, ...onPr];
    if (!all.every((n) => n > 0) || new Set(all).size === 1) return false;
    // How far the nearest counts of the two sides are: 0 or less when their ranges meet.
    const gap = Math.max(Math.min(...onPr) - Math.max(...onBase), Math.min(...onBase) - Math.max(...onPr));
    return gap <= Math.max(...all) * CONSOLE_NOISE_SHARE;
}

/** One request of a round's list, as `probe-fields.ts` writes `network` (a JSON array of these): `GET /a 200`. */
const REQUEST_LINE = /^(.*) (\S+)$/s;

/** A round's requests, each with whether the server failed it. A list that does not read as one names no request: nothing is steady then. */
function requestsOf(s: GateStep): Map<string, boolean> {
    const out = new Map<string, boolean>();
    const list = parsedJson(s.fields.network);
    const lines = list.ok && Array.isArray(list.value) ? list.value.map((line) => (typeof line === 'string' ? REQUEST_LINE.exec(line) : null)) : [];
    if (!lines.every((line) => line !== null)) return out;
    for (const [, request, status] of lines) {
        const failed = Number(status) >= 500;
        // The same request answered both ways in one round is not steady: it says nothing.
        out.set(request, out.has(request) && out.get(request) !== failed ? false : failed);
    }
    return out;
}

/**
 * Main's requests vary, between two rounds or in earlier Runs (`knownUnstable`), so `network` as a whole is set aside. One
 * request that main answers on every round and the PR fails with a 5xx on every round is no noise: the field then holds
 * that request alone, on both sides, and `steady` says that the history does not mask it.
 */
function withSteadyFailures(base: GateStep[], pr: GateStep[], knownUnstable: boolean): { base: GateStep[]; pr: GateStep[]; steady: boolean } {
    const varies = knownUnstable || new Set(base.map((s) => s.fields.network)).size > 1;
    if (base.length < 2 || pr.length === 0 || !varies) return { base, pr, steady: false };
    const onBase = base.map(requestsOf);
    const onPr = pr.map(requestsOf);
    const broken = [...onPr[0].keys()].filter((request) => onPr.every((r) => r.get(request) === true) && onBase.every((r) => r.get(request) === false)).sort();
    if (broken.length === 0) return { base, pr, steady: false };
    const only = (steps: GateStep[], end: string) => steps.map((s) => ({ ...s, fields: { ...s.fields, network: JSON.stringify(broken.map((request) => `${request} ${end}`)) } }));
    return { base: only(base, 'answered'), pr: only(pr, '5xx'), steady: true };
}

export function decideProbe(steps: GateStep[], opts: GateOptions): GateDecision {
    const note: { coldStart: Array<{ side: ProbeSide; round: number }> } = { coldStart: [] };
    const { steps: compared, places, moved } = setAsideVaryingLeaves(steps, opts.maxMaskedFields ?? 5);
    const decided = decideRounds(compared, opts, note);
    if (decided.kind !== 'verdict') return decided;
    const d = moved && decided.verdict === 'not_reproduced' ? { ...decided, verdict: 'inconclusive' as const, reason: LIST_ENTRY_MOVED } : decided;
    return { ...d, ...(places.length > 0 ? { maskedFields: [...d.maskedFields, ...places] } : {}), ...(note.coldStart.length > 0 ? { coldStart: note.coldStart } : {}) };
}

function decideRounds(steps: GateStep[], opts: GateOptions, note: { coldStart: Array<{ side: ProbeSide; round: number }> }): GateDecision {
    const maxMasked = opts.maxMaskedFields ?? 5;
    const maxRounds = opts.maxRoundsPerSide ?? 4;
    const isVersion = opts.isVersionSurface ?? isBuildIdentityField;
    const isDecisive = opts.isDecisiveField ?? isDecisiveField;

    const invalid = invalidInput(steps, opts, maxRounds, maxMasked);
    if (invalid) return verdict('inconclusive', `invalid gate input: ${invalid}`);

    const observer = steps.filter((s) => s.executor === 'observer');
    const pin = concretePin(opts.pinnedImageId, observer);
    // A step that gave no observer output (lost, timed out, machine down) carries no image to check.
    if (observer.some((s) => healthy(s) && s.imageId !== pin)) {
        return verdict('inconclusive', 'a step ran on an image other than the one pinned for the run');
    }

    const bySide = (side: ProbeSide) => observer.filter((s) => s.side === side).sort((a, b) => a.round - b.round);
    const coldBase = setAsideColdRound(setAsideLostRound(bySide('base')), maxRounds);
    const coldPr = setAsideColdRound(setAsideLostRound(bySide('pr')), maxRounds);
    if (coldBase.more || coldPr.more) {
        return { kind: 'more_rounds', base: coldBase.more ? 1 : 0, pr: coldPr.more ? 1 : 0, reason: 'the first round after the reset differs from the only warm round; repeat before deciding' };
    }
    const { base, pr, steady } = withSteadyFailures(coldBase.steps, coldPr.steps, opts.knownUnstableFields?.includes('network') === true);
    note.coldStart = [coldBase.set, coldPr.set].filter((s): s is GateStep => !!s).map((s) => ({ side: s.side, round: s.round }));
    if (base.length === 0 || pr.length === 0) {
        return verdict('inconclusive', 'no observer step on one side; internal evidence never decides');
    }

    // The given requests failed on main: the probe never ran there, so nothing on the PR can be compared with it.
    const baseGiven = base.find((s) => s.given !== undefined);
    if (baseGiven) return verdict('inconclusive', `${GIVEN_FAILED_ON_MAIN}: ${baseGiven.given}`);
    // The sign-in of the probe's role failed on a side (most often the PR's, after main's rounds already ran signed in): the
    // Run withholds the role, so the probe was not sent there. That is no change the PR made to the probe's data: it is never
    // read as the given requests failing on the PR.
    const withheld = [...base, ...pr].find((s) => s.signInWithheld);
    if (withheld) return verdict('inconclusive', `${SIGN_IN_WITHHELD}: ${withheld.given ?? 'the sign-in did not open'}`);

    // Rule 5: lost transport, timeout, OOM or crash. One round of a side lost on the link was set aside above, or is repeated.
    const baseHealthy = base.every(healthy);
    const prUnhealthy = pr.filter((s) => !healthy(s));
    if (prUnhealthy.length > 0 || !baseHealthy) {
        const prAlwaysLostTheMachine = prUnhealthy.length === pr.length && pr.every(machineLostStep);
        if (baseHealthy && prAlwaysLostTheMachine && pr.length >= 2) {
            // A finding rests on two healthy base rounds, as every other one does.
            if (base.length < 2) return { kind: 'more_rounds', base: 2 - base.length, pr: 0, reason: 'the base needs two rounds' };
            return verdict('finding', 'the PR side lost the machine in every round while the base stayed healthy', {
                findingKind: 'pr_destabilizes_machine',
            });
        }
        if (baseHealthy && prUnhealthy.length === pr.length && pr.length < maxRounds) {
            return { kind: 'more_rounds', base: 0, pr: 1, reason: 'PR side unhealthy; repeat before deciding' };
        }
        if (base.length === 1 && linkLost(base[0]) && prUnhealthy.length === 0) {
            return { kind: 'more_rounds', base: 1, pr: 0, reason: 'the only round of the base was lost; repeat before deciding' };
        }
        return verdict('inconclusive', 'transport, timeout or machine health failed on both sides, in some rounds only, or only on the link to the observer');
    }

    if (base.length < 2) {
        return { kind: 'more_rounds', base: 2 - base.length, pr: 0, reason: 'the base needs two rounds' };
    }

    // The given requests pass on main and fail on the PR: the PR broke the data the probe needs, which is a
    // change of its own. Every PR round must say so; some only is asked again, then left undecided.
    const prGiven = pr.filter((s) => s.given !== undefined);
    if (prGiven.length > 0) {
        if (prGiven.length === pr.length && pr.length >= 2) {
            return verdict('finding', `the given requests pass on main and fail on the PR in every round: ${prGiven[0].given}`, { findingKind: 'behavior_change', differingFields: ['given'] });
        }
        if (pr.length < maxRounds) return { kind: 'more_rounds', base: 0, pr: 1, reason: 'the given requests failed on the PR; repeat before deciding' };
        return verdict('inconclusive', 'the given requests failed on some PR rounds only');
    }

    // Rule 1: fields where base rounds disagree are masked, unless the verdict rests on them.
    const fields = new Set<string>();
    for (const s of [...base, ...pr]) Object.keys(s.fields).forEach((f) => fields.add(f));
    const rounds = [...base, ...pr];
    const stepsAgree = rounds.every((s) => s.fields.steps === base[0].fields.steps);
    const notCompared = [...fields].some((f) => isMeasureField(f) && rounds.some((s) => !(f in s.fields)));
    for (const f of [...fields]) if (isMeasureField(f) && (!stepsAgree || rounds.some((s) => !(f in s.fields)))) fields.delete(f);
    const isBackground = isBackgroundOf(rounds);
    const masked = [...fields].filter((f) => new Set(base.map((s) => s.fields[f])).size > 1);
    const noisyConsole = isBackground('console') && fields.has('console') && isConsoleNoise(base, pr);
    if (noisyConsole && !masked.includes('console')) masked.push('console');
    // Fields the history names that this Run's base happened to agree on are masked too (ADR-050 history).
    // A clock reading every round answered as a number is masked even when the base's rounds repeat it: 2 ms twice on one machine
    // and 5 ms twice on the other is the machine, not the PR. One that is missing or stops being a number stays compared.
    const timing = [...fields].filter((f) => isTimingField(f) && rounds.every((s) => NUMBER.test(s.fields[f] ?? '')));
    masked.push(...timing.filter((f) => !masked.includes(f)));
    const fromHistory = (opts.knownUnstableFields ?? []).filter((f) => fields.has(f) && !masked.includes(f) && !(steady && f === 'network'));
    masked.push(...fromHistory);
    const maskedDecisive = masked.filter((f) => isDecisive(f) && !isBackground(f));
    if (maskedDecisive.length > 0) {
        return verdict('inconclusive', `the base itself varies on ${maskedDecisive.join(', ')}, which the verdict rests on`, { maskedFields: masked });
    }
    // Times the environment seeded at boot, restored on every reset: each side repeats its own, the two never match.
    // A field the history names is read too: what the base was seen to vary on is often this very time.
    const steadyOn = (side: GateStep[], f: string) => side.every((s) => s.fields[f] === side[0].fields[f]);
    const repeated = [...fields].filter((f) => (!masked.includes(f) || fromHistory.includes(f)) && steadyOn(base, f) && steadyOn(pr, f) && pr[0].fields[f] !== base[0].fields[f]);
    const inText = opts.readyAt ? textMovedWithTheBoot(repeated, base[0].fields, pr[0].fields, opts.readyAt) : [];
    const inData = opts.readyAt ? movedWithTheBoot(repeated.filter((f) => !inText.includes(f)), base[0].fields, pr[0].fields, opts.readyAt) : [];
    const seeded = new Set([...inText, ...inData]);
    masked.push(...[...seeded].filter((f) => !masked.includes(f)));
    const setAside = new Set([...timing, ...seeded, ...(noisyConsole ? ['console'] : [])]);
    const stablyDiffers = (f: string) => !masked.includes(f) && pr.every((s) => s.fields[f] === pr[0].fields[f]) && pr[0].fields[f] !== base[0].fields[f];
    // The ceiling guards a verdict read off a body that is mostly noise. A status main repeats and the PR changes on every round
    // is read off no body: a create route answers new ids, dates and tokens each time, and its 201 turned 400 is still a change.
    if (masked.filter((f) => !setAside.has(f)).length > maxMasked && !stablyDiffers('status')) {
        return verdict('inconclusive', `more than ${maxMasked} fields vary between base rounds`, { maskedFields: masked });
    }
    // Fields only the PR's answers carry and that vary between its rounds (a
    // resource the PR now creates: its id, its dates) are masked like the
    // base's own varying fields, but only once a decisive field (the status)
    // already differs from the base on every PR round: the verdict rests on
    // that field, never on the masked ones. With an equal status nothing is
    // masked, so a PR-only value that changes per round still reads as
    // disagreement (demo-kodus-ai#1).
    const decisiveChange = [...fields].some((f) => isDecisive(f) && !isVersion(f) && stablyDiffers(f));
    const prOnlyVarying = decisiveChange
        ? [...fields].filter((f) => !isDecisive(f) && !masked.includes(f) && base.every((s) => !(f in s.fields)) && new Set(pr.map((s) => s.fields[f])).size > 1)
        : [];
    if (prOnlyVarying.length > 0) masked.push(...prOnlyVarying);
    const compared = [...fields].filter((f) => !masked.includes(f));
    if (compared.filter((f) => !isVersion(f)).length === 0) {
        return verdict('inconclusive', 'no behavior field is left to compare once the varying and build fields are set aside', { maskedFields: masked });
    }

    // A field only the history masks that differs on the PR: the base may vary on it again, or the PR changed it.
    // Neither is told apart by masking it away, so the base plays again and, at the ceiling, the probe stays inconclusive.
    // A status that stably differs is told apart without them: the refusal that replaced main's answer simply lacks those fields.
    const historyDiffers = fromHistory.filter((f) => !seeded.has(f) && !isVersion(f) && !isBackground(f) && pr.some((s) => s.fields[f] !== base[0].fields[f]));
    if (historyDiffers.length > 0 && !stablyDiffers('status')) {
        if (base.length < maxRounds) return { kind: 'more_rounds', base: 1, pr: 0, reason: `the PR differs on ${historyDiffers.join(', ')}, which earlier Runs saw vary on the base` };
        return verdict('inconclusive', `the PR differs only where earlier Runs saw the base vary (${historyDiffers.join(', ')})`, { maskedFields: masked });
    }

    const differs = (s: GateStep) =>
        compared.filter((f) => s.fields[f] !== base[0].fields[f] && !isVersion(f));

    // Rule 4: PR rounds that disagree with each other.
    const prSignatures = new Set(pr.map((s) => JSON.stringify(compared.filter((f) => !isVersion(f)).map((f) => s.fields[f]))));
    if (prSignatures.size > 1) {
        // A compared field the base agrees on that differs from the base on
        // every PR round decides, whatever else the PR varies: a broken field
        // next to a per-round nonce is still broken (v-core N1). A field only
        // the PR carries counts only when its value is the same on every PR
        // round; one that varies there (an id, a date) is masked like any
        // other field that varies only between the PR's own rounds.
        const varies = (f: string) => new Set(pr.map((s) => s.fields[f])).size > 1;
        const onBase = (f: string) => base.every((s) => f in s.fields);
        const broken = compared.filter((f) => !isVersion(f) && (onBase(f) || !varies(f)) && pr.every((s) => s.fields[f] !== base[0].fields[f]));
        if (broken.length > 0 && pr.length >= 2) {
            const noise = compared.filter((f) => !broken.includes(f) && varies(f));
            const maskedFields = [...masked, ...noise];
            if (broken.every(isMeasureField)) return verdict('inconclusive', VISUAL_CHANGE_ONLY_REASON, { differingFields: broken, maskedFields });
            if (broken.every(isCutBody)) return verdict('inconclusive', ANSWER_DIFFERS_PAST_THE_CUT, { differingFields: broken, maskedFields });
            return verdict('finding', 'stable base, and the PR differs from it on every round', { findingKind: 'behavior_change', differingFields: shown(broken), maskedFields });
        }
        if (pr.length < maxRounds && base.length < maxRounds) {
            return { kind: 'more_rounds', base: 1, pr: 1, reason: 'PR rounds disagree with each other' };
        }
        return verdict('inconclusive', 'PR rounds keep disagreeing', { maskedFields: masked });
    }

    const diff = differs(pr[0]);
    if (diff.length === 0) {
        // The same refusal on every round of both sides never reached the handler: nothing was compared, so nothing is settled.
        const refused = compared.includes('status') ? base[0].fields.status : undefined;
        // A 404 or 405 the probe itself expected, holding on every round, is the behavior under test (a missing record answers 404).
        // A 401 or 403 never is: the planner is told not to expect one, so an expected refusal is a probe that missed the credential.
        const expectedAbsence = (refused === '404' || refused === '405') && rounds.every((s) => s.expectedHolds === true);
        if (refused !== undefined && REFUSED_BEFORE_HANDLER.has(refused) && !expectedAbsence && rounds.every((s) => s.fields.status === refused)) {
            const needs = refused === '401' || refused === '403' ? 'the probe needs a credential' : 'the probe needs the served path';
            return verdict('inconclusive', `${HANDLER_NOT_REACHED} (status ${refused}): ${needs}`, { maskedFields: masked });
        }
        // A browser round closes every step out as failed when the runner stopped before the first one played (a test-user
        // login that did not hold, a page that never loaded): an equal failure on both sides exercised nothing of the app.
        if (rounds.every((s) => firstBrowserStepFailed(s.fields.steps))) {
            return verdict('inconclusive', BROWSER_NOT_REACHED, { maskedFields: masked });
        }
        // An element absent on both sides is a wrong selector, a slow screen or data the page lacks: never that main already fails.
        const stopped = stoppedAtStep(base[0].fields.steps);
        if (stopped !== undefined && rounds.every((s) => stoppedAtStep(s.fields.steps) === stopped)) {
            return verdict('inconclusive', browserStoppedReason(stopped), { maskedFields: masked });
        }
        if (rounds.some((s) => typeof s.expectedHolds !== 'boolean')) {
            return verdict('inconclusive', 'the expected behavior could not be evaluated on every round', { maskedFields: masked });
        }
        // The probe's own `expected`, read on every round: it must agree within each side.
        const holds = (side: GateStep[]) => (side.every((s) => s.expectedHolds) ? 'holds' : side.every((s) => !s.expectedHolds) ? 'fails' : 'varies');
        const onBase = holds(base);
        const onPr = holds(pr);
        if (onBase === 'varies' || onPr === 'varies') {
            return verdict('inconclusive', 'the expected behavior holds in some rounds and not in others', { maskedFields: masked });
        }
        const keyed = masked.map((f) => ({ field: f, keys: keysOfOneSide(f, base, pr) })).filter((k) => k.keys.length > 0);
        if (keyed.length && pr.length < 2) return { kind: 'more_rounds', base: 0, pr: 1, reason: 'the PR answers with other keys than the base; repeat it before deciding' };
        if (keyed.length) {
            const named = keyed.flatMap(({ field, keys }) => keys.map((k) => printablePath(`${field.replace(/^json\./, '')}${k.startsWith('[') ? '' : '.'}${k}`)));
            return verdict('finding', `only one side answers with ${named.slice(0, 5).join(', ')}, on every round`, {
                findingKind: 'behavior_change',
                differingFields: keyed.map((k) => k.field),
                maskedFields: masked.filter((f) => !keyed.some((k) => k.field === f)),
            });
        }
        const rewritten = masked.filter((f) => linesDiffer(f, base, pr));
        if (rewritten.length && pr.length < 2) return { kind: 'more_rounds', base: 0, pr: 1, reason: 'the PR shows other lines than the base; repeat it before deciding' };
        if (rewritten.length) {
            return verdict('finding', 'the page shows other lines on the PR, on every round, beside what varies', {
                findingKind: 'behavior_change',
                differingFields: rewritten,
                maskedFields: masked.filter((f) => !rewritten.includes(f)),
            });
        }
        if (onBase !== onPr) {
            // The values of a field main varies (an id, a date) are masked, its shape is not: main lists a record on every round
            // where the PR answers `[null]`. Read only here, where the probe's own expectation already holds on main alone.
            if (onBase === 'holds') {
                const shapes = (side: GateStep[], f: string) => new Set(side.map((s) => shapeOf(s.fields[f])));
                const reshaped = masked.filter((f) => {
                    const [onMain, onIt] = [shapes(base, f), shapes(pr, f)];
                    return onMain.size === 1 && onIt.size === 1 && !onMain.has(undefined) && !onIt.has(undefined) && [...onMain][0] !== [...onIt][0];
                });
                if (reshaped.length && pr.length < 2) return { kind: 'more_rounds', base: 0, pr: 1, reason: 'the PR answers another shape than the base; repeat it before deciding' };
                if (reshaped.length) {
                    return verdict('finding', 'main answers the same shape on every round, and the PR another one', {
                        findingKind: 'behavior_change',
                        differingFields: reshaped,
                        maskedFields: masked.filter((f) => !reshaped.includes(f)),
                    });
                }
            }
            return verdict('inconclusive', 'the expected behavior differs between base and PR, but no compared field shows it', { maskedFields: masked });
        }
        if (onBase === 'fails' && rounds.every((s) => requestFailedStatus(s.fields.status) && s.fields.status === refused)) {
            return verdict('inconclusive', `${REQUEST_FAILED_BOTH_SIDES} (status ${refused}): the probe's request is broken; fix its payload from the error it answered`, { maskedFields: masked });
        }
        const refusedInBody = rounds.every((s) => refusedJsonAnswer(s.fields));
        if (refusedInBody && (!opts.namesAnswer || (opts.namesAnswer === 'planner' && onBase === 'fails'))) {
            return verdict('inconclusive', REFUSED_ON_BOTH_SIDES, { maskedFields: masked });
        }
        // A server error the plan expected, on both sides: the environment lacks what the request needs. Only the PR's own words make an error the behavior under test.
        if (refused !== undefined && /^5\d\d$/.test(refused) && opts.namesAnswer !== 'author' && rounds.every((s) => s.fields.status === refused)) {
            return verdict('inconclusive', `${ERROR_EXPECTED_BOTH_SIDES} (status ${refused}): make what the request needs with given requests, or take another route to the code`, { maskedFields: masked });
        }
        if (onBase === 'fails') {
            return verdict('pre_existing', 'the expected behavior fails the same way on base and PR', { maskedFields: masked });
        }
        if (rounds.every((s) => emptyJsonAnswer(s.fields))) {
            return verdict('inconclusive', `${EMPTY_ON_BOTH_SIDES}: give it data its request selects (given requests that create the items)`, { maskedFields: masked });
        }
        if (rounds.every((s) => acknowledgedOnly(s.fields))) {
            return verdict('inconclusive', `${ACKNOWLEDGED_ONLY}: send it as a given request and read what it changed`, { maskedFields: masked });
        }
        if (notCompared) return verdict('inconclusive', SCREENSHOT_NOT_COMPARED, { maskedFields: masked });
        return verdict('not_reproduced', 'same result on base and PR', { maskedFields: masked });
    }

    // Rule 3: the PR differs; it must repeat before it becomes a finding.
    if (pr.length < 2) {
        return { kind: 'more_rounds', base: 0, pr: 1, reason: 'the PR differs from the base; repeat it before deciding' };
    }
    // ADR-017: a repeated visual difference is evidence to inspect, not proof
    // of a behavioral regression. Keep the fields for the visual question.
    if (diff.every(isMeasureField)) {
        return verdict('inconclusive', VISUAL_CHANGE_ONLY_REASON, {
            differingFields: diff,
            maskedFields: masked,
        });
    }
    if (diff.every(isCutBody)) {
        return verdict('inconclusive', ANSWER_DIFFERS_PAST_THE_CUT, { differingFields: diff, maskedFields: masked });
    }
    return verdict('finding', 'stable base, stable PR, and they differ', {
        findingKind: 'behavior_change',
        differingFields: shown(diff),
        maskedFields: masked,
    });
}

export interface AgentClaim {
    text: string;
    probeId?: string;
}

/**
 * What the agent says it proved but no healthy observer step on the pinned
 * image backs becomes `unverified` (ADR-038). The agent's words never create
 * a finding. Without `pinnedImageId` any image counts (the old contract).
 */
export function markUnbackedClaims(
    claims: AgentClaim[],
    steps: GateStep[],
    opts: { pinnedImageId?: string } = {},
): Array<AgentClaim & { backedByProbe: boolean; verdict?: 'unverified' }> {
    const pin = opts.pinnedImageId ? concretePin(opts.pinnedImageId, steps) : undefined;
    const backed = new Set(
        steps
            .filter((s) => s.executor === 'observer' && healthy(s) && (!pin || s.imageId === pin))
            .map((s) => s.probeId),
    );
    return claims.map((c) =>
        c.probeId && backed.has(c.probeId)
            ? { ...c, backedByProbe: true }
            : { ...c, backedByProbe: false, verdict: 'unverified' as const },
    );
}

/** @deprecated use markUnbackedClaims. */
export const checkClaims = markUnbackedClaims;

/** How a framework answers a route it does not have. */
const ROUTE_ABSENT = new Set(['404', '405']);
const statusOf = (s: GateStep) => (s.fields.status !== undefined && /^\d{3}$/.test(s.fields.status) ? Number(s.fields.status) : undefined);
/** The base app was up and routing in this round: its health path answered 2xx or 3xx just before the probe. */
const baseAnsweredReady = (s: GateStep) => s.readyStatus !== undefined && s.readyStatus >= 200 && s.readyStatus < 400;

const GATEWAY_FAILURE = new Set(['502', '503', '504']);

/**
 * Main refused the request on every round (a 4xx of its own, never 401/403) and the PR lets it through and answers 502,
 * 503 or 504: what it calls next did not answer. Nothing that worked broke, and an environment without that service
 * answers the same whatever the PR's code does, so it is neither a regression nor a pass. A PR 500 stays a finding.
 */
function decideUpstreamUnanswered<D extends GateDecision>(decision: D, steps: GateStep[]): D {
    if (decision.kind !== 'verdict') return decision;
    const statuses = (side: ProbeSide) => steps.filter((s) => s.executor === 'observer' && s.side === side).map((s) => s.fields.status ?? '');
    const [base, pr] = [statuses('base'), statuses('pr')];
    const refused = (s: string) => /^4\d\d$/.test(s) && s !== '401' && s !== '403';
    if (!base.length || !pr.length || !base.every(refused) || !pr.every((s) => GATEWAY_FAILURE.has(s))) return decision;
    const { findingKind: _kind, ...rest } = decision;
    const says = (all: string[]) => [...new Set(all)].join('/');
    return {
        ...rest,
        verdict: 'inconclusive',
        differingFields: [],
        reason: `main refuses this request (${says(base)}); the PR accepts it and answers ${says(pr)}: a service it calls next did not answer, which this environment may not have`,
    } as D;
}

/**
 * A route the PR adds is new behavior, not a regression (ADR-038 verdicts,
 * decision of 2026-11-12). It turns a `behavior_change` finding
 * into `new_endpoint` only when all of these hold, and otherwise returns the
 * decision unchanged:
 *
 * - the diff adds the route the probe covered (`addedByDiff`: its
 *   declaration is an added line, entry-points/extract.ts);
 * - the status is one of the differing fields;
 * - every base round answered 404 or 405, and in every base round the ready
 *   check answered 2xx or 3xx first, so main was booted, ready and routing and
 *   only lacked the route (a broken base that answers 404 everywhere fails
 *   its ready check and stays a finding);
 * - every PR round answered with a status other than 404 or 405.
 *
 * A PR answer of 5xx stays a finding, of kind `new_endpoint_error`: the new
 * code fails, which no base comparison is needed to say. A route the PR
 * removes (main answers, the PR 404s) is never `addedByDiff` and stays a
 * regression.
 *
 * Main failing on the request is the same case: every base round answered
 * 5xx after a ready check, as when another route swallows the path the PR
 * declares (`/orders/:id` takes `/orders/search` and fails, kr-shop #36).
 * The PR answering it without a 5xx is new behavior; a PR that fails too
 * stays the finding it was.
 */
export function decideNewEndpoint<D extends GateDecision>(decision: D, steps: GateStep[], opts: { addedByDiff: boolean }): D {
    if (decision.kind !== 'verdict' || decision.verdict !== 'finding' || decision.findingKind !== 'behavior_change') return decision;
    if (!opts.addedByDiff) return decideUpstreamUnanswered(decision, steps);
    const observer = steps.filter((s) => s.executor === 'observer');
    const base = observer.filter((s) => s.side === 'base');
    const pr = observer.filter((s) => s.side === 'pr');
    if (base.length === 0 || pr.length === 0) return decision;
    const prStatuses = pr.map(statusOf);
    const failsOnBase = base.every((s) => (statusOf(s) ?? 0) >= 500 && baseAnsweredReady(s));
    if (failsOnBase) {
        if (prStatuses.some((s) => s === undefined || s >= 500)) return decision;
        const { findingKind: _kind, ...rest } = decision;
        const prSays = [...new Set(prStatuses)].join('/');
        return { ...rest, verdict: 'new_endpoint', reason: `main fails on this request (${base[0].fields.status}) and the route this PR adds answers it (${prSays}): new behavior, not a regression` } as D;
    }
    const absentOnBase = base.every((s) => ROUTE_ABSENT.has(s.fields.status ?? '') && baseAnsweredReady(s));
    // A PR that answers 404 or 405 too (a missing order on a route it adds, kr-shop #20) answers in its own words, where
    // main answers its framework's: main has no such route to compare with.
    if (!absentOnBase || prStatuses.some((s) => s === undefined)) return decision;
    const mainSays = base[0].fields.status;
    const prSays = [...new Set(prStatuses)].join('/');
    // The route this PR adds refuses every round with the same 401 or 403: its handler never ran, so the difference
    // is the login in front of it, not its behavior. The probe needs a credential (report.ts: not_authenticated).
    if (new Set(prStatuses).size === 1 && (prStatuses[0] === 401 || prStatuses[0] === 403)) {
        const { findingKind: _wall, ...walled } = decision;
        return { ...walled, verdict: 'inconclusive', differingFields: [], reason: `${HANDLER_NOT_REACHED} (status ${prSays}): main has no such route (${mainSays}) and the route this PR adds refused every round, so the probe needs a credential` } as D;
    }
    if (prStatuses.some((s) => s! >= 500)) {
        return { ...decision, findingKind: 'new_endpoint_error', reason: `a route this PR adds answers ${prSays} on the PR; main has no such route (${mainSays})` } as D;
    }
    const { findingKind: _kind, ...rest } = decision;
    return { ...rest, verdict: 'new_endpoint', reason: `main has no such route (${mainSays}) and this PR answers it (${prSays}): new behavior, not a regression` } as D;
}
