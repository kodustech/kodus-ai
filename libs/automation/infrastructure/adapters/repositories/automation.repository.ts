import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import {
    Any,
    FindManyOptions,
    FindOneOptions,
    In,
    Like,
    Repository,
    UpdateQueryBuilder,
} from 'typeorm';

import { createLogger } from '@libs/core/log/logger';
import { IAutomationRepository } from '@libs/automation/domain/automation/contracts/automation.repository';
import { AutomationEntity } from '@libs/automation/domain/automation/entities/automation.entity';
import { IAutomation } from '@libs/automation/domain/automation/interfaces/automation.interface';
import {
    mapSimpleModelsToEntities,
    mapSimpleModelToEntity,
} from '@libs/core/infrastructure/repositories/mappers';

import { AutomationModel } from './schemas/automation.model';

@Injectable()
export class AutomationRepository implements IAutomationRepository {
    private readonly logger = createLogger(AutomationRepository.name);

    constructor(
        @InjectRepository(AutomationModel)
        private readonly automationRepository: Repository<AutomationModel>,
    ) {}

    async findOne(filter: Partial<IAutomation>): Promise<AutomationEntity> {
        try {
            if (!filter) return undefined;

            const findOneOptions: FindOneOptions<AutomationModel> = {
                where: {
                    ...filter,
                    tags: filter.tags ? In(filter.tags) : undefined,
                    antiPatterns: filter.antiPatterns
                        ? In(filter.antiPatterns)
                        : undefined,
                },
            };

            const diagnosticAnalysisSelected =
                await this.automationRepository.findOne(findOneOptions);

            if (!diagnosticAnalysisSelected) return undefined;

            return mapSimpleModelToEntity(
                diagnosticAnalysisSelected,
                AutomationEntity,
            );
        } catch (error) {
            this.logger.error({
                message: 'findOne failed',
                context: 'AutomationRepository',
                error,
            });
        }
    }

    create(automation: IAutomation): Promise<AutomationEntity> {
        try {
            const automationModel =
                this.automationRepository.create(automation);

            return mapSimpleModelToEntity(automationModel, AutomationEntity);
        } catch (error) {
            this.logger.error({
                message: 'create failed',
                context: 'AutomationRepository',
                error,
            });
        }
    }

    async update(
        filter: Partial<IAutomation>,
        data: Partial<IAutomation>,
    ): Promise<AutomationEntity> {
        try {
            const queryBuilder: UpdateQueryBuilder<AutomationModel> =
                this.automationRepository
                    .createQueryBuilder('automation')
                    .update(AutomationModel)
                    .set(data)
                    .where('uuid = :uuid', { uuid: data.uuid });

            const automationSelected = await queryBuilder.execute();

            if (automationSelected && data?.uuid) {
                const findOneOptions: FindOneOptions<AutomationModel> = {
                    where: {
                        uuid: data.uuid,
                    },
                };

                const insertedData =
                    await this.automationRepository.findOne(findOneOptions);

                if (!insertedData) {
                    return null;
                }

                if (insertedData) {
                    return mapSimpleModelToEntity(
                        insertedData,
                        AutomationEntity,
                    );
                }
            }

            return null;
        } catch (error) {
            this.logger.error({
                message: 'update failed',
                context: 'AutomationRepository',
                error,
            });
        }
    }

    async delete(uuid: string): Promise<void> {
        try {
            await this.automationRepository.delete(uuid);
        } catch (error) {
            this.logger.error({
                message: 'delete failed',
                context: 'AutomationRepository',
                error,
            });
        }
    }

    async findById(uuid: string): Promise<AutomationEntity> {
        try {
            const queryBuilder =
                this.automationRepository.createQueryBuilder('automation');

            const automationSelected = await queryBuilder
                .where('user.uuid = :uuid', { uuid })
                .getOne();

            return mapSimpleModelToEntity(automationSelected, AutomationEntity);
        } catch (error) {
            this.logger.error({
                message: 'findById failed',
                context: 'AutomationRepository',
                error,
            });
        }
    }

    async find(filter?: Partial<IAutomation>): Promise<AutomationEntity[]> {
        try {
            const whereConditions: any = { ...filter };

            if (filter?.tags && filter.tags.length > 0) {
                delete whereConditions.tags;

                whereConditions.tags = Any(
                    filter.tags.map((tag) => Like(`%${tag}%`)),
                );
            }

            if (filter?.antiPatterns && filter.antiPatterns.length > 0) {
                delete whereConditions.antiPatterns;

                whereConditions.antiPatterns = Any(
                    filter.antiPatterns.map((antiPattern) =>
                        Like(`%${antiPattern}%`),
                    ),
                );
            }

            const findOneOptions: FindManyOptions<AutomationModel> = {
                where: whereConditions,
            };

            const automationModel =
                await this.automationRepository.find(findOneOptions);

            return mapSimpleModelsToEntities(automationModel, AutomationEntity);
        } catch (error) {
            this.logger.error({
                message: 'Failed to find automations',
                context: AutomationRepository.name,
                error,
                metadata: { filter },
            });
            return [];
        }
    }
}
