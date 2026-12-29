import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import {
    FindManyOptions,
    FindOneOptions,
    Raw,
    Repository,
    UpdateQueryBuilder,
} from 'typeorm';

import { IntegrationConfigKey, PlatformType } from '@libs/core/domain/enums';
import { STATUS } from '@libs/core/infrastructure/config/types/database/status.type';
import { OrganizationAndTeamData } from '@libs/core/infrastructure/config/types/general/organizationAndTeamData';
import {
    mapSimpleModelsToEntities,
    mapSimpleModelToEntity,
} from '@libs/core/infrastructure/repositories/mappers';
import { createNestedConditions } from '@libs/core/infrastructure/repositories/model/filters';
import {
    IIntegrationConfigRepository,
    OrganizationRepositoryList,
    RepositoryListing,
} from '@libs/integrations/domain/integrationConfigs/contracts/integration-config.repository.contracts';
import { IntegrationConfigEntity } from '@libs/integrations/domain/integrationConfigs/entities/integration-config.entity';
import { IIntegrationConfig } from '@libs/integrations/domain/integrationConfigs/interfaces/integration-config.interface';

import { IntegrationConfigModel } from './schemas/integrationConfig.model';
import { createLogger } from '@libs/core/log/logger';

// A failure is reported through the logger, which keeps a statement's
// bound values and a request's headers out of the output.
const failureLogger = createLogger('IntegrationConfigRepository');

@Injectable()
export class IntegrationConfigRepository implements IIntegrationConfigRepository {
    constructor(
        @InjectRepository(IntegrationConfigModel)
        private readonly integrationConfigRepository: Repository<IntegrationConfigModel>,
    ) {}

    async replaceRepositoriesIfUnchanged(
        uuid: string,
        expected: unknown[],
        next: unknown[],
    ): Promise<boolean> {
        // JSONB equality checks the complete selection in the same UPDATE.
        const result = await this.integrationConfigRepository.update(
            {
                uuid,
                configKey: IntegrationConfigKey.REPOSITORIES,
                configValue: Raw(
                    (alias) => `${alias} = CAST(:expected AS jsonb)`,
                    { expected: JSON.stringify(expected) },
                ),
            },
            { configValue: next },
        );
        return result.affected === 1;
    }
    async savePrivateChannel(params: {
        integrationId: string;
        channelId: string;
        isConfirmed: boolean;
        organizationId: string;
        teamId: string;
    }): Promise<void> {
        try {
            const { integrationId, isConfirmed, channelId } = params;

            const integrationConfig = await this.findOne({
                configKey: IntegrationConfigKey.CHANNEL_INFO,
                configValue: { channelId },
                integration: { uuid: integrationId },
                team: { uuid: params.teamId },
            });

            await this.integrationConfigRepository
                .createQueryBuilder()
                .update(integrationConfig)
                .set({
                    configValue: () =>
                        `jsonb_set(configValue, '{isConfirmed}', '${JSON.stringify(isConfirmed)}', true)`,
                })
                .where(
                    "configKey = :key and integration_id = :uuid and configValue ->> 'channelId' = :channelId",
                    {
                        key: IntegrationConfigKey.CHANNEL_INFO,
                        uuid: integrationId,
                        channelId: channelId,
                    },
                )
                .execute();
        } catch (error) {
            failureLogger.error({
                message: 'savePrivateChannel failed',
                context: 'IntegrationConfigRepository',
                error,
            });
        }
    }

    async find(
        filter?: Partial<IIntegrationConfig>,
    ): Promise<IntegrationConfigEntity[]> {
        try {
            const { integration, team, ...otherFilterAttributes } =
                filter || {};

            const integrationCondition = createNestedConditions(
                'integration',
                integration,
            );

            const teamCondition = createNestedConditions('team', team);

            const findOptions: FindManyOptions<IntegrationConfigModel> = {
                where: {
                    ...otherFilterAttributes,
                    ...integrationCondition,
                    ...teamCondition,
                },
                relations: {
                    integration: {
                        organization: true,
                    },
                    team: true,
                },
            };

            const integrationConfigModel =
                await this.integrationConfigRepository.find(findOptions);

            return mapSimpleModelsToEntities(
                integrationConfigModel,
                IntegrationConfigEntity,
            );
        } catch (error) {
            failureLogger.error({
                message: 'find failed',
                context: 'IntegrationConfigRepository',
                error,
            });
        }
    }

