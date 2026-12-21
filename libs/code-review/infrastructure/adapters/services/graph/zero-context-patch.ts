const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/** `@Get()`, `@login_required`, `@Transactional`: a decorator or annotation. */
const DECORATOR = /^@[A-Za-z_$]/;
/** A comment line that can sit between a decorator and its declaration. */
const COMMENT = /^(?:\/\/|\/\*|\*|#(?!\[))/;

interface Run {
    oldStart: number;
    newStart: number;
    lines: string[];
    added: number;
    removed: number;
    /** Context lines kept after the changes to reach a declaration. */
    context: number;
    /** A changed line is a decorator or annotation. */
    decorator: boolean;
    /** Open brackets on the new side, so a multi-line decorator is skipped. */
    depth: number;
}

interface ContextLine {
    text: string;
    newLine: number;
    oldLine: number;
}

function bracketDelta(text: string): number {
    let delta = 0;
    for (const char of text) {
        if (char === '(' || char === '[' || char === '{') delta += 1;
        else if (char === ')' || char === ']' || char === '}') delta -= 1;
    }
    return delta;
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
 * A run that changes a decorator or annotation keeps the context lines after
 * it down to the declaration it decorates: in TS and Python kodus-graph's
 * range starts at the signature, below the decorators, so the changed lines
 * alone overlap no function. The provider's 3 context lines are all there
 * is to read, so a declaration further down is not reached.
 *
 * Any other pure deletion becomes a one-line hunk on the line before it (the
 * line after it at the top of the file), so the function it was deleted from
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
    // A decorator run still taking context lines down to its declaration.
    let extending = false;
    // The line in the new file just before the current run, and the line
    // right after it, to anchor a pure deletion.
    let previousContext: ContextLine | undefined;
    let pendingDeletion: Run | undefined;

    const emit = (r: Run, anchor?: ContextLine, anchorFirst = true) => {
        if (r.added + r.context > 0) {
            out.push(
                `@@ -${r.oldStart},${r.removed + r.context} +${r.newStart},${r.added + r.context} @@`,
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
        extending = false;
        if (!run) return;
        if (run.added + run.context === 0 && !previousContext) {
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
                    context: 0,
                    decorator: false,
                    depth: 0,
                };
            }
            extending = false;
            run.lines.push(line);
            const text = line.slice(1).trim();
            if (DECORATOR.test(text)) {
                run.decorator = true;
            }
            if (line.startsWith('+')) {
                run.added += 1;
                run.depth += bracketDelta(text);
                newLine += 1;
            } else {
                run.removed += 1;
                oldLine += 1;
            }
            continue;
        }
        // A context line (an empty one when the provider trimmed its space).
        const text = line.slice(1);
        if (run?.decorator) {
            // Keep it, down to and including the line the decorators sit on.
            const trimmed = text.trim();
            const continues =
                run.depth > 0 ||
                trimmed === '' ||
                DECORATOR.test(trimmed) ||
                COMMENT.test(trimmed);
            run.lines.push(` ${text}`);
            run.context += 1;
            run.depth += bracketDelta(trimmed);
            oldLine += 1;
            newLine += 1;
            extending = continues;
            if (!continues) {
                const context = {
                    text,
                    newLine: newLine - 1,
                    oldLine: oldLine - 1,
                };
                flush();
                previousContext = context;
            }
            continue;
        }
        flush();
        const context = { text, newLine, oldLine };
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
