import { sameSitePath } from "src/core/utils/same-site-path";

const CALLBACK_COOKIES = [
    "__Secure-authjs.callback-url",
    "authjs.callback-url",
];

/**
 * Auth.js sends a failed sign-in to `<origin it sees>/sign-in?error=…`: the
 * origin may be an internal host, the return path is dropped and the redirect
 * callback is not called. This answers with the path alone and, on the sign-in
 * page, puts back the return path the request carried, so the next sign-in
 * still lands where it was going.
 */
export function keepReturnPathOnError<R extends Request>(
    handler: (request: R) => Promise<Response>,
): (request: R) => Promise<Response> {
    return async (request) => {
        // The body is read only when a failed sign-in needs its return path.
        const copy = request.method === "POST" ? request.clone() : null;
        const response = await handler(request);
        const sent = () => returnPathSent(request, copy);

        const location = response.headers.get("Location");
        if (location) {
            const path = await errorPath(location, sent);
            if (!path) return response;
            const headers = new Headers(response.headers);
            headers.set("Location", path);
            return new Response(null, { status: response.status, headers });
        }

        if (!request.headers.has("X-Auth-Return-Redirect")) return response;
        const body = await response
            .clone()
            .json()
            .catch(() => null);
        const path =
            typeof body?.url === "string" && (await errorPath(body.url, sent));
        if (!path) return response;
        const headers = new Headers(response.headers);
        headers.delete("Content-Length");
        return Response.json(
            { url: path },
            { status: response.status, headers },
        );
    };
}

async function returnPathSent(
    request: Request,
    copy: Request | null,
): Promise<string | null> {
    if (copy) {
        const form = await copy.formData().catch(() => null);
        const value = form?.get("callbackUrl");
        if (typeof value === "string") return value;
    }
    const cookies = new Map(
        (request.headers.get("Cookie") ?? "").split(";").map((pair) => {
            const at = pair.indexOf("=");
            return [pair.slice(0, at).trim(), pair.slice(at + 1).trim()];
        }),
    );
    for (const name of CALLBACK_COOKIES) {
        const value = cookies.get(name);
        if (value === undefined) continue;
        try {
            return decodeURIComponent(value);
        } catch {
            return null;
        }
    }
    return null;
}

/** The path of an Auth.js error address, with the return path on sign-in. */
async function errorPath(
    value: string,
    sent: () => Promise<string | null>,
): Promise<string | null> {
    let url: URL;
    try {
        url = new URL(value);
    } catch {
        return null;
    }
    if (!url.searchParams.has("error")) return null;
    if (url.pathname === "/sign-in" && !url.searchParams.has("callbackUrl")) {
        const back = sameSitePath(await sent(), url.origin);
        if (back && back !== "/") url.searchParams.set("callbackUrl", back);
    }
    return sameSitePath(url.href, url.origin);
}
