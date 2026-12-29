// Entry-point coverage from what the observer sent (S-32), never from the
// label the agent wrote. A probe covers `POST /orders/:orderId` only when the
// observer's request log on both sides shows a POST to a path of that shape.

import type { Verdict } from '@libs/runtime/contracts/enums';

export interface ObservedRequest {
    method: string;
    route: string;
}

const NUMERIC = /^\d+$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX = /^[0-9a-f]{16,}$/i;

/** A method that any request matches: Nest `@All`, Express `.all`, a Next route that exports no method. */
export const ANY_METHOD = 'ALL';

/** The route shape of a concrete path (same rule as the cell's observer.Route). */
export function routeShapeOf(path: string): string {
    const p = path.split('?')[0].split('#')[0];
    if (!p) return '/';
    return p
        .split('/')
        .map((s) => (NUMERIC.test(s) || UUID.test(s) || HEX.test(s) ? ':id' : s))
        .join('/');
}

/** `*`, `*slug`, `[...slug]`, `[[...slug]]`, `{*path}`: a segment that takes one or more of the remaining segments. */
const isCatchAll = (seg: string) => /^\*[\w-]*$/.test(seg) || /^\[{1,2}\.\.\.[^/[\]]+\]{1,2}$/.test(seg) || /^\{\*[^/{}]+\}$/.test(seg);
/** `:id`, `{id}`, `[id]`: a segment of a route declaration that takes any one value. */
const isParam = (seg: string) => /^:[\w-]+\??$/.test(seg) || /^\{[^/{}*]+\}$/.test(seg) || /^\[[^/[\].]+\]$/.test(seg);

const segments = (route: string) => route.replace(/\/+$/, '').split('/').filter((s, i) => i === 0 || s !== '');

/**
 * A route declared below a mount the extractor cannot see (Express `app.use('/server', router)`, Nest
 * `setGlobalPrefix('api')`) is served with up to this many leading segments it does not declare.
 */
const MAX_MOUNT_SEGMENTS = 2;

/**
 * Firebase Functions under the emulator serve a function `<fn>` at `/<project>/<region>/<fn>/<route>`; the diff
 * declares only `<route>`. The 3-segment prefix is stripped only when segment 2 is region-shaped (`us-central1`,
 * `southamerica-east1`) and segment 1 is project-id-shaped, so `/a/b/c/info` is never read as a prefixed `/info`.
 * (The function name is not threaded to coverage; the region shape is the guard.)
 */
// Closed set of Google Cloud region shapes (us-central1, europe-west12, southamerica-east1, me-central2, ...), so
// version-like segments (api-v2, pre-v1) are never read as a region.
const EMULATOR_REGION =
    /^(us|europe|asia|australia|northamerica|southamerica|me|africa)-(central|east|west|north|south|northeast|northwest|southeast|southwest)\d{1,2}$/;
const EMULATOR_PROJECT = /^[a-z][a-z0-9-]{4,29}$/;
const EMULATOR_PREFIX_SEGMENTS = 3;

function withoutEmulatorPrefix(got: string[]): string[] | undefined {
    // got[0] is the empty segment before the leading slash.
    if (got.length < 1 + EMULATOR_PREFIX_SEGMENTS) return undefined;
    if (!EMULATOR_PROJECT.test(got[1]) || !EMULATOR_REGION.test(got[2])) return undefined;
    return [got[0], ...got.slice(1 + EMULATOR_PREFIX_SEGMENTS)];
}

/** want against got from got's `offset`: segment by segment, a param takes any one, a last catch-all one or more. */
function matchesFrom(want: string[], got: string[], offset: number): boolean {
    for (let i = 1; i < want.length; i++) {
        const w = want[i];
        const j = i + offset;
        if (isCatchAll(w) && i === want.length - 1) return got.length > j;
        if (j >= got.length) return false;
        if (!(isParam(w) || w === got[j])) return false;
    }
    return want.length + offset === got.length;
}

/**
 * Whether one observed request hits the declared route `METHOD /path`. Segment by segment; a param takes any one
 * segment. The request may carry up to MAX_MOUNT_SEGMENTS leading segments the declaration does not (its mount),
 * when the declaration names at least one literal segment: `GET /` or `GET /:id` never match by their tail.
 */
