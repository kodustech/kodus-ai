import {
    ConnectionBillingService,
    NEXT_CONNECTION,
    PrimaryHandover,
} from '@libs/platform/application/services/billing/connection-billing.service';
import { createLogger } from '@libs/core/log/logger';
import {
    BadRequestException,
    Inject,
    Injectable,
    Optional,
} from '@nestjs/common';
import { REQUEST } from '@nestjs/core';

import { IntegrationCategory } from '@libs/core/domain/enums/integration-category.enum';
import { OrganizationParametersKey } from '@libs/core/domain/enums/organization-parameters-key.enum';
import { ParametersKey } from '@libs/core/domain/enums/parameters-key.enum';
import { ActionType } from '@libs/core/infrastructure/config/types/general/codeReviewSettingsLog.type';
import { AuditLogEvents } from '@libs/ee/codeReviewSettingsLog/events/audit-log.events';
import { AUTH_INTEGRATION_SERVICE_TOKEN } from '@libs/integrations/domain/authIntegrations/contracts/auth-integration.service.contracts';
import { INTEGRATION_CONFIG_SERVICE_TOKEN } from '@libs/integrations/domain/integrationConfigs/contracts/integration-config.service.contracts';
import { INTEGRATION_SERVICE_TOKEN } from '@libs/integrations/domain/integrations/contracts/integration.service.contracts';
import { AuthIntegrationService } from '@libs/integrations/infrastructure/adapters/services/authIntegration.service';
import { IntegrationService } from '@libs/integrations/infrastructure/adapters/services/integration.service';
import { IntegrationConfigService } from '@libs/integrations/infrastructure/adapters/services/integrationConfig.service';
import {
    KODUS_ISSUES_INTEGRATION_ID,
    MCPManagerService,
} from '@libs/mcp-server/services/mcp-manager.service';
import { CreateOrUpdateParametersUseCase } from '@libs/organization/application/use-cases/parameters/create-or-update-use-case';
import {
    IOrganizationParametersService,
    ORGANIZATION_PARAMETERS_SERVICE_TOKEN,
} from '@libs/organization/domain/organizationParameters/contracts/organizationParameters.service.contract';
import {
    IParametersService,
    PARAMETERS_SERVICE_TOKEN,
} from '@libs/organization/domain/parameters/contracts/parameters.service.contract';
import { IntegrationConfigKey } from '@libs/core/domain/enums/Integration-config-key.enum';
import { CodeManagementService } from '@libs/platform/infrastructure/adapters/services/codeManagement.service';
import { EventEmitter2 } from '@nestjs/event-emitter';

@Injectable()
export class DeleteIntegrationUseCase {
    private readonly logger = createLogger(DeleteIntegrationUseCase.name);
    constructor(
        private readonly codeManagementService: CodeManagementService,
        @Inject(INTEGRATION_SERVICE_TOKEN)
        private readonly integrationService: IntegrationService,
        @Inject(AUTH_INTEGRATION_SERVICE_TOKEN)
        private readonly authIntegrationService: AuthIntegrationService,
        @Inject(INTEGRATION_CONFIG_SERVICE_TOKEN)
        private readonly integrationConfigService: IntegrationConfigService,
        private readonly createOrUpdateParametersUseCase: CreateOrUpdateParametersUseCase,
        private readonly eventEmitter: EventEmitter2,
        private readonly mcpManagerService: MCPManagerService,
        @Inject(REQUEST)
        private readonly request: Request & {
            user: {
                organization: { uuid: string };
                uuid: string;
                email: string;
            };
        },
        private readonly connectionBilling: ConnectionBillingService,
        @Inject(ORGANIZATION_PARAMETERS_SERVICE_TOKEN)
        private readonly organizationParametersService: IOrganizationParametersService,
        @Optional()
        @Inject(PARAMETERS_SERVICE_TOKEN)
        private readonly parametersService?: IParametersService,
    ) {}

