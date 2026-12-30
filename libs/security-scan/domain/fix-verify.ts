import { maskCredentials } from './credential-shapes';
import { isDeepScanDeniedPath } from './data-manifest';

/**
 * How a merged PR is checked against a finding, place by place. Pure: the
 * reads and the model call come in as functions, so every rule here is
 * testable without a repository or a model.
 *
 * A finding has places: where it ends (primary), the other sites folded into
 * it (occurrences) and the located steps of its attack path. A fix is
 * confirmed only when every required place is changed by the PR and the
 * changed line is quoted from the PR itself. Steps the PR left as they were
 * are then read as merged, and the whole path must be judged closed too.
 */

/** Hard cap of one file read; larger files are never sent to the model. */
export const MAX_READ_BYTES = 400_000;
export const MAX_PLACES = 12;
export const MAX_MODEL_PLACES = 6;
export const WINDOW_LINES = 60;
const FALLBACK_CONTEXT_LINES = 30;
const NEAR_LINES = 2;
const MAX_QUOTE = 200;

export type FixCheckCode =
    | 'also-at'
    | 'path-unchecked'
    | 'timeout'
    | 'sink-untouched'
    | 'too-large'
    | 'quote-not-in-change'
    | 'not-corrected'
    | 'read-failed'
    | 'credential-file'
    | 'no-line'
    | 'no-access'
    | 'scan-owner-missing'
    | 'path-open'
    | 'already-resolved-revert'
    | 'file-unchanged'
    | 'changed-after-merge';

export type PlaceRole = 'primary' | 'occurrence' | 'path';

export interface FixPlace {
    file: string;
    line: number;
    endLine: number;
    roles: PlaceRole[];
}

export interface PlaceOutcome {
    file: string;
    line: number;
    verdict: 'confirmed' | 'not_confirmed' | 'untouched' | 'not_checked';
    /** What the place is to the finding; the primary comes first. */
    role: PlaceRole;
    code?: FixCheckCode | 'limit';
    reason?: string;
    quote?: string;
}

export interface FixCheckResult {
    verdict: 'confirmed' | 'not_confirmed' | 'not_checked';
    code?: FixCheckCode;
    reason?: string;
    places: PlaceOutcome[];
    /** The quoted evidence of the confirmed places. */
    evidence: Array<{ file: string; line: number; quote: string }>;
}

export interface FixIssueFacts {
    filePath: string;
    startLine?: number;
    endLine?: number;
    occurrences?: Array<{
        filePath: string;
        startLine: number;
        endLine?: number;
    }>;
    evidence?: {
        attackPath?: Array<{
            file: string;
            line: number;
            note?: string;
            located?: 'exact' | 'near' | 'unlocated';
        }>;
    };
}

/** The places of a finding, deduplicated by file:line, at most 12. */
export function fixPlaces(issue: FixIssueFacts): FixPlace[] {
    return allPlaces(issue).slice(0, MAX_PLACES);
}

function allPlaces(issue: FixIssueFacts): FixPlace[] {
    const byKey = new Map<string, FixPlace>();
    const add = (
        file: string,
        line: number | undefined,
        endLine: number | undefined,
        role: PlaceRole,
    ) => {
        if (!file || !line || line < 1) return;
        const key = `${file}:${line}`;
        const known = byKey.get(key);
        if (known) {
            if (!known.roles.includes(role)) known.roles.push(role);
            known.endLine = Math.max(known.endLine, endLine ?? line);
            return;
        }
        byKey.set(key, {
            file,
            line,
            endLine: Math.max(endLine ?? line, line),
            roles: [role],
        });
    };
    add(issue.filePath, issue.startLine, issue.endLine, 'primary');
    for (const step of issue.evidence?.attackPath ?? [])
        if (step.located !== 'unlocated')
            add(step.file, step.line, step.line, 'path');
    for (const o of issue.occurrences ?? [])
        add(o.filePath, o.startLine, o.endLine, 'occurrence');
    return [...byKey.values()];
}

export interface Hunk {
    oldStart: number;
    oldLines: number;
    newStart: number;
    newLines: number;
    text: string;
}

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

const roleOf = (p: FixPlace): PlaceRole =>
    p.roles.includes('primary')
        ? 'primary'
        : p.roles.includes('occurrence')
          ? 'occurrence'
          : 'path';

