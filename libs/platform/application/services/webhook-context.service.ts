import { createLogger } from '@libs/core/log/logger';
import { Inject, Injectable } from '@nestjs/common';
import {
    IIntegrationConfigService,
    INTEGRATION_CONFIG_SERVICE_TOKEN,
} from '@libs/integrations/domain/integrationConfigs/contracts/integration-config.service.contracts';
import { IntegrationConfigKey } from '@libs/core/domain/enums/Integration-config-key.enum';
import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';
import { OrganizationAndTeamData } from '@libs/core/infrastructure/config/types/general/organizationAndTeamData';
import {
    ITeamAutomationService,
    TEAM_AUTOMATION_SERVICE_TOKEN,
} from '@libs/automation/domain/teamAutomation/contracts/team-automation.service';
import {
    AUTOMATION_SERVICE_TOKEN,
    IAutomationService,
} from '@libs/automation/domain/automation/contracts/automation.service';
import { AutomationType } from '@libs/automation/domain/automation/enum/automation-type';
import {
    dataCenterConfigsForWebhook,
    type DataCenterRepository,
    normalizeHost,
    storedHostOf,
    webhookConfigsOfInstance,
} from '@libs/common/utils/webhooks/webhook-source-host';

export type WebhookDisambiguator = {
    /**
     * Host of the instance that sent the webhook (e.g. `gitlab-c.example`).
     * GitLab, Forgejo and GitHub Enterprise Server number repositories per
     * instance, so only a config on this host may take the webhook
     * (`webhookConfigsOfInstance`).
     */
    host?: string;
    /**
     * `owner/repo` the webhook names. Resolves the repository when a config
     * lists no repository URL and Kodus reaches the instance at another
     * address than the one in the payload.
     */
    repositoryFullName?: string;
    /**
     * Bitbucket Data Center's project key and slug: its payloads carry no
     * URL, and it numbers repositories per server.
     */
    dataCenterRepository?: DataCenterRepository;
};

@Injectable()
export class WebhookContextService {
    private readonly logger = createLogger(WebhookContextService.name);

    constructor(
        @Inject(INTEGRATION_CONFIG_SERVICE_TOKEN)
        private readonly integrationConfigService: IIntegrationConfigService,
        @Inject(TEAM_AUTOMATION_SERVICE_TOKEN)
        private readonly teamAutomationService: ITeamAutomationService,
        @Inject(AUTOMATION_SERVICE_TOKEN)
        private readonly automationService: IAutomationService,
    ) {}

    private async connectedConfigs(platformType: PlatformType, repositoryId: string, disambiguator?: WebhookDisambiguator) {
        const configs =
            await this.integrationConfigService.findIntegrationConfigWithTeams(
                IntegrationConfigKey.REPOSITORIES,
                repositoryId,
                platformType,
            );

        if (!configs?.length) {
            return [];
        }

        const candidates =
            platformType === PlatformType.FORGEJO ||
            platformType === PlatformType.GITLAB ||
            platformType === PlatformType.GITHUB
                ? webhookConfigsOfInstance(platformType, configs, {
                      ...disambiguator,
                      repositoryId,
                  })
                : platformType === PlatformType.BITBUCKET &&
                    disambiguator?.dataCenterRepository
                  ? dataCenterConfigsForWebhook(configs, {
                        ...disambiguator.dataCenterRepository,
                        repositoryId,
                    })
                  : this.disambiguateConfigs(configs, disambiguator);

        if (!candidates.length) {
            // GitLab and Forgejo repository ids are per instance: no config
            // found is on the sending host or keeps the same `owner/repo`.
            // Both sides are logged, so an instance stored at another address
            // than the one in its URLs, whose repository was also renamed,
            // shows up here.
            this.logger.warn({
                message:
                    'Webhook ignored: the repository id is connected only on other instances',
                context: WebhookContextService.name,
                metadata: {
                    platformType,
                    repositoryId,
                    host: disambiguator?.host,
                    repositoryFullName: disambiguator?.repositoryFullName,
                    connected: configs.map((config) => ({
                        organizationId: config?.team?.organization?.uuid,
                        host: storedHostOf(config),
                        repositoryFullName: (config?.configValue ?? []).find(
                            (repository: any) =>
                                String(repository?.id) === repositoryId,
                        )?.name,
                    })),
                },
            });
            return [];
        }

        return candidates;
    }

