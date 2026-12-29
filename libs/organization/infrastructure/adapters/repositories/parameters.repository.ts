import { ConflictException, Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import {
    FindManyOptions,
    FindOneOptions,
    Repository,
    UpdateQueryBuilder,
} from 'typeorm';
import { v4 as uuidv4 } from 'uuid';

import { ParametersModel } from './schemas/parameters.model';

import { OrganizationAndTeamData } from '@libs/core/infrastructure/config/types/general/organizationAndTeamData';
import { IParametersRepository } from '@libs/organization/domain/parameters/contracts/parameters.repository.contracts';
import { ParametersEntity } from '@libs/organization/domain/parameters/entities/parameters.entity';
import { IParameters } from '@libs/organization/domain/parameters/interfaces/parameters.interface';
import { ParametersKey } from '@libs/core/domain/enums/parameters-key.enum';
import { createNestedConditions } from '@libs/core/infrastructure/repositories/model/filters';
import {
    mapSimpleModelToEntity,
    mapSimpleModelsToEntities,
} from '@libs/core/infrastructure/repositories/mappers';

@Injectable()
export class ParametersRepository implements IParametersRepository {
    constructor(
        @InjectRepository(ParametersModel)
        private readonly parametersRepository: Repository<ParametersModel>,
    ) {}

    /**
     * The team is this table's only tenant key, and a where value that is
     * null or undefined is dropped from the statement. So a filter that names
     * the team without saying which one would read every team's rows: it
     * matches none instead.
     */
    private namesNoTeam(filter?: Partial<IParameters<ParametersKey>>): boolean {
        if (!filter || !Object.hasOwn(filter, 'team')) return false;

        const conditions = Object.values(
            createNestedConditions('team', filter.team),
        );

        return (
            conditions.length === 0 ||
            conditions.some(
                (value) =>
                    value === undefined || value === null || value === '',
            )
        );
    }

    async find<K extends ParametersKey>(
        filter?: Partial<IParameters<K>>,
    ): Promise<ParametersEntity<K>[]> {
        if (this.namesNoTeam(filter)) return [];

        const { team, ...otherFilterAttributes } = filter || {};

        const teamCondition = createNestedConditions('team', team);

        const findOptions: FindManyOptions<ParametersModel> = {
            where: {
                ...otherFilterAttributes,
                ...teamCondition,
            },
            relations: {
                team: true,
            },
        };

        const integrationConfigModel =
            await this.parametersRepository.find(findOptions);

        return mapSimpleModelsToEntities(
            integrationConfigModel,
            ParametersEntity,
        );
    }

    async findOne<K extends ParametersKey>(
        filter?: Partial<IParameters<K>>,
    ): Promise<ParametersEntity<K>> {
        if (this.namesNoTeam(filter)) return undefined;

        const { team, ...otherFilterAttributes } = filter || {};

        const teamCondition = createNestedConditions('team', team);

        const findOptions: FindOneOptions<ParametersModel> = {
            where: {
                ...otherFilterAttributes,
                ...teamCondition,
            },
            relations: {
                team: true,
            },
            order: {
                createdAt: 'DESC',
            },
        };

        const integrationConfigModel =
            await this.parametersRepository.findOne(findOptions);

        return mapSimpleModelToEntity(integrationConfigModel, ParametersEntity);
    }

    async findByOrganizationName<K extends ParametersKey>(
        organizationName: string,
    ): Promise<ParametersEntity<K> | undefined> {
        const response = await this.parametersRepository
            .createQueryBuilder('parameters')
            .leftJoinAndSelect('parameters.integration', 'integration')
            .where('parameters.configValue @> :item::jsonb', {
                item: JSON.stringify({
                    organizationName: organizationName,
                }),
            })
            .andWhere('parameters.active = :active', { active: true })
            .getOne();

        if (!response) {
            return null;
        }

        return mapSimpleModelToEntity(response, ParametersEntity);
    }

    async findById<K extends ParametersKey>(
        uuid: string,
    ): Promise<ParametersEntity<K>> {
        const queryBuilder =
            this.parametersRepository.createQueryBuilder('parameters');

        const integrationConfigSelected = await queryBuilder
            .where('parameters.uuid = :uuid', { uuid })
            .getOne();

        return mapSimpleModelToEntity(
            integrationConfigSelected,
            ParametersEntity,
        );
    }

    async create<K extends ParametersKey>(
        integrationConfig: IParameters<K>,
    ): Promise<ParametersEntity<K>> {
        const queryBuilder =
            this.parametersRepository.createQueryBuilder('parameters');

        const integrationConfigModel =
            this.parametersRepository.create(integrationConfig);

        const integrationConfigCreated = await queryBuilder
            .insert()
            .values(integrationConfigModel)
            .execute();

        if (integrationConfigCreated?.identifiers[0]?.uuid) {
            const findOneOptions: FindOneOptions<ParametersModel> = {
                where: {
                    uuid: integrationConfigCreated.identifiers[0].uuid,
                },
            };

            const integrationConfig =
                await this.parametersRepository.findOne(findOneOptions);

            if (!integrationConfig) return undefined;

            return mapSimpleModelToEntity(integrationConfig, ParametersEntity);
        }
    }

    /** Writes `next` only while the row still holds `expected`. */
    async compareAndSetConfigValue(
        uuid: string,
        expected: unknown,
        next: unknown,
    ): Promise<boolean> {
        const [, affected] = (await this.parametersRepository.manager.query(
            `UPDATE "parameters"
                SET "configValue" = $3::jsonb, "updatedAt" = now()
              WHERE "uuid" = $1 AND "configValue" = $2::jsonb`,
            [uuid, JSON.stringify(expected ?? null), JSON.stringify(next)],
        )) as [unknown, number];
        return affected > 0;
    }

    async update<K extends ParametersKey>(
        filter: Partial<IParameters<K>>,
        data: Partial<IParameters<K>>,
    ): Promise<ParametersEntity<K>> {
        if (this.namesNoTeam(filter)) return undefined;

        const queryBuilder: UpdateQueryBuilder<ParametersModel> =
            this.parametersRepository
                .createQueryBuilder('parameters')
                .update(ParametersModel)
                .where(filter)
                .set(data);

        const result = await queryBuilder.execute();

        if (result.affected > 0) {
            const { team, ...otherFilterAttributes } = filter || {};

            const teamCondition = createNestedConditions('team', team);

            const findOptions: FindManyOptions<ParametersModel> = {
                where: {
                    ...otherFilterAttributes,
                    ...teamCondition,
                },
            };

            const integrationConfig =
                await this.parametersRepository.findOne(findOptions);

            if (integrationConfig) {
                return mapSimpleModelToEntity(
                    integrationConfig,
                    ParametersEntity,
                );
            }
        }

        return undefined;
    }
    async delete(uuid: string): Promise<void> {
        await this.parametersRepository.delete(uuid);
    }

    async deleteByTeamId(teamId: string): Promise<void> {
        await this.parametersRepository.delete({
            team: { uuid: teamId },
        });
    }

    async findByKey<K extends ParametersKey>(
        configKey: K,
        organizationAndTeamData: OrganizationAndTeamData,
    ): Promise<ParametersEntity<K>> {
        const queryBuilder =
            this.parametersRepository.createQueryBuilder('parameters');

        const parametersSelected = await queryBuilder
            .where('parameters.configKey = :configKey', { configKey })
            .andWhere('parameters.team_id = :teamId', {
                teamId: organizationAndTeamData.teamId,
            })
            .andWhere('parameters.active = :active', { active: true })
            .getOne();

        return mapSimpleModelToEntity(parametersSelected, ParametersEntity);
    }

    async findActiveByKeyInOrganization<K extends ParametersKey>(
        configKey: K,
        organizationId: string,
    ): Promise<ParametersEntity<K>[]> {
        const parameters = await this.parametersRepository
            .createQueryBuilder('parameters')
            .innerJoinAndSelect('parameters.team', 'team')
            .where('parameters.configKey = :configKey', { configKey })
            .andWhere('parameters.active = :active', { active: true })
            .andWhere('team.organization_id = :organizationId', {
                organizationId,
            })
            .getMany();

        return mapSimpleModelsToEntities(parameters, ParametersEntity);
    }

    async createNewActiveVersion<K extends ParametersKey>(
        configKey: K,
        teamId: string,
        configValue: IParameters<K>['configValue'],
        nextVersion: number,
        expectedConfigId?: string,
    ): Promise<ParametersEntity<K> | undefined> {
        return this.parametersRepository.manager.transaction(
            async (manager) => {
                // Serialize concurrent writers for this exact (teamId,
                // configKey) pair. Without this, two concurrent callers (the
                // settings UI + a background sync, or two rapid UI saves)
                // both deactivate the old active row and then both try to
                // INSERT their own new active row — the second collides with
                // the partial unique index
                // UQ_parameters_one_active_per_team_key and 500s the caller
                // (prod, BetterStack: 170+ occurrences over ~2 months via
                // ParametersController.updateOrCreateCodeReviewParameter).
                // `pg_advisory_xact_lock` is transaction-scoped — it releases
                // automatically on commit or rollback, no manual unlock — so
                // the second writer just waits for the first to finish
                // instead of racing it into the unique index.
                await manager.query(
                    'SELECT pg_advisory_xact_lock(hashtext($1))',
                    [`${teamId}:${configKey}`],
                );

                if (expectedConfigId !== undefined) {
                    const current = await manager.findOne(ParametersModel, {
                        where: {
                            configKey,
                            team: { uuid: teamId },
                            active: true,
                        },
                    });
                    if (current?.uuid !== expectedConfigId) {
                        throw new ConflictException(
                            'Code review settings changed. Reload them and try again.',
                        );
                    }
                }

                // Bulk-deactivate every currently-active row for this
                // (teamId, configKey) — not just the single row the caller
                // read. If a previous race left an orphan active row behind,
                // it is swept here in the same atomic operation.
                await manager
                    .createQueryBuilder()
                    .update(ParametersModel)
                    .set({ active: false })
                    .where('team_id = :teamId', { teamId })
                    .andWhere('"configKey" = :configKey', { configKey })
                    .andWhere('active = :active', { active: true })
                    .execute();

                const newUuid = uuidv4();
                await manager
                    .createQueryBuilder()
                    .insert()
                    .into(ParametersModel)
                    .values({
                        uuid: newUuid,
                        configKey,
                        configValue,
                        team: { uuid: teamId } as never,
                        active: true,
                        version: nextVersion,
                    })
                    .execute();

                const created = await manager.findOne(ParametersModel, {
                    where: { uuid: newUuid },
                });
                if (!created) return undefined;
                return mapSimpleModelToEntity(created, ParametersEntity);
            },
        );
    }

    async createActiveVersionIfAbsent<K extends ParametersKey>(
        configKey: K,
        teamId: string,
        configValue: IParameters<K>['configValue'],
    ): Promise<ParametersEntity<K> | undefined> {
        // Insert a first active version only when none exists. `orIgnore()`
        // emits ON CONFLICT DO NOTHING, which the partial unique index
        // UQ_parameters_one_active_per_team_key turns into a no-op when a
        // concurrent writer already created the active row — so this never
        // supersedes (and never clobbers) an existing config. There is no
        // unique constraint on `version`, so version 1 is always safe here.
        await this.parametersRepository
            .createQueryBuilder()
            .insert()
            .into(ParametersModel)
            .values({
                uuid: uuidv4(),
                configKey,
                configValue,
                team: { uuid: teamId } as never,
                active: true,
                version: 1,
            })
            .orIgnore()
            .execute();

        // Return whatever active row is now present — ours, or the one a
        // concurrent writer created — so callers get the real config.
        const active = await this.parametersRepository.findOne({
            where: {
                team: { uuid: teamId },
                configKey,
                active: true,
            } as FindOneOptions<ParametersModel>['where'],
            relations: {
                team: true,
            },
        });

        return active
            ? mapSimpleModelToEntity(active, ParametersEntity)
            : undefined;
    }
}
