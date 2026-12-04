import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, PipelineStage, QueryFilter } from 'mongoose';

import {
    mapSimpleModelsToEntities,
    mapSimpleModelToEntity,
} from '@libs/core/infrastructure/repositories/mappers';
import { IKodyRulesRepository } from '@libs/kodyRules/domain/contracts/kodyRules.repository.contract';
import { KodyRulesEntity } from '@libs/kodyRules/domain/entities/kodyRules.entity';
import {
    IKodyRule,
    KodyRuleActivity,
    KodyRuleCompileInput,
    IKodyRules,
    KodyRulesStatus,
    IKodyRuleIndexEntry,
} from '@libs/kodyRules/domain/interfaces/kodyRules.interface';
import { KodyRulesModel } from '@libs/kodyRules/infrastructure/adapters/repositories/schemas/kodyRules.model';
import { MONGO_QUERY_MAX_TIME_MS } from '@libs/core/infrastructure/database/mongo/query-timeout';
import { KodyRulesValidationService } from '../service/kody-rules-validation.service';

/**
 * Field-level $set (`rules.$.field`) instead of replacing the whole matched
 * element (`rules.$`). Replacing the element means a caller that passes a
 * Partial silently wipes every field it omitted. Per-field $set also narrows
 * the concurrency window: two edits touching DIFFERENT fields of the same
 * rule no longer clobber each other (only same-field edits race,
 * last-write-wins, which is expected). Undefined fields are skipped, `null`
 * is written. Null when nothing is left to set (Mongo rejects an empty $set).
 */
function ruleFieldSet(
    updateData: Partial<IKodyRule>,
): Record<string, unknown> | null {
    const setFields: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(updateData)) {
        if (value !== undefined) {
            setFields[`rules.$.${key}`] = value;
        }
    }
    return Object.keys(setFields).length > 0 ? setFields : null;
}

// Match the same embedded rule and inputs in the write itself. Comparing
// individual example fields ignores BSON key order while preserving array order.
function compilerWriteFilter(
    ruleId: string,
    input: KodyRuleCompileInput,
    patch: Partial<IKodyRule>,
): Record<string, unknown> {
    const match: Record<string, unknown> = {
        uuid: { $eq: ruleId },
        title: { $eq: input.title ?? null },
        rule: { $eq: input.rule ?? null },
    };
    const examples = input.examples ?? [];
    if (examples.length) {
        match.examples = { $size: examples.length };
        examples.forEach((example, index) => {
            match[`examples.${index}.snippet`] = {
                $eq: example?.snippet ?? null,
            };
            match[`examples.${index}.isCorrect`] = {
                $eq: example?.isCorrect ?? null,
            };
        });
    } else {
        match['examples.0'] = { $exists: false };
    }
    if (patch.contextNeed !== undefined)
        match['contextNeed.source'] = { $ne: 'author' };
    if (patch.fileScope !== undefined)
        match['fileScope.source'] = { $ne: 'author' };
    return { rules: { $elemMatch: match } };
}

// Rule activity stamps only need day precision; this caps the writes.
const RULE_ACTIVITY_STAMP_INTERVAL_MS = 24 * 60 * 60 * 1000;

@Injectable()
export class KodyRulesRepository implements IKodyRulesRepository {
    private readonly kodyRulesValidationService: KodyRulesValidationService;

    constructor(
        @InjectModel(KodyRulesModel.name)
        private readonly kodyRulesModel: Model<KodyRulesModel>,
        kodyRulesValidationService: KodyRulesValidationService,
    ) {
        this.kodyRulesValidationService = kodyRulesValidationService;
    }

    getNativeCollection() {
        return this.kodyRulesModel.db.collection('kodyRules');
    }

    //#region Create
    async create(
        kodyRules: Omit<IKodyRules, 'uuid'>,
    ): Promise<KodyRulesEntity> {
        const saved = await this.kodyRulesModel.create(kodyRules);
        return mapSimpleModelToEntity(saved, KodyRulesEntity);
    }
    //#endregion