export function requestMatchesEntryPoint(entryPointId: string, req: ObservedRequest): boolean {
    return requestHits(entryPointId, req, MAX_MOUNT_SEGMENTS);
}

function requestHits(entryPointId: string, req: ObservedRequest, maxMount: number): boolean {
    const m = /^([A-Z]+)\s+(\/\S*)$/.exec(entryPointId);
    if (!m) return false;
    const [, method, route] = m;
    if (method !== ANY_METHOD && method !== req.method.toUpperCase()) return false;
    const want = segments(route);
    const got = segments(req.route);
    const hasLiteral = want.slice(1).some((w) => w !== '' && !isParam(w) && !isCatchAll(w));
    const viaMount = (g: string[]) => {
        if (matchesFrom(want, g, 0)) return true;
        if (!hasLiteral) return false;
        for (let offset = 1; offset <= maxMount; offset++) if (matchesFrom(want, g, offset)) return true;
        return false;
    };
    if (viaMount(got)) return true;
    const inner = withoutEmulatorPrefix(got);
    return inner !== undefined && viaMount(inner);
}

/**
 * The entry point a probe really covered. The agent's label wins only when the
 * observer's log backs it on both sides; otherwise the first diff entry point
 * the log does back, one whose whole path was asked for before one matched
 * below a mount (`GET /api/reports` is not the page `GET /reports`);
 * otherwise 'unmapped', which settles nothing and leaves
 * the diff's entry points uncovered (partly tested, never success). When the
 * PR's app crashed on every round, main's log alone backs it (QA 2026-12-13:
 * GET /orders crashed the PR and the comment said no probe reached it).
 */
export function coveredEntryPoint(
    label: string,
    entryPointIds: readonly string[],
    sides: { base: readonly ObservedRequest[]; pr: readonly ObservedRequest[] },
    /** The PR's app crashed on every round (a proved app_crashed side): it logged nothing, so main's log alone backs the route. */
    opts: { prCrashed?: boolean } = {},
): string {
    const backed = (id: string, maxMount = MAX_MOUNT_SEGMENTS) =>
        sides.base.some((r) => requestHits(id, r, maxMount)) && (opts.prCrashed || sides.pr.some((r) => requestHits(id, r, maxMount)));
    if (entryPointIds.includes(label) && backed(label)) return label;
    return entryPointIds.find((id) => backed(id, 0)) ?? entryPointIds.find((id) => backed(id)) ?? 'unmapped';
}

/** What a round of a probe tells about coverage: its side and the requests the observer logged (GateStep). */
interface CoverageStep {
    side: 'base' | 'pr';
    requests?: readonly ObservedRequest[];
    /** The writes among the probe's given requests. */
    givenWrites?: readonly ObservedRequest[];
}

/** The verdicts of a probe whose two sides answered the same. */
const SAME_ANSWER: ReadonlySet<string> = new Set<Verdict>(['not_reproduced', 'pre_existing']);

/**
 * The entry point a probe's rounds covered ({@link coveredEntryPoint}). A probe that writes to a route of the diff in its
 * given requests and reads what came of it (the log a job writes, the record a POST made) tests that route, though its own
 * request goes elsewhere: when its own requests reach no route of the diff, the route it was planned for counts if the
 * observer logged a write to it on both sides. Not when both answered the same: that does not show that it reads the write's
 * effect (a sign-in, then a health check), so it settles nothing. A probe with no conclusion stays on its route, undecided.
 * A write to any other route counts for none.
 */
export function coverageOf(label: string, entryPointIds: readonly string[], steps: readonly CoverageStep[], decided: Verdict, opts: { prCrashed?: boolean } = {}): string {
    const logged = (side: CoverageStep['side'], key: 'requests' | 'givenWrites') => steps.filter((s) => s.side === side).flatMap((s) => s[key] ?? []);
    const own = coveredEntryPoint(label, entryPointIds, { base: logged('base', 'requests'), pr: logged('pr', 'requests') }, opts);
    if (own !== 'unmapped' || SAME_ANSWER.has(decided) || !entryPointIds.includes(label)) return own;
    return coveredEntryPoint(label, [label], { base: logged('base', 'givenWrites'), pr: logged('pr', 'givenWrites') });
}
