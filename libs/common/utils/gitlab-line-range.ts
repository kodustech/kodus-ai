import { createHash } from 'node:crypto';

/** One end of a comment's range, as it sits in the file's diff. */
export interface GitlabRangeEnd {
    /** Line number in the new file. */
    line: number;
    /** Line number the old file has at this point of the diff. */
    oldLine: number;
    /** An added (`+`) line; false for an unchanged line. */
    added: boolean;
}

export interface GitlabRange {
    start: GitlabRangeEnd;
    end: GitlabRangeEnd;
}

const HUNK_HEADER = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

/**
 * Where the two ends of a comment's range sit in the file's diff, so GitLab
 * can highlight the range instead of pinning the note to one line of it.
 *
 * A discussion `position` on GitLab holds one line; a range needs
 * `line_range` with a line code per end (`<sha1 of path>_<old>_<new>`), and
 * the old-side number comes from the diff. Returns `undefined` (post a
 * single-line note) when there is no range, or an end is outside the diff's
 * hunks, or the last line is not an added one: only an added line is
 * anchored by its new-side number alone, which keeps the thread resolvable
 * after a rebase.
 */
export function resolveGitlabRange(
    patch: string,
    target: { startLine?: number; line?: number },
): GitlabRange | undefined {
    const { startLine, line } = target;
    if (
        !patch ||
        typeof startLine !== 'number' ||
        typeof line !== 'number' ||
        startLine >= line
    ) {
        return undefined;
    }

    const ends = new Map<number, GitlabRangeEnd>();
    let oldPos = 0;
    let newPos = 0;
    let inHunk = false;

    for (const text of patch.split('\n')) {
        const header = text.match(HUNK_HEADER);
        if (header) {
            oldPos = parseInt(header[1], 10);
            newPos = parseInt(header[2], 10);
            inHunk = true;
            continue;
        }
        if (!inHunk || text.startsWith('\\')) {
            continue;
        }
        if (text.startsWith('+')) {
            ends.set(newPos, { line: newPos, oldLine: oldPos, added: true });
            newPos++;
        } else if (text.startsWith('-')) {
            oldPos++;
        } else {
            ends.set(newPos, { line: newPos, oldLine: oldPos, added: false });
            oldPos++;
            newPos++;
        }
    }

    const start = ends.get(startLine);
    const end = ends.get(line);
    return start && end?.added ? { start, end } : undefined;
}

/** The `line_range` of a GitLab discussion position for a resolved range. */
export function buildGitlabLineRange(path: string, range: GitlabRange) {
    const fileHash = createHash('sha1').update(path).digest('hex');
    const point = (end: GitlabRangeEnd) => ({
        lineCode: `${fileHash}_${end.oldLine}_${end.line}`,
        newLine: end.line,
        ...(end.added ? { type: 'new' as const } : { oldLine: end.oldLine }),
    });
    return { start: point(range.start), end: point(range.end) };
}
