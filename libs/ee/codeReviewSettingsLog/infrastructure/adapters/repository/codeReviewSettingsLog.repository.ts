import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';

import {
    mapSimpleModelToEntity,
    mapSimpleModelsToEntities,
} from '@libs/core/infrastructure/repositories/mappers';
import { CodeReviewSettingsLogModel } from './schemas/codeReviewSettingsLog.model';
import { ICodeReviewSettingsLogRepository } from '@libs/ee/codeReviewSettingsLog/domain/contracts/codeReviewSettingsLog.repository.contract';
import { ICodeReviewSettingsLog } from '@libs/ee/codeReviewSettingsLog/domain/interfaces/codeReviewSettingsLog.interface';
import { CodeReviewSettingsLogEntity } from '@libs/ee/codeReviewSettingsLog/domain/entities/codeReviewSettingsLog.entity';

@Injectable()
export class CodeReviewSettingsLogRepository implements ICodeReviewSettingsLogRepository {
    constructor(
        @InjectModel(CodeReviewSettingsLogModel.name)
        private readonly codeReviewSettingsLogModel: Model<CodeReviewSettingsLogModel>,
    ) {}

    async create(
        codeReviewSettingsLog: Omit<ICodeReviewSettingsLog, 'uuid'>,
    ): Promise<CodeReviewSettingsLogEntity> {
        const saved = await this.codeReviewSettingsLogModel.create(
            codeReviewSettingsLog,
        );
        return mapSimpleModelToEntity(saved, CodeReviewSettingsLogEntity);
    }

    async find(
        filter?: Partial<ICodeReviewSettingsLog>,
    ): Promise<CodeReviewSettingsLogEntity[]> {
        const query = this.codeReviewSettingsLogModel.find(filter as any);

        query.sort({ createdAt: -1 });

        const codeReviewSettingsLog = await query.exec();

        return mapSimpleModelsToEntities<
            CodeReviewSettingsLogModel,
            CodeReviewSettingsLogEntity
        >(codeReviewSettingsLog, CodeReviewSettingsLogEntity);
    }

    async findPage(
        filter: Record<string, unknown>,
        { skip, limit }: { skip: number; limit: number },
    ): Promise<{ logs: CodeReviewSettingsLogEntity[]; total: number }> {
        // Only `createdAt` in the sort: idx_org_createdAt serves it.
        const [docs, total] = await Promise.all([
            this.codeReviewSettingsLogModel
                .find(filter)
                .sort({ createdAt: -1 })
                .skip(skip)
                .limit(limit)
                .exec(),
            this.codeReviewSettingsLogModel.countDocuments(filter).exec(),
        ]);

        return {
            logs: mapSimpleModelsToEntities<
                CodeReviewSettingsLogModel,
                CodeReviewSettingsLogEntity
            >(docs, CodeReviewSettingsLogEntity),
            total,
        };
    }

    async findByOrganizationInRange(
        organizationId: string,
        from: Date,
        to: Date,
    ): Promise<CodeReviewSettingsLogEntity[]> {
        // Served by idx_org_createdAt.
        const docs = await this.codeReviewSettingsLogModel
            .find({ organizationId, createdAt: { $gte: from, $lte: to } })
            .sort({ createdAt: 1 })
            .exec();

        return mapSimpleModelsToEntities<
            CodeReviewSettingsLogModel,
            CodeReviewSettingsLogEntity
        >(docs, CodeReviewSettingsLogEntity);
    }
}
