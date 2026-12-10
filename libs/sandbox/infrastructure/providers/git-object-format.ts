/**
 * Git object format of a sandbox checkout (#2960).
 *
 * `git init` creates a repository in the format git defaults to (SHA-1 today,
 * SHA-256 once Git 3.0 changes the default, or whatever `init.defaultObjectFormat`
 * says), and git refuses to fetch from a remote in the other one:
 * `fatal: mismatched algorithms: client sha1; server sha256`. The remote
 * decides the format, so the checkout starts as before and, only when git
 * reports that mismatch, starts over in the format the server named.
 */

export type GitObjectFormat = 'sha1' | 'sha256';

/**
 * Only the line git itself prints for a client/server hash mismatch (English),
 * at the start of a line: whatever a remote relays arrives prefixed
 * (`remote: ...`) and never matches.
 */
const MISMATCH =
    /^fatal: mismatched algorithms: client (sha1|sha256); server (sha1|sha256)$/m;

/**
 * Pins git's messages to English: the line above is translated on a host with
 * a locale (`Algorithmen stimmen nicht überein`), and the match would miss.
 * `LC_ALL` outranks `LANG` and `LANGUAGE`.
 */
export const GIT_MESSAGES_ENV = { LC_ALL: 'C' } as const;

/**
 * The format the remote uses, when `output` is git's refusal to fetch it into
 * a repository of the other format. Anything else is `undefined`: an auth
 * failure, a timeout or a missing ref is not retried.
 */
export function serverObjectFormat(
    output: string | undefined | null,
): GitObjectFormat | undefined {
    const match = MISMATCH.exec(output ?? '');
    if (!match || match[1] === match[2]) return undefined;
    return match[2] as GitObjectFormat;
}

/** `git init` arguments (after `init`) for a repository in `format`. */
export function objectFormatInitArgs(format: GitObjectFormat): string[] {
    return [`--object-format=${format}`];
}
