import { Inject, Injectable } from '@nestjs/common';

import { IntegrationConfigKey } from '@libs/core/domain/enums/Integration-config-key.enum';
import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';
import { OrganizationAndTeamData } from '@libs/core/infrastructure/config/types/general/organizationAndTeamData';
import { createLogger } from '@libs/core/log/logger';
import {
    type Claim,
    DistributedLockService,
} from '@libs/core/workflow/infrastructure/distributed-lock.service';
import {
    IIntegrationConfigService,
    INTEGRATION_CONFIG_SERVICE_TOKEN,
} from '@libs/integrations/domain/integrationConfigs/contracts/integration-config.service.contracts';
import { Repositories } from '@libs/platform/domain/platformIntegrations/types/codeManagement/repositories.type';
import { WebhookSetupResult } from '@libs/platform/domain/platformIntegrations/types/codeManagement/webhook-setup.type';
import { CodeManagementService } from '@libs/platform/infrastructure/adapters/services/codeManagement.service';

/**
 * Names the set of events Kodus's repository hook subscribes to. Change it
 * when a host's hook gains an event, so each existing hook is set up again.
 */
const HOOK_EVENTS_REVISION = 'approval-recheck';

/**
 * The hosts whose hook gained an event in this revision. Forgejo's hook
 * already had label changes: its `pull_request` event covers them.
 */
const UPGRADED_PLATFORMS: ReadonlySet<PlatformType> = new Set([
    PlatformType.GITHUB,
    PlatformType.BITBUCKET,
]);

/** Setting a hook up is idempotent: this only bounds the host calls. */
const UPGRADE_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

const transient = (result: WebhookSetupResult) =>
    !!result.rateLimited || !!result.deferred || result.notAttempted.length > 0;

/**
 * A hook created before Kodus subscribed to an event never gets it on its
 * own: hooks are set up when repositories are selected. A review of the
 * repository brings its hook up to date, at most once per window.
 */
@Injectable()
export class RepositoryWebhookUpgradeService {
    private readonly logger = createLogger(
        RepositoryWebhookUpgradeService.name,
    );

    constructor(
        private readonly codeManagementService: CodeManagementService,
        @Inject(INTEGRATION_CONFIG_SERVICE_TOKEN)
        private readonly integrationConfigService: IIntegrationConfigService,
        private readonly locks: DistributedLockService,
    ) {}

    /** Never throws. */
    async upgradeOnce(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        platformType: PlatformType;
        repositoryId: string;
    }): Promise<void> {
        const { organizationAndTeamData, platformType, repositoryId } = params;
        const organizationId = organizationAndTeamData?.organizationId;
        if (
            !UPGRADED_PLATFORMS.has(platformType) ||
            !repositoryId ||
            !organizationId
        ) {
            return;
        }

        const metadata = {
            organizationId,
            teamId: organizationAndTeamData.teamId,
            platformType,
            repositoryId,
            revision: HOOK_EVENTS_REVISION,
        };
        let claim: Claim | null;
        try {
            claim = await this.locks.claim(
                `REPOSITORY_HOOK_EVENTS:${HOOK_EVENTS_REVISION}:${platformType}:${organizationId}:${repositoryId}`,
                UPGRADE_WINDOW_MS,
            );
        } catch (error) {
            this.logger.warn({
                message: `Could not tell whether repository ${repositoryId}'s webhook is up to date`,
                context: RepositoryWebhookUpgradeService.name,
                error,
                metadata,
            });
            return;
        }
        if (!claim) return;

        try {
            const repositories =
                await this.integrationConfigService.findIntegrationConfigFormatted<
                    Repositories[]
                >(IntegrationConfigKey.REPOSITORIES, organizationAndTeamData);
            const repository = (
                Array.isArray(repositories) ? repositories : []
            ).find((candidate) => String(candidate?.id) === repositoryId);
            if (!repository) {
                await claim.release();
                return;
            }

            const result =
                await this.codeManagementService.ensureRepositoryWebhooks(
                    { organizationAndTeamData, repositories: [repository] },
                    platformType,
                );
            if (transient(result)) {
                await claim.release();
            }
            // The kind, not the reason: the reason quotes the host's reply.
            const failure = result.failed[repositoryId];
            this.logger.log({
                message: failure
                    ? `Repository ${repositoryId}'s webhook could not be brought up to date (${failure.kind})`
                    : `Repository ${repositoryId}'s webhook is up to date`,
                context: RepositoryWebhookUpgradeService.name,
                metadata: {
                    ...metadata,
                    managedByApp: !!result.managedByApp,
                    failureKind: failure?.kind,
                    retryNextReview: transient(result),
                },
            });
        } catch (error) {
            await claim.release().catch(() => undefined);
            this.logger.warn({
                message: `Could not bring repository ${repositoryId}'s webhook up to date`,
                context: RepositoryWebhookUpgradeService.name,
                error,
                metadata,
            });
        }
    }
}
