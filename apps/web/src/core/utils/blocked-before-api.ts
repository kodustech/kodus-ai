import { isSelfHosted } from "./self-hosted";

/**
 * A firewall in front of Kodus (the cloud WAF, or one a self-hosted install
 * runs) can refuse a request before the API sees it, typically a body whose
 * text looks like a SQL injection. The API's own errors always carry a
 * numeric `statusCode` (libs/core/infrastructure/filters/exceptions.filter.ts),
 * and the web proxy never answers 403, so a 403 without that body was refused
 * on the way.
 */
export const BLOCKED_BEFORE_API_MESSAGE = isSelfHosted
    ? // The firewall is the install's own (or the customer's network's),
      // so Kodus support can't let the request through.
      "A firewall or proxy in front of your Kodus server blocked this request before it reached Kodus, usually because part of the text looks like a SQL injection. Rephrase that part, or ask whoever runs your Kodus server to let this request through."
    : "A firewall blocked this request before it reached Kodus, usually because part of the text looks like a SQL injection. Rephrase that part, or contact support if it keeps happening.";

/** An axios error (`response`) or a `TypedFetchError` (`statusCode`, `body`). */
type HttpErrorLike = {
    response?: { status?: unknown; data?: unknown };
    statusCode?: unknown;
    body?: unknown;
};

export const isApiErrorBody = (body: unknown) =>
    typeof body === "object" &&
    body !== null &&
    typeof (body as { statusCode?: unknown }).statusCode === "number";

export const isBlockedBeforeApi = (error: unknown): boolean => {
    if (!error || typeof error !== "object") return false;
    const { response, statusCode, body } = error as HttpErrorLike;
    if (response) {
        return response.status === 403 && !isApiErrorBody(response.data);
    }
    // Only an Error: the API's error body itself also has `statusCode`.
    return (
        error instanceof Error && statusCode === 403 && !isApiErrorBody(body)
    );
};

/**
 * The API route a blocked request was sent to, with the proxy mount, the
 * query string and every segment that is not a plain word (ids, names,
 * hosts) taken out.
 */
export const blockedRouteTemplate = (
    url: string | undefined,
): string | undefined => {
    if (!url) return undefined;
    let path: string;
    try {
        path = new URL(url, "http://local").pathname;
    } catch {
        return undefined;
    }
    return path
        .replace(/^\/api\/proxy\/api(?=\/)/, "")
        .split("/")
        .map((segment) =>
            segment === "" || /^[A-Za-z_-]+$/.test(segment)
                ? segment
                : ":param",
        )
        .join("/")
        .slice(0, 200);
};

/**
 * Records a request a firewall refused before the API: the API never logs
 * it, so this is what shows a route the cloud WAF's free-text exception
 * misses. Never the body. Never throws.
 */
export const reportBlockedBeforeApi = (
    url: string | undefined,
    method: string | undefined,
) => {
    const route = blockedRouteTemplate(url);
    if (!route) return;
    const verb = method?.toUpperCase();
    console.warn("[blocked-before-api] refused before reaching the API", {
        route,
        method: verb,
    });
    // Loaded on demand: on the server it pulls the auth runtime, which
    // modules this file is imported by must not load eagerly.
    import("./blocked-before-api-telemetry")
        .then(({ captureBlockedBeforeApi }) =>
            captureBlockedBeforeApi({ route, method: verb }),
        )
        .catch(() => undefined);
};
