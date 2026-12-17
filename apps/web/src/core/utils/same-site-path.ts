/**
 * The path, query and hash of `value` when it is a path or an http(s) URL of
 * `origin`, else null. Parsed as a URL, so it is judged by where a browser
 * would resolve it. `origin` comes from the page or the server, never from
 * `value`.
 */
export function sameSitePath(
    value: string | null | undefined,
    origin: string,
): string | null {
    if (!value || !/^(\/|https?:\/\/)/i.test(value)) return null;
    try {
        const url = new URL(value, origin);
        if (url.origin !== origin) return null;
        // "/.//name" parses to the path "//name", no longer a path by itself.
        if (url.pathname.startsWith("//")) return null;
        return `${url.pathname}${url.search}${url.hash}`;
    } catch {
        return null;
    }
}
