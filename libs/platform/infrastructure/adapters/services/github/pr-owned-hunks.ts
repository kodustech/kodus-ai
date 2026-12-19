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
 * new-file lines it adds, and each line it deletes keyed by its text and
 * every new-file position of its change block. The PR diff lists a block's
 * deletions before its additions, while the compare from a reviewed commit
 * can show the same deletion after an addition an earlier push made.
 */
export interface PrOwnedLines {
    added: Set<number>;
    deleted: Set<string>;
}

const deletionKey = (newLine: number, line: string) =>
    `${newLine}\u0000${line.slice(1)}`;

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

export function prOwnedLines(patch?: string): PrOwnedLines {
    const owned: PrOwnedLines = { added: new Set(), deleted: new Set() };
    for (const hunk of splitHunks(patch ?? '')) {
        for (const block of changeBlocks(parseHunk(hunk)?.entries ?? [])) {
            const start = block[0].newLine;
            const additions = block.filter((e) => e.kind === 'add').length;
            for (const entry of block) {
                if (entry.kind === 'add') {
                    owned.added.add(entry.newLine);
                    continue;
                }
                for (let pos = start; pos <= start + additions; pos++) {
                    owned.deleted.add(deletionKey(pos, entry.line));
                }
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

/**
 * A line inside a PR hunk's context can still have changed since the last
 * review because the base branch changed it: GitHub shows it as context in
 * the PR diff. Such an addition becomes context, and a deletion the PR diff
 * does not make is dropped, so only the PR's own changes read as changes.
 * New-file numbering is unchanged; old-file numbering shifts by `oldShift`
 * onward.
 */
function keepOwnChanges(
    entries: HunkEntry[],
    owned: PrOwnedLines,
    oldShift: number,
): { entries: HunkEntry[]; oldShift: number; changed: boolean } {
    const droppedDeletions = new Set<HunkEntry>();
    for (const block of changeBlocks(entries)) {
        const foreignDeletions = block.filter(
            (e) =>
                e.kind === 'del' &&
                !owned.deleted.has(deletionKey(e.newLine, e.line)),
        );
        const additions = block.filter((e) => e.kind === 'add');
        const ownAdditions = additions.filter((e) =>
            owned.added.has(e.newLine),
        ).length;
        // A deletion beside the PR's own addition is what that addition
        // replaced (an earlier push's line reworked), unless the block also
        // carries enough foreign additions to be the merge's replacements.
        if (
            ownAdditions === 0 ||
            additions.length - ownAdditions >= foreignDeletions.length
        ) {
            foreignDeletions.forEach((e) => droppedDeletions.add(e));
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
        if (inRanges(entry.newLine, ranges)) {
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
            entry.kind === 'meta' ? lastKept : inRanges(entry.newLine, ranges);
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