    async findOne(
        filter?: Partial<IIntegrationConfig>,
    ): Promise<IntegrationConfigEntity> {
        try {
            const { integration, team, configValue, ...otherFilterAttributes } =
                filter || {};

            // Para integration, use objeto aninhado (TypeORM espera assim para campos primitivos do relacionamento)
            const where: any = {
                ...otherFilterAttributes,
                ...(integration ? { integration: integration as any } : {}),
                ...createNestedConditions('team', team),
            };

            const findOptions: FindManyOptions<IntegrationConfigModel> = {
                where,
                relations: {
                    integration: {
                        organization: true,
                    },
                    team: true,
                },
            };

            if (configValue && Object.keys(configValue)?.length > 0) {
                findOptions.where = {
                    ...findOptions.where,
                    configValue: Raw((alias) => `${alias} @> :configValue`, {
                        configValue: JSON.stringify(configValue),
                    }),
                };
            }

            const integrationConfigModel =
                await this.integrationConfigRepository.findOne(findOptions);

            return mapSimpleModelToEntity(
                integrationConfigModel,
                IntegrationConfigEntity,
            );
        } catch (error) {
            failureLogger.error({
                message: 'findOne failed',
                context: 'IntegrationConfigRepository',
                error,
            });
        }
    }

    async findByOrganizationName(
        organizationName: string,
    ): Promise<IntegrationConfigEntity | undefined> {
        try {
            const response = await this.integrationConfigRepository
                .createQueryBuilder('integration_configs')
                .leftJoinAndSelect(
                    'integration_configs.integration',
                    'integration',
                )
                .where('integration_configs.configValue @> :item::jsonb', {
                    item: JSON.stringify({
                        organizationName: organizationName,
                    }),
                })
                .getOne();

            if (!response) {
                return null;
            }

            return mapSimpleModelToEntity(response, IntegrationConfigEntity);
        } catch (err) {
            failureLogger.error({
                message: 'findByOrganizationName failed',
                context: 'IntegrationConfigRepository',
                error: err,
            });
        }
    }

    async findByInstallId(
        installId: string,
    ): Promise<IntegrationConfigEntity | undefined> {
        try {
            const response = await this.integrationConfigRepository
                .createQueryBuilder('integration_configs')
                .where('integration_configs.configValue @> :item::jsonb', {
                    item: JSON.stringify({
                        installId: installId,
                    }),
                })
                .getOne();

            if (!response) {
                return null;
            }

            return mapSimpleModelToEntity(response, IntegrationConfigEntity);
        } catch (err) {
            failureLogger.error({
                message: 'findByInstallId failed',
                context: 'IntegrationConfigRepository',
                error: err,
            });
        }
    }

    async findById(uuid: string): Promise<IntegrationConfigEntity> {
        try {
            const queryBuilder =
                this.integrationConfigRepository.createQueryBuilder(
                    'integration_configs',
                );

            const integrationConfigSelected = await queryBuilder
                .where('integration_configs.uuid = :uuid', { uuid })
                .getOne();

            return mapSimpleModelToEntity(
                integrationConfigSelected,
                IntegrationConfigEntity,
            );
        } catch (error) {
            failureLogger.error({
                message: 'findById failed',
                context: 'IntegrationConfigRepository',
                error,
            });
        }
    }

    async findIntegrationConfigWithTeams(
        configKey: IntegrationConfigKey,
        repositoryId: string,
        platform: PlatformType,
    ): Promise<IntegrationConfigEntity[]> {
        try {
            const configs = await this.integrationConfigRepository.find({
                where: {
                    configKey,
                    configValue: Raw((alias) => `${alias} @> :configValue`, {
                        configValue: JSON.stringify([
                            { id: `${repositoryId}` },
                        ]),
                    }),
                    team: {
                        status: STATUS.ACTIVE,
                    },
                    integration: {
                        platform,
                        status: true,
                    },
                },
                relations: {
                    integration: {
                        authIntegration: true,
                    },
                    team: {
                        organization: true,
                    },
                },
                order: {
                    updatedAt: 'DESC',
                },
            });

            return mapSimpleModelsToEntities(
                configs || [],
                IntegrationConfigEntity,
            );
        } catch (error) {
            failureLogger.error({
                message: 'findIntegrationConfigWithTeams failed',
                context: 'IntegrationConfigRepository',
                error,
            });
            return [];
        }
    }

