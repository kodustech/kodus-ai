import pLimit from 'p-limit';
import { createLogger } from '@libs/core/log/logger';
import { Inject, NotFoundException } from '@nestjs/common';
import { REQUEST } from '@nestjs/core';
import { Request } from 'express';

import { IntegrationCategory } from '@libs/core/domain/enums/integration-category.enum';
import {
    IntegrationConfigKey,
    IntegrationConfigKeyProjectManagement,
} from '@libs/core/domain/enums/Integration-config-key.enum';
import { IUseCase } from '@libs/core/domain/interfaces/use-case.interface';
import {
    IIntegrationConfigService,
    INTEGRATION_CONFIG_SERVICE_TOKEN,
} from '@libs/integrations/domain/integrationConfigs/contracts/integration-config.service.contracts';
import { IntegrationConfigEntity } from '@libs/integrations/domain/integrationConfigs/entities/integration-config.entity';
import {
    IIntegrationService,
    INTEGRATION_SERVICE_TOKEN,
} from '@libs/integrations/domain/integrations/contracts/integration.service.contracts';

const CONNECTION_READS_AT_ONCE = 4;

export class GetIntegrationConfigsByIntegrationCategoryUseCase implements IUseCase {
    private readonly logger = createLogger(
        GetIntegrationConfigsByIntegrationCategoryUseCase.name,
    );
    constructor(
        @Inject(INTEGRATION_SERVICE_TOKEN)
        private readonly integrationService: IIntegrationService,
        @Inject(INTEGRATION_CONFIG_SERVICE_TOKEN)
        private readonly integrationConfigService: IIntegrationConfigService,
        @Inject(REQUEST)
        private readonly request: Request & {
            user: { organization: { uuid: string } };
        },
    ) {}
    public async execute(params: any): Promise<any> {
        try {
            const organizationAndTeamData = {
                organizationId: this.request.user.organization.uuid,
                teamId: params.teamId,
            };

            if (
                params.integrationCategory ===
                IntegrationCategory.CODE_MANAGEMENT
            ) {
                return this.codeManagementConfigs(
                    organizationAndTeamData,
                    params.connectionId,
                    params.readableConnectionIds,
                    params.repositoryList,
                );
            }

            const integration = await this.integrationService.findOne({
                organization: { uuid: organizationAndTeamData.organizationId },
                team: { uuid: organizationAndTeamData.teamId },
                integrationCategory: params.integrationCategory,
                status: true,
            });

            if (!integration) {
                return [];
            }

            const integrationConfigs = await this.integrationConfigService.find(
                {
                    integration: { uuid: integration.uuid },
                    team: { uuid: organizationAndTeamData.teamId },
                },
            );

            if (
                params.integrationCategory ===
                IntegrationCategory.CODE_MANAGEMENT
            ) {
                return this.formatResultCodeManagement(integrationConfigs);
            }

            return this.formatResult(integrationConfigs);
        } catch (error) {
            this.logger.error({
                message: 'Error fetching integration configuration data',
                context: GetIntegrationConfigsByIntegrationCategoryUseCase.name,
                error: error,
                metadata: {
                    automationName: params.automationName,
                },
            });
        }
    }

    /**
     * The configs of the named Git connection, or of every connection of the
     * workspace. Repositories carry the connection they belong to.
     */
    private async codeManagementConfigs(
        organizationAndTeamData: { organizationId: string; teamId: string },
        connectionId?: string,
        readableConnectionIds?: string[],
        repositoryList = false,
    ) {
        const scope = {
            organization: { uuid: organizationAndTeamData.organizationId },
            team: { uuid: organizationAndTeamData.teamId },
            integrationCategory: IntegrationCategory.CODE_MANAGEMENT,
            status: true,
        };
        const named = connectionId
            ? await this.integrationService.findOne({
                  ...scope,
                  uuid: connectionId,
              })
            : undefined;
        if (connectionId && !named) {
            throw new NotFoundException('Git connection not found.');
        }
        const connections = named
            ? [named]
            : ((await this.integrationService.find(scope)) ?? []);

        const readable = readableConnectionIds
            ? new Set(readableConnectionIds)
            : null;
        const listed = connections.filter(
            (connection) =>
                connection && (!readable || readable.has(connection.uuid)),
        );
        // Read a few at a time; merged oldest connection first, so a key only
        // one connection can hold answers the same way on every call. One
        // unreadable connection fails the answer rather than hiding its part.
        const limit = pLimit(CONNECTION_READS_AT_ONCE);
        const configsByConnection = await Promise.all(
            listed.map((connection) =>
                limit(
                    async () =>
                        (await this.integrationConfigService.find({
                            integration: { uuid: connection.uuid },
                            team: { uuid: organizationAndTeamData.teamId },
                        })) ?? [],
                ),
            ),
        );
        const byKey = new Map<string, unknown>();
        for (const [index, connection] of listed.entries()) {
            for (const config of configsByConnection[index]) {
                // A credential row is never part of the answer: anyone who
                // can read the Git settings reads it.
                if (
                    config.configKey ===
                    IntegrationConfigKey.CODE_MANAGEMENT_PAT
                ) {
                    continue;
                }
                if (
                    config.configKey === IntegrationConfigKey.REPOSITORIES &&
                    Array.isArray(config.configValue)
                ) {
                    const tagged = config.configValue.map(
                        (repository: Record<string, unknown>) => ({
                            ...(repositoryList
                                ? {
                                      id: repository.id,
                                      name: repository.name,
                                      organizationName:
                                          repository.organizationName,
                                  }
                                : repository),
                            connectionId: connection.uuid,
                        }),
                    );
                    byKey.set(config.configKey, [
                        ...((byKey.get(config.configKey) as unknown[]) ?? []),
                        ...tagged,
                    ]);
                } else if (!repositoryList && !byKey.has(config.configKey)) {
                    byKey.set(config.configKey, config.configValue);
                }
            }
        }

        return [...byKey.entries()].map(([configKey, configValue]) => ({
            configKey,
            configValue,
        }));
    }

    private formatResult(integrationConfigs: IntegrationConfigEntity[]) {
        if (!integrationConfigs || integrationConfigs.length === 0) {
            return [];
        }

        const result = Object.values(IntegrationConfigKeyProjectManagement).map(
            (key) => {
                const config = integrationConfigs.find(
                    (config) => config.configKey === (key as unknown as string),
                );
                return {
                    configKey: key,
                    configValue: config ? config.configValue : '',
                };
            },
        );

        return result;
    }

    private formatResultCodeManagement(
        integrationConfigs: IntegrationConfigEntity[],
    ) {
        if (!integrationConfigs || integrationConfigs.length === 0) {
            return [];
        }

        const result = integrationConfigs.map((config) => {
            return {
                configKey: config.configKey,
                configValue: config.configValue,
            };
        });

        return result;
    }
}
