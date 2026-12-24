import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { FindManyOptions, Raw, Repository, UpdateQueryBuilder } from 'typeorm';

import { SIGNED_WEBHOOK_VERSION } from '@libs/common/utils/webhooks/webhookSignature';
import { PlatformType } from '@libs/core/domain/enums';
import { mapSimpleModelToEntity } from '@libs/core/infrastructure/repositories/mappers';
import { createNestedConditions } from '@libs/core/infrastructure/repositories/model/filters';
import { IAuthIntegrationRepository } from '@libs/integrations/domain/authIntegrations/contracts/auth-integration.repository.contracts';
import { AuthIntegrationEntity } from '@libs/integrations/domain/authIntegrations/entities/auth-integration.entity';
import { IAuthIntegration } from '@libs/integrations/domain/authIntegrations/interfaces/auth-integration.interface';

import { AuthIntegrationModel } from './schemas/authIntegration.model';
import { createLogger } from '@libs/core/log/logger';

// A failure is reported through the logger, which keeps a statement's
// bound values and a request's headers out of the output.
const failureLogger = createLogger('AuthIntegrationRepository');

/**
 * New details replace the stored ones, except for what says the webhooks are
 * signed: a reconnect or a token refresh rewrites the token, not the hooks,
 * so the version and the upgrade claim stay. They stay only while the details
 * still name the same host (Azure DevOps: organization), whose secrets the
 * hooks carry.
 */
export const KEEP_WEBHOOK_SIGNING_SQL = `CASE WHEN ("authDetails"->>'host') IS NOT DISTINCT FROM (CAST(:newAuthDetails AS jsonb)->>'host') AND ("authDetails"->>'orgName') IS NOT DISTINCT FROM (CAST(:newAuthDetails AS jsonb)->>'orgName') THEN jsonb_strip_nulls(jsonb_build_object('webhookVersion', "authDetails"->'webhookVersion', 'webhookUpgradeAt', "authDetails"->'webhookUpgradeAt')) ELSE '{}'::jsonb END || CAST(:newAuthDetails AS jsonb)`;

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
            failureLogger.error({
                message: 'findById failed',
                context: 'AuthIntegrationRepository',
                error,
            });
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
            failureLogger.error({
                message: 'create failed',
                context: 'AuthIntegrationRepository',
                error,
            });
        }
    }

    async update(
        filter: Partial<IAuthIntegration>,
        data: Partial<IAuthIntegration>,
    ): Promise<AuthIntegrationEntity> {
        try {
            const replacesDetails =
                !!data?.authDetails && typeof data.authDetails === 'object';
            const queryBuilder: UpdateQueryBuilder<AuthIntegrationModel> =
                this.authIntegrationRepository
                    .createQueryBuilder('auth_integrations')
                    .update(AuthIntegrationModel)
                    .where(filter)
                    .set(
                        replacesDetails
                            ? {
                                  ...data,
                                  authDetails: () => KEEP_WEBHOOK_SIGNING_SQL,
                              }
                            : data,
                    );
            if (replacesDetails) {
                queryBuilder.setParameter(
                    'newAuthDetails',
                    JSON.stringify(data.authDetails),
                );
            }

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
            failureLogger.error({
                message: 'update failed',
                context: 'AuthIntegrationRepository',
                error,
            });
        }
    }

    async delete(uuid: string): Promise<void> {
        try {
            await this.authIntegrationRepository.delete(uuid);
        } catch (error) {
            failureLogger.error({
                message: 'delete failed',
                context: 'AuthIntegrationRepository',
                error,
            });
            // Surface the failure so callers don't report a successful
            // disconnect while the auth integration row is still in place.
            throw error;
        }
    }

    /**
     * Adds the version to the stored details in one statement instead of
     * reading and writing them back: a token refresh rewriting the same row in
     * between would otherwise be overwritten with the old token.
     */
    async markWebhooksSigned(integrationId: string): Promise<void> {
        await this.authIntegrationRepository
            .createQueryBuilder()
            .update(AuthIntegrationModel)
            .set({
                authDetails: () =>
                    `COALESCE("authDetails", '{}'::jsonb) || jsonb_build_object('webhookVersion', ${SIGNED_WEBHOOK_VERSION})`,
            })
            .where(
                'uuid = (SELECT auth_integration_id FROM integrations WHERE uuid = :integrationId)',
                { integrationId },
            )
            .execute();
    }

    /**
     * One conditional statement, so of two workers asking at once only one
     * gets the row: the stamp is merged into the stored details like the
     * version, leaving the tokens as they are.
     */
    async claimWebhookUpgrade(
        integrationId: string,
        retryAfterMs: number,
    ): Promise<boolean> {
        const result = await this.authIntegrationRepository
            .createQueryBuilder()
            .update(AuthIntegrationModel)
            .set({
                authDetails: () =>
                    `COALESCE("authDetails", '{}'::jsonb) || jsonb_build_object('webhookUpgradeAt', to_jsonb(now()))`,
            })
            .where(
                'uuid = (SELECT auth_integration_id FROM integrations WHERE uuid = :integrationId)',
                { integrationId },
            )
            .andWhere(
                `("authDetails"->>'webhookUpgradeAt' IS NULL OR ("authDetails"->>'webhookUpgradeAt')::timestamptz < now() - make_interval(secs => :retryAfterSeconds))`,
                { retryAfterSeconds: retryAfterMs / 1000 },
            )
            .execute();

        return (result?.affected ?? 0) > 0;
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
