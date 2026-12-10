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
 * What git prints on protocol v0 (a server that does not pass the
 * `Git-Protocol` header on, such as a plain `git-http-backend`) when a SHA-1
 * client meets a SHA-256 repository: no format named. A SHA-256 client reads
 * such a server fine, and the opposite pairing prints neither line, so this
 * line means the server is SHA-256.
 */
const SERVER_LACKS_CLIENT_FORMAT =
    /^fatal: Server does not support this repository's object format$/m;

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
    if (match)
        return match[1] === match[2]
            ? undefined
            : (match[2] as GitObjectFormat);
    return SERVER_LACKS_CLIENT_FORMAT.test(output ?? '') ? 'sha256' : undefined;
}

/**
 * The format a full commit id is written in: 64 hex digits is SHA-256. A
 * SHA-1 id (40) says nothing the default does not already do.
 *
 * Fetching a full id needs the right format from the first `git init`: in a
 * repository of the other format git reads the id as a ref name and fails
 * with `couldn't find remote ref`, which names no format to retry in.
 */
export function commitIdObjectFormat(
    id: string | undefined | null,
): GitObjectFormat | undefined {
    return id && /^[0-9a-f]{64}$/i.test(id) ? 'sha256' : undefined;
}

/** `git init` arguments (after `init`) for a repository in `format`. */
export function objectFormatInitArgs(format: GitObjectFormat): string[] {
    return [`--object-format=${format}`];
}
