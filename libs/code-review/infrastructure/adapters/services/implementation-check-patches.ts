import { structuredPatch } from 'diff';

/** Lines kept on each side of a suggestion when its file's patch is cut down to it. */
export const NEAR_SUGGESTION_LINES = 40;

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+\d+(?:,\d+)? @@/;

/** How long one file's diff may hold the thread before it is given up. */
export const PATCH_TIMEOUT_MS = 2_000;

/**
 * What changed in a file between two of its versions, as the hunks of a
 * unified diff (no file headers, as a provider's patch reads), null when
 * nothing did, or undefined when the diff took longer than `timeoutMs`
 * (it runs on the event loop, and a whole-file rewrite can take seconds).
 */
export function patchBetween(
    before: string,
    after: string,
    timeoutMs = PATCH_TIMEOUT_MS,
): string | null | undefined {
    const result = structuredPatch('', '', before, after, '', '', {
        context: 3,
        timeout: timeoutMs,
    });
    if (!result) return undefined;
    const { hunks } = result;
    if (!hunks.length) return null;
    // A side with no lines names the line before it, as `git diff` does.
    const at = (start: number, count: number) =>
        `${count === 0 ? Math.max(start - 1, 0) : start},${count}`;
    return hunks
        .map(
            (h) =>
                `@@ -${at(h.oldStart, h.oldLines)} +${at(h.newStart, h.newLines)} @@\n${h.lines.join('\n')}`,
        )
        .join('\n');
}

/**
 * The hunks of `patch` whose lines before the change reach within `margin`
 * lines of one of `ranges` (lines at review time, the side before the push),
 * or null when none does or every hunk does (nothing to cut).
 */
export function narrowPatchToLines(
    patch: string,
    ranges: { start: number; end?: number }[],
    margin = NEAR_SUGGESTION_LINES,
): string | null {
    if (!ranges.length) return null;
    const hunks: { start: number; end: number; text: string[] }[] = [];
    for (const line of patch.split('\n')) {
        const header = HUNK_HEADER.exec(line);
        if (header) {
            const start = Number(header[1]);
            const count = header[2] === undefined ? 1 : Number(header[2]);
            hunks.push({
                start,
                end: start + Math.max(count, 1) - 1,
                text: [line],
            });
        } else if (hunks.length) {
            hunks[hunks.length - 1].text.push(line);
        }
    }
    const near = hunks.filter((hunk) =>
        ranges.some(
            ({ start, end }) =>
                hunk.start <= (end ?? start) + margin &&
                hunk.end >= start - margin,
        ),
    );
    if (!near.length || near.length === hunks.length) return null;
    return near.map((hunk) => hunk.text.join('\n')).join('\n');
}