    async create(
        integrationConfig: IIntegrationConfig,
    ): Promise<IntegrationConfigEntity> {
        try {
            const queryBuilder =
                this.integrationConfigRepository.createQueryBuilder(
                    'integration_configs',
                );

            const integrationConfigModel =
                this.integrationConfigRepository.create(integrationConfig);

            const integrationConfigCreated = await queryBuilder
                .insert()
                .values(integrationConfigModel)
                .execute();

            if (integrationConfigCreated?.identifiers[0]?.uuid) {
                const findOneOptions: FindOneOptions<IntegrationConfigModel> = {
                    where: {
                        uuid: integrationConfigCreated.identifiers[0].uuid,
                    },
                };

                const integrationConfig =
                    await this.integrationConfigRepository.findOne(
                        findOneOptions,
                    );

                if (!integrationConfig) return undefined;

                return mapSimpleModelToEntity(
                    integrationConfig,
                    IntegrationConfigEntity,
                );
            }
        } catch (error) {
            failureLogger.error({
                message: 'create failed',
                context: 'IntegrationConfigRepository',
                error,
            });
        }
    }

    async update(
        filter: Partial<IIntegrationConfig>,
        data: Partial<IIntegrationConfig>,
    ): Promise<IntegrationConfigEntity> {
        try {
            const queryBuilder: UpdateQueryBuilder<IntegrationConfigModel> =
                this.integrationConfigRepository
                    .createQueryBuilder('integration_configs')
                    .update(IntegrationConfigModel)
                    .where(filter)
                    .set(data);

            const result = await queryBuilder.execute();

            if (result.affected > 0) {
                const { integration, team, ...otherFilterAttributes } =
                    filter || {};

                if (!integration?.uuid) return undefined;

                const integrationCondition = createNestedConditions(
                    'integration',
                    integration,
                );

                const teamCondition = createNestedConditions('team', team);

                const findOptions: FindManyOptions<IntegrationConfigModel> = {
                    where: {
                        ...otherFilterAttributes,
                        ...integrationCondition,
                        ...teamCondition,
                    },
                };

                const integrationConfig =
                    await this.integrationConfigRepository.findOne(findOptions);

                if (integrationConfig) {
                    return mapSimpleModelToEntity(
                        integrationConfig,
                        IntegrationConfigEntity,
                    );
                }
            }

            return undefined;
        } catch (error) {
            failureLogger.error({
                message: 'update failed',
                context: 'IntegrationConfigRepository',
                error,
            });
        }
    }

    async findByOrganizationAndConfigKey(
        organizationId: string,
        configKey: IntegrationConfigKey,
    ): Promise<IntegrationConfigEntity[]> {
        try {
            // Single JOIN query on integration_configs → integrations →
            // organization. Callers that need "every config of a given key
            // for this org" previously issued one find({ integration: {
            // uuid } }) per integration inside a sequential loop
            // (context-resolution.service), a textbook N+1 on the
            // code-review hot path. Passing the nested object literal
            // straight to TypeORM (matching the other JOIN queries in
            // this file, e.g. findOneIntegrationConfigWithIntegrations)
            // collapses it into one query.
            const integrationConfigModels =
                await this.integrationConfigRepository.find({
                    where: {
                        configKey,
                        integration: {
                            organization: { uuid: organizationId } as any,
                            status: true,
                        } as any,
                    },
                    relations: {
                        integration: {
                            organization: true,
                        },
                        team: true,
                    },
                });

            return mapSimpleModelsToEntities(
                integrationConfigModels,
                IntegrationConfigEntity,
            );
        } catch (error) {
            // Deliberately NOT the `console.log(error)` + swallow used by the
            // older methods in this file. The only caller
            // (ContextResolutionService) turns an empty array into
            // `throw new Error('No active integrations found for
            // organization')`, so swallowing here would report a DB outage as
            // a configuration problem and send the operator hunting for an
            // integration that exists. Empty result and failed query have to
            // stay distinguishable.
            failureLogger.error({
                message: 'findByOrganizationAndConfigKey failed',
                context: 'IntegrationConfigRepository',
                error,
            });
            throw error;
        }
    }

    async findOneIntegrationConfigWithIntegrations(
        configKey: IntegrationConfigKey,
        organizationAndTeamData: OrganizationAndTeamData,
    ): Promise<IntegrationConfigEntity> {
        try {
            if (!configKey || !organizationAndTeamData) return undefined;

            const integrationConfig =
                await this.integrationConfigRepository.findOne({
                    where: {
                        configKey: configKey,
                        integration: {
                            organization: {
                                uuid: organizationAndTeamData.organizationId,
                            } as any,
                            ...(organizationAndTeamData.integrationId
                                ? {
                                      uuid: organizationAndTeamData.integrationId,
                                  }
                                : {}),
                        } as any,
                        team: { uuid: organizationAndTeamData.teamId } as any,
                    },
                    relations: {
                        integration: {
                            authIntegration: true,
                            organization: true,
                        },
                    },
                    order: {
                        updatedAt: 'DESC',
                    },
                });

            if (!integrationConfig) return undefined;

            return mapSimpleModelToEntity(
                integrationConfig,
                IntegrationConfigEntity,
            );
        } catch (error) {
            // Same rule as `findAllIntegrationConfigs` above and `delete`
            // below, for the same reason: callers turn an empty result into
            // their own "not configured" answer, so swallowing here reports a
            // failed query as a missing configuration. A read that fails has
            // to stay distinguishable from a read that found nothing - the
            // caller decides what its own surface does with the rejection.
            failureLogger.error({
                message: 'findOneIntegrationConfigWithIntegrations failed',
                context: 'IntegrationConfigRepository',
                error,
            });
            throw error;
        }
    }