    //#region Get/Find
    async findById(
        uuid: string,
        organizationId: string,
    ): Promise<IKodyRule | null> {
        const pipeline = [
            {
                $match: {
                    'rules.uuid': uuid,
                    organizationId,
                },
            },
            { $unwind: '$rules' },
            { $match: { 'rules.uuid': uuid } },
            { $replaceRoot: { newRoot: '$rules' } },
        ];

        const result = await this.kodyRulesModel
            .aggregate(pipeline)
            .option({ maxTimeMS: MONGO_QUERY_MAX_TIME_MS })
            .exec();
        return result.length > 0 ? result[0] : null;
    }

    async findOne(
        filter?: Partial<IKodyRules>,
    ): Promise<KodyRulesEntity | null> {
        // The domain filter names the stored fields; mongoose 9 types filters
        // by the model, whose embedded rules are complete documents.
        const doc = await this.kodyRulesModel
            .findOne(filter as QueryFilter<KodyRulesModel>)
            .exec();
        return doc ? mapSimpleModelToEntity(doc, KodyRulesEntity) : null;
    }

    async findOrganizationIdsWithRules(): Promise<string[]> {
        // Projection + lean: only the organizationId of docs that have ≥1 rule.
        // The detector sweep needs the org list, not every embedded rules array
        // (loading all of them would grow memory unbounded on a large fleet).
        const docs = await this.kodyRulesModel
            .find({ 'rules.0': { $exists: true } }, { organizationId: 1 })
            .lean()
            .exec();
        return docs
            .map((d: any) => d?.organizationId)
            .filter((id: unknown): id is string => typeof id === 'string');
    }

    async find(filter?: Partial<IKodyRules>): Promise<KodyRulesEntity[]> {
        if (!filter) {
            const docs = await this.kodyRulesModel.find().exec();
            return mapSimpleModelsToEntities(docs, KodyRulesEntity);
        }

        const pipeline: any[] = [];

        // Initial match for organizationId and other top-level properties
        const initialMatch: any = {};
        Object.keys(filter).forEach((key) => {
            if (key !== 'rules' && filter[key] !== undefined) {
                initialMatch[key] = filter[key];
            }
        });

        if (Object.keys(initialMatch).length > 0) {
            pipeline.push({ $match: initialMatch });
        }

        // If there are rules in the filter
        if (filter.rules?.length > 0) {
            // Unwind to separate the rules
            pipeline.push({ $unwind: '$rules' });

            // Build the conditions for the rules
            const rulesConditions = filter?.rules?.map((rule) => {
                const ruleMatch: any = {};

                Object.keys(rule).forEach((key) => {
                    if (rule[key] !== undefined) {
                        ruleMatch[`rules.${key}`] = rule[key];
                    }
                });

                return ruleMatch;
            });

            // Add the $match with $or for the rule conditions
            if (rulesConditions.length > 0) {
                pipeline.push({
                    $match: {
                        $or: rulesConditions.map((condition) => {
                            // Includes rules that match the condition or have undefined properties.
                            return {
                                $or: [condition],
                            };
                        }),
                    },
                });
            }

            // Group back while keeping only the filtered rules
            pipeline.push({
                $group: {
                    _id: '$_id',
                    organizationId: { $first: '$organizationId' },
                    rules: { $push: '$rules' },
                    createdAt: { $first: '$createdAt' },
                    updatedAt: { $first: '$updatedAt' },
                },
            });
        }

        const docs = await this.kodyRulesModel
            .aggregate(pipeline)
            .option({ maxTimeMS: MONGO_QUERY_MAX_TIME_MS })
            .exec();

        return mapSimpleModelsToEntities(docs, KodyRulesEntity);
    }

