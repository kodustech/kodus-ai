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

/**
 * The request of a credential update on an existing connection, with each
 * bound field it leaves blank taken from the stored credential. A field the
 * request gives wins. Secrets are never copied.
 */
export function withStoredConnectionFields<
    P extends { integrationType?: string; authMode?: string },
>(
    params: P,
    connection:
        | {
              platform?: string;
              authIntegration?: { authDetails?: Record<string, unknown> };
          }
        | undefined,
): P {
    if (!params?.authMode || params.authMode === AuthMode.OAUTH) {
        return params;
    }
    const platform = parsePlatformType(params.integrationType);
    if (!platform || parsePlatformType(connection?.platform) !== platform) {
        return params;
    }
    const stored = connection?.authIntegration?.authDetails;
    const fields = BOUND_FIELDS[platform];
    if (!stored || !fields) {
        return params;
    }

    const kept: Record<string, unknown> = {};
    for (const field of fields) {
        const value = stored[field];
        if (
            isBlank((params as Record<string, unknown>)[field]) &&
            typeof value === 'string' &&
            value.trim()
        ) {
            kept[field] = value;
        }
    }
    return { ...params, ...kept };
}