export function parseHunks(patch: string | undefined): Hunk[] {
    if (typeof patch !== 'string') return [];
    const hunks: Hunk[] = [];
    for (const text of patch.split(/^(?=@@ -)/m)) {
        const m = HUNK_HEADER.exec(text);
        if (!m) continue;
        hunks.push({
            oldStart: Number(m[1]),
            oldLines: Number(m[2] ?? 1),
            newStart: Number(m[3]),
            newLines: Number(m[4] ?? 1),
            text,
        });
    }
    return hunks;
}

/** The hunks within two lines of the place, on the side the scan read. */
export function touchingHunks(hunks: Hunk[], place: FixPlace): Hunk[] {
    return hunks.filter(
        (h) =>
            h.oldStart <= place.endLine + NEAR_LINES &&
            h.oldStart + h.oldLines >= place.line - NEAR_LINES,
    );
}

/** Where a line of the scanned file sits in the merged file. */
export function mapOldToNew(hunks: Hunk[], oldLine: number): number {
    let delta = 0;
    for (const h of [...hunks].sort((a, b) => a.oldStart - b.oldStart)) {
        if (oldLine < h.oldStart) break;
        if (oldLine < h.oldStart + h.oldLines)
            return Math.min(
                Math.max(h.newStart + (oldLine - h.oldStart), h.newStart),
                h.newStart + Math.max(h.newLines - 1, 0),
            );
        delta += h.newLines - h.oldLines;
    }
    return oldLine + delta;
}

export function windowAround(
    text: string,
    center: number,
    radius: number,
): { from: number; text: string } {
    const lines = text.split('\n');
    const from = Math.max(1, center - radius);
    const to = Math.min(lines.length, center + radius);
    return { from, text: lines.slice(from - 1, to).join('\n') };
}

export interface PlaceWindows {
    place: { file: string; line: number };
    before: { from: number; text: string };
    after: { from: number; text: string };
    change: string[];
}

export function placeWindows(
    place: FixPlace,
    before: string,
    after: string,
    allHunks: Hunk[],
    touching: Hunk[],
): PlaceWindows {
    const afterLines = after.split('\n').length;
    const mapped = mapOldToNew(allHunks, place.line);
    const usable =
        Number.isFinite(mapped) && mapped >= 1 && mapped <= afterLines;
    return {
        place: { file: place.file, line: place.line },
        before: windowAround(before, place.line, WINDOW_LINES),
        // When the mapping fails: the hunk's own new side plus context.
        after: usable
            ? windowAround(after, mapped, WINDOW_LINES)
            : windowAround(
                  after,
                  touching[0]?.newStart ?? 1,
                  FALLBACK_CONTEXT_LINES,
              ),
        change: touching.map((h) => h.text),
    };
}

/** The merged code of the whole attack path, step by step, and the change. */
export interface PathWindows {
    steps: Array<{
        file: string;
        line: number;
        note?: string;
        after: { from: number; text: string };
    }>;
    /** Steps with no line in this repository: what the scan said of them. */
    elsewhere: string[];
    change: string[];
}

/** A row this short can sit inside a sentence by chance. */
const MIN_ROW_IN_TEXT = 16;

/**
 * The added row of this place's own hunk that the answer quotes: absent from
 * the scanned file, present in the merged file, and no comment. A model often
 * puts words around the line, so a long enough row counts inside a sentence
 * too; what is kept is always the row of the change, never the answer's text.
 */