    async findByOrganizationId(
        organizationId: string,
    ): Promise<KodyRulesEntity | null> {
        // lean: the mapper reads plain data, and hydrating a document of
        // hundreds of KB (every rule, examples, compiled detectors) into a
        // Mongoose document on every review cost CPU for nothing.
        const doc = await this.kodyRulesModel
            .findOne({ organizationId })
            .lean()
            .exec();
        return doc ? mapSimpleModelToEntity(doc, KodyRulesEntity) : null;
    }

    async findLiveRulesByOrganizationId(
        organizationId: string,
    ): Promise<KodyRulesEntity | null> {
        const [doc] = await this.kodyRulesModel
            .aggregate([
                { $match: { organizationId } },
                // findOne's document, should an organization have two.
                { $limit: 1 },
                {
                    $project: {
                        organizationId: 1,
                        createdAt: 1,
                        updatedAt: 1,
                        rules: {
                            $filter: {
                                input: '$rules',
                                as: 'rule',
                                cond: {
                                    $ne: [
                                        '$$rule.status',
                                        KodyRulesStatus.DELETED,
                                    ],
                                },
                            },
                        },
                    },
                },
            ])
            .option({ maxTimeMS: MONGO_QUERY_MAX_TIME_MS })
            .exec();
        return doc ? mapSimpleModelToEntity(doc, KodyRulesEntity) : null;
    }

    async updateRulesFields(
        organizationId: string,
        uuid: string,
        changes: Array<{ ruleId: string; patch: Partial<IKodyRule> }>,
    ): Promise<string[]> {
        const ops = changes
            .map(({ ruleId, patch }) => ({
                ruleId,
                setFields: ruleFieldSet(patch),
            }))
            .filter(({ setFields }) => setFields);
        if (!ops.length) return [];

        // One bulkWrite instead of a findAndModify per rule fired in
        // parallel: the writes all land on the same document, where parallel
        // ones only conflicted and retried, and each one sent the whole
        // document back.
        try {
            const result = await this.kodyRulesModel.bulkWrite(
                ops.map(({ ruleId, setFields }) => ({
                    updateOne: {
                        // `$eq`: an id that arrives as an object must not
                        // become an operator, as in the other rule writes.
                        // Scoped to the organization in the query itself.
                        filter: {
                            '_id': { $eq: uuid },
                            'organizationId': { $eq: organizationId },
                            'rules.uuid': { $eq: ruleId },
                        },
                        update: { $set: setFields },
                    },
                })),
                { ordered: false },
            );
            // Only a readable count proves every rule was written; without one
            // the rules are checked below.
            if (
                typeof result?.matchedCount === 'number' &&
                result.matchedCount >= ops.length
            ) {
                return [];
            }
            // A rule removed between the read and this write matched
            // nothing: report it as not written instead of counting it.
            const stored = (await this.kodyRulesModel
                .findOne(
                    {
                        _id: { $eq: uuid },
                        organizationId: { $eq: organizationId },
                    },
                    { 'rules.uuid': 1 },
                )
                .lean()
                .exec()) as { rules?: Array<{ uuid?: string }> } | null;
            const present = new Set(
                (stored?.rules ?? []).map((rule) => rule.uuid),
            );
            return ops
                .filter((op) => !present.has(op.ruleId))
                .map((op) => op.ruleId);
        } catch (error) {
            const failed = new Set<number>(
                (
                    (error as { writeErrors?: Array<{ index: number }> })
                        ?.writeErrors ?? []
                ).map((e) => e.index),
            );
            if (!failed.size) throw error;
            return ops.filter((_, i) => failed.has(i)).map((op) => op.ruleId);
        }
    }