    /** A configuration repository needs a connection, independently of code review automation. */
    async getRuntimePushContext(platformType: PlatformType, repositoryId: string, disambiguator?: WebhookDisambiguator) {
        const candidates = await this.connectedConfigs(platformType, repositoryId, disambiguator);
        if (candidates.length !== 1) return null;
        const { team, integration } = candidates[0];
        if (!team?.organization?.uuid || !team.uuid || !integration?.uuid) return null;
        return { organizationAndTeamData: {
            organizationId: team.organization.uuid, teamId: team.uuid, integrationId: integration.uuid,
        } };
    }

    /**
     * Retrieves the organization, team, and active automation context.
     */
    async getContext(
        platformType: PlatformType,
        repositoryId: string,
        disambiguator?: WebhookDisambiguator,
    ): Promise<{
        organizationAndTeamData: OrganizationAndTeamData;
        teamAutomationId: string;
        botUsername?: string;
    } | null> {
        const candidates = await this.connectedConfigs(platformType, repositoryId, disambiguator);
        if (!candidates.length) return null;

        const automations = await this.automationService.find({
            automationType: AutomationType.AUTOMATION_CODE_REVIEW,
        });
        const automation = automations?.[0];

        if (!automation) {
            // The repository is connected but no code review automation exists
            // in the system at all — a setup/seed problem, not a per-team one.
            this.logger.warn({
                message:
                    'Webhook ignored: no code review automation is registered in the system',
                context: WebhookContextService.name,
                metadata: { platformType, repositoryId },
            });
            return null;
        }

        const candidateTeamIds: string[] = [];
        const reviewDisabledConnectionIds: string[] = [];

        for (const config of candidates) {
            if (!config?.team?.organization?.uuid || !config?.team?.uuid) {
                continue;
            }

            candidateTeamIds.push(config.team.uuid);

            if (config?.integration?.reviewEnabled === false) {
                reviewDisabledConnectionIds.push(config.integration.uuid);
                continue;
            }

            const teamAutomations = await this.teamAutomationService.find({
                automation: { uuid: automation.uuid },
                status: true,
                team: { uuid: config.team.uuid },
            });

            if (teamAutomations?.length > 0) {
                return {
                    organizationAndTeamData: {
                        organizationId: config.team.organization.uuid,
                        teamId: config.team.uuid,
                        integrationId: config?.integration?.uuid,
                    },
                    teamAutomationId: teamAutomations[0].uuid,
                    botUsername:
                        config?.integration?.authIntegration?.authDetails
                            ?.botUsername || undefined,
                };
            }
        }

        // The repository is connected (integration configs were found) but no
        // candidate team has an ACTIVE code review automation. This is the
        // silent-drop path — e.g. a webhook arriving right after onboarding
        // before the team_automation row is active. Log it so the gap is
        // observable instead of vanishing without a trace.
        this.logger.warn({
            message:
                'Webhook ignored: repository is connected but no team has an active code review automation',
            context: WebhookContextService.name,
            metadata: {
                platformType,
                repositoryId,
                candidateTeamIds,
                reviewDisabledConnectionIds,
            },
        });

        return null;
    }

    /**
     * Narrow the candidate configs using provider-specific signals from the
     * webhook payload. Falls back to the original list whenever the filter
     * cannot uniquely identify a single config — never worse than current
     * behaviour, only strictly better when we can be sure.
     */
    private disambiguateConfigs(
        configs: any[],
        disambiguator?: WebhookDisambiguator,
    ): any[] {
        if (configs.length <= 1) {
            return configs;
        }

        const targetHost = normalizeHost(disambiguator?.host);
        if (!targetHost) {
            return configs;
        }

        const configHosts = configs.map((c) =>
            normalizeHost(c?.integration?.authIntegration?.authDetails?.host),
        );

        // If any candidate is missing a host (legacy data, never written),
        // we cannot trust the comparison: a config without host would be
        // silently excluded and we might pick the wrong one. Fall back to
        // current behaviour rather than risk routing the webhook elsewhere.
        if (configHosts.some((h) => !h)) {
            return configs;
        }

        const filtered = configs.filter(
            (_, i) => configHosts[i] === targetHost,
        );

        return filtered.length === 1 ? filtered : configs;
    }
}
