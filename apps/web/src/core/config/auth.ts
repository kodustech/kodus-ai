import { UserRole } from "@enums";
import { isAxiosError } from "axios";
import NextAuth, { NextAuthConfig } from "next-auth";
import { JWT } from "next-auth/jwt";
import CredentialsProvider from "next-auth/providers/credentials";
import GithubProvider from "next-auth/providers/github";
import GitlabProvider from "next-auth/providers/gitlab";
import type { TODO } from "src/core/types";
import {
    FIRST_TOUCH_COOKIE,
    parseFirstTouchCookie,
} from "src/lib/attribution/first-touch";
import {
    loginEmailPassword,
    loginOAuth,
    logout,
    refreshAccessToken,
} from "src/lib/auth/fetchers";
import {
    AuthProviders,
    SIGNUP_INVITE_ONLY_ERROR_KEY,
} from "src/lib/auth/types";

import { isJwtExpired, parseJwt } from "../utils/helpers";
import { pathAfterSignIn } from "../utils/path-after-sign-in";
import { authSecret } from "./auth-secret";

const getDataFromPayload = (accessToken: string) => {
    const payload = parseJwt(accessToken)?.payload;
    if (!payload) return {};

    return {
        userId: payload.sub,
        email: payload.email,
        emailVerified:
            typeof payload.emailVerified === "boolean"
                ? payload.emailVerified
                : undefined,
        emailVerificationRequired:
            typeof payload.emailVerificationRequired === "boolean"
                ? payload.emailVerificationRequired
                : undefined,
        status: payload.status,
        organizationId: payload.organizationId,
        role: payload.role ?? UserRole.CONTRIBUTOR,
        iat: payload.iat,
        exp: payload.exp,
        jti: payload.jti,
    } satisfies Partial<JWT>;
};

// The OAuth callback is a top-level redirect back from the provider, so the
// SameSite=Lax first-touch cookie on .kodus.io comes with it. next/headers is
// loaded lazily: this module also ends up in client bundles (via
// lib/services/fetch.ts), where a static import of it fails the build.
const readFirstTouch = async () => {
    try {
        const { cookies } = await import("next/headers");
        const store = await cookies();
        return parseFirstTouchCookie(store.get(FIRST_TOUCH_COOKIE)?.value);
    } catch {
        return undefined;
    }
};

const credentialsProvider = CredentialsProvider({
    id: AuthProviders.CREDENTIALS,
    name: AuthProviders.CREDENTIALS,
    credentials: {
        email: { label: "Email", type: "text" },
        password: { label: "Password", type: "password" },
    },
    async authorize(credentials, request) {
        try {
            const response = await loginEmailPassword(
                {
                    email: credentials.email as string,
                    password: credentials.password as string,
                },
                request?.headers?.get("x-forwarded-for"),
            );

            return response?.data?.data;
        } catch (error: any) {
            console.error("loginEmailPassword:", error);
            return null;
        }
    },
});

const githubProvider = GithubProvider({
    id: AuthProviders.GITHUB,
    clientId: process.env.WEB_OAUTH_GITHUB_CLIENT_ID!,
    clientSecret: process.env.WEB_OAUTH_GITHUB_CLIENT_SECRET!,
});

const gitlabBaseUrl = process.env.WEB_GITLAB_OAUTH_URL
    ? new URL(process.env.WEB_GITLAB_OAUTH_URL).origin
    : "https://gitlab.com";

const gitlabProvider = GitlabProvider({
    id: AuthProviders.GITLAB,
    clientId: process.env.WEB_OAUTH_GITLAB_CLIENT_ID!,
    clientSecret: process.env.WEB_OAUTH_GITLAB_CLIENT_SECRET!,
    baseUrl: gitlabBaseUrl,
});

const ssoProvider = CredentialsProvider({
    id: AuthProviders.SSO,
    name: AuthProviders.SSO,
    credentials: {
        accessToken: { label: "AccessToken", type: "password" },
        refreshToken: { label: "RefreshToken", type: "password" },
    },
    // The handoff tokens come from the browser, so they are never taken as
    // they are: the refresh token is exchanged with the API, which checks
    // it, and the session holds only the tokens the API answers with, as
    // every other provider does.
    async authorize(credentials, request) {
        const refreshToken = credentials?.refreshToken;
        if (typeof refreshToken !== "string" || !refreshToken) {
            console.error("SSO credentials not found");
            return null;
        }
        try {
            const tokens = await refreshAccessToken(
                { refreshToken },
                request?.headers?.get("x-forwarded-for"),
            );
            if (!tokens?.accessToken || !tokens?.refreshToken) return null;
            return {
                accessToken: tokens.accessToken,
                refreshToken: tokens.refreshToken,
            };
        } catch {
            console.error("SSO handoff refused by the API");
            return null;
        }
    },
});

