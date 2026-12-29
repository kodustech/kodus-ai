/**
 * What a checkout is fetched from, and at which commit, when the values come
 * from whoever asked for the review. Read once here so every provider is
 * handed the same thing.
 */

/**
 * An address git fetches over http(s). Any other transport, a local path, or
 * a value that is not an address at all is not a place to fetch from.
 */
export function isFetchableRemote(value: unknown): value is string {
    if (typeof value !== 'string' || !/^https?:\/\//i.test(value)) {
        return false;
    }
    // Blanks and control characters have no place in an address.
    for (const char of value) {
        if (char <= ' ' || char === '\x7f') return false;
    }
    try {
        const url = new URL(value);
        return (
            (url.protocol === 'https:' || url.protocol === 'http:') &&
            url.hostname.length > 0 &&
            !url.hostname.startsWith('-')
        );
    } catch {
        return false;
    }
}

/** A full commit id: 40 hex digits (SHA-1) or 64 (SHA-256). */
export function isCommitId(value: unknown): value is string {
    return (
        typeof value === 'string' &&
        /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(value)
    );
}
