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
import {
    SIGNED_WEBHOOK_VERSION,
    WebhookSignature,
    WebhookSignatureStatus,
    verifyWebhookSignature,
    webhookSignaturePolicy,
    webhookVersionOf,
} from '@libs/common/utils/webhooks/webhookSignature';
import { AuthMode } from '@libs/platform/domain/platformIntegrations/enums/codeManagement/authMode.enum';

import { WebhookSecretUpgradeService } from './webhook-secret-upgrade.service';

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

export type WebhookContextOptions = WebhookDisambiguator & {
    /**
     * What the delivery carried to prove where it came from; null when it
     * carried nothing. Required so no caller can resolve a delivery without
     * passing it on.
     */
    signature: WebhookSignature | null | undefined;
};

type SignatureVerdict = {
    integrationId: string;
    version: number;
    status: WebhookSignatureStatus;
    accepted: boolean;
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
        private readonly webhookSecretUpgradeService: WebhookSecretUpgradeService,
    ) {}

    /**
     * The integrations a delivery may resolve to: the ones that hold the
     * repository on the instance that sent it, and that accept what the
     * delivery carried to prove where it came from.
     */
    private async connectedConfigs(
        platformType: PlatformType,
        repositoryId: string,
        options: WebhookContextOptions,
    ) {
        const none = {
            candidates: [],
            verdicts: new Map<unknown, SignatureVerdict>(),
        };
        const configs =
            await this.integrationConfigService.findIntegrationConfigWithTeams(
                IntegrationConfigKey.REPOSITORIES,
                repositoryId,
                platformType,
            );

        if (!configs?.length) {
            return none;
        }

        const onInstance =
            platformType === PlatformType.FORGEJO ||
            platformType === PlatformType.GITLAB ||
            platformType === PlatformType.GITHUB
                ? webhookConfigsOfInstance(platformType, configs, {
                      ...options,
                      repositoryId,
                  })
                : platformType === PlatformType.BITBUCKET &&
                    options?.dataCenterRepository
                  ? dataCenterConfigsForWebhook(configs, {
                        ...options.dataCenterRepository,
                        repositoryId,
                    })
                  : this.disambiguateConfigs(configs, options);

        if (!onInstance.length) {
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
                    host: options?.host,
                    repositoryFullName: options?.repositoryFullName,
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
            return none;
        }

        // An integration that refuses the delivery is never a candidate: with
        // a repository connected in two organizations, an unverified delivery must
        // not resolve to the one that signs.
        const verdicts = new Map(
            onInstance.map((config) => [
                config,
                this.judgeSignature(
                    platformType,
                    repositoryId,
                    config,
                    options?.signature,
                ),
            ]),
        );
        const candidates = onInstance.filter(
            (config) => verdicts.get(config).accepted,
        );

        return { candidates, verdicts };
    }

    /** A configuration repository needs a connection, independently of code review automation. */
    async getRuntimePushContext(
        platformType: PlatformType,
        repositoryId: string,
        options: WebhookContextOptions,
    ) {
        const { candidates } = await this.connectedConfigs(
            platformType,
            repositoryId,
            options,
        );
        if (candidates.length !== 1) return null;
        const { team, integration } = candidates[0];
        if (!team?.organization?.uuid || !team.uuid || !integration?.uuid)
            return null;
        return {
            organizationAndTeamData: {
                organizationId: team.organization.uuid,
                teamId: team.uuid,
                integrationId: integration.uuid,
            },
        };
    }

    /**
     * Retrieves the organization, team, and active automation context.
     */
    async getContext(
        platformType: PlatformType,
        repositoryId: string,
        options: WebhookContextOptions,
    ): Promise<{
        organizationAndTeamData: OrganizationAndTeamData;
        teamAutomationId: string;
        botUsername?: string;
    } | null> {
        const { candidates, verdicts } = await this.connectedConfigs(
            platformType,
            repositoryId,
            options,
        );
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
                const organizationAndTeamData = {
                    organizationId: config.team.organization.uuid,
                    teamId: config.team.uuid,
                    integrationId: config?.integration?.uuid,
                };

                this.moveTowardsSignedWebhooks(
                    platformType,
                    config,
                    organizationAndTeamData,
                    verdicts.get(config),
                    options?.signature,
                );

                return {
                    organizationAndTeamData,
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
     * For paths that find the integration on their own instead of through
     * `getContext`: whether the integration that will act on the delivery
     * accepts it. Without one, or when it is not among the repository's
     * integrations, every integration of the repository must accept it. With
     * no integration at all, nothing accepts it.
     */
    async acceptsDelivery(
        platformType: PlatformType,
        repositoryId: string,
        options: Pick<WebhookContextOptions, 'signature'> & {
            integrationId?: string;
        },
    ): Promise<boolean> {
        const configs =
            (await this.integrationConfigService.findIntegrationConfigWithTeams(
                IntegrationConfigKey.REPOSITORIES,
                repositoryId,
                platformType,
            )) ?? [];
        const acting = configs.filter(
            (config) =>
                options?.integrationId &&
                config?.integration?.uuid === options.integrationId,
        );

        // No integration of an active team holds the repository, so none can
        // vouch for the delivery.
        if (!configs.length) {
            this.logger.warn({
                message: webhookSignaturePolicy.enforced
                    ? 'Webhook delivery refused: no integration to check it against'
                    : 'Webhook delivery would be refused: no integration to check it against',
                context: WebhookContextService.name,
                metadata: {
                    platformType,
                    repositoryId,
                    integrationId: options?.integrationId,
                },
            });
            return !webhookSignaturePolicy.enforced;
        }

        return (acting.length ? acting : configs).every(
            (config) =>
                this.judgeSignature(
                    platformType,
                    repositoryId,
                    config,
                    options?.signature,
                ).accepted,
        );
    }

    /**
     * Version 1 accepts anything, as before signing existed. Version 2 accepts
     * only a delivery that verifies, and only once enforcement is on; until
     * then a refusal is logged and the delivery goes through.
     */
    private judgeSignature(
        platformType: PlatformType,
        repositoryId: string,
        config: any,
        signature: WebhookSignature | null | undefined,
    ): SignatureVerdict {
        const integrationId: string = config?.integration?.uuid;
        const authDetails = config?.integration?.authIntegration?.authDetails;
        const version = webhookVersionOf(authDetails);
        const status = verifyWebhookSignature(signature, {
            platformType,
            // Azure DevOps scopes a repository by its organization.
            host:
                platformType === PlatformType.AZURE_REPOS
                    ? authDetails?.orgName
                    : authDetails?.host,
            repositoryId,
        });
        const refused = version >= SIGNED_WEBHOOK_VERSION && status !== 'valid';
        const accepted = !refused || !webhookSignaturePolicy.enforced;

        if (status !== 'valid') {
            const log = {
                message: refused
                    ? accepted
                        ? 'Webhook delivery would be refused: signature does not verify'
                        : 'Webhook delivery refused: signature does not verify'
                    : 'Webhook delivery without a verified signature',
                context: WebhookContextService.name,
                metadata: {
                    platformType,
                    repositoryId,
                    integrationId,
                    organizationId: config?.team?.organization?.uuid,
                    webhookVersion: version,
                    signatureStatus: status,
                },
            };
            if (refused) {
                this.logger.warn(log);
            } else {
                this.logger.log(log);
            }
        }

        return { integrationId, version, status, accepted };
    }

    /**
     * Moves a version-1 integration towards version 2 once it is used: its
     * webhooks get the secret when a delivery arrives without one, and a
     * GitHub App integration is marked on its first delivery the App signed.
     */
    private moveTowardsSignedWebhooks(
        platformType: PlatformType,
        config: any,
        organizationAndTeamData: OrganizationAndTeamData,
        verdict: SignatureVerdict,
        signature: WebhookSignature | null | undefined,
    ): void {
        if (
            !verdict?.integrationId ||
            verdict.version >= SIGNED_WEBHOOK_VERSION
        ) {
            return;
        }

        const authDetails = config?.integration?.authIntegration?.authDetails;

        if (
            verdict.status === 'valid' &&
            signature?.kind === 'github-app' &&
            authDetails?.authMode !== AuthMode.TOKEN
        ) {
            void this.webhookSecretUpgradeService
                .markSigned(verdict.integrationId)
                .catch((error) =>
                    this.logger.warn({
                        message: 'Could not mark the integration as signed',
                        context: WebhookContextService.name,
                        error,
                        metadata: { integrationId: verdict.integrationId },
                    }),
                );
            return;
        }

        if (verdict.status !== 'valid') {
            this.webhookSecretUpgradeService.request({
                platformType,
                organizationAndTeamData,
                integrationId: verdict.integrationId,
                authDetails,
            });
        }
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