    /**
     * `workspacePlanTo`: where the workspace plan goes when this connection
     * holds it and others remain: another connection of the workspace, or
     * `next` (the default), the next connection added.
     */
    async execute(params: {
        organizationId: string;
        teamId: string;
        connectionId?: string;
        workspacePlanTo?: string;
    }): Promise<void> {
        const workspaceScope = {
            organization: { uuid: params.organizationId },
            team: { uuid: params.teamId },
            integrationCategory: IntegrationCategory.CODE_MANAGEMENT,
            status: true,
        };

        let integration;
        if (params.connectionId) {
            integration = await this.integrationService.findOne({
                ...workspaceScope,
                uuid: params.connectionId,
            });
        } else {
            const connections =
                (await this.integrationService.find(workspaceScope)) ?? [];
            if (connections.length > 1) {
                throw new BadRequestException(
                    'This workspace has several Git connections: choose the one to reset.',
                );
            }
            integration = connections[0];
        }

        if (!integration) {
            return;
        }

        if (
            params.workspacePlanTo != null &&
            params.workspacePlanTo !== NEXT_CONNECTION
        ) {
            const others =
                (await this.integrationService.find(workspaceScope)) ?? [];
            const target = others.find(
                (connection) =>
                    connection.uuid === params.workspacePlanTo &&
                    connection.uuid !== integration.uuid,
            );
            if (!target) {
                throw new BadRequestException(
                    'The workspace plan can only go to another Git connection of this workspace.',
                );
            }
        }

        const organizationAndTeamData = {
            organizationId: params.organizationId,
            teamId: params.teamId,
            integrationId: integration.uuid,
        };
        const workspace = {
            organizationId: params.organizationId,
            teamId: params.teamId,
        };

        // Recorded before anything is removed: a reset whose choice could
        // not be stored stops here instead of handing the plan elsewhere.
        await this.connectionBilling.reservePlanBeforeRemoving(
            workspace,
            integration.uuid,
            params.workspacePlanTo,
        );

        // Self-hosted seats stop naming the connection, or its seat holders
        // would lose their seats once it reconnects under a new id.
        await this.connectionBilling.detachSeatsBeforeRemoving(
            workspace,
            integration.uuid,
        );

        const otherConnections = (
            (await this.integrationService.find({
                organization: { uuid: params.organizationId },
                integrationCategory: IntegrationCategory.CODE_MANAGEMENT,
                status: true,
            })) ?? []
        ).filter((connection) => connection.uuid !== integration.uuid);

        // The generic issues MCP reuses the organization's code-management
        // connection, so it goes with the last one; while another remains it
        // keeps serving the organization.
        if (!otherConnections.length) {
            await this.mcpManagerService.deleteConnectionByIntegrationId(
                { organizationId: params.organizationId },
                KODUS_ISSUES_INTEGRATION_ID,
            );
        }

        try {
            await this.codeManagementService.deleteWebhook({
                organizationAndTeamData,
            });
        } catch (error) {
            this.logger.error({
                message:
                    'Error deleting webhooks from remote provider — proceeding with local cleanup',
                context: DeleteIntegrationUseCase.name,
                error,
                metadata: {
                    organizationId: params.organizationId,
                    teamId: params.teamId,
                },
            });
        }

        // Delete every config tied to this integration (REPOSITORIES,
        // INSTALLATION_GITHUB, CODE_MANAGEMENT_PAT, ...). Any row left behind
        // violates the integration_configs.integration_id FK (ON DELETE NO
        // ACTION) and aborts the integration delete below, leaving a stale
        // active integration that breaks future reconnects.
        const integrationConfigs = await this.integrationConfigService.find({
            integration: { uuid: integration.uuid },
        });

        const connectionRepositoryIds = new Set(
            (integrationConfigs ?? [])
                .filter(
                    (config) =>
                        config.configKey === IntegrationConfigKey.REPOSITORIES,
                )
                .flatMap((config) =>
                    Array.isArray(config.configValue) ? config.configValue : [],
                )
                .map((repository: { id: string | number }) =>
                    String(repository?.id),
                ),
        );

        for (const integrationConfig of integrationConfigs ?? []) {
            await this.integrationConfigService.delete(integrationConfig.uuid);
        }

        const remainingInWorkspace = (
            (await this.integrationService.find(workspaceScope)) ?? []
        ).filter((connection) => connection.uuid !== integration.uuid);
        const workspaceKeepsAConnection = remainingInWorkspace.length > 0;

        if (
            !workspaceKeepsAConnection ||
            (await this.centralizedConfigLivesOn(
                organizationAndTeamData,
                integration.uuid,
                connectionRepositoryIds,
            ))
        ) {
            // Clears this connection's centralized config, whether it held
            // the workspace's or one of its own; the other connections' stay.
            await this.createOrUpdateParametersUseCase.execute(
                ParametersKey.CENTRALIZED_CONFIG,
                {
                    enabled: false,
                    repository: null,
                    activePullRequest: null,
                },
                {
                    organizationId: params.organizationId,
                    teamId: params.teamId,
                    ...(workspaceKeepsAConnection
                        ? { integrationId: integration.uuid }
                        : {}),
                },
            );
        }

        this.eventEmitter.emit(AuditLogEvents.INTEGRATION, {
            organizationAndTeamData: {
                organizationId: params.organizationId,
                teamId: params.teamId,
            },
            userInfo: {
                userId: this.request.user.uuid,
                userEmail: this.request.user.email,
            },
            integration,
            actionType: ActionType.DELETE,
        });

        await this.integrationService.delete(integration.uuid);

        await this.authIntegrationService.delete(
            integration.authIntegration.uuid,
        );

        await this.removeAutoLicenseConnection(
            integration.uuid,
            params.organizationId,
            params.teamId,
        );

        // Hands the plan over now that the connection is gone. Billing never
        // holds up a reset: a blip here is completed by the next pass
        // (another connection added, the daily seat sweep).
        const handover = await this.connectionBilling
            .ensurePrimary(workspace)
            .catch((error): PrimaryHandover => {
                this.logger.error({
                    message: 'connection_reset_workspace_plan_failed',
                    context: DeleteIntegrationUseCase.name,
                    error,
                    metadata: { ...organizationAndTeamData },
                });
                return { status: 'failed' };
            });

        this.logger.log({
            message: 'connection_reset',
            context: DeleteIntegrationUseCase.name,
            metadata: {
                ...organizationAndTeamData,
                platform: integration.platform,
                remainingConnectionsInOrganization: otherConnections.length,
                workspacePlan: handover.status,
                actorUserId: this.request?.user?.uuid,
            },
        });
    }