export function quotedRow(
    answer: string,
    touching: Hunk[],
    before: string,
    after: string,
): string | undefined {
    const text = answer.trim();
    const merged = new Set(after.split('\n').map((s) => s.trim()));
    return touching
        .flatMap((h) => h.text.split('\n'))
        .filter((row) => row.startsWith('+'))
        .map((row) => row.slice(1).trim())
        .filter(
            (row) =>
                row.length >= 6 &&
                (row === text ||
                    (row.length >= MIN_ROW_IN_TEXT && text.includes(row))) &&
                !before.includes(row) &&
                merged.has(row) &&
                !/^(\/\/|#|\*|\/\*)/.test(row),
        )
        .sort((a, b) => b.length - a.length)[0];
}

export type FixRead =
    | { ok: true; text: string }
    | { ok: false; why: 'too-large' | 'missing' | 'error' };

// The two sentences the git providers refuse a file over `maxBytes` with.
const TOO_LARGE = /\bis \d+ bytes, more than \d+|\blarger than \d+ bytes\b/i;

/** One read turned into a result; a size refusal is told from a failure. */
export async function readForFix(
    read: () => Promise<string | null | undefined>,
    /** The check's time: a read still pending when it ends is given up. */
    signal?: AbortSignal,
): Promise<FixRead> {
    let stop: (() => void) | undefined;
    try {
        signal?.throwIfAborted();
        const text = await (signal
            ? Promise.race([
                  read(),
                  new Promise<never>((_, reject) => {
                      stop = () => reject(signal.reason);
                      signal.addEventListener('abort', stop, { once: true });
                  }),
              ])
            : read());
        return typeof text === 'string'
            ? { ok: true, text }
            : { ok: false, why: 'missing' };
    } catch (error) {
        return {
            ok: false,
            why: TOO_LARGE.test(String((error as Error)?.message ?? error))
                ? 'too-large'
                : 'error',
        };
    } finally {
        if (stop) signal?.removeEventListener('abort', stop);
    }
}

export interface CheckFixDeps {
    issue: FixIssueFacts;
    /** The PR's patch of each changed file. */
    patches: Map<string, string | undefined>;
    beforeRef: string;
    afterRef: string;
    read: (ref: string, path: string) => Promise<FixRead>;
    /** A file the PR left to a later merge (tip differs): same as the merge. */
    changedAfterMerge?: (path: string, after: string) => Promise<boolean>;
    ask: (
        input: PlaceWindows,
        place: FixPlace,
    ) => Promise<{
        result: 'fixed' | 'unchanged' | 'uncertain';
        evidence: string;
    }>;
    /** Whether the attack still works end to end once the change is in. */
    askPath: (input: PathWindows) => Promise<{
        result: 'fixed' | 'unchanged' | 'uncertain';
        evidence: string;
    }>;
    /** What went to the model, for the scan's data record. */
    noteSent?: (path: string, bytes: number) => Promise<void> | void;
    noteRefused?: (path: string) => Promise<void> | void;
}

const NOT_CORRECTED = 'the change may not correct the problem';
const short = (ref: string) => ref.slice(0, 7);

/**
 * Every located step as the merge left it. Undefined when one cannot be
 * shown whole: a credential file, a failed read, or a file changed since.
 */
async function pathWindows(
    deps: CheckFixDeps,
    places: FixPlace[],
    outcomes: ReadonlyMap<string, PlaceOutcome>,
    keyOf: (p: FixPlace) => string,
): Promise<PathWindows | undefined> {
    const attack = deps.issue.evidence?.attackPath ?? [];
    const steps: PathWindows['steps'] = [];
    for (const place of places) {
        const { verdict, code } = outcomes.get(keyOf(place))!;
        if (
            isDeepScanDeniedPath(place.file) ||
            (verdict === 'not_confirmed' &&
                code !== 'quote-not-in-change' &&
                code !== 'not-corrected')
        )
            return undefined;
        const after = await deps.read(deps.afterRef, place.file);
        if (
            !after.ok ||
            (await deps.changedAfterMerge?.(place.file, after.text))
        )
            return undefined;
        const window = windowAround(
            after.text,
            mapOldToNew(parseHunks(deps.patches.get(place.file)), place.line),
            FALLBACK_CONTEXT_LINES,
        );
        await deps.noteSent?.(
            place.file,
            Buffer.byteLength(window.text, 'utf8'),
        );
        steps.push({
            file: place.file,
            line: place.line,
            note: attack.find(
                (s) => s.file === place.file && s.line === place.line,
            )?.note,
            after: window,
        });
    }
    return {
        steps,
        elsewhere: attack
            .filter((s) => s.located === 'unlocated')
            .map((s) => `${s.file}: ${s.note ?? ''}`),
        change: places
            .flatMap((p) =>
                touchingHunks(parseHunks(deps.patches.get(p.file)), p).map(
                    (h) => h.text,
                ),
            )
            .filter((text, i, all) => all.indexOf(text) === i),
    };
}

export async function checkFixPlaces(
    deps: CheckFixDeps,
): Promise<FixCheckResult | undefined> {
    const places = fixPlaces(deps.issue);
    const hunksOf = (file: string) => parseHunks(deps.patches.get(file));
    const touchedOf = (p: FixPlace) => touchingHunks(hunksOf(p.file), p);
    if (!places.some((p) => touchedOf(p).length)) return undefined;

    const primary = places.find((p) => p.roles.includes('primary'));
    const required = (p: FixPlace) =>
        p.roles.includes('primary') || p.roles.includes('occurrence');

    // A credential file is never read for a prompt.
    const denied = places.find(
        (p) => required(p) && isDeepScanDeniedPath(p.file),
    );
    if (denied) {
        await deps.noteRefused?.(denied.file);
        return {
            verdict: 'not_checked',
            code: 'credential-file',
            reason: 'credential file',
            places: places.map((p) => ({
                file: p.file,
                line: p.line,
                verdict: 'not_checked',
                role: roleOf(p),
                code: isDeepScanDeniedPath(p.file)
                    ? 'credential-file'
                    : undefined,
            })),
            evidence: [],
        };
    }

    const outcomes = new Map<string, PlaceOutcome>();
    const keyOf = (p: FixPlace) => `${p.file}:${p.line}`;
    /** The changes confirmed so far, with the file on both sides. */
    const corrected: { touching: Hunk[]; before: string; after: string }[] = [];
    let asked = 0;
    for (const place of places) {
        const out: PlaceOutcome = {
            file: place.file,
            line: place.line,
            verdict: 'not_confirmed',
            role: roleOf(place),
        };
        outcomes.set(keyOf(place), out);
        const touching = touchedOf(place);
        if (!touching.length) {
            out.verdict = 'untouched';
            continue;
        }
        if (isDeepScanDeniedPath(place.file)) {
            await deps.noteRefused?.(place.file);
            out.verdict = 'not_checked';
            out.code = 'credential-file';
            continue;
        }
        if (asked >= MAX_MODEL_PLACES) {
            out.code = 'limit';
            out.reason = `over the limit of ${MAX_MODEL_PLACES} places checked at once`;
            continue;
        }
        const [before, after] = await Promise.all([
            deps.read(deps.beforeRef, place.file),
            deps.read(deps.afterRef, place.file),
        ]);
        const why = [before, after]
            .map((r) => ('why' in r ? r.why : undefined))
            .find(Boolean);
        if (why) {
            out.code = why === 'too-large' ? 'too-large' : 'read-failed';
            out.reason =
                why === 'too-large'
                    ? `file too large to read around line ${place.line}`
                    : `could not read ${place.file} at ${short(deps.afterRef)}`;
            continue;
        }
        if (!before.ok || !after.ok) continue;
        if (
            deps.changedAfterMerge &&
            (await deps.changedAfterMerge(place.file, after.text))
        ) {
            out.code = 'changed-after-merge';
            out.reason = `${place.file} changed after the merge`;
            continue;
        }
        if (before.text === after.text) {
            out.code = 'file-unchanged';
            out.reason = `${place.file} is the same before and after`;
            continue;
        }
        asked++;
        const windows = placeWindows(
            place,
            before.text,
            after.text,
            hunksOf(place.file),
            touching,
        );
        await deps.noteSent?.(
            place.file,
            Buffer.byteLength(
                windows.before.text +
                    windows.after.text +
                    windows.change.join(''),
                'utf8',
            ),
        );
        const answer = await deps.ask(windows, place);
        const quote = quotedRow(
            answer.evidence,
            touching,
            before.text,
            after.text,
        );
        if (answer.result !== 'fixed') {
            out.code = 'not-corrected';
            out.reason = NOT_CORRECTED;
        } else if (quote) {
            out.verdict = 'confirmed';
            out.quote = maskCredentials(quote)
                .slice(0, MAX_QUOTE)
                .toWellFormed();
            corrected.push({
                touching,
                before: before.text,
                after: after.text,
            });
        } else {
            out.code = 'quote-not-in-change';
            out.reason = 'quote is not in the change';
        }
    }

    const list = places.map((p) => outcomes.get(keyOf(p))!);
    const failing = places.filter(
        (p) => required(p) && outcomes.get(keyOf(p))!.verdict !== 'confirmed',
    );
    const evidence = list
        .filter((o) => o.verdict === 'confirmed' && o.quote)
        .map((o) => ({ file: o.file, line: o.line, quote: o.quote! }));
    // A path that crosses files is not settled by a change beside its end
    // alone: a step in another file must be changed and confirmed too, and
    // every path step the PR touched must be confirmed.
    const pathSteps = places.filter(
        (p) => p.roles.includes('path') && !required(p),
    );
    const crossFile = pathSteps.some((p) => p.file !== primary?.file);
    const pathUnchecked =
        (crossFile &&
            !pathSteps.some(
                (p) =>
                    p.file !== primary?.file &&
                    outcomes.get(keyOf(p))!.verdict === 'confirmed',
            )) ||
        pathSteps.some((p) => {
            const v = outcomes.get(keyOf(p))!.verdict;
            return v !== 'confirmed' && v !== 'untouched';
        });
    // Places past the cap were not looked at: the fix is not confirmed there.
    const left = allPlaces(deps.issue).slice(MAX_PLACES).filter(required);
    if (!failing.length && left.length)
        return {
            verdict: 'not_confirmed',
            code: 'also-at',
            reason: `also at ${left.length} more place${left.length === 1 ? '' : 's'}`,
            places: list,
            evidence,
        };
    if (!failing.length && !pathUnchecked)
        return { verdict: 'confirmed', places: list, evidence };
    if (!failing.length) {
        // The place it ends at is corrected and steps before it are as they
        // were: read together, they say whether the attack still gets through.
        const path = await pathWindows(deps, places, outcomes, keyOf);
        const answer = path && (await deps.askPath(path));
        // Proven, as each place is, by a line the PR added.
        if (
            answer?.result === 'fixed' &&
            corrected.some((c) =>
                quotedRow(answer.evidence, c.touching, c.before, c.after),
            )
        )
            return { verdict: 'confirmed', places: list, evidence };
        return {
            verdict: 'not_confirmed',
            ...(path
                ? {
                      code: 'path-open' as const,
                      reason: 'the line was corrected, but the rest of the attack path may still be open',
                  }
                : {
                      code: 'path-unchecked' as const,
                      reason: 'a step of the attack path could not be checked',
                  }),
            places: list,
            evidence,
        };
    }

    const reasonOf = (): { code: FixCheckCode; reason: string } => {
        const others = failing.filter((p) => p !== primary);
        if (others.length)
            return {
                code: 'also-at',
                reason: `also at ${others.length} place${others.length === 1 ? '' : 's'}`,
            };
        const first = outcomes.get(keyOf(failing[0]))!;
        if (first.verdict === 'untouched')
            return {
                code: 'sink-untouched',
                reason: 'the PR does not change the line where the problem happens',
            };
        if (
            first.code === 'too-large' ||
            first.code === 'read-failed' ||
            first.code === 'file-unchanged' ||
            first.code === 'changed-after-merge' ||
            first.code === 'not-corrected'
        )
            return { code: first.code, reason: first.reason! };
        return {
            code: 'quote-not-in-change',
            reason: 'quote is not in the change',
        };
    };
    const { code, reason } = reasonOf();
    return { verdict: 'not_confirmed', code, reason, places: list, evidence };
}

/** A fix check kept on the issue: the last five. */
export interface FixCheckRecord extends Omit<FixCheckResult, 'evidence'> {
    number: number;
    url: string;
    sha: string;
    at: string;
    model: string;
    readers?: {
        untouched: number;
        sample: Array<{ file: string; line: number }>;
    };
}

/**
 * The readers note: production readers found at scan time in files the PR did
 * not change. Read from the stored reader check; nothing is searched here.
 * It is a note, never part of the verdict.
 */
export function readersNote(
    check:
        | {
              status: string;
              readers: Array<{ file: string; line: number; kind: string }>;
          }
        | undefined,
    changedFiles: ReadonlySet<string>,
): FixCheckRecord['readers'] | undefined {
    if (!check || check.status === 'stale') return undefined;
    const untouched = check.readers.filter(
        (r) => r.kind === 'production' && !changedFiles.has(r.file),
    );
    if (!untouched.length) return undefined;
    return {
        untouched: untouched.length,
        sample: untouched
            .slice(0, 3)
            .map((r) => ({ file: r.file, line: r.line })),
    };
}
