import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { FindManyOptions, Raw, Repository, UpdateQueryBuilder } from 'typeorm';

import { PlatformType } from '@libs/core/domain/enums';
import { mapSimpleModelToEntity } from '@libs/core/infrastructure/repositories/mappers';
import { createNestedConditions } from '@libs/core/infrastructure/repositories/model/filters';
import { IAuthIntegrationRepository } from '@libs/integrations/domain/authIntegrations/contracts/auth-integration.repository.contracts';
import { AuthIntegrationEntity } from '@libs/integrations/domain/authIntegrations/entities/auth-integration.entity';
import { IAuthIntegration } from '@libs/integrations/domain/authIntegrations/interfaces/auth-integration.interface';

import { AuthIntegrationModel } from './schemas/authIntegration.model';

@Injectable()
export class AuthIntegrationRepository implements IAuthIntegrationRepository {
    constructor(
        @InjectRepository(AuthIntegrationModel)
        private readonly authIntegrationRepository: Repository<AuthIntegrationModel>,
    ) {}

    async findOne(
        filter?: Partial<IAuthIntegration>,
    ): Promise<AuthIntegrationEntity> {
        try {
            // Destructuring with existence check
            const {
                organization,
                team,
                integration,
                authDetails,
                ...otherFilterAttributes
            } = filter || {};

            const findOptions: FindManyOptions<AuthIntegrationModel> = {
                where: { ...otherFilterAttributes },
                relations: {
                    organization: {
                        teams: true,
                    },
                    integration: true,
                },
            };

            // Adds organization condition, if defined
            if (organization) {
                findOptions.where = {
                    ...findOptions.where,
                    ...createNestedConditions('organization', organization),
                };
            }

            if (team) {
                findOptions.where = {
                    ...findOptions.where,
                    ...createNestedConditions('team', team),
                };
            }

            if (integration) {
                findOptions.where = {
                    ...findOptions.where,
                    ...createNestedConditions('integration', integration),
                };
            }

            if (authDetails && Object.keys(authDetails).length > 0) {
                // Adds conditions for authDetails, if defined
                findOptions.where = {
                    ...findOptions.where,
                    authDetails: Raw((alias) => `${alias} @> :authDetails`, {
                        authDetails: JSON.stringify(authDetails),
                    }),
                };
            }

            // Executes the query with the search options
            const authIntegrationSelected =
                await this.authIntegrationRepository.findOne(findOptions);

            if (!authIntegrationSelected) return undefined;

            return mapSimpleModelToEntity(
                authIntegrationSelected,
                AuthIntegrationEntity,
            );
        } catch (error) {
            console.error('Error while fetching AuthIntegration:', error);
            throw error;
        }
    }

    async find(
        filter?: Partial<IAuthIntegration>,
    ): Promise<AuthIntegrationEntity[]> {
        try {
            const {
                organization,
                team,
                integration,
                authDetails,
                ...otherFilterAttributes
            } = filter || {};

            const organizationCondition = createNestedConditions(
                'organization',
                organization,
            );

            const teamCondition = createNestedConditions('team', team);

            const integrationCondition = createNestedConditions(
                'integration',
                integration,
            );

            // Same matching as findOne: authDetails by JSON containment, and
            // the organization and workspace loaded so callers can tell links
            // apart.
            const findOptions: FindManyOptions<AuthIntegrationModel> = {
                where: {
                    ...otherFilterAttributes,
                    ...organizationCondition,
                    ...teamCondition,
                    ...integrationCondition,
                    ...(authDetails && Object.keys(authDetails).length > 0
                        ? {
                              authDetails: Raw(
                                  (alias) => `${alias} @> :authDetails`,
                                  { authDetails: JSON.stringify(authDetails) },
                              ),
                          }
                        : {}),
                },
                relations: {
                    organization: true,
                    team: true,
                },
            };

            const authIntegrations =
                await this.authIntegrationRepository.find(findOptions);

            // One entity per row. mapSimpleModelToEntity maps a single model:
            // handed the array, it read the indexes and returned one empty
            // entity, so no caller ever saw a row's organization.
            return authIntegrations.map((model) =>
                mapSimpleModelToEntity<
                    AuthIntegrationModel,
                    AuthIntegrationEntity
                >(model, AuthIntegrationEntity),
            );
        } catch (error) {
            // Rethrown, as findOne does: "no rows" must never stand in for
            // "could not read" (the GitHub App link check relies on it).
            console.error('Error while fetching AuthIntegrations:', error);
            throw error;
        }
    }