    async findRulesIndex(
        organizationId: string,
    ): Promise<IKodyRuleIndexEntry[]> {
        // Project inside MongoDB: the embedded rules array carries each
        // rule's body, examples and compiled detector, and a picker only
        // needs the title and where the rule lives. Uses the organizationId
        // index from kodyRules.model.ts.
        const pipeline: PipelineStage[] = [
            { $match: { organizationId } },
            { $unwind: '$rules' },
            {
                $project: {
                    _id: 0,
                    uuid: '$rules.uuid',
                    title: '$rules.title',
                    repositoryId: '$rules.repositoryId',
                    directoryId: '$rules.directoryId',
                    type: '$rules.type',
                    status: '$rules.status',
                    centralizedConfig: {
                        connectionScoped:
                            '$rules.centralizedConfig.connectionScoped',
                        sourceConnectionId:
                            '$rules.centralizedConfig.sourceConnectionId',
                    },
                },
            },
        ];

        return this.kodyRulesModel
            .aggregate<IKodyRuleIndexEntry>(pipeline)
            .option({ maxTimeMS: MONGO_QUERY_MAX_TIME_MS })
            .exec();
    }

    async countRules(
        organizationId: string,
        status?: KodyRulesStatus,
    ): Promise<number> {
        // Count via aggregation so the doc itself (which embeds the
        // full rules array — can be large on active orgs) never leaves
        // MongoDB just to return a single number. Requires the
        // organizationId index from kodyRules.model.ts for sub-ms
        // lookups.
        const pipeline: PipelineStage[] = [{ $match: { organizationId } }];
        if (status) {
            pipeline.push({
                $project: {
                    total: {
                        $size: {
                            $filter: {
                                input: { $ifNull: ['$rules', []] },
                                as: 'rule',
                                cond: { $eq: ['$$rule.status', status] },
                            },
                        },
                    },
                },
            });
        } else {
            pipeline.push({
                $project: { total: { $size: { $ifNull: ['$rules', []] } } },
            });
        }
        const [result] = await this.kodyRulesModel
            .aggregate<{ total: number }>(pipeline)
            .option({ maxTimeMS: MONGO_QUERY_MAX_TIME_MS })
            .exec();
        return result?.total ?? 0;
    }

    async countRulesByRepository(
        organizationId: string,
        statuses: KodyRulesStatus[],
    ): Promise<
        Array<{
            repositoryId: string;
            directoryId: string | null;
            count: number;
        }>
    > {
        // One aggregation returns the per-(repo, directory) counts for the
        // whole org, instead of one full-array fetch per repository card.
        // Unwinds the embedded array, keeps the requested statuses, then
        // groups. directoryId is null for repository-level rules (the field
        // is absent on those, which $group collapses to null).
        const pipeline: PipelineStage[] = [
            { $match: { organizationId } },
            { $unwind: '$rules' },
            { $match: { 'rules.status': { $in: statuses } } },
            {
                $group: {
                    _id: {
                        repositoryId: '$rules.repositoryId',
                        directoryId: '$rules.directoryId',
                    },
                    count: { $sum: 1 },
                },
            },
            {
                $project: {
                    _id: 0,
                    repositoryId: '$_id.repositoryId',
                    directoryId: { $ifNull: ['$_id.directoryId', null] },
                    count: 1,
                },
            },
        ];

        return this.kodyRulesModel
            .aggregate<{
                repositoryId: string;
                directoryId: string | null;
                count: number;
            }>(pipeline)
            .option({ maxTimeMS: MONGO_QUERY_MAX_TIME_MS })
            .exec();
    }
    //#endregion

    //#region Update
    async update(
        uuid: string,
        updateData: Partial<IKodyRules>,
    ): Promise<KodyRulesEntity | null> {
        const updated = await this.kodyRulesModel
            .findOneAndUpdate(
                { _id: uuid },
                { $set: updateData },
                { returnDocument: 'after' },
            )
            .exec();
        return updated
            ? mapSimpleModelToEntity(updated, KodyRulesEntity)
            : null;
    }

    async addRule(
        uuid: string,
        newRule: Partial<IKodyRule>,
    ): Promise<KodyRulesEntity | null> {
        const updated = await this.kodyRulesModel
            .findOneAndUpdate(
                { _id: uuid },
                { $push: { rules: newRule } },
                { returnDocument: 'after' },
            )
            .exec();

        return mapSimpleModelToEntity(updated, KodyRulesEntity);
    }

