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
 *  headers of each kept run. */
function clipHunk(block: string[], ranges: LineRange[]): string[] {
    const parsed = parseHunk(block);
    if (!parsed) {
        return [];
    }
    const { rest, entries } = parsed;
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
    if (keptCount === content.length) {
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

    return runs.map((lines) => {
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
 * re-hunking the runs that remain. Returns null when no hunk belongs to the
 * ranges, which means every change this compare reported came from the merge.
 */
export function keepHunksWithin(
    patch: string,
    ranges: LineRange[],
): string | null {
    if (!patch || !ranges.length) {
        return null;
    }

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

    const kept = blocks.flatMap((block) => {
        const range = hunkNewRanges(block[0])[0];
        if (
            range === undefined ||
            !ranges.some(([start, end]) => range[0] <= end && start <= range[1])
        ) {
            return [];
        }
        return clipHunk(block, ranges);
    });

    if (!kept.length) {
        return null;
    }

    return kept.join('\n');
}
