import { Inject, Injectable } from '@nestjs/common';

import { webhookSecretUpgradePolicy } from '@libs/common/utils/webhooks/webhookSignature';
import { CacheService } from '@libs/core/cache/cache.service';
import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';
import { OrganizationAndTeamData } from '@libs/core/infrastructure/config/types/general/organizationAndTeamData';
import { createLogger } from '@libs/core/log/logger';
import {
    AUTH_INTEGRATION_SERVICE_TOKEN,
    IAuthIntegrationService,
} from '@libs/integrations/domain/authIntegrations/contracts/auth-integration.service.contracts';
import { AuthMode } from '@libs/platform/domain/platformIntegrations/enums/codeManagement/authMode.enum';
import { AzureReposService } from '@libs/platform/infrastructure/adapters/services/azureRepos/azureRepos.service';
import { BitbucketService } from '@libs/platform/infrastructure/adapters/services/bitbucket.service';
import { ForgejoService } from '@libs/platform/infrastructure/adapters/services/forgejo.service';
import { GithubService } from '@libs/platform/infrastructure/adapters/services/github/github.service';
import { GitlabService } from '@libs/platform/infrastructure/adapters/services/gitlab.service';

/**
 * Installs the webhook secrets of an integration's repositories the first
 * time it is seen delivering without one, so integrations created before webhooks were
 * signed move over as they are used, with the token they were just used
 * with. Each provider's webhook setup registers the secret and, once every
 * selected repository has it, marks the integration as version 2.
 */
@Injectable()
export class WebhookSecretUpgradeService {
    private readonly logger = createLogger(WebhookSecretUpgradeService.name);

    // An upgrade that fails (an expired token, a repository the token cannot
    // administer) is retried once a day across every worker: it rewrites the
    // hook of every selected repository, which spends the API quota reviews
    // need (Bitbucket allows ~1000 calls an hour).
    private static readonly RETRY_AFTER_MS = 24 * 60 * 60 * 1000;
    // Spares the database a claim on every delivery of an integration this
    // worker already asked for.
    private static readonly LOCAL_SKIP_MS = 60 * 60 * 1000;

    constructor(
        private readonly githubService: GithubService,
        private readonly gitlabService: GitlabService,
        private readonly bitbucketService: BitbucketService,
        private readonly forgejoService: ForgejoService,
        private readonly azureReposService: AzureReposService,
        @Inject(AUTH_INTEGRATION_SERVICE_TOKEN)
        private readonly authIntegrationService: IAuthIntegrationService,
        private readonly cacheService: CacheService,
    ) {}

    /**
     * Starts the upgrade without waiting for it: the delivery that triggered
     * it is processed the same way whether the upgrade succeeds or not.
     * Does nothing until `webhookSecretUpgradePolicy` is switched on.
     */
    request(params: {
        platformType: PlatformType;
        organizationAndTeamData: OrganizationAndTeamData;
        integrationId: string;
        authDetails: { authMode?: string } | undefined;
    }): void {
        if (!webhookSecretUpgradePolicy.enabled) {
            return;
        }
        void this.upgrade(params).catch((error) => {
            this.logger.warn({
                message: 'Could not install the webhook secret',
                context: WebhookSecretUpgradeService.name,
                error,
                metadata: {
                    platformType: params.platformType,
                    integrationId: params.integrationId,
                    organizationAndTeamData: params.organizationAndTeamData,
                },
            });
        });
    }

    /**
     * Marks a GitHub App integration as signed. Its deliveries come from the
     * App, whose secret is set once in the App settings, so a delivery that
     * verified is the proof and there is no webhook to update.
     */
    async markSigned(integrationId: string): Promise<void> {
        await this.authIntegrationService.markWebhooksSigned(integrationId);
    }

    private async upgrade(params: {
        platformType: PlatformType;
        organizationAndTeamData: OrganizationAndTeamData;
        integrationId: string;
        authDetails: { authMode?: string } | undefined;
    }): Promise<void> {
        const { platformType, organizationAndTeamData, integrationId } = params;

        if (!this.hasOwnWebhooks(platformType, params.authDetails)) {
            return;
        }

        const key = `webhook-secret-upgrade:${integrationId}`;
        if (await this.cacheService.getFromCache(key)) {
            return;
        }
        await this.cacheService.addToCache(
            key,
            true,
            WebhookSecretUpgradeService.LOCAL_SKIP_MS,
        );

        // Another worker, or this one before a restart, may have run it.
        const claimed = await this.authIntegrationService.claimWebhookUpgrade(
            integrationId,
            WebhookSecretUpgradeService.RETRY_AFTER_MS,
        );
        if (!claimed) {
            return;
        }

        switch (platformType) {
            case PlatformType.GITHUB:
                await this.githubService.createPullRequestWebhook({
                    organizationAndTeamData,
                });
                break;
            case PlatformType.GITLAB:
                await this.gitlabService.createMergeRequestWebhook({
                    organizationAndTeamData,
                });
                break;
            case PlatformType.BITBUCKET:
                await this.bitbucketService.createWebhook(
                    organizationAndTeamData,
                );
                break;
            case PlatformType.FORGEJO:
                await this.forgejoService.createPullRequestWebhook({
                    organizationAndTeamData,
                });
                break;
            case PlatformType.AZURE_REPOS:
                await this.azureReposService.createWebhook(
                    organizationAndTeamData,
                );
                break;
        }

        this.logger.log({
            // The provider calls above log their own failures and mark the
            // integration signed only when every repository's hook was set,
            // so this line says the attempt ended, not that it worked.
            message: 'Webhook secret installation attempt ended',
            context: WebhookSecretUpgradeService.name,
            metadata: { platformType, integrationId, organizationAndTeamData },
        });
    }

    /**
     * Whether Kodus created the integration's webhooks itself. A GitHub App
     * delivers through the App.
     */
    private hasOwnWebhooks(
        platformType: PlatformType,
        authDetails: { authMode?: string } | undefined,
    ): boolean {
        switch (platformType) {
            case PlatformType.GITHUB:
                return authDetails?.authMode === AuthMode.TOKEN;
            case PlatformType.GITLAB:
            case PlatformType.BITBUCKET:
            case PlatformType.FORGEJO:
            case PlatformType.AZURE_REPOS:
                return true;
            default:
                return false;
        }
    }
}