    async findById(uuid: string): Promise<AuthIntegrationEntity> {
        try {
            const authIntegration =
                await this.authIntegrationRepository.findOneBy({ uuid });

            return mapSimpleModelToEntity(
                authIntegration,
                AuthIntegrationEntity,
            );
        } catch (error) {
            console.log(error);
        }
    }

    async create(
        authIntegrationData: IAuthIntegration,
    ): Promise<AuthIntegrationEntity> {
        try {
            const authIntegration =
                this.authIntegrationRepository.create(authIntegrationData);

            const savedAuthIntegration =
                await this.authIntegrationRepository.save(authIntegration);

            return mapSimpleModelToEntity(
                savedAuthIntegration,
                AuthIntegrationEntity,
            );
        } catch (error) {
            console.log(error);
        }
    }

    async update(
        filter: Partial<IAuthIntegration>,
        data: Partial<IAuthIntegration>,
    ): Promise<AuthIntegrationEntity> {
        try {
            const queryBuilder: UpdateQueryBuilder<AuthIntegrationModel> =
                this.authIntegrationRepository
                    .createQueryBuilder('auth_integrations')
                    .update(AuthIntegrationModel)
                    .where(filter)
                    .set(data);

            const result = await queryBuilder.execute();

            if (result.affected > 0) {
                const {
                    organization,
                    team,
                    integration,
                    ...otherFilterAttributes
                } = filter || {};

                if (!organization?.uuid) {
                    return undefined;
                }

                const organizationCondition = createNestedConditions(
                    'organization',
                    organization,
                );

                const teamCondition = createNestedConditions('team', team);

                const integrationCondition = createNestedConditions(
                    'integration',
                    integration,
                );

                const findOptions: FindManyOptions<AuthIntegrationModel> = {
                    where: {
                        ...otherFilterAttributes,
                        ...organizationCondition,
                        ...teamCondition,
                        ...integrationCondition,
                    },
                };

                const authIntegration =
                    await this.authIntegrationRepository.findOne(findOptions);

                if (!authIntegration) return undefined;

                if (authIntegration) {
                    return mapSimpleModelToEntity(
                        authIntegration,
                        AuthIntegrationEntity,
                    );
                }
            }

            return undefined;
        } catch (error) {
            console.log(error);
        }
    }

    async delete(uuid: string): Promise<void> {
        try {
            await this.authIntegrationRepository.delete(uuid);
        } catch (error) {
            console.log(error);
            // Surface the failure so callers don't report a successful
            // disconnect while the auth integration row is still in place.
            throw error;
        }
    }

    async getIntegrationUuidByAuthDetails(
        authDetails: any,
        platformType: PlatformType,
    ): Promise<string | undefined> {
        try {
            const findOptions: FindManyOptions<AuthIntegrationModel> = {
                relations: {
                    integration: true,
                },
                where: {
                    authDetails: Raw((alias) => `${alias} @> :authDetails`, {
                        authDetails: JSON.stringify(authDetails),
                    }),
                    integration: {
                        platform: platformType,
                    },
                },
            };

            // Execute the query with the search options
            const authIntegrationSelected =
                await this.authIntegrationRepository.findOne(findOptions);

            if (!authIntegrationSelected) {
                return undefined;
            }

            // Return the `uuid` of the `IntegrationModel`
            return authIntegrationSelected.integration?.uuid;
        } catch (error) {
            console.error('Error while fetching AuthIntegration:', error);
            throw error;
        }
    }
}
