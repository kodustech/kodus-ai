import { AuthMode } from "src/core/types";

import type { CodeManagementPlatformKey } from "../_constants";

/** What updating a connection's credential asks for and sends. */
export type CredentialUpdate = {
    platformKey: CodeManagementPlatformKey;
    /** The sign-in mode the update keeps. */
    authMode: AuthMode.TOKEN | AuthMode.BASIC;
    /** A Bitbucket connection to its own server. */
    dataCenter: boolean;
};

/**
 * The credential update a connection offers, or null when it has no credential
 * of the customer's to update: a GitHub App, or a GitLab or Forgejo connection
 * made with OAuth (the update saves a token, which would swap the mode). The
 * update keeps what the credential is bound to (Azure organization, Bitbucket
 * account and server, GitHub Enterprise host); the API fills those in.
 */
export const credentialUpdateOf = (connection: {
    platformName: string;
    config?: Record<string, unknown>;
}): CredentialUpdate | null => {
    const platformKey = connection.platformName?.toLowerCase();
    const authMode = connection.config?.authMode;

    switch (platformKey) {
        case "gitlab":
        case "forgejo":
            return authMode === AuthMode.OAUTH
                ? null
                : { platformKey, authMode: AuthMode.TOKEN, dataCenter: false };
        case "github":
            return authMode === AuthMode.TOKEN
                ? { platformKey, authMode: AuthMode.TOKEN, dataCenter: false }
                : null;
        case "azure_repos":
            return { platformKey, authMode: AuthMode.TOKEN, dataCenter: false };
        case "bitbucket": {
            const host = connection.config?.host;
            const dataCenter = typeof host === "string" && !!host.trim();
            return {
                platformKey,
                authMode:
                    dataCenter && authMode === AuthMode.BASIC
                        ? AuthMode.BASIC
                        : AuthMode.TOKEN,
                dataCenter,
            };
        }
        default:
            return null;
    }
};

/** The search parameter that opens a connection's credential update. */
export const UPDATE_CREDENTIAL_PARAM = "updateCredential";
