import { typedFetch } from "@services/fetch";
import type { AxiosResponse } from "axios";
import { API_ROUTES } from "src/core/config/constants";
import type { TODO } from "src/core/types";
import { apiProxyPath } from "src/core/utils/api-proxy";
import { getApiPublicUrl } from "src/core/utils/api-public-url";
import { axiosApi, axiosAuthorized } from "src/core/utils/axios";
import { pathToApiUrl } from "src/core/utils/helpers";
import { isServerSide } from "src/core/utils/server-side";
import type { FirstTouchPayload } from "src/lib/attribution/first-touch";

import { AuthProviders } from "./types";

/**
 * fetchers.ts is imported by both `core/config/auth.ts` (server-only
 * NextAuth config) and by several client components (sign-in forms,
 * forgot-password, SSO callback, etc.). Server callers need the full
 * upstream URL so they can reach the API directly; client callers must
 * go through the same-origin /api/proxy/api/<path> route so the internal
 * hostname never ends up in the browser bundle.
 */
const authUrl = (route: string): string =>
    isServerSide ? pathToApiUrl(route) : apiProxyPath(route);

/**
 * NextAuth's `authorize` calls the API from this server for a browser. It
 * passes on the X-Forwarded-For it received, so the API's rate limit counts
 * that browser rather than this server, which every user shares
 * (apps/api/src/rate-limit/client-ip.ts).
 */
const forwardedForHeaders = (
    forwardedFor?: string | null,
): Record<string, string> | undefined =>
    forwardedFor ? { "X-Forwarded-For": forwardedFor } : undefined;

export const loginEmailPassword = (
    credentials: {
        email: string;
        password: string;
    },
    forwardedFor?: string | null,
): Promise<
    AxiosResponse<{ data: { accessToken: string; refreshToken: string } }>
> => {
    return axiosApi.post(authUrl(API_ROUTES.login), credentials, {
        headers: forwardedForHeaders(forwardedFor),
    });
};

export const registerUser = (payload: {
    name: string;
    email: string;
    password: string;
    organizationId?: string;
    firstTouch?: FirstTouchPayload;
}): Promise<{
    data: {
        statusCode: number;
    };
}> => {
    return axiosApi.post(authUrl(API_ROUTES.register), payload);
};

export const forgotPassword = (payload: {
    email: string;
    callbackUrl: string;
}): Promise<TODO> => {
    return axiosApi.post(authUrl(API_ROUTES.forgotPassword), payload);
};

export const createNewPassword = (payload: {
    email: string;
    password: string;
    callbackUrl: string;
}): Promise<TODO> => {
    return axiosApi.post(authUrl(API_ROUTES.createNewPassword), payload);
};

export const completeUserInvitation = (payload: {
    name: string;
    password: string;
    /** The sealed invitation from the invite link. */
    token: string;
}): Promise<TODO> => {
    return axiosApi.post(authUrl(API_ROUTES.completeUserInvitation), payload);
};

export const logout = (payload: {
    accessToken: string;
    refreshToken: string;
}): Promise<TODO> => {
    return axiosApi.post(
        authUrl(API_ROUTES.logout),
        { refreshToken: payload.refreshToken },
        { headers: { Authorization: `Bearer ${payload.accessToken}` } },
    );
};

export const refreshAccessToken = async (
    payload: { refreshToken: string },
    forwardedFor?: string | null,
) => {
    const response = await typedFetch<{
        data: {
            accessToken: string;
            refreshToken: string;
        };
    }>(authUrl(API_ROUTES.refreshToken), {
        method: "POST",
        body: JSON.stringify({
            refreshToken: payload.refreshToken,
        }),
        headers: forwardedForHeaders(forwardedFor),
    });

    return response.data;
};

export const getInviteData = async (token: string) => {
    try {
        const { data } = await typedFetch<{
            data: {
                uuid: string;
                email: string;
                organization: { name: string };
            };
        }>(authUrl(API_ROUTES.getInviteData), {
            params: { token },
        });
        return data;
    } catch (error) {
        // Not the original message: it names the URL, and the URL carries the
        // invitation token.
        throw Object.assign(new Error("Failed to fetch invite data"), {
            statusCode: (error as { statusCode?: number })?.statusCode,
        });
    }
};