    async updateRule(
        uuid: string,
        ruleId: string,
        updateData: Partial<IKodyRule>,
    ): Promise<KodyRulesEntity | null> {
        const setFields = ruleFieldSet(updateData);
        // Every caller reads back only the rule it wrote
        // (`entity.rules.find(r => r.uuid === ruleId)`), so the document
        // returned carries that rule alone instead of every rule of the
        // organization.
        const projection = {
            organizationId: 1,
            // `$eq`: a ruleId that arrives as an object (`{ $ne: null }`)
            // must not turn into an operator that matches any rule.
            rules: { $elemMatch: { uuid: { $eq: ruleId } } },
        };

        // Nothing concrete to set (all-undefined patch) — avoid an empty $set,
        // which Mongo rejects. Return the current doc unchanged.
        if (!setFields) {
            const current = await this.kodyRulesModel
                .findOne(
                    { '_id': uuid, 'rules.uuid': { $eq: ruleId } },
                    projection,
                )
                .lean()
                .exec();
            return current
                ? mapSimpleModelToEntity(current, KodyRulesEntity)
                : null;
        }

        const updated = await this.kodyRulesModel
            .findOneAndUpdate(
                { '_id': uuid, 'rules.uuid': { $eq: ruleId } },
                { $set: setFields },
                { returnDocument: 'after', projection },
            )
            .lean()
            .exec();
        return updated
            ? mapSimpleModelToEntity(updated, KodyRulesEntity)
            : null;
    }

    /**
     * Same field-level `$set` as `updateRule`, addressed by organization and
     * rule id, and returning only the touched rule.
     *
     * Why not findByOrganizationId + updateRule: that pair loads the
     * organization's whole document (every rule) to find one rule, then
     * `{ new: true }` deserializes the whole document a second time. For an
     * organization with hundreds of rules, a sync that touches each rule paid
     * that per rule, synchronously, on the worker event loop. The
     * `rules.uuid` index serves this filter; the `$elemMatch` projection
     * brings back the one rule.
     */
    async updateRuleFieldsByOrganization(
        organizationId: string,
        ruleId: string,
        updateData: Partial<IKodyRule>,
        expectedInput?: KodyRuleCompileInput,
    ): Promise<Partial<IKodyRule> | null> {
        const setFields = ruleFieldSet(updateData);
        const filter = {
            organizationId: { $eq: organizationId },
            ...(expectedInput
                ? compilerWriteFilter(ruleId, expectedInput, updateData)
                : { 'rules.uuid': { $eq: ruleId } }),
        };
        const projection = { rules: { $elemMatch: { uuid: { $eq: ruleId } } } };

        // All-undefined patch: Mongo rejects an empty $set, so read instead.
        const doc = !setFields
            ? await this.kodyRulesModel
                  .findOne(filter, projection)
                  .lean()
                  .exec()
            : await this.kodyRulesModel
                  .findOneAndUpdate(
                      filter,
                      { $set: setFields },
                      { returnDocument: 'after', projection },
                  )
                  .lean()
                  .exec();

        const rule = (doc as { rules?: Partial<IKodyRule>[] } | null)
            ?.rules?.[0];
        if (!rule) {
            return null;
        }
        // Same normalization the entity applies when a caller reads
        // `entity.rules` (scope defaults to FILE).
        return KodyRulesEntity.create({
            organizationId,
            rules: [rule],
        } as IKodyRules).rules[0];
    }

    async existsForOrganization(organizationId: string): Promise<boolean> {
        const found = await this.kodyRulesModel
            .exists({ organizationId })
            .exec();
        return !!found;
    }
    //#endregion

    //#region Delete
    async delete(uuid: string): Promise<boolean> {
        const deleted = await this.kodyRulesModel.deleteOne({ _id: uuid });
        return deleted.deletedCount === 1;
    }

    async deleteRule(uuid: string, ruleId: string): Promise<boolean> {
        const deleted = await this.kodyRulesModel
            .updateOne(
                { _id: { $eq: uuid } },
                // `$eq`: an object ruleId would otherwise pull every rule.
                { $pull: { rules: { uuid: { $eq: ruleId } } } },
            )
            .exec();

        return deleted.acknowledged;
    }

