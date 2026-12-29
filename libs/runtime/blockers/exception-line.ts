// The line that says why an app crashed is its first exception line, not the end of its stack: a webpack or Node crash
// prints `Error: Cannot find module ...` once, then forty frames (dev 2026-12-16: the card and the repair saw only the frames,
// and every repair failed `same_failure`). Every cut of a log for a blocker keeps that line, beside a bounded tail.
// The cell does the same before the text leaves the host (apps/runtime-cell/internal/logcut).

/** A JavaScript, Java, Python or .NET exception (`Error:`, `TypeError:`, `Uncaught ReferenceError`, `java.lang.IllegalStateException:`, `ModuleNotFoundError:`), Go's `panic:` and `fatal error:`, Rust's `panicked at`. */
const EXCEPTION = /(?:^|[\s|:>\]])(?:Uncaught\s+)?(?:[a-z_$][\w$]*\.)*(?:[A-Z][\w$]*)?(?:Error|Exception)(?:\s*\[[^\]]*\])?:\s|(?:^|[\s|>\]])Uncaught\s|(?:^|[\s|>\]])panic:\s|(?:^|[\s|>\]])fatal error:\s|\bpanicked at\b/;
/** Opens a Python traceback: its exception is the first line after it that is not indented. */
const TRACEBACK = /Traceback \(most recent call last\):/;
/** The service prefix compose writes before each line (`api-1  | `), and a leading timestamp. */
const PREFIX = /^(?:[\w.-]+\s+\|\s?)?(?:\d{4}-\d{2}-\d{2}[T ][\d:.]+Z?\s+)?/;

/** Index of the first exception line in `lines`, -1 when there is none. A Python traceback counts by its exception line. */
export function firstExceptionLine(lines: readonly string[]): number {
    // A traceback whose scan reached the end found no line that is not indented after it, nor will any later one: scanned once.
    let tracebacksDone = false;
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (TRACEBACK.test(line)) {
            if (tracebacksDone) continue;
            tracebacksDone = true;
            for (let j = i + 1; j < lines.length; j++) {
                const body = lines[j].replace(PREFIX, '');
                if (body.trim() && !/^\s/.test(body)) return j;
            }
            continue;
        }
        if (EXCEPTION.test(line)) return i;
    }
    return -1;
}

/**
 * The last `n` lines, with the first exception line first when it scrolled out of them: what a blocker shows or a repair
 * reads. The lines are the caller's (already redacted); none is changed.
 */
export function tailKeepingException(lines: readonly string[], n: number): string[] {
    if (n <= 0) return [];
    if (lines.length <= n) return [...lines];
    const at = firstExceptionLine(lines);
    if (at < 0 || at >= lines.length - n) return lines.slice(-n);
    return n === 1 ? [lines[at]] : [lines[at], ...lines.slice(-(n - 1))];
}