const authOptions: NextAuthConfig = {
    providers: [
        credentialsProvider,
        githubProvider,
        gitlabProvider,
        ssoProvider,
    ],
    session: { strategy: "jwt" },
    secret: authSecret,
    pages: { signIn: "/sign-in", error: "/error" },
    callbacks: {
        // A path of this app, never an address: the proxy decides the rest.
        redirect: ({ url }) => pathAfterSignIn(url),
        authorized: ({ auth }) => !!auth,
        async jwt({ token, user, trigger }) {
            // on trigger update
            // The session fields come only from tokens the server obtained:
            // update() takes nothing from the request body and refreshes here,
            // with the refresh token the encrypted session already holds.
            if (trigger === "update") {
                try {
                    const newTokens = await refreshAccessToken({
                        refreshToken: token.refreshToken,
                    });

                    return {
                        ...token,
                        accessToken: newTokens.accessToken,
                        refreshToken: newTokens.refreshToken,
                        reason: undefined,
                        ...getDataFromPayload(newTokens.accessToken),
                    } as JWT;
                } catch (e) {
                    console.error(e);
                    return null;
                }
            }

            // on token expiration
            const exp = getDataFromPayload(token?.accessToken)?.exp;
            if (exp && isJwtExpired(exp)) {
                try {
                    const newTokens = await refreshAccessToken({
                        refreshToken: token.refreshToken,
                    });

                    return {
                        ...token,
                        accessToken: newTokens.accessToken,
                        refreshToken: newTokens.refreshToken,
                        reason: "expired-token",
                        ...getDataFromPayload(newTokens.accessToken),
                    };
                } catch (e) {
                    console.error(e);
                    return null;
                }
            }

            // on user login by oauth or credentials
            if (user) {
                return {
                    ...token,
                    accessToken: user.accessToken,
                    refreshToken: user.refreshToken,
                    reason: undefined,
                    ...getDataFromPayload(user.accessToken),
                };
            }

            // already logged, only return data
            return {
                ...token,
                accessToken: token.accessToken,
                refreshToken: token.refreshToken,
                reason: undefined,
                ...getDataFromPayload(token.accessToken),
            };
        },
        async session({ session, token }) {
            // The refresh token stays in the encrypted session cookie, where
            // only the jwt callback above reads it; the session the browser
            // can read never carries it.
            const { refreshToken: _refreshToken, ...user } = token;
            // next-auth types this return as the adapter's user, which the
            // JWT strategy never uses; Session in next-auth.d.ts is the shape.
            return { ...session, user } as unknown as typeof session;
        },
        async signIn({ account, user }) {
            switch (account?.provider) {
                case AuthProviders.GITHUB:
                case AuthProviders.GITLAB:
                    if (!user.name || !user.email || !account.access_token) {
                        return false;
                    }

                    try {
                        const { data: response } = await loginOAuth(
                            user.name,
                            user.email,
                            account.access_token,
                            account.provider as AuthProviders,
                            await readFirstTouch(),
                        );

                        if (response && response?.data) {
                            Object.assign(user, {
                                accessToken: response.data.accessToken,
                                refreshToken: response.data.refreshToken,
                            });
                            return true;
                        }
                    } catch (error) {
                        if (
                            isAxiosError(error) &&
                            error.response?.data?.error_key ===
                                "DISPOSABLE_EMAIL"
                        ) {
                            return "/sign-up?reason=disposable-email";
                        }
                        console.error("OAuth login error", error);
                        // An invite-only instance refused to create the
                        // account: say so instead of the generic error.
                        if (
                            (error as TODO)?.response?.data?.error_key ===
                            SIGNUP_INVITE_ONLY_ERROR_KEY
                        ) {
                            return "/sign-in?reason=invite-only";
                        }
                        return false;
                    }

                    return false;
                case AuthProviders.SSO:
                case AuthProviders.CREDENTIALS:
                    return true;
                default:
                    return false;
            }
        },
    },
    events: {
        // Signing out only clears the session cookie. Revoke the API refresh
        // token it held too, or it keeps minting access tokens afterwards.
        async signOut(message) {
            const token = "token" in message ? message.token : null;
            if (!token?.refreshToken) return;

            try {
                await logout({
                    accessToken: token.accessToken,
                    refreshToken: token.refreshToken,
                });
            } catch {
                console.error("Failed to revoke refresh token on sign-out");
            }
        },
    },
    trustHost: true,
};

export const { auth, handlers, signIn, unstable_update, signOut } =
    NextAuth(authOptions);
