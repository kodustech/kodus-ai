/**
 * The path, query and hash of `value` when it points at `origin`, else null.
 * Parsed as a URL, so "//host", "/\host" and absolute URLs to another host
 * are refused the same way a browser would resolve them.
 */
export function sameSitePath(
    value: string | null | undefined,
    origin: string,
): string | null {
    if (!value?.startsWith("/")) return null;
    try {
        const url = new URL(value, origin);
        if (url.origin !== origin) return null;
        return `${url.pathname}${url.search}${url.hash}`;
    } catch {
        return null;
    }
}
