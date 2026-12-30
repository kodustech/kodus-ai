/**
 * Narrows a compare diff to the hunks a pull request itself owns.
 *
 * `A...head` on GitHub includes everything a merge of the base branch brought
 * in, while `pulls.listFiles` holds only the PR's diff against the current
 * base. A line comment can only sit on the latter, so the compare patch of a
 * file also present in the PR is restricted to the PR's own line ranges
 * (#2838). Without this, a finding on a merged-in line passes the out-of-diff
 * guard and GitHub rejects every attempt with 422.
 */
export type LineRange = [number, number];

const HUNK_HEADER = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/;
const FULL_HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/;

interface HunkEntry {
    line: string;
    oldLine: number;
    newLine: number;
    kind: 'context' | 'add' | 'del' | 'meta';
}

/** New-file line ranges covered by the hunks of a unified patch. */
export function hunkNewRanges(patch?: string): LineRange[] {
    if (!patch) {
        return [];
    }

    const ranges: LineRange[] = [];
    for (const line of patch.split('\n')) {
        const match = line.match(HUNK_HEADER);
        if (!match) {
            continue;
        }
        const start = Number(match[1]);
        const count = match[2] === undefined ? 1 : Number(match[2]);
        // A pure deletion has no new-file line; keep the position it deletes
        // after as a one-line range so two removals at the same spot still
        // intersect.
        ranges.push([start, start + Math.max(count, 1) - 1]);
    }

    return ranges;
}

/**
 * The lines a pull request itself changes, read from its own patch: the
 * new-file lines it adds, and for each deleted text the new-file span of the
 * change block it is deleted in (block start to start + block additions).
 * The PR diff lists a block's deletions before its additions, while the
 * compare from a reviewed commit can show the same deletion after an
 * addition an earlier push made, or below a line the base merge inserted.
 *
 * `addedAtReview` holds the lines the PR had added at the reviewed commit,
 * numbered in that commit, which is the compare's old side: a compare
 * deletion of one of them is the PR reworking or removing its own line,
 * which the current PR diff no longer shows because the base never had it.
 */
export interface PrOwnedLines {
    added: Set<number>;
    deleted: Map<string, LineRange[]>;
    /** Spans of every PR change block that deletes, in file order. */
    deletionSpans: LineRange[];
    addedAtReview: Set<number>;
}

const textOf = (line: string) => line.slice(1);

/** Runs of consecutive added/deleted lines; `\` meta lines do not end one. */
function changeBlocks(entries: HunkEntry[]): HunkEntry[][] {
    const blocks: HunkEntry[][] = [];
    let current: HunkEntry[] | null = null;
    for (const entry of entries) {
        if (entry.kind === 'add' || entry.kind === 'del') {
            current ??= [];
            current.push(entry);
        } else if (entry.kind === 'context') {
            if (current) {
                blocks.push(current);
            }
            current = null;
        }
    }
    if (current) {
        blocks.push(current);
    }
    return blocks;
}

/** New-file span a change block's deletions can be printed at. */
function blockSpan(block: HunkEntry[]): LineRange {
    const start = block[0].newLine;
    const additions = block.filter((e) => e.kind === 'add').length;
    return [start, start + additions];
}

function patchEntries(patch?: string): HunkEntry[][] {
    return splitHunks(patch ?? '').map(
        (hunk) => parseHunk(hunk)?.entries ?? [],
    );
}

export function prOwnedLines(
    patch?: string,
    patchAtReview?: string,
): PrOwnedLines {
    const owned: PrOwnedLines = {
        added: new Set(),
        deleted: new Map(),
        deletionSpans: [],
        addedAtReview: new Set(),
    };
    for (const entries of patchEntries(patch)) {
        for (const block of changeBlocks(entries)) {
            const span = blockSpan(block);
            const texts = new Set<string>();
            for (const entry of block) {
                if (entry.kind === 'add') {
                    owned.added.add(entry.newLine);
                } else {
                    texts.add(textOf(entry.line));
                }
            }
            if (texts.size) {
                owned.deletionSpans.push(span);
            }
            for (const text of texts) {
                const spans = owned.deleted.get(text);
                if (spans) {
                    spans.push(span);
                } else {
                    owned.deleted.set(text, [span]);
                }
            }
        }
    }
    for (const entries of patchEntries(patchAtReview)) {
        for (const entry of entries) {
            if (entry.kind === 'add') {
                owned.addedAtReview.add(entry.newLine);
            }
        }
    }
    return owned;
}

