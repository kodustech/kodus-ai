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
 * Keeps the hunks of `patch` whose new-file range overlaps one of `ranges`.
 * Returns null when no hunk belongs to the ranges, which means every change
 * this compare reported came from the merge.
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

    const kept = blocks.filter((block) => {
        const range = hunkNewRanges(block[0])[0];
        return (
            range !== undefined &&
            ranges.some(([start, end]) => range[0] <= end && start <= range[1])
        );
    });

    if (!kept.length) {
        return null;
    }

    return kept.map((block) => block.join('\n')).join('\n');
}
