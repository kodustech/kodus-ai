// Plain helpers, safe on the server and in the browser.

/** GitHub installation ids are numeric; anything else is not ours. */
export function isGithubInstallationId(
    value: string | null | undefined,
): value is string {
    return !!value && /^\d{1,20}$/.test(value);
}

/** Where a signed-out visitor logs in and comes back to finish the link. */
export function githubIntegrationReturnPath(installationId: string): string {
    return `/github-integration?installation_id=${encodeURIComponent(installationId)}`;
}
