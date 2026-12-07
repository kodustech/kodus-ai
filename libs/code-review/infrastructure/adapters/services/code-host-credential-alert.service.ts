import { Inject, Injectable } from '@nestjs/common';

import { PlatformType } from '@libs/core/domain/enums';
import { OrganizationAndTeamData } from '@libs/core/infrastructure/config/types/general/organizationAndTeamData';
import { createLogger } from '@libs/core/log/logger';
import {
    IIntegrationService,
    INTEGRATION_SERVICE_TOKEN,
} from '@libs/integrations/domain/integrations/contracts/integration.service.contracts';
import { NotificationRateLimiter } from '@libs/notifications/application/notification-rate-limiter.service';
import { NotificationService } from '@libs/notifications/application/notification.service';
import { NotificationEvent } from '@libs/notifications/domain/catalog/events';
import { AuthMode } from '@libs/platform/domain/platformIntegrations/enums/codeManagement/authMode.enum';

/** One notice per connection a day while its credential stays rejected. */
export const CODE_HOST_CREDENTIAL_ALERT_COOLDOWN_SECONDS = 24 * 60 * 60;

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
        private readonly rateLimiter: NotificationRateLimiter,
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

            if (await this.isKodusCredential(input, integrationId)) {
                // The GitHub App authenticates with Kodus's own key: the
                // customer has nothing to reconnect.
                this.logger.error({
                    message:
                        'GitHub rejected the GitHub App credential Kodus holds',
                    context: CodeHostCredentialAlertService.name,
                    metadata: {
                        ...metadata,
                        integrationId,
                        kodusCredential: true,
                        notified: false,
                    },
                });
                return;
            }

            const notified = await this.rateLimiter.shouldEmit(
                `notif-rate:code_host_credential_rejected:${organizationId}:${integrationId ?? organizationAndTeamData.teamId}:${platformType}`,
                CODE_HOST_CREDENTIAL_ALERT_COOLDOWN_SECONDS,
            );

            if (notified) {
                await this.notificationService.emit({
                    event: NotificationEvent.CODE_HOST_CREDENTIAL_REJECTED,
                    organizationId,
                    payload: {
                        platform: codeHostLabel(platformType),
                        httpStatus: status,
                        repoName: repository?.fullName ?? repository?.name,
                        prUrl,
                        integrationId,
                    },
                });
            }

            this.logger.warn({
                message: 'Code host rejected the credential',
                context: CodeHostCredentialAlertService.name,
                metadata: { ...metadata, integrationId, notified },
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
     * A 401 on a GitHub App connection. A 403 there is the installation being
     * suspended or narrowed, which the customer fixes. GitHub connections
     * default to the App when no mode was recorded.
     */
    private async isKodusCredential(
        input: CodeHostCredentialRefusalReport,
        integrationId: string | undefined,
    ): Promise<boolean> {
        if (
            input.platformType !== PlatformType.GITHUB ||
            input.status !== 401
        ) {
            return false;
        }
        const authDetails =
            await this.integrationService.getPlatformAuthDetails<{
                authMode?: AuthMode;
            }>(
                { ...input.organizationAndTeamData, integrationId },
                PlatformType.GITHUB,
            );
        return (authDetails?.authMode ?? AuthMode.OAUTH) === AuthMode.OAUTH;
    }
}
