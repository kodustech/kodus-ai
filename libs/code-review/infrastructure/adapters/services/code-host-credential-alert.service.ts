import { Inject, Injectable } from '@nestjs/common';

import { PlatformType } from '@libs/core/domain/enums';
import { OrganizationAndTeamData } from '@libs/core/infrastructure/config/types/general/organizationAndTeamData';
import { createLogger } from '@libs/core/log/logger';
import {
    Claim,
    DistributedLockService,
} from '@libs/core/workflow/infrastructure/distributed-lock.service';
import {
    IIntegrationService,
    INTEGRATION_SERVICE_TOKEN,
} from '@libs/integrations/domain/integrations/contracts/integration.service.contracts';
import { NotificationService } from '@libs/notifications/application/notification.service';
import { NotificationEvent } from '@libs/notifications/domain/catalog/events';
import { AuthMode } from '@libs/platform/domain/platformIntegrations/enums/codeManagement/authMode.enum';

/**
 * One notice a day per connection and status while the refusal lasts; a 403
 * can be one repository's, so it is counted per repository.
 */
export const CODE_HOST_CREDENTIAL_ALERT_WINDOW_MS = 24 * 60 * 60 * 1000;

const PLATFORM_LABELS: Partial<Record<PlatformType, string>> = {
    [PlatformType.GITHUB]: 'GitHub',
    [PlatformType.GITLAB]: 'GitLab',
    [PlatformType.BITBUCKET]: 'Bitbucket',
    [PlatformType.AZURE_REPOS]: 'Azure Repos',
    [PlatformType.FORGEJO]: 'Forgejo',
};

/** The host's name as users know it, e.g. "Bitbucket". */
export const codeHostLabel = (platformType: PlatformType): string =>
    PLATFORM_LABELS[platformType] ?? platformType ?? 'The Git provider';

/** Whose credential the host refused; `unknown` when its record can't be read. */
type CredentialOwner = 'kodus' | 'customer' | 'unknown';

export type CodeHostCredentialRefusalReport = {
    organizationAndTeamData: OrganizationAndTeamData;
    platformType: PlatformType;
    status: 401 | 403;
    repository?: { id?: string; name?: string; fullName?: string };
    prNumber?: number;
    prUrl?: string;
    /** The pipeline stage whose host call was refused. */
    stage: string;
};

/**
 * A review found the git host refusing the stored credential. Every review of
 * the connection is skipped until someone reconnects it, and nothing can be
 * posted on the PR with that credential, so the owners are told here.
 */
@Injectable()
export class CodeHostCredentialAlertService {
    private readonly logger = createLogger(CodeHostCredentialAlertService.name);

    constructor(
        @Inject(INTEGRATION_SERVICE_TOKEN)
        private readonly integrationService: IIntegrationService,
        private readonly notificationService: NotificationService,
        // Shared by every worker process, unlike the in-memory cache.
        private readonly locks: DistributedLockService,
    ) {}

    /** Never throws: a failed notice must not change the review's outcome. */
    async report(input: CodeHostCredentialRefusalReport): Promise<void> {
        const {
            organizationAndTeamData,
            platformType,
            status,
            repository,
            prNumber,
            prUrl,
            stage,
        } = input;
        const organizationId = organizationAndTeamData?.organizationId;
        if (!organizationId) {
            return;
        }

        const metadata = {
            organizationAndTeamData,
            platform: platformType,
            status,
            repositoryId: repository?.id,
            prNumber,
            stage,
            reason: 'code_host_credential_rejected',
        };

        try {
            const integrationId = await this.connectionOf(input);
            const credentialOwner = await this.credentialOwnerOf(
                input,
                integrationId,
            );

            if (credentialOwner === 'kodus') {
                // The GitHub App authenticates with Kodus's own key: the
                // customer has nothing to reconnect.
                this.logger.error({
                    message:
                        'GitHub rejected the GitHub App credential Kodus holds',
                    context: CodeHostCredentialAlertService.name,
                    metadata: {
                        ...metadata,
                        integrationId,
                        credentialOwner,
                        notified: false,
                    },
                });
                return;
            }

            const claimKey = [
                'notif:code_host_credential_rejected',
                organizationId,
                integrationId ?? organizationAndTeamData.teamId,
                platformType,
                status,
                ...(status === 403 && repository
                    ? [repository.id ?? repository.fullName ?? repository.name]
                    : []),
            ].join(':');
            let claim: Claim | null = null;
            let notified: boolean;
            try {
                claim = await this.locks.claim(
                    claimKey,
                    CODE_HOST_CREDENTIAL_ALERT_WINDOW_MS,
                );
                notified = claim !== null;
            } catch (error) {
                // A duplicate notice beats none for a critical event.
                this.logger.warn({
                    message:
                        'Could not claim the notice window of a rejected credential; telling the owners anyway',
                    context: CodeHostCredentialAlertService.name,
                    error,
                    metadata: { ...metadata, integrationId, claimKey },
                });
                notified = true;
            }

            if (notified) {
                const { platform, credentialKind } =
                    await this.connectionNoticeOf(input, integrationId);
                try {
                    await this.notificationService.emit({
                        event: NotificationEvent.CODE_HOST_CREDENTIAL_REJECTED,
                        organizationId,
                        teamId: organizationAndTeamData.teamId,
                        payload: {
                            platform,
                            httpStatus: status,
                            repoName: repository?.fullName ?? repository?.name,
                            prUrl,
                            integrationId,
                            ...(credentialKind && { credentialKind }),
                        },
                    });
                } catch (error) {
                    // Nothing was written: the next refusal must try again.
                    await claim?.release().catch(() => false);
                    throw error;
                }
            }

            this.logger.warn({
                message: 'Code host rejected the credential',
                context: CodeHostCredentialAlertService.name,
                metadata: {
                    ...metadata,
                    integrationId,
                    credentialOwner,
                    notified,
                },
            });
        } catch (error) {
            this.logger.error({
                message:
                    'Could not tell the owners that the code host rejected the credential',
                context: CodeHostCredentialAlertService.name,
                error,
                metadata,
            });
        }
    }