export const loginOAuth = (
    name: string,
    email: string,
    refreshToken: string,
    authProvider: AuthProviders,
    firstTouch?: FirstTouchPayload,
): Promise<TODO> => {
    return axiosApi.post(authUrl(API_ROUTES.loginOAuth), {
        name,
        email,
        refreshToken,
        authProvider,
        firstTouch,
    });
};

export const ssoLogin = async (organizationId: string) => {
    // SAML initiation MUST hit the API on its own public origin —
    // not the same-origin /api/proxy/api/* path. Two reasons:
    //   1. The API stores SAML RelayState in a session cookie scoped
    //      to its own host. If the browser navigates through the
    //      proxy, that cookie is set on the *web* origin, and when
    //      the IdP later POSTs the SAMLResponse to the API's ACS
    //      URL, the API can't read it back — login fails.
    //   2. The API issues a 302 to the IdP. Going through the proxy
    //      means an extra hop with no benefit (we don't need to hide
    //      the API hostname here — it's intentionally public for
    //      external IdPs to reach the ACS endpoint anyway).
    const apiPublicUrl = getApiPublicUrl();
    if (!apiPublicUrl) {
        throw new Error(
            "SSO is not configured on this instance. Contact your " +
                "administrator.",
        );
    }
    window.location.href = `${apiPublicUrl}${API_ROUTES.ssoLogin}/${organizationId}`;
};

export const ssoCheck = async (
    domain: string,
): Promise<{
    active: boolean;
    organizationId: string;
}> => {
    const res = await typedFetch<{
        data: {
            active: boolean;
            organizationId: string;
        };
    }>(authUrl(API_ROUTES.ssoCheck), {
        params: { domain },
    });

    return res.data;
};
// The API answers the same for every address; it only says whether this
// install can send email at all.
export const sendForgotPasswordMail = async (
    email: string,
): Promise<{ emailDeliveryConfigured: boolean }> => {
    const response = await axiosApi.post(authUrl(API_ROUTES.forgotPassword), {
        email,
    });
    return {
        emailDeliveryConfigured:
            response?.data?.data?.emailDeliveryConfigured !== false,
    };
};

// The link's holder sets the account password; the answer carries the
// account email so the page can sign in with it.
export const confirmEmail = async (
    token: string,
    password: string,
): Promise<{ email?: string; alreadyConfirmed: boolean }> => {
    const response = await axiosAuthorized.post<{
        data?: { email?: string; message?: string };
    }>(authUrl(API_ROUTES.confirmEmail), {
        token,
        password,
    });
    return {
        email: response?.data?.email,
        // The API keeps the password of an account already confirmed.
        alreadyConfirmed: response?.data?.message === "Email already confirmed",
    };
};

export const resendConfirmEmail = async (
    email: string,
): Promise<{ emailDeliveryConfigured: boolean }> => {
    const response = await axiosAuthorized.post<{
        data?: { emailDeliveryConfigured?: boolean };
    }>(authUrl(API_ROUTES.resendEmail), {
        email,
    });
    return {
        emailDeliveryConfigured:
            response?.data?.emailDeliveryConfigured !== false,
    };
};

export const resetPassword = async (newPassword: string, token: string) => {
    return axiosApi.post(authUrl(API_ROUTES.resetPassword), {
        newPassword,
        token,
    });
};

export const getOrganizationsByDomain = async (domain: string) => {
    try {
        const data = await axiosAuthorized.fetcher<
            { uuid: string; name: string }[]
        >(authUrl(API_ROUTES.getOrganizationsByDomain), {
            params: { domain },
        });
        return data.data;
    } catch (error) {
        if (error instanceof Error) {
            throw new Error(
                `Failed to fetch organizations by domain: ${error.message}`,
            );
        }
        throw error;
    }
};