function splitHunks(patch: string): string[][] {
    const blocks: string[][] = [];
    let current: string[] | null = null;

    for (const line of patch.split('\n')) {
        if (HUNK_HEADER.test(line)) {
            if (current) {
                blocks.push(current);
            }
            current = [line];
        } else if (current) {
            current.push(line);
        }
    }
    if (current) {
        blocks.push(current);
    }

    return blocks;
}

const overlaps = ([a, b]: LineRange, [c, d]: LineRange) => a <= d && c <= b;

/** Whether a span overlaps one of `spans`, sorted and disjoint. */
function overlapsAny(span: LineRange, spans: LineRange[]): boolean {
    let low = 0;
    let high = spans.length;
    while (low < high) {
        const mid = (low + high) >> 1;
        if (spans[mid][1] < span[0]) {
            low = mid + 1;
        } else {
            high = mid;
        }
    }
    return low < spans.length && overlaps(span, spans[low]);
}

/**
 * A line inside a PR hunk's context can still have changed since the last
 * review because the base branch changed it: GitHub shows it as context in
 * the PR diff. Such an addition becomes context, and a deletion is dropped
 * unless the PR diff deletes the same text in an overlapping block, or it
 * deletes a line the PR had added at the reviewed commit while the block
 * still keeps a PR addition, overlaps a PR deletion, or only deletes next to
 * a PR addition (a reworked or removed PR line; a plain revert to base is
 * none of these). New-file numbering is unchanged; old-file numbering shifts
 * by `oldShift` onward.
 */
function keepOwnChanges(
    entries: HunkEntry[],
    owned: PrOwnedLines,
    oldShift: number,
): { entries: HunkEntry[]; oldShift: number; changed: boolean } {
    const droppedDeletions = new Set<HunkEntry>();
    for (const block of changeBlocks(entries)) {
        const span = blockSpan(block);
        const prChangesHere =
            block.some((e) => e.kind === 'add' && owned.added.has(e.newLine)) ||
            overlapsAny(span, owned.deletionSpans) ||
            // A deletion-only block next to a line the PR still adds is a push
            // deleting part of a PR addition. With an addition that is not
            // the PR's, the block is a revert or a merge instead.
            (block.every((e) => e.kind === 'del') &&
                (owned.added.has(span[0] - 1) || owned.added.has(span[1])));
        for (const entry of block) {
            if (entry.kind !== 'del') {
                continue;
            }
            const text = textOf(entry.line);
            const deletedByPr = overlapsAny(
                span,
                owned.deleted.get(text) ?? [],
            );
            const reworked =
                prChangesHere && owned.addedAtReview.has(entry.oldLine);
            if (!deletedByPr && !reworked) {
                droppedDeletions.add(entry);
            }
        }
    }

    const result: HunkEntry[] = [];
    let changed = false;
    for (const entry of entries) {
        const shifted = { ...entry, oldLine: entry.oldLine + oldShift };
        if (entry.kind === 'add' && !owned.added.has(entry.newLine)) {
            result.push({
                ...shifted,
                line: ` ${entry.line.slice(1)}`,
                kind: 'context',
            });
            oldShift++;
            changed = true;
            continue;
        }
        if (droppedDeletions.has(entry)) {
            oldShift--;
            changed = true;
            continue;
        }
        result.push(shifted);
    }
    return { entries: result, oldShift, changed: changed || oldShift !== 0 };
}

function parseHunk(block: string[]): {
    rest: string;
    entries: HunkEntry[];
} | null {
    const match = block[0].match(FULL_HUNK_HEADER);
    if (!match) {
        return null;
    }
    const rest = match[5] ?? '';
    let oldPos = Number(match[1]);
    let newPos = Number(match[3]);
    let lastContent = block.length - 1;
    while (lastContent > 0 && block[lastContent] === '') {
        lastContent--;
    }

    const entries: HunkEntry[] = [];
    for (let i = 1; i < block.length; i++) {
        const line = block[i];
        if (i > lastContent) {
            entries.push({
                line,
                oldLine: oldPos,
                newLine: newPos,
                kind: 'meta',
            });
            continue;
        }
        if (line.startsWith('\\')) {
            entries.push({
                line,
                oldLine: oldPos,
                newLine: newPos,
                kind: 'meta',
            });
            continue;
        }
        if (line.startsWith('-')) {
            entries.push({
                line,
                oldLine: oldPos,
                newLine: newPos,
                kind: 'del',
            });
            oldPos++;
            continue;
        }
        if (line.startsWith('+')) {
            entries.push({
                line,
                oldLine: oldPos,
                newLine: newPos,
                kind: 'add',
            });
            newPos++;
            continue;
        }
        entries.push({
            line,
            oldLine: oldPos,
            newLine: newPos,
            kind: 'context',
        });
        oldPos++;
        newPos++;
    }

    return { rest, entries };
}

