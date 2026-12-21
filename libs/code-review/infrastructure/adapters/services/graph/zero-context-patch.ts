const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/**
 * `@Get()`, `@login_required`, `@Transactional`, Rust `#[must_use]`: a
 * decorator, annotation or attribute.
 */
const DECORATOR = /^(?:@[A-Za-z_$]|#!?\[)/;
/** A comment line that can sit between a decorator and its declaration. */
const COMMENT = /^(?:\/\/|\/\*|\*|#(?!!?\[))/;

interface Run {
    oldStart: number;
    newStart: number;
    lines: string[];
    added: number;
    removed: number;
    /** Context lines kept after the changes to reach a declaration. */
    context: number;
    /**
     * The run's last changed lines are decorators, or lines inside one: its
     * declaration is below it.
     */
    decorator: boolean;
    /** Brackets a decorator left open on the new side, then the old side. */
    depth: number;
    oldDepth: number;
}

interface ContextLine {
    text: string;
    newLine: number;
    oldLine: number;
}

/** A line that neither ends a decorator block nor starts a declaration. */
function isFiller(text: string): boolean {
    return text === '' || COMMENT.test(text);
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
 * A run that ends on a decorator, annotation or attribute, or on a line
 * inside a multi-line one (opened in the run or in the context above it),
 * keeps the context lines after it down to the declaration it decorates: in
 * TS, Python and Rust kodus-graph's range starts at the signature, below the
 * decorators, so the changed lines alone overlap no function. A run that
 * goes on past a declaration (a whole decorated method added or removed)
 * already overlaps its own function and keeps none, so the next method's
 * decorators are not pulled in. The provider's 3 context lines are all there
 * is to read, so a declaration further down, or a decorator opened further
 * up, is not reached.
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
    // Brackets left open by a decorator in the context lines above a run.
    let openDecorator = 0;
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
        openDecorator = 0;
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
                    decorator: openDecorator > 0,
                    depth: openDecorator,
                    oldDepth: openDecorator,
                };
            }
            run.lines.push(line);
            const text = line.slice(1).trim();
            const added = line.startsWith('+');
            const depth = added ? run.depth : run.oldDepth;
            let next = depth;
            if (DECORATOR.test(text) || depth > 0) {
                // A decorator, or a line inside one's brackets.
                run.decorator = true;
                next = Math.max(0, depth + bracketDelta(text));
            } else if (!isFiller(text)) {
                // Code: the run reached past its decorators.
                run.decorator = false;
            }
            if (added) {
                run.added += 1;
                run.depth = next;
                newLine += 1;
            } else {
                run.removed += 1;
                run.oldDepth = next;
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
                run.depth > 0 || isFiller(trimmed) || DECORATOR.test(trimmed);
            run.lines.push(` ${text}`);
            run.context += 1;
            if (run.depth > 0 || DECORATOR.test(trimmed))
                run.depth = Math.max(0, run.depth + bracketDelta(trimmed));
            oldLine += 1;
            newLine += 1;
            if (!continues) {
                openDecorator = 0;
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
        // A run that ended in code left no decorator open.
        if (run) openDecorator = 0;
        flush();
        const trimmed = text.trim();
        if (openDecorator > 0 || DECORATOR.test(trimmed))
            openDecorator = Math.max(0, openDecorator + bracketDelta(trimmed));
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