    async findAllOfTeamByConfigKey(
        configKey: IntegrationConfigKey,
        organizationAndTeamData: OrganizationAndTeamData,
    ): Promise<IntegrationConfigEntity[]> {
        if (!configKey || !organizationAndTeamData?.teamId) return [];

        const integrationConfigs = await this.integrationConfigRepository.find({
            where: {
                configKey,
                integration: {
                    organization: {
                        uuid: organizationAndTeamData.organizationId,
                    } as any,
                    status: true,
                } as any,
                team: { uuid: organizationAndTeamData.teamId } as any,
            },
            relations: {
                integration: true,
            },
            order: { createdAt: 'ASC' },
        });

        return mapSimpleModelsToEntities(
            integrationConfigs,
            IntegrationConfigEntity,
        );
    }

    /** Every active Git connection's repository list in the organization, with its server. */
    async findRepositoryListsOfOrganization(
        organizationId: string,
    ): Promise<OrganizationRepositoryList[]> {
        if (!organizationId) return [];
        return (await this.integrationConfigRepository.manager.query(
            `SELECT i."uuid" AS "integrationId",
                    i."platform" AS "platform",
                    ai."authDetails"->>'host' AS "host",
                    ic."configValue" AS "repositories"
               FROM "integration_configs" ic
               JOIN "integrations" i ON i."uuid" = ic."integration_id"
               LEFT JOIN "auth_integrations" ai ON ai."uuid" = i."auth_integration_id"
              WHERE i."organization_id" = $1
                AND i."status" = true
                AND ic."configKey" = $2`,
            [organizationId, IntegrationConfigKey.REPOSITORIES],
        )) as OrganizationRepositoryList[];
    }

    /**
     * The entries of the team's repository lists, among the given
     * connections, that match the repository: by id when given, else by full
     * name, else by name. Matched in the database, so only the matching
     * entries leave it.
     */
    async findRepositoryListings(params: {
        teamId: string;
        integrationIds: string[];
        repository: { id?: string | number; name?: string; fullName?: string };
    }): Promise<RepositoryListing[]> {
        const { teamId, integrationIds, repository } = params;
        const id = repository?.id != null ? String(repository.id) : null;
        const fullName = repository?.fullName?.toLowerCase() || null;
        const name = repository?.name || null;
        if (!teamId || !integrationIds?.length || (!id && !fullName && !name)) {
            return [];
        }

        return (await this.integrationConfigRepository.manager.query(
            `SELECT ic."integration_id" AS "integrationId", elem AS "repository"
               FROM "integration_configs" ic
               CROSS JOIN LATERAL jsonb_array_elements(
                   CASE WHEN jsonb_typeof(ic."configValue") = 'array'
                        THEN ic."configValue" ELSE '[]'::jsonb END
               ) AS elem
              WHERE ic."configKey" = $1
                AND ic."team_id" = $2
                AND ic."integration_id" = ANY($3::uuid[])
                AND CASE
                    WHEN $4::text IS NOT NULL THEN elem->>'id' = $4::text
                    WHEN $5::text IS NOT NULL THEN
                        lower(elem->>'full_name') = $5::text
                        OR lower(concat_ws('/', elem->>'organizationName', elem->>'name')) = $5::text
                        OR lower(elem->>'name') = $5::text
                    ELSE elem->>'name' = $6::text
                END`,
            [
                IntegrationConfigKey.REPOSITORIES,
                teamId,
                integrationIds,
                id,
                fullName,
                name,
            ],
        )) as RepositoryListing[];
    }

    async delete(uuid: string): Promise<void> {
        try {
            await this.integrationConfigRepository.delete(uuid);
        } catch (error) {
            failureLogger.error({
                message: 'delete failed',
                context: 'IntegrationConfigRepository',
                error,
            });
            // Surface the failure so the integration delete that depends on
            // these rows being gone doesn't proceed against a stale config.
            throw error;
        }
    }
}
