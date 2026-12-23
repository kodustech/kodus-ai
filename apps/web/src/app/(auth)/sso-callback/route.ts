import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import { AuthError } from "next-auth";
import { signIn } from "src/core/config/auth";
import { getApiPublicUrl } from "src/core/utils/api-public-url";

import { handoffCookieDomain } from "./handoff-cookie-domain";

// Every request carries its own handoff cookie: never cached or prerendered.
export const dynamic = "force-dynamic";

const HANDOFF_COOKIE = "sso_handoff";

const safeDecode = (value: string) => {
    try {
        return decodeURIComponent(value);
    } catch {
        return value;
    }
};

const readTokens = (
    raw: string | undefined,
): { accessToken?: unknown; refreshToken?: unknown } | null => {
    if (!raw) return null;
    for (const text of [raw, safeDecode(raw)]) {
        try {
            const parsed = JSON.parse(text);
            if (parsed && typeof parsed === "object") return parsed;
        } catch {
            // try the next spelling
        }
    }
    return null;
};

/**
 * The API's SSO callback hands the tokens over in a short-lived cookie that
 * scripts cannot read. Here the server exchanges them for the session, drops
 * the cookie, and sends the browser on.
 */
export async function GET() {
    const jar = await cookies();
    const tokens = readTokens(jar.get(HANDOFF_COOKIE)?.value);

    // The API shares the cookie with the domain the app and the API have in
    // common; it is removed where it was set.
    const requestHeaders = await headers();
    const domain = handoffCookieDomain({
        appHost:
            requestHeaders.get("x-forwarded-host") ??
            requestHeaders.get("host"),
        apiUrl: getApiPublicUrl(),
        nodeEnv: process.env.WEB_NODE_ENV,
    });
    jar.set(HANDOFF_COOKIE, "", { domain, path: "/", maxAge: 0 });

    if (typeof tokens?.refreshToken !== "string" || !tokens.refreshToken) {
        redirect("/sign-out");
    }

    try {
        await signIn("sso", {
            accessToken:
                typeof tokens.accessToken === "string"
                    ? tokens.accessToken
                    : "",
            refreshToken: tokens.refreshToken,
            redirectTo: "/",
        });
    } catch (error) {
        // A refused exchange goes where the sign-in page sends it; the
        // redirect a successful sign-in throws is passed on.
        if (error instanceof AuthError) {
            redirect(`/error?error=${encodeURIComponent(error.type)}`);
        }
        throw error;
    }
}
