import { ConflictException, Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';

import {
    SCHEDULE_ERROR_CODES,
    type ScheduleErrorCode,
    type SecurityScanSchedule,
} from '../domain/scan-schedule';
import { SecurityScanScheduleModel } from './security-scan-schedule.model';
import type { ScanRepositoryKey } from './security-scan.repository';

export const SECURITY_SCAN_SCHEDULE_REPOSITORY_TOKEN = Symbol.for(
    'SecurityScanScheduleRepository',
);

export type SecurityScanScheduleSettings = Pick<
    SecurityScanSchedule,
    | 'cadence'
    | 'budget'
    | 'mode'
    | 'modelId'
    | 'teamId'
    | 'contextProfile'
    | 'businessPolicies'
    | 'customInstructions'
    | 'analyses'
    | 'includeLinkedRepositories'
> & {
    /**
     * Omitted: the stored next run is left as it is, in the write itself, so
     * an edit never writes back a time the cron moved in between.
     */
    nextRunAt?: string;
    createdBy?: SecurityScanSchedule['createdBy'];
    /** Omitted: an existing schedule keeps its state, a new one is enabled. */
    enabled?: boolean;
};

export interface ISecurityScanScheduleRepository {
    /** The repository's schedule, created or replaced, in one write. */
    save(
        organizationId: string,
        repository: ScanRepositoryKey,
        settings: SecurityScanScheduleSettings,
    ): Promise<SecurityScanSchedule>;
    find(
        organizationId: string,
        repository: ScanRepositoryKey,
    ): Promise<SecurityScanSchedule | null>;
    list(organizationId: string): Promise<SecurityScanSchedule[]>;
    remove(
        organizationId: string,
        repository: ScanRepositoryKey,
    ): Promise<boolean>;
    /**
     * Pauses or resumes the repository's schedule and nothing else, moving
     * its next run when given. Null when it has none.
     */
    setEnabled(
        organizationId: string,
        repository: ScanRepositoryKey,
        enabled: boolean,
        nextRunAt?: Date,
    ): Promise<SecurityScanSchedule | null>;
    /** Enabled schedules due at `now`, oldest first. */
    findDue(now: Date, limit: number): Promise<SecurityScanSchedule[]>;
    /**
     * Moves a due schedule to its next run, only if no other instance did
     * first: true means this caller runs it.
     */
    claim(uuid: string, dueAt: string, nextRunAt: Date): Promise<boolean>;
    recordRun(
        uuid: string,
        run: {
            lastRunAt: string;
            lastScanId?: string;
            lastError?: string;
            lastErrorCode?: ScheduleErrorCode;
        },
    ): Promise<void>;
    /** Says why a due run has not started yet, leaving its last run as is. */
    recordError(uuid: string, lastError: string): Promise<void>;
}

const sameRepository = (repository: ScanRepositoryKey) => ({
    'repository.platform': repository.platform,
    'repository.host': repository.host,
    'repository.id': repository.id,
});

@Injectable()
export class SecurityScanScheduleRepository implements ISecurityScanScheduleRepository {
    constructor(
        @InjectModel(SecurityScanScheduleModel.name)
        private readonly model: Model<SecurityScanScheduleModel>,
    ) {}

    async save(
        organizationId: string,
        repository: ScanRepositoryKey,
        settings: SecurityScanScheduleSettings,
    ): Promise<SecurityScanSchedule> {
        const write = () =>
            this.model
                .findOneAndUpdate(
                    {
                        organizationId,
                        ...sameRepository(repository),
                        // Concurrent first saves must not replace an established owner.
                        ...(settings.createdBy?.userId && {
                            $or: [
                                { 'createdBy.userId': null },
                                {
                                    'createdBy.userId':
                                        settings.createdBy.userId,
                                },
                            ],
                        }),
                    },
                    {
                        $set: {
                            organizationId,
                            repository: {
                                platform: repository.platform,
                                host: repository.host,
                                id: repository.id,
                            },
                            teamId: settings.teamId,
                            ...(settings.analyses && {
                                analyses: settings.analyses,
                            }),
                            ...(settings.businessPolicies && {
                                businessPolicies: settings.businessPolicies,
                            }),
                            ...(settings.customInstructions && {
                                customInstructions: settings.customInstructions,
                            }),
                            ...(settings.contextProfile !== undefined && {
                                contextProfile: settings.contextProfile,
                            }),
                            cadence: settings.cadence,
                            budget: settings.budget,
                            mode: settings.mode,
                            ...(settings.includeLinkedRepositories !==
                                undefined && {
                                includeLinkedRepositories:
                                    settings.includeLinkedRepositories,
                            }),
                            ...(typeof settings.enabled === 'boolean'
                                ? { enabled: settings.enabled }
                                : {}),
                            ...(settings.nextRunAt
                                ? { nextRunAt: new Date(settings.nextRunAt) }
                                : {}),
                            ...(settings.modelId
                                ? { modelId: settings.modelId }
                                : {}),
                            ...(settings.createdBy
                                ? { createdBy: settings.createdBy }
                                : {}),
                        },
                        // Saved without saying (or with no boolean), a
                        // schedule keeps its state; a new one is enabled.
                        ...(typeof settings.enabled === 'boolean'
                            ? {}
                            : { $setOnInsert: { enabled: true } }),
                        // Back to the Deep scan routing when no model is picked.
                        $unset: {
                            ...(settings.customInstructions === '' && {
                                customInstructions: '',
                            }),
                            ...(!settings.modelId && { modelId: '' }),
                            // An explicit legacy profile replaces a previous multi-analysis selection.
                            ...(!settings.analyses &&
                                settings.contextProfile !== undefined && {
                                    analyses: '',
                                }),
                        },
                    },
                    { upsert: true, returnDocument: 'after' },
                )
                .lean()
                .exec();
        // Two saves of one repository can both insert: the unique index
        // refuses the second, which then lands as an update of the first.
        const doc = await write().catch((error) => {
            if (error?.code !== 11000) throw error;
            return write().catch(async (retryError) => {
                if (retryError?.code !== 11000) throw retryError;
                // A conflict only when the schedule is there and owned by
                // someone else; a duplicate key on any other index is that
                // error, not a schedule conflict.
                const winner = await this.model
                    .findOne({ organizationId, ...sameRepository(repository) })
                    .lean()
                    .exec();
                if (
                    winner &&
                    settings.createdBy?.userId &&
                    winner.createdBy?.userId &&
                    winner.createdBy.userId !== settings.createdBy.userId
                )
                    throw new ConflictException(
                        'The schedule changed. Reload it before saving.',
                    );
                throw retryError;
            });
        });
        return toSchedule(doc);
    }

    async find(
        organizationId: string,
        repository: ScanRepositoryKey,
    ): Promise<SecurityScanSchedule | null> {
        const doc = await this.model
            .findOne({ organizationId, ...sameRepository(repository) })
            .lean()
            .exec();
        return doc ? toSchedule(doc) : null;
    }

    async list(organizationId: string): Promise<SecurityScanSchedule[]> {
        const docs = await this.model.find({ organizationId }).lean().exec();
        return docs.map(toSchedule);
    }

    async remove(
        organizationId: string,
        repository: ScanRepositoryKey,
    ): Promise<boolean> {
        const result = await this.model.deleteOne({
            organizationId,
            ...sameRepository(repository),
        });
        return result.deletedCount > 0;
    }

    async setEnabled(
        organizationId: string,
        repository: ScanRepositoryKey,
        enabled: boolean,
        nextRunAt?: Date,
    ): Promise<SecurityScanSchedule | null> {
        const doc = await this.model
            .findOneAndUpdate(
                { organizationId, ...sameRepository(repository) },
                { $set: { enabled, ...(nextRunAt ? { nextRunAt } : {}) } },
                { returnDocument: 'after' },
            )
            .lean()
            .exec();
        return doc ? toSchedule(doc) : null;
    }

    async findDue(now: Date, limit: number): Promise<SecurityScanSchedule[]> {
        const docs = await this.model
            .find({ enabled: true, nextRunAt: { $lte: now } })
            .sort({ nextRunAt: 1 })
            .limit(limit)
            .lean()
            .exec();
        return docs.map(toSchedule);
    }

    async claim(
        uuid: string,
        dueAt: string,
        nextRunAt: Date,
    ): Promise<boolean> {
        const result = await this.model.updateOne(
            { _id: uuid, enabled: true, nextRunAt: new Date(dueAt) },
            { $set: { nextRunAt } },
        );
        return (result?.modifiedCount ?? 0) > 0;
    }

    async recordError(uuid: string, lastError: string): Promise<void> {
        // A wait for room is not a failure: it clears the code.
        await this.model.updateOne(
            { _id: uuid },
            { $set: { lastError }, $unset: { lastErrorCode: '' } },
        );
    }

    async recordRun(
        uuid: string,
        run: {
            lastRunAt: string;
            lastScanId?: string;
            lastError?: string;
            lastErrorCode?: ScheduleErrorCode;
        },
    ): Promise<void> {
        await this.model.updateOne(
            { _id: uuid },
            run.lastError
                ? {
                      $set: {
                          lastRunAt: run.lastRunAt,
                          lastError: run.lastError,
                          ...(run.lastErrorCode
                              ? { lastErrorCode: run.lastErrorCode }
                              : {}),
                      },
                      ...(run.lastErrorCode
                          ? {}
                          : { $unset: { lastErrorCode: '' } }),
                  }
                : {
                      $set: {
                          lastRunAt: run.lastRunAt,
                          lastScanId: run.lastScanId,
                      },
                      $unset: { lastError: '', lastErrorCode: '' },
                  },
        );
    }
}

function toSchedule(doc: any): SecurityScanSchedule {
    const iso = (d: unknown) =>
        d instanceof Date ? d.toISOString() : (d as string | undefined);
    return {
        uuid: String(doc._id ?? doc.uuid),
        organizationId: doc.organizationId,
        teamId: doc.teamId,
        repository: doc.repository,
        cadence: doc.cadence,
        budget: doc.budget ?? {},
        mode: doc.mode ?? 'incremental',
        ...(doc.modelId ? { modelId: doc.modelId } : {}),
        ...(doc.analyses?.length && { analyses: doc.analyses }),
        ...(doc.businessPolicies?.length && {
            businessPolicies: doc.businessPolicies,
        }),
        ...(doc.customInstructions && {
            customInstructions: doc.customInstructions,
        }),
        ...(doc.contextProfile && { contextProfile: doc.contextProfile }),
        ...(doc.includeLinkedRepositories && {
            includeLinkedRepositories: true,
        }),
        enabled: doc.enabled !== false,
        nextRunAt: iso(doc.nextRunAt)!,
        ...(doc.lastRunAt ? { lastRunAt: doc.lastRunAt } : {}),
        ...(doc.lastScanId ? { lastScanId: doc.lastScanId } : {}),
        ...(doc.lastError ? { lastError: doc.lastError } : {}),
        ...(SCHEDULE_ERROR_CODES.includes(
            doc.lastErrorCode as ScheduleErrorCode,
        )
            ? { lastErrorCode: doc.lastErrorCode as ScheduleErrorCode }
            : {}),
        ...(doc.createdBy ? { createdBy: doc.createdBy } : {}),
    };
}
