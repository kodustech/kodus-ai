/**
 * A failure's cause line without what a log line adds on every boot, so two boots that fail the same way compare
 * equal (the repair loop's `same_failure` stop, author-repair.ts) while two different failures still differ.
 *
 * Dropped: the per-boot keys of JSON loggers (pino, winston, bunyan, zap: time, timestamp, ts, pid, hostname, reqId),
 * logfmt's `time=`, a date (`2026-12-11`, `2026/12/11`, with or without ISO's `T`), a clock time (`13:04:12`, with
 * `.`/`,` fractions and a zone), Rails' `#<pid>]`, UUIDs and hex ids of 8+ characters.
 * Kept: every other number. An exit code (137 vs 1), a version (Python 3.8 vs 3.9), a port, a stack line:column
 * is the difference between two failures, and the new one is what Kody's repair produced (review of #2981).
 */
export const comparableCause = (cause: string | undefined): string | undefined =>
    cause
        ?.replace(/"(?:time|timestamp|ts|pid|hostname|reqId|req_id|requestId)"\s*:\s*(?:"[^"]*"|[\d.]+)\s*,?/g, '')
        .replace(/\b\d{4}([-/])\d\d\1\d\d(?=T|\b)/g, '#')
        .replace(/(?<![\d:])\d\d:\d\d:\d\d(?:[.,]\d+)?(?:Z|[+-]\d\d:?\d\d)?/g, '#')
        .replace(/ #\d+\]/g, ' #]')
        .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '#')
        .replace(/\b[0-9a-f]{8,}\b/gi, '#');
