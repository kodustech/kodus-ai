/**
 * The line of a failed build or boot that names its cause, one rule for the worker (the stored blocker and step detail,
 * the repair's evidence) and the environment page (the key line of a failed step). Two copies of this rule drifted
 * apart (review of #2981): the page picked the cause and the stored text, cut by the worker, had already dropped it.
 *
 * Lines are tried in tiers, the first match of the highest tier wins:
 * 1. an error code (ERR_PNPM_…), npm's error line, an `Error: …` / `…Error:` / `…Exception:` line (that case only),
 *    a system error code;
 * 2. a bare lowercase `error …` / `fatal …` line (yarn v1, cargo's `error[E0432]`), but not a header ending in `:`
 *    ("error during build:") nor git's "fatal: not a git repository" a build script hits when `.git` is excluded;
 * 3. a bare `ERROR:` / `FATAL:` line, but not pip's dependency resolver notice;
 * 4. a retry warning naming a network error, and npm's own code/errno/log-file lines: the cause only when nothing else is.
 * Docker's and BuildKit's wrapper lines ("failed to solve", "did not complete successfully") never are.
 */

const BUILD_PREFIX = /^#\d+\s+[\d.]+\s+/;

/** A line without BuildKit's "#12 2.104 " step and time prefix, trimmed. */
export const stripBuildPrefix = (line: string): string => line.trim().replace(BUILD_PREFIX, '').trim();

const WRAPPER = /failed to solve|did not complete successfully|^(?:error|ERROR): process "|^#\d+ (?:DONE|CACHED)\b/;
const NPM_TRAILER = /^npm (?:ERR!|error)\s+(?:code|errno|syscall|path|A complete log of this run|Log files were not saved)\b|^npm (?:ERR!|error)\s*$/i;
const RETRY = /^\[?WARN\]?\b|^npm warn\b|\bwill retry\b|\battempt \d+ failed\b/i;
const NETWORK = /\b(?:ENOTFOUND|EAI_AGAIN|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EHOSTUNREACH)\b/;

const strong = (l: string) =>
    /\bERR_[A-Z0-9_]{3,}\b/.test(l) || /^npm (?:ERR!|error)\s/i.test(l) || /\b\w*(?:Error|Exception):/.test(l) || NETWORK.test(l) || /\b(?:ENOENT|EACCES)\b/.test(l);
const bareLower = (l: string) => /^(?:error|fatal)\b/.test(l) && !/:\s*$/.test(l) && !/^fatal: not a git repository\b/.test(l);
const bareUpper = (l: string) => /^(?:ERROR|FATAL)[: ]/.test(l) && !/^ERROR: pip's dependency resolver\b/.test(l);

const TIERS: ReadonlyArray<(l: string) => boolean> = [
    (l) => !RETRY.test(l) && !NPM_TRAILER.test(l) && strong(l),
    (l) => !RETRY.test(l) && bareLower(l),
    bareUpper,
    (l) => NETWORK.test(l) || NPM_TRAILER.test(l),
];

/** The index of the line that names the cause, -1 when none does. */
export function failureCauseIndex(lines: readonly string[]): number {
    const text = lines.map(stripBuildPrefix);
    for (const tier of TIERS) {
        const i = text.findIndex((l) => l.length > 0 && !WRAPPER.test(l) && tier(l));
        if (i >= 0) return i;
    }
    return -1;
}

/** The line that names the cause, without BuildKit's prefix; undefined when none does. */
export function failureCauseLine(text: string): string | undefined {
    const lines = text.split('\n');
    const i = failureCauseIndex(lines);
    return i < 0 ? undefined : stripBuildPrefix(lines[i]);
}
