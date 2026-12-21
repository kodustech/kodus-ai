const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

interface Run {
    oldStart: number;
    newStart: number;
    lines: string[];
    added: number;
    removed: number;
}

/**
 * Rewrites a unified diff patch so each hunk spans only its changed lines,
 * like `git diff -U0`.
 *
 * kodus-graph marks as changed every function whose lines overlap a hunk's
 * `+start,count` span. A provider patch carries 3 context lines around each
 * edit, so an untouched function that starts or ends next to an edit would
 * reach the review as modified and take a slot of the context budget.
 *
 * A pure deletion becomes a one-line hunk on the line before it (the line
 * after it at the top of the file), so the function it was deleted from
 * still overlaps: kodus-graph skips a hunk whose new count is 0.
 *
 * A patch with no hunk header is returned unchanged.
 */
export function zeroContextPatch(patch: string): string {
    const out: string[] = [];
    let sawHunk = false;
    let oldLine = 0;
    let newLine = 0;
    let inHunk = false;
    let run: Run | undefined;
    // The line in the new file just before the current run, and the line
    // right after it, to anchor a pure deletion.
    let previousContext:
        { text: string; newLine: number; oldLine: number } | undefined;
    let pendingDeletion: Run | undefined;

    const emit = (
        r: Run,
        anchor?: { text: string; newLine: number; oldLine: number },
        anchorFirst = true,
    ) => {
        if (r.added > 0) {
            out.push(
                `@@ -${r.oldStart},${r.removed} +${r.newStart},${r.added} @@`,
                ...r.lines,
            );
            return;
        }
        if (!anchor) {
            return;
        }
        if (anchorFirst) {
            out.push(
                `@@ -${anchor.oldLine},${r.removed + 1} +${anchor.newLine},1 @@`,
                ` ${anchor.text}`,
                ...r.lines,
            );
        } else {
            out.push(
                `@@ -${r.oldStart},${r.removed + 1} +${anchor.newLine},1 @@`,
                ...r.lines,
                ` ${anchor.text}`,
            );
        }
    };

    const flush = () => {
        if (!run) return;
        if (run.added === 0 && !previousContext) {
            // Deletion at the top of the hunk: anchor it on the next line.
            pendingDeletion = run;
        } else {
            emit(run, previousContext);
        }
        run = undefined;
    };

    const endHunk = () => {
        flush();
        pendingDeletion = undefined;
        previousContext = undefined;
        inHunk = false;
    };

    for (const line of patch.split('\n')) {
        const header = line.match(HUNK_HEADER);
        if (header) {
            endHunk();
            sawHunk = true;
            inHunk = true;
            oldLine = Number(header[1]);
            newLine = Number(header[3]);
            continue;
        }
        if (!inHunk) {
            continue;
        }
        if (line.startsWith('\\')) {
            continue;
        }
        if (line.startsWith('+') || line.startsWith('-')) {
            if (!run) {
                run = {
                    oldStart: oldLine,
                    newStart: newLine,
                    lines: [],
                    added: 0,
                    removed: 0,
                };
            }
            run.lines.push(line);
            if (line.startsWith('+')) {
                run.added += 1;
                newLine += 1;
            } else {
                run.removed += 1;
                oldLine += 1;
            }
            continue;
        }
        // A context line (an empty one when the provider trimmed its space).
        flush();
        const context = { text: line.slice(1), newLine, oldLine };
        if (pendingDeletion) {
            emit(pendingDeletion, context, false);
            pendingDeletion = undefined;
        }
        previousContext = context;
        oldLine += 1;
        newLine += 1;
    }
    endHunk();

    return sawHunk ? `${out.join('\n')}\n` : patch;
}
