import { z } from 'zod';

/**
 * A full commit id: 40 lowercase hex characters in a SHA-1 repository, 64 in a SHA-256 one, never a length in between.
 * The one rule of every contract, message and key of the Runtime that names a commit. The same rule for the rest of the
 * product is `libs/common/utils/commit-id.ts` (contracts import nothing outside libs/runtime); its spec keeps them equal.
 */
export const COMMIT_SHA_SOURCE = '(?:[0-9a-f]{40}|[0-9a-f]{64})';

export const COMMIT_SHA_PATTERN = new RegExp(`^${COMMIT_SHA_SOURCE}$`);

export const CommitShaSchema = z.string().regex(COMMIT_SHA_PATTERN);

export const isCommitSha = (value: unknown): boolean => typeof value === 'string' && COMMIT_SHA_PATTERN.test(value);

/** Whether a commit is of a SHA-256 repository: a cell older than the feature `sha256Commits` refuses it. */
export const isSha256Commit = (sha: string): boolean => sha.length === 64;
