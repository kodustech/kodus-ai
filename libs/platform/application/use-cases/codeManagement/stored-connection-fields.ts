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
    connection:
        | {
              platform?: string;
              authIntegration?: { authDetails?: Record<string, unknown> };
          }
        | undefined,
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
