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

let cached: { path: string; version: string; token: string } | undefined;

/**
 * The token in the file, trimmed. Cached until the file changes; `stat` follows
 * the symlink the kubelet swaps, so a rotation is seen on the next call. Throws
 * `ApiKeyFileError`.
 */
export function readApiKeyFile(path: string): string {
    let version: string;
    let content: string;
    try {
        // Before the read: a swap in between leaves an old version next to a
        // new token, which the next call reads again.
        const { ino, size, mtimeMs } = statSync(path);
        version = `${ino}:${size}:${mtimeMs}`;
        if (cached?.path === path && cached.version === version) {
            return cached.token;
        }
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
    cached = { path, version, token };
    return token;
}

/**
 * `inner` (default: the global fetch) with the file's current token as the
 * bearer token of every request. A file that stops being readable fails the
 * call before anything is sent.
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