    /** The connection the PR routed to; undefined when it can't be told. */
    private async connectionOf(
        input: CodeHostCredentialRefusalReport,
    ): Promise<string | undefined> {
        try {
            const resolved =
                await this.integrationService.resolveCodeManagementConnection(
                    input.organizationAndTeamData,
                    {
                        platform: input.platformType,
                        repository: input.repository,
                    },
                );
            return resolved?.integration?.uuid;
        } catch (error) {
            this.logger.warn({
                message:
                    'Could not resolve the connection of a rejected credential',
                context: CodeHostCredentialAlertService.name,
                error,
                metadata: {
                    organizationAndTeamData: input.organizationAndTeamData,
                    platform: input.platformType,
                },
            });
            return undefined;
        }
    }

    /**
     * What the notice says about the connection, from its auth record: the
     * host (a Bitbucket connection with a server of its own is Data Center,
     * one without is Cloud), and whether its credential is the customer's to
     * update or an app installation or OAuth grant to reconnect, as Settings
     * → Git offers it. A record that can't be read names neither.
     */
    private async connectionNoticeOf(
        input: CodeHostCredentialRefusalReport,
        integrationId: string | undefined,
    ): Promise<{ platform: string; credentialKind?: 'token' | 'app' }> {
        const unknown = { platform: codeHostLabel(input.platformType) };
        let authDetails: { host?: string; authMode?: AuthMode } | undefined;
        try {
            authDetails = await this.integrationService.getPlatformAuthDetails<{
                host?: string;
                authMode?: AuthMode;
            }>(
                { ...input.organizationAndTeamData, integrationId },
                input.platformType,
            );
        } catch (error) {
            this.logger.warn({
                message:
                    'Could not read the connection of a rejected credential',
                context: CodeHostCredentialAlertService.name,
                error,
                metadata: {
                    organizationAndTeamData: input.organizationAndTeamData,
                    platform: input.platformType,
                    integrationId,
                },
            });
            return unknown;
        }
        if (!authDetails) {
            return unknown;
        }

        const { authMode } = authDetails;
        switch (input.platformType) {
            case PlatformType.BITBUCKET:
                return {
                    platform: authDetails.host?.trim()
                        ? 'Bitbucket Data Center'
                        : 'Bitbucket Cloud',
                    credentialKind: 'token',
                };
            case PlatformType.GITHUB:
                return {
                    ...unknown,
                    credentialKind:
                        authMode === AuthMode.TOKEN ? 'token' : 'app',
                };
            case PlatformType.GITLAB:
            case PlatformType.FORGEJO:
                return {
                    ...unknown,
                    credentialKind:
                        authMode === AuthMode.OAUTH ? 'app' : 'token',
                };
            default:
                return { ...unknown, credentialKind: 'token' };
        }
    }

    /**
     * Only a 401 on a GitHub App connection is Kodus's own key; a 403 there is
     * the installation being suspended or narrowed, which the customer fixes.
     * GitHub connections default to the App when no mode was recorded, but a
     * record that can't be read is not known, and the owners are told.
     */
    private async credentialOwnerOf(
        input: CodeHostCredentialRefusalReport,
        integrationId: string | undefined,
    ): Promise<CredentialOwner> {
        if (
            input.platformType !== PlatformType.GITHUB ||
            input.status !== 401
        ) {
            return 'customer';
        }
        let authDetails: { authMode?: AuthMode } | undefined;
        try {
            authDetails = await this.integrationService.getPlatformAuthDetails<{
                authMode?: AuthMode;
            }>(
                { ...input.organizationAndTeamData, integrationId },
                PlatformType.GITHUB,
            );
        } catch (error) {
            this.logger.warn({
                message:
                    'Could not read the auth mode of a rejected GitHub credential',
                context: CodeHostCredentialAlertService.name,
                error,
                metadata: {
                    organizationAndTeamData: input.organizationAndTeamData,
                    integrationId,
                },
            });
            return 'unknown';
        }
        if (!authDetails) {
            return 'unknown';
        }
        return (authDetails.authMode ?? AuthMode.OAUTH) === AuthMode.OAUTH
            ? 'kodus'
            : 'customer';
    }
}
