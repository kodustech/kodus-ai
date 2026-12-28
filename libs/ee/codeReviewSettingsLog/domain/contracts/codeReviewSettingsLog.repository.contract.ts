import { CodeReviewSettingsLogEntity } from '../entities/codeReviewSettingsLog.entity';
import { ICodeReviewSettingsLog } from '../interfaces/codeReviewSettingsLog.interface';

export const CODE_REVIEW_SETTINGS_LOG_REPOSITORY_TOKEN = Symbol(
    'CodeReviewSettingsLogRepository',
);

export interface ICodeReviewSettingsLogRepository {
    create(
        codeReviewSettingsLog: Omit<ICodeReviewSettingsLog, 'uuid'>,
    ): Promise<CodeReviewSettingsLogEntity>;

    find(
        filter?: Partial<ICodeReviewSettingsLog>,
    ): Promise<CodeReviewSettingsLogEntity[]>;

    /** One page of the entries matching a MongoDB filter, newest first. */
    findPage(
        filter: Record<string, unknown>,
        options: { skip: number; limit: number },
    ): Promise<{ logs: CodeReviewSettingsLogEntity[]; total: number }>;

    /** The organization's entries created in [from, to], oldest first. */
    findByOrganizationInRange(
        organizationId: string,
        from: Date,
        to: Date,
    ): Promise<CodeReviewSettingsLogEntity[]>;
}
