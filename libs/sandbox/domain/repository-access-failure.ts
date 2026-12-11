/**
 * How a failed clone reads, from git's own words: shared by the sandbox
 * create path (no retry, no breaker count for a failure the repository owns)
 * and the review, which tells the team when the fix is theirs (#2947).
 */

/** The text of a provider or command error: its message, stderr and stdout. */
export function describeSandboxError(err: unknown): string {
    if (!err) return '';
    if (typeof err === 'string') return err;
    if (typeof err !== 'object') return String(err);
    const e = err as { message?: unknown; stderr?: unknown; stdout?: unknown };
    return [e.message, e.stderr, e.stdout]
        .filter((part) => typeof part === 'string')
        .join('\n');
}

const REPOSITORY_ACCESS_FAILURE =
    /authentication failed|could not read username|repository not found|repository '[^']*' not found|could not be found or you don't have permission|either does not exist or you do not have access|requires a username|invalid username or password|http basic: access denied|the requested url returned error: (401|403|404)|terminal prompts disabled|does not appear to be a git repository|permission denied \(publickey\)/i;

/**
 * The Git host refused the credentials, or will not show the repository to
 * them. Every host answers a rejected token the same way through git ("could
 * not read Username"), and a token that cannot see the repository with git's
 * own "repository '…' not found" after the host's line, which is what makes
 * this hold for hosts whose own wording differs (Azure's TF401019).
 */
export function isRepositoryAccessFailure(err: unknown): boolean {
    return REPOSITORY_ACCESS_FAILURE.test(describeSandboxError(err));
}
