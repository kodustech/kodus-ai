/**
 * The Domain the API's SSO callback gave the handoff cookie: the smallest
 * DNS suffix the API's host and the app's host share, as
 * apps/api/src/utils/derive-sso-cookie-domain.ts derives it. The cookie can
 * only be removed with the same Domain.
 */
export function handoffCookieDomain(params: {
    appHost: string | null | undefined;
    apiUrl: string | null | undefined;
    nodeEnv?: string;
}): string | undefined {
    if (params.nodeEnv === "development") return undefined;

    const appHost = (params.appHost ?? "")
        .split(",")[0]
        .trim()
        .replace(/:\d+$/, "")
        .toLowerCase();
    let apiHost = "";
    try {
        apiHost = new URL(params.apiUrl ?? "").hostname.toLowerCase();
    } catch {
        return undefined;
    }
    if (!appHost || !apiHost) return undefined;

    // An address is never a cookie Domain (RFC 6265 5.1.3).
    if (/^[\d.]+$/.test(appHost) || /^[\d.]+$/.test(apiHost)) return undefined;
    if (appHost.includes(":") || apiHost.includes(":")) return undefined;

    const a = apiHost.split(".").reverse();
    const b = appHost.split(".").reverse();
    const common: string[] = [];
    for (let i = 0; i < Math.min(a.length, b.length); i++) {
        if (a[i] !== b[i]) break;
        common.push(a[i]);
    }
    if (common.length < 2) return undefined;

    return "." + common.reverse().join(".");
}