    // updateOne: the caller only needs to know the rule was found. A
    // findAndModify with `new: true` sent the whole rules document back.
    async deleteRuleLogically(
        organizationId: string,
        ruleId: string,
    ): Promise<boolean> {
        const result = await this.kodyRulesModel
            .updateOne(
                {
                    'organizationId': { $eq: organizationId },
                    'rules.uuid': { $eq: ruleId },
                },
                { $set: { 'rules.$.status': KodyRulesStatus.DELETED } },
            )
            .exec();
        return result.matchedCount > 0;
    }

    async markAutoPausesDigested(
        organizationId: string,
        ruleId: string,
        pausedAts: Date[],
        digestedAt: Date,
    ): Promise<boolean> {
        const result = await this.kodyRulesModel
            .updateOne(
                { organizationId },
                {
                    $set: {
                        'rules.$[current].autoPause.digestedAt': digestedAt,
                        'rules.$[previous].lastAutoPause.digestedAt':
                            digestedAt,
                    },
                },
                {
                    arrayFilters: [
                        {
                            'current.uuid': ruleId,
                            'current.autoPause.pausedAt': { $in: pausedAts },
                        },
                        {
                            'previous.uuid': ruleId,
                            'previous.lastAutoPause.pausedAt': {
                                $in: pausedAts,
                            },
                        },
                    ],
                },
            )
            .exec();
        return result.modifiedCount > 0;
    }

    async recordRuleActivity(
        organizationId: string,
        activity: KodyRuleActivity,
        at: Date,
    ): Promise<void> {
        if (!activity.evaluated.length) return;
        const since = new Date(at.getTime() - RULE_ACTIVITY_STAMP_INTERVAL_MS);
        const $set: Record<string, Date> = {
            'rules.$[evaluated].lastEvaluatedAt': at,
            'rules.$[tracked].activityTrackedSince': at,
        };
        const arrayFilters: Record<string, unknown>[] = [
            {
                'evaluated.uuid': { $in: activity.evaluated },
                'evaluated.lastEvaluatedAt': { $not: { $gte: since } },
            },
            {
                'tracked.uuid': { $in: activity.evaluated },
                'tracked.activityTrackedSince': null,
            },
        ];
        // Mongo rejects an array filter the update does not use.
        if (activity.fired.length) {
            $set['rules.$[fired].lastFiredAt'] = at;
            arrayFilters.push({
                'fired.uuid': { $in: activity.fired },
                'fired.lastFiredAt': { $not: { $gte: since } },
            });
        }
        await this.kodyRulesModel
            .updateOne({ organizationId }, { $set }, { arrayFilters })
            .exec();
    }

    async updateRulesStatusByFilter(
        organizationId: string,
        repositoryId: string,
        directoryId?: string,
        newStatus: KodyRulesStatus = KodyRulesStatus.DELETED,
    ): Promise<KodyRulesEntity | null> {
        const filter: any = {
            organizationId,
            'rules.repositoryId': repositoryId,
        };

        if (directoryId) {
            filter['rules.directoryId'] = directoryId;
        }

        const updated = await this.kodyRulesModel
            .findOneAndUpdate(
                filter,
                {
                    $set: {
                        'rules.$[elem].status': newStatus,
                        'rules.$[elem].updatedAt': new Date(),
                    },
                },
                {
                    returnDocument: 'after',
                    arrayFilters: [
                        {
                            'elem.repositoryId': repositoryId,
                            ...(directoryId
                                ? { 'elem.directoryId': directoryId }
                                : {}),
                            'elem.status': { $ne: KodyRulesStatus.DELETED },
                        },
                    ],
                },
            )
            .exec();

        return updated
            ? mapSimpleModelToEntity(updated, KodyRulesEntity)
            : null;
    }
    //#endregion
}
