import { deleteCookie, getCookie, setCookie } from "cookies-next/client";

/**
 * Someone who installs the GitHub App before having a Kodus account (from
 * the GitHub Marketplace or the app's public page) lands on
 * /github-integration signed out. The installation id is kept here while
 * they sign up or log in; the onboarding's Git step links it instead of
 * asking for a second install.
 */
export const PENDING_GITHUB_INSTALLATION_COOKIE = "pending-github-installation";
/** Long enough to sign up and confirm the email on the same day. */
export const PENDING_GITHUB_INSTALLATION_MAX_AGE_S = 24 * 60 * 60;

/** GitHub installation ids are numeric; anything else is not ours. */
export function isGithubInstallationId(
    value: string | null | undefined,
): value is string {
    return !!value && /^\d{1,20}$/.test(value);
}

export function keepPendingGithubInstallation(installationId: string): void {
    if (!isGithubInstallationId(installationId)) return;
    setCookie(PENDING_GITHUB_INSTALLATION_COOKIE, installationId, {
        path: "/",
        maxAge: PENDING_GITHUB_INSTALLATION_MAX_AGE_S,
        sameSite: "lax",
    });
}

/** Returns the kept installation id once, and forgets it. */
export function takePendingGithubInstallation(): string | null {
    const value = getCookie(PENDING_GITHUB_INSTALLATION_COOKIE);
    if (value === undefined) return null;
    deleteCookie(PENDING_GITHUB_INSTALLATION_COOKIE, { path: "/" });
    return typeof value === "string" && isGithubInstallationId(value)
        ? value
        : null;
}

/** Where a signed-out visitor logs in and comes back to finish the link. */
export function githubIntegrationReturnPath(installationId: string): string {
    return `/github-integration?installation_id=${encodeURIComponent(installationId)}`;
}