    /**
     * Drops the PR author lists and seeded bots of the reset connection from
     * the organization's auto-license settings; other connections stay.
     */
    private async removeAutoLicenseConnection(
        connectionId: string,
        organizationId: string,
        teamId: string,
    ): Promise<void> {
        if (!this.organizationParametersService) return;
        try {
            const stored = await this.organizationParametersService.findByKey(
                OrganizationParametersKey.AUTO_LICENSE_ASSIGNMENT,
                { organizationId, teamId },
            );
            const connections = stored?.configValue?.connections;
            if (!connections || !(connectionId in connections)) return;

            const remaining = { ...connections };
            delete remaining[connectionId];

            await this.organizationParametersService.mergeConfigValue(
                OrganizationParametersKey.AUTO_LICENSE_ASSIGNMENT,
                organizationId,
                { connections: remaining },
            );
        } catch (error) {
            this.logger.error({
                message:
                    'Error removing the reset connection from auto-license settings',
                context: DeleteIntegrationUseCase.name,
                error,
                metadata: { organizationId, teamId, connectionId },
            });
        }
    }

    /** Whether the workspace's centralized config repository is on this connection. */
    private async centralizedConfigLivesOn(
        organizationAndTeamData: { organizationId: string; teamId: string },
        integrationId: string,
        connectionRepositoryIds: Set<string>,
    ): Promise<boolean> {
        const centralized = await this.parametersService?.findByKey(
            ParametersKey.CENTRALIZED_CONFIG,
            {
                organizationId: organizationAndTeamData.organizationId,
                teamId: organizationAndTeamData.teamId,
                integrationId,
            },
        );
        const repositoryId = centralized?.configValue?.repository?.id;
        return (
            repositoryId != null &&
            connectionRepositoryIds.has(String(repositoryId))
        );
    }
}
