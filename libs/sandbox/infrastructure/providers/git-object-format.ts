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
    /^fatal: mismatched algorithms: client (sha1|sha256); server (sha1|sha256)\r?$/m;

/**
 * What git prints on protocol v0 (a server that does not pass the
 * `Git-Protocol` header on, such as a plain `git-http-backend`) when the
 * client's format is not the server's, in EITHER direction: no format named.
 * The server's is the one the client does not use.
 */
const SERVER_LACKS_CLIENT_FORMAT =
    /^fatal: Server does not support this repository's object format\r?$/m;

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
    return undefined;
}

/**
 * The format to start over in after a failed fetch, or `undefined` when the
 * failure is not a refusal of the format. `startedIn` is the format the failed
 * attempt asked for; without one it was git's default, which `readClientFormat`
 * reports (`git rev-parse --show-object-format`, asked only for the v0 line,
 * the one refusal that names no format). A client that cannot be read is taken
 * to be SHA-1, today's default.
 */
export async function refusedObjectFormat(
    output: string | undefined | null,
    startedIn: GitObjectFormat | undefined,
    readClientFormat: () => Promise<string | undefined>,
): Promise<GitObjectFormat | undefined> {
    const named = serverObjectFormat(output);
    if (named) return named;
    if (!SERVER_LACKS_CLIENT_FORMAT.test(output ?? '')) return undefined;
    const read = startedIn
        ? undefined
        : (await readClientFormat().catch(() => undefined))?.trim();
    const client: GitObjectFormat =
        startedIn ?? (read === 'sha256' ? 'sha256' : 'sha1');
    return client === 'sha1' ? 'sha256' : 'sha1';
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
