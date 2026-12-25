import { NextResponse } from "next/server";
import { UserStatus } from "@enums";

import { auth } from "./core/config/auth";
import { isDateRangeAwarePath } from "./core/utils/date-range-routes";
import {
    CURRENT_PATH_HEADER,
    CURRENT_SEARCH_HEADER,
} from "./core/utils/headers";
import { handleAuthenticated } from "./core/utils/permissions";
import { CHECKOUT_RETURN_PATH } from "./features/ee/subscription/_utils/checkout-return";

// Public routes that don't need authentication
const publicPaths = [
    "/api/health",
    "/api/webhooks",
    "/api/play",
    "/api/github-stars",
    "/favicon.ico",
    "/api/auth/callback",
    "/api/auth/csrf",
    "/api/auth/signout",
    "/api/auth/session",
    "/ingest/e",
    "/ingest/decide",
    "/github-integration",
    "/sign-out",
];

// Rotas de autenticação
const authPaths = [
    "/sign-in",
    "/sign-up",
    "/sso-callback",
    "/forgot-password",
    "/confirm-email",
    "/create-new-password",
    "/invite",
    "/api/auth/login",
    "/api/auth/register",
    "/api/auth/forgot-password",
    "/api/auth/confirm-email",
    "/api/auth/create-new-password",
    "/api/auth",
];

const AUTH_JS_ROUTE =
    /^\/api\/auth\/(providers|csrf|signin|signout|callback|session|error)(\/|$)/;

// Next 16: `middleware.ts` foi renomeado para `proxy.ts` e roda no runtime
// nodejs (não mais edge). O Auth.js expõe o wrapper via export nomeado `proxy`.
export const proxy = auth(async (req) => {
    const pathname = req.nextUrl.pathname;

    if (pathname === "/register") {
        return NextResponse.redirect(new URL("/sign-up", req.url));
    }

    if (pathname === "/login") {
        return NextResponse.redirect(new URL("/sign-in", req.url));
    }

    // GitHub's post-install return. Started from settings (a team picked) or
    // by someone else, /github-integration takes it; started from this
    // browser's onboarding, the setup page links it to the team being set up.
    const startedFromOnboarding =
        req.cookies.has("started-setup-from-new-setup-page") &&
        !req.cookies.has("selectedTeam");
    if (
        pathname === "/setup/github" &&
        req.nextUrl.searchParams.get("setup_action") === "install" &&
        req.nextUrl.searchParams.get("installation_id") &&
        !startedFromOnboarding
    ) {
        const url = new URL("/github-integration", req.url);
        url.searchParams.set(
            "installation_id",
            req.nextUrl.searchParams.get("installation_id") ?? "",
        );
        return NextResponse.redirect(url);
    }

    // add a new header which can be used on Server Components
    const headers = new Headers(req.headers);
    headers.set(CURRENT_PATH_HEADER, pathname);
    // Mirror the query string so server components can treat URL params as
    // the source of truth (the shareable filter state) without prop-drilling
    // `searchParams` from every page/slot. See date-range-routes.ts for why
    // the mirror is scoped to a list.
    if (isDateRangeAwarePath(pathname)) {
        headers.set(CURRENT_SEARCH_HEADER, req.nextUrl.search);
    }

    const next = NextResponse.next({ request: { headers } });

    const session = req.auth;
    const user = session?.user;
    const isAuthenticated = !!user;

    // If the token was updated just now during middleware execution,
    // a redirect is performed so that server components receive the new cookies.
    // `next-auth 5.0.0-beta.29` cannot send cookies using NextResponse.next()
    if (user?.reason === "expired-token") {
        return NextResponse.redirect(new URL(pathname, req.url));
    }

    // Allows access to public routes
    if (publicPaths.some((path) => pathname.startsWith(path))) return next;

    // If the user is not authenticated
    if (!isAuthenticated) {
        // Trying to access a protected route, it redirects to login
        if (!authPaths.some((path) => pathname.startsWith(path))) {
            const signIn = new URL("/sign-in", req.url);
            // Coming from Slack or Discord: come back here after signing in, or they
            // would have to find the way in the conversation again.
            if (
                pathname.startsWith("/chat/") ||
                (pathname === "/settings/plugins" &&
                    req.nextUrl.searchParams.get("tab") === "chat")
            ) {
                signIn.searchParams.set(
                    "callbackUrl",
                    `${pathname}${req.nextUrl.search}`,
                );
            }
            return NextResponse.redirect(signIn);
        }

        // If it is a public route, allow access
        return next;
    }

    const isConfirmEmailPath = pathname.startsWith("/confirm-email");
    // Auth.js's own endpoints. The confirm page signs in again, from a
    // signed-in session, with the password it just set: these must answer
    // rather than redirect.
    const isAuthJsRoute = AUTH_JS_ROUTE.test(pathname);
    const normalizedStatus = user?.status
        ? String(user.status).toLowerCase()
        : undefined;

    // Block removed or inactive users
    if (
        normalizedStatus === UserStatus.REMOVED ||
        normalizedStatus === UserStatus.INACTIVE
    ) {
        const signOutUrl = new URL("/sign-out", req.url);
        signOutUrl.searchParams.set("reason", normalizedStatus);
        return NextResponse.redirect(signOutUrl, {
            status: 302,
        });
    }

    const requiresEmailConfirmation = ["pending", "pending_email"].includes(
        normalizedStatus ?? "",
    );

    if (requiresEmailConfirmation) {
        if (!isConfirmEmailPath && !isAuthJsRoute) {
            return NextResponse.redirect(new URL("/confirm-email", req.url), {
                status: 302,
            });
        }

        return next;
    }

    // if user is waiting for approval, allow access to this page only
    if (
        normalizedStatus === UserStatus.AWAITING_APPROVAL &&
        pathname !== "/user-waiting-for-approval"
    ) {
        return NextResponse.redirect(
            new URL("/user-waiting-for-approval", req.url),
        );
    }

    // A signed-in ACTIVE account may still have an unverified email:
    // allow opening the confirmation link or confirm-email page.
    if (
        isConfirmEmailPath &&
        (req.nextUrl.searchParams.has("token") || user?.emailVerified === false)
    ) {
        return next;
    }

    // If you are on an authentication route and are already authenticated, redirect to /settings
    if (!isAuthJsRoute && authPaths.some((path) => pathname.startsWith(path))) {
        return NextResponse.redirect(new URL("/settings", req.url), {
            status: 302,
        });
    }

    // Stripe returns here, but the setup layout redirects onboarded orgs to /.
    // Route to the subscription page before that layout runs so its checkout
    // refresh can read the new plan after billing's webhook lands.
    if (pathname === "/setup/subscription/success") {
        return NextResponse.redirect(new URL(CHECKOUT_RETURN_PATH, req.url));
    }

    return handleAuthenticated(req, pathname, session, next);
});

export const config = {
    // /api/proxy/* (web-runtime-config-migration) are same-origin forwards
    // to the backend and must bypass this auth middleware. The upstream
    // API validates the forwarded cookie/bearer itself. Without this
    // exclusion, unauthenticated calls (e.g. email-existence check on
    // sign-up) get redirected to /sign-in and the client sees a 307 loop.
    matcher: [
        "/((?!api/webhooks|api/play|api/proxy|_next|assets|favicon.ico|api/health|robots.txt).*)",
    ],
};
