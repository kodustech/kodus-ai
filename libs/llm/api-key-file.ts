/**
 * `API_LLM_API_KEY_FILE`: the env model's key read from a file instead of a
 * value (issue #2933), for a credential something else rotates on disk, such as
 * a projected Kubernetes ServiceAccount token.
 *
 * Read on every request, not when the model is built: a built model lives for a
 * whole review, and a short-lived token can expire before the review ends. It
 * also keeps the token out of the env cascade, so it never lands in a slot, a
 * cache key or a log.
 *
 * No error here carries the file's content or its path (a token pasted into the
 * variable by mistake would be one): only the variable name and the cause.
 */
import { readFileSync, statSync } from 'fs';

export const API_KEY_FILE_VAR = 'API_LLM_API_KEY_FILE';

/** The `apiKey` the SDKs require to build a client. `keyFileFetch` replaces the
 *  header they derive from it, so it is never sent. */
export const KEY_FILE_PLACEHOLDER = `read-from-${API_KEY_FILE_VAR}`;

/** What an `Authorization` header can carry. Checked here because `Headers`
 *  quotes the whole value in the error it throws on anything else. */
const TOKEN_PATTERN = /^[\x21-\x7e]+$/;

/** The key file cannot give a key. Its message can be shown as it is; its code
 *  classifies a call that fails on it as CONFIG_INVALID (error-classifier.ts):
 *  neither retried nor failed over. */
export class ApiKeyFileError extends Error {
    readonly code = 'EBYOK_CONFIG_INVALID';
    constructor(problem: string) {
        super(`${API_KEY_FILE_VAR} points to ${problem}, so it gives no key.`);
        this.name = 'ApiKeyFileError';
    }
}

/** How long the last good token outlives a file that stopped giving one. Covers
 *  a writer that truncates or recreates the file, caught before it finishes. */
export const KEY_FILE_GRACE_MS = 10_000;

let cached:
    | {
          path: string;
          version: string;
          token: string;
          /** When the file stopped giving a token; unset while it gives one. */
          failingSince?: number;
      }
    | undefined;

/**
 * The token in the file, trimmed. Cached until the file changes; `stat` follows
 * the symlink the kubelet swaps, so a rotation is seen on the next call. A file
 * that stops giving a token keeps its last one for `KEY_FILE_GRACE_MS`, then
 * throws `ApiKeyFileError`; one that never gave a token throws at once.
 */
export function readApiKeyFile(path: string): string {
    const last = cached?.path === path ? cached : undefined;
    try {
        const { version, token } = loadToken(path, last);
        cached = { path, version, token };
        return token;
    } catch (error) {
        if (!last) throw error;
        last.failingSince ??= Date.now();
        if (Date.now() - last.failingSince >= KEY_FILE_GRACE_MS) throw error;
        return last.token;
    }
}

function loadToken(
    path: string,
    last?: { version: string; token: string },
): { version: string; token: string } {
    let version: string;
    let content: string;
    try {
        // Before the read: a swap in between leaves an old version next to a
        // new token, which the next call reads again.
        const { ino, size, mtimeMs } = statSync(path);
        version = `${ino}:${size}:${mtimeMs}`;
        if (last?.version === version) return last;
        content = readFileSync(path, 'utf8');
    } catch (error) {
        const code = (error as NodeJS.ErrnoException).code ?? 'unknown error';
        // No `cause`: the fs error quotes the path.
        // oxlint-disable-next-line preserve-caught-error
        throw new ApiKeyFileError(`a file that cannot be read (${code})`);
    }
    const token = content.trim();
    if (!token) {
        throw new ApiKeyFileError('an empty file');
    }
    if (!TOKEN_PATTERN.test(token)) {
        throw new ApiKeyFileError('a file that does not hold a single token');
    }
    return { version, token };
}

/**
 * `inner` (default: the global fetch) with the file's current token as the
 * bearer token of every request. When `readApiKeyFile` throws, the call fails
 * before anything is sent.
 */
export function keyFileFetch(path: string, inner?: typeof fetch): typeof fetch {
    return (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const headers = new Headers(
            init?.headers ??
                (input instanceof Request ? input.headers : undefined),
        );
        headers.set('Authorization', `Bearer ${readApiKeyFile(path)}`);
        return (inner ?? fetch)(input, { ...init, headers });
    }) as typeof fetch;
}
