// Only used to resolve the target; it never reaches the browser.
const APP = "http://app.invalid";

const staysInApp = (path: string) => {
    try {
        return new URL(path, APP).origin === APP;
    } catch {
        return false;
    }
};

/**
 * Where the browser goes after signing in or out: always a path of this app.
 * The target arrives in the page address, so it is read as a path and nothing
 * else: an address of the app keeps its path, query and hash, whatever origin
 * the server saw it under (it differs behind a proxy), and anything that is
 * not a web address, or that would leave the app, becomes the home page.
 */
export function pathAfterSignIn(target: unknown, fallback = "/"): string {
    if (typeof target !== "string" || !target) return fallback;

    let parsed: URL;
    try {
        parsed = new URL(target, APP);
    } catch {
        return fallback;
    }

    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        return fallback;
    }

    const path = `${parsed.pathname}${parsed.search}${parsed.hash}`;
    return staysInApp(path) ? path : fallback;
}

/**
 * GitHub sends the browser back after an app install with the installation in
 * the query. When that return lands on sign-in first, this gives the page that
 * links the installation, or null when the target is not such a return. The
 * target is read as a path or as a full address alike.
 */
export function githubInstallReturnPath(target: unknown): string | null {
    if (typeof target !== "string" || !target) return null;

    let parsed: URL;
    try {
        parsed = new URL(target, APP);
    } catch {
        return null;
    }

    if (parsed.searchParams.get("setup_action") !== "install") return null;

    const installationId = parsed.searchParams.get("installation_id");
    if (!installationId) return null;

    const query = new URLSearchParams({ installation_id: installationId });
    return `/github-integration?${query}`;
}