const inRanges = (line: number, ranges: LineRange[]) =>
    ranges.some(([start, end]) => line >= start && line <= end);

// A deletion sits between new-file lines `newLine - 1` and `newLine`, so one
// at the end of a PR hunk is one past its range.
const entryInRanges = (entry: HunkEntry, ranges: LineRange[]) =>
    inRanges(entry.newLine, ranges) ||
    (entry.kind === 'del' && inRanges(entry.newLine - 1, ranges));

/** Splits a hunk so only lines inside `ranges` remain, recomputing the
 *  headers of each kept run. With `owned`, a run left with no change is
 *  dropped. */
function clipHunk(
    block: string[],
    ranges: LineRange[],
    owned: PrOwnedLines | undefined,
    shift: { old: number },
): string[] {
    const parsed = parseHunk(block);
    if (!parsed) {
        return [];
    }
    const { rest } = parsed;
    let entries = parsed.entries;
    let rewritten = false;
    if (owned) {
        const own = keepOwnChanges(entries, owned, shift.old);
        entries = own.entries;
        shift.old = own.oldShift;
        rewritten = own.changed;
    }
    const content = entries.filter((entry) => entry.kind !== 'meta');

    let keptCount = 0;
    for (const entry of content) {
        if (entryInRanges(entry, ranges)) {
            keptCount++;
        }
    }
    if (keptCount === 0) {
        return [];
    }
    if (keptCount === content.length && !rewritten) {
        return [block.join('\n')];
    }

    const runs: HunkEntry[][] = [];
    let run: HunkEntry[] | null = null;
    let lastKept = false;
    for (const entry of entries) {
        const kept =
            entry.kind === 'meta' ? lastKept : entryInRanges(entry, ranges);
        if (entry.kind !== 'meta') {
            lastKept = kept;
        }
        if (kept) {
            if (!run) {
                run = [];
            }
            run.push(entry);
        } else if (run) {
            runs.push(run);
            run = null;
        }
    }
    if (run) {
        runs.push(run);
    }

    return runs
        .filter(
            (lines) =>
                !owned ||
                lines.some(
                    (entry) => entry.kind === 'add' || entry.kind === 'del',
                ),
        )
        .map((lines) => {
            const first = lines[0];
            const oldCount = lines.filter(
                (entry) => entry.kind === 'context' || entry.kind === 'del',
            ).length;
            const newCount = lines.filter(
                (entry) => entry.kind === 'context' || entry.kind === 'add',
            ).length;
            const oldStart =
                oldCount === 0 ? Math.max(0, first.oldLine - 1) : first.oldLine;
            const newStart =
                newCount === 0 ? Math.max(0, first.newLine - 1) : first.newLine;
            const header = `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@${rest}`;
            return [header, ...lines.map((entry) => entry.line)].join('\n');
        });
}

/**
 * Keeps the lines of `patch` whose new-file position falls inside `ranges`,
 * re-hunking the runs that remain. With `owned`, a line the PR diff shows as
 * context is not a change either. Returns null when nothing the PR changed is
 * left, which means every change this compare reported came from the merge.
 */
export function keepHunksWithin(
    patch: string,
    ranges: LineRange[],
    owned?: PrOwnedLines,
): string | null {
    if (!patch || !ranges.length) {
        return null;
    }

    const shift = { old: 0 };
    const kept = splitHunks(patch).flatMap((block) => {
        const range = hunkNewRanges(block[0])[0];
        if (
            range === undefined ||
            !ranges.some(([start, end]) => range[0] <= end && start <= range[1])
        ) {
            const parsed = owned && parseHunk(block);
            if (parsed) {
                shift.old = keepOwnChanges(
                    parsed.entries,
                    owned,
                    shift.old,
                ).oldShift;
            }
            return [];
        }
        return clipHunk(block, ranges, owned, shift);
    });

    if (!kept.length) {
        return null;
    }

    return kept.join('\n');
}
