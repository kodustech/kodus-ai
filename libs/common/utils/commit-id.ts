/**
 * A full git object id as hosts and git write it: 40 hex digits in a SHA-1
 * repository, 64 in a SHA-256 one, never a length in between. Kody Runtime's
 * contracts import nothing outside `libs/runtime`, so they hold the same rule
 * in `libs/runtime/contracts/commit-sha.ts`; `commit-id.spec.ts` keeps the two
 * equal.
 */

/** The rule's source, for a pattern that embeds an id. */
export const COMMIT_ID_SOURCE = '(?:[0-9a-f]{40}|[0-9a-f]{64})';

/** A full id in lower case, the way every host sends it. */
export const COMMIT_ID_PATTERN = new RegExp(`^${COMMIT_ID_SOURCE}$`);

/** A full id in either case. */
export function isCommitId(value: unknown): boolean {
    return (
        typeof value === 'string' && COMMIT_ID_PATTERN.test(value.toLowerCase())
    );
}

/** The all-zero id a push names for "no commit" (a branch created or deleted). */
export function isZeroCommitId(value: unknown): boolean {
    return isCommitId(value) && /^0+$/.test(String(value));
}
