import {
    parsePlatformType,
    PlatformType,
} from '@libs/core/domain/enums/platform-type.enum';
import { AuthMode } from '@libs/platform/domain/platformIntegrations/enums/codeManagement/authMode.enum';

/**
 * What a connection's credential is bound to, besides the secret: the Azure
 * organization, the Bitbucket account and Data Center server, the GitHub
 * Enterprise host. Each provider rewrites its stored credential whole from the
 * request, so a credential update that sends only the new secret would blank
 * them. GitLab and Forgejo are not here: their update sends the host itself.
 */
const BOUND_FIELDS: Partial<Record<PlatformType, readonly string[]>> = {
    [PlatformType.AZURE_REPOS]: ['orgName', 'orgUrl'],
    [PlatformType.BITBUCKET]: ['username', 'email', 'host'],
    [PlatformType.GITHUB]: ['host'],
};

const isBlank = (value: unknown): boolean =>
    value === undefined ||
    value === null ||
    (typeof value === 'string' && !value.trim());

type StoredConnection =
    | {
          platform?: string;
          authIntegration?: { authDetails?: Record<string, unknown> };
      }
    | undefined;

/**
 * How a stored connection signs in. A GitHub connection with no recorded mode
 * is the GitHub App, as everywhere else that reads it.
 */
const storedAuthModeOf = (connection: StoredConnection): string | undefined => {
    const mode = connection?.authIntegration?.authDetails?.authMode;
    if (typeof mode === 'string' && mode) return mode;
    return parsePlatformType(connection?.platform) === PlatformType.GITHUB
        ? AuthMode.OAUTH
        : undefined;
};

/**
 * Why a request naming an existing connection can't be applied to it, or
 * undefined when it can: a credential of another provider, or a token over a
 * connection that signs in with an app or OAuth (which would drop the GitHub
 * App installation or the OAuth grant).
 */
export function credentialUpdateMismatch(
    binding: Pick<CredentialBinding, 'integrationType' | 'authMode'>,
    connection: StoredConnection,
): { reason: string; storedAuthMode?: string } | undefined {
    const requested = parsePlatformType(binding?.integrationType);
    const stored = parsePlatformType(connection?.platform);
    if (requested && stored && requested !== stored) {
        return { reason: 'This Git connection is on another Git provider.' };
    }
    const requestedMode = binding?.authMode ?? AuthMode.OAUTH;
    const storedAuthMode = storedAuthModeOf(connection);
    if (storedAuthMode === AuthMode.OAUTH && requestedMode !== AuthMode.OAUTH) {
        return {
            reason: 'This Git connection signs in with an app or OAuth: reconnect it instead of updating a token.',
            storedAuthMode,
        };
    }
    return undefined;
}

/** The non-secret part of a credential request: what it is bound to. */
export type CredentialBinding = {
    integrationType?: string;
    authMode?: string;
    orgName?: unknown;
    orgUrl?: unknown;
    username?: unknown;
    email?: unknown;
    host?: unknown;
};

/**
 * The bound fields a credential update on an existing connection leaves blank,
 * taken from its stored credential. A field the request gives wins. Only the
 * binding is read, never the request's secret, and no stored secret is copied.
 */
export function storedConnectionFields(
    binding: CredentialBinding,
    connection: StoredConnection,
): Record<string, string> {
    if (!binding?.authMode || binding.authMode === AuthMode.OAUTH) {
        return {};
    }
    const platform = parsePlatformType(binding.integrationType);
    if (!platform || parsePlatformType(connection?.platform) !== platform) {
        return {};
    }
    const stored = connection?.authIntegration?.authDetails;
    const fields = BOUND_FIELDS[platform];
    if (!stored || !fields) {
        return {};
    }

    const kept: Record<string, string> = {};
    for (const field of fields) {
        const value = stored[field];
        if (
            isBlank(binding[field as keyof CredentialBinding]) &&
            typeof value === 'string' &&
            value.trim()
        ) {
            kept[field] = value;
        }
    }
    return kept;
}
