import { KodyRulesRepository } from './kodyRules.repository';
import { KodyRulesStatus } from '@libs/kodyRules/domain/interfaces/kodyRules.interface';
import { KodyRulesSchema } from '@libs/kodyRules/infrastructure/adapters/repositories/schemas/kodyRules.model';

// An aggregation as the repository chains it: options, then exec.
const query = (result: unknown) => ({
    exec: jest.fn().mockResolvedValue(result),
    option() {
        return this;
    },
});

describe('KodyRulesRepository.findById organization isolation', () => {
    it('restricts the document match to the requested organization', async () => {
        const aggregate = jest.fn().mockReturnValue(query([]));
        const repo = new KodyRulesRepository({ aggregate } as any, {} as any);

        await expect(
            repo.findById('foreign-rule', 'org-own'),
        ).resolves.toBeNull();
        expect(aggregate.mock.calls[0][0][0]).toEqual({
            $match: {
                'organizationId': 'org-own',
                'rules.uuid': 'foreign-rule',
            },
        });
    });

    it('never drops the organization filter, even for an empty id', async () => {
        const aggregate = jest.fn().mockReturnValue(query([]));
        const repo = new KodyRulesRepository({ aggregate } as any, {} as any);

        await expect(repo.findById('rule-own', '')).resolves.toBeNull();
        expect(aggregate.mock.calls[0][0][0]).toEqual({
            $match: { 'organizationId': '', 'rules.uuid': 'rule-own' },
        });
    });
});

/**
 * Regression coverage for the bulk-cleanup bug: the "Reset integration and
 * remove repositories config" flow used to leave directory-scoped and
 * non-ACTIVE rules behind because the Mongo filter forced
 * `rules.directoryId: null` and `elem.status: ACTIVE`. These tests pin the
 * fix: directoryId === undefined must match every rule under the repo, and
 * any non-DELETED status must be eligible for the bulk transition.
 */
describe('KodyRulesRepository.updateRulesStatusByFilter', () => {
    let model: any;
    let repo: KodyRulesRepository;
    let findOneAndUpdate: jest.Mock;
    let exec: jest.Mock;

    beforeEach(() => {
        exec = jest.fn().mockResolvedValue(null);
        findOneAndUpdate = jest.fn().mockReturnValue({ exec });
        model = { findOneAndUpdate };

        repo = new KodyRulesRepository(model as any, {} as any);
    });

    describe('directoryId === undefined (bulk repo cleanup)', () => {
        it('does not constrain on rules.directoryId in the doc filter', async () => {
            await repo.updateRulesStatusByFilter('org-1', 'repo-1');

            const [filter] = findOneAndUpdate.mock.calls[0];
            expect(filter.organizationId).toBe('org-1');
            expect(filter['rules.repositoryId']).toBe('repo-1');
            expect(filter).not.toHaveProperty('rules.directoryId');
        });

        it('does not constrain on elem.directoryId in arrayFilters', async () => {
            await repo.updateRulesStatusByFilter('org-1', 'repo-1');

            const [, , options] = findOneAndUpdate.mock.calls[0];
            const [arrayFilter] = options.arrayFilters;
            expect(arrayFilter['elem.repositoryId']).toBe('repo-1');
            expect(arrayFilter).not.toHaveProperty('elem.directoryId');
        });

        it('matches every non-DELETED status (not just ACTIVE)', async () => {
            await repo.updateRulesStatusByFilter('org-1', 'repo-1');

            const [, , options] = findOneAndUpdate.mock.calls[0];
            const [arrayFilter] = options.arrayFilters;
            expect(arrayFilter['elem.status']).toEqual({
                $ne: KodyRulesStatus.DELETED,
            });
        });

        it('defaults newStatus to DELETED', async () => {
            await repo.updateRulesStatusByFilter('org-1', 'repo-1');

            const [, update] = findOneAndUpdate.mock.calls[0];
            expect(update.$set['rules.$[elem].status']).toBe(
                KodyRulesStatus.DELETED,
            );
        });
    });

    describe('directoryId provided (per-directory cleanup)', () => {
        it('constrains both doc filter and arrayFilters on the directoryId', async () => {
            await repo.updateRulesStatusByFilter('org-1', 'repo-1', 'dir-9');

            const [filter, , options] = findOneAndUpdate.mock.calls[0];
            expect(filter['rules.directoryId']).toBe('dir-9');

            const [arrayFilter] = options.arrayFilters;
            expect(arrayFilter['elem.directoryId']).toBe('dir-9');
            expect(arrayFilter['elem.status']).toEqual({
                $ne: KodyRulesStatus.DELETED,
            });
        });
    });

    it('honors a custom newStatus when provided', async () => {
        await repo.updateRulesStatusByFilter(
            'org-1',
            'repo-1',
            undefined,
            KodyRulesStatus.PAUSED,
        );

        const [, update] = findOneAndUpdate.mock.calls[0];
        expect(update.$set['rules.$[elem].status']).toBe(
            KodyRulesStatus.PAUSED,
        );
    });
});

describe('KodyRulesRepository.updateRule — clearing a field', () => {
    function build() {
        const exec = jest.fn().mockResolvedValue(null);
        const query = { exec, lean: () => ({ exec }) };
        const findOneAndUpdate = jest.fn().mockReturnValue(query);
        const findOne = jest.fn().mockReturnValue(query);
        const repo = new KodyRulesRepository(
            { findOneAndUpdate, findOne } as any,
            {} as any,
        );
        return { repo, findOneAndUpdate };
    }

    it('writes null, which clears the stored value', async () => {
        const { repo, findOneAndUpdate } = build();

        await repo.updateRule('doc-1', 'rule-1', { contextReferenceId: null });

        const [, update] = findOneAndUpdate.mock.calls[0];
        expect(update.$set).toEqual({ 'rules.$.contextReferenceId': null });
    });
});

describe('KodyRulesRepository.markAutoPausesDigested', () => {
    it('marks only the pause records that still carry the digested pausedAt', async () => {
        const exec = jest.fn().mockResolvedValue({ modifiedCount: 1 });
        const updateOne = jest.fn().mockReturnValue({ exec });
        const repo = new KodyRulesRepository({ updateOne } as any, {} as any);
        const pausedAt = new Date('2026-10-21T06:00:00Z');
        const digestedAt = new Date('2026-10-26T09:00:00Z');

        await expect(
            repo.markAutoPausesDigested(
                'org-1',
                'rule-1',
                [pausedAt],
                digestedAt,
            ),
        ).resolves.toBe(true);

        expect(updateOne).toHaveBeenCalledWith(
            { organizationId: 'org-1' },
            {
                $set: {
                    'rules.$[current].autoPause.digestedAt': digestedAt,
                    'rules.$[previous].lastAutoPause.digestedAt': digestedAt,
                },
            },
            {
                arrayFilters: [
                    {
                        'current.uuid': 'rule-1',
                        'current.autoPause.pausedAt': { $in: [pausedAt] },
                    },
                    {
                        'previous.uuid': 'rule-1',
                        'previous.lastAutoPause.pausedAt': { $in: [pausedAt] },
                    },
                ],
            },
        );
    });

    it('reports false when nothing matched', async () => {
        const exec = jest.fn().mockResolvedValue({ modifiedCount: 0 });
        const repo = new KodyRulesRepository(
            { updateOne: jest.fn().mockReturnValue({ exec }) } as any,
            {} as any,
        );

        await expect(
            repo.markAutoPausesDigested(
                'org-1',
                'rule-1',
                [new Date()],
                new Date(),
            ),
        ).resolves.toBe(false);
    });
});

describe('KodyRulesRepository.recordRuleActivity', () => {
    const at = new Date('2026-12-04T12:00:00Z');
    const dayBefore = new Date('2026-12-03T12:00:00Z');

    const buildRepo = () => {
        const exec = jest.fn().mockResolvedValue({ modifiedCount: 1 });
        const updateOne = jest.fn().mockReturnValue({ exec });
        const repo = new KodyRulesRepository({ updateOne } as any, {} as any);
        return { repo, updateOne };
    };

    it('stamps evaluated and fired rules at most once a day, and starts tracking once', async () => {
        const { repo, updateOne } = buildRepo();

        await repo.recordRuleActivity(
            'org-1',
            { evaluated: ['rule-1', 'rule-2'], fired: ['rule-2'] },
            at,
        );

        expect(updateOne).toHaveBeenCalledWith(
            { organizationId: 'org-1' },
            {
                $set: {
                    'rules.$[evaluated].lastEvaluatedAt': at,
                    'rules.$[tracked].activityTrackedSince': at,
                    'rules.$[fired].lastFiredAt': at,
                },
            },
            {
                arrayFilters: [
                    {
                        'evaluated.uuid': { $in: ['rule-1', 'rule-2'] },
                        'evaluated.lastEvaluatedAt': {
                            $not: { $gte: dayBefore },
                        },
                    },
                    {
                        'tracked.uuid': { $in: ['rule-1', 'rule-2'] },
                        'tracked.activityTrackedSince': null,
                    },
                    {
                        'fired.uuid': { $in: ['rule-2'] },
                        'fired.lastFiredAt': { $not: { $gte: dayBefore } },
                    },
                ],
            },
        );
    });

    it('leaves out the fired filter when nothing fired', async () => {
        // Mongo rejects an array filter the update does not use.
        const { repo, updateOne } = buildRepo();

        await repo.recordRuleActivity(
            'org-1',
            { evaluated: ['rule-1'], fired: [] },
            at,
        );

        const [, update, options] = updateOne.mock.calls[0];
        expect(Object.keys(update.$set)).toEqual([
            'rules.$[evaluated].lastEvaluatedAt',
            'rules.$[tracked].activityTrackedSince',
        ]);
        expect(options.arrayFilters).toHaveLength(2);
    });

    it('writes nothing when no rule was evaluated', async () => {
        const { repo, updateOne } = buildRepo();

        await repo.recordRuleActivity(
            'org-1',
            { evaluated: [], fired: [] },
            at,
        );

        expect(updateOne).not.toHaveBeenCalled();
    });
});

describe('KodyRulesModel schema indexes', () => {
    // findById() looks rules up by embedded `rules.uuid` with no org prefix;
    // without this multikey index it is a full collection scan across every
    // org's document. Guard against the index being dropped.
    it('declares a multikey index on rules.uuid', () => {
        const indexes = KodyRulesSchema.indexes();
        const hasRulesUuidIndex = indexes.some(
            ([fields]: [Record<string, unknown>, unknown]) =>
                fields && fields['rules.uuid'] === 1,
        );
        expect(hasRulesUuidIndex).toBe(true);
    });
});

describe('KodyRulesRepository.countRulesByRepository', () => {
    const buildRepo = (aggregateResult: unknown[]) => {
        const exec = jest.fn().mockResolvedValue(aggregateResult);
        const aggregate = jest.fn().mockReturnValue({
            exec,
            option() {
                return this;
            },
        });
        const modelMock = { aggregate } as any;
        const repo = new KodyRulesRepository(modelMock, {} as any);
        return { repo, aggregate, exec };
    };

    const statuses = [KodyRulesStatus.ACTIVE, KodyRulesStatus.PAUSED];

    it('builds an aggregation that scopes by org, filters status, and groups by (repo, dir)', async () => {
        const { repo, aggregate } = buildRepo([]);

        await repo.countRulesByRepository('org-1', statuses);

        const pipeline = aggregate.mock.calls[0][0];

        // Scoped to the org first (uses the organizationId index).
        expect(pipeline[0]).toEqual({ $match: { organizationId: 'org-1' } });

        // Unwinds the embedded array.
        expect(pipeline).toContainEqual({ $unwind: '$rules' });

        // Keeps only the requested statuses (ACTIVE + PAUSED here).
        expect(pipeline).toContainEqual({
            $match: { 'rules.status': { $in: statuses } },
        });

        // Groups by repository AND directory so repo-level and directory-level
        // counts stay distinct.
        const group = pipeline.find((stage: any) => stage.$group);
        expect(group.$group._id).toEqual({
            repositoryId: '$rules.repositoryId',
            directoryId: '$rules.directoryId',
        });
        expect(group.$group.count).toEqual({ $sum: 1 });
    });
});

describe('KodyRulesRepository.updateRule (field-level merge)', () => {
    const buildRepo = () => {
        const exec = jest.fn().mockResolvedValue(null);
        const query = { exec, lean: () => ({ exec }) };
        const findOneAndUpdate = jest.fn().mockReturnValue(query);
        const findOne = jest.fn().mockReturnValue(query);
        const modelMock = { findOneAndUpdate, findOne } as any;
        const repo = new KodyRulesRepository(modelMock, {} as any);
        return { repo, findOneAndUpdate, findOne };
    };

    it('sets each field under rules.$.<field>, not the whole element', async () => {
        const { repo, findOneAndUpdate } = buildRepo();

        await repo.updateRule('doc-1', 'rule-1', {
            title: 'New title',
            severity: 'high',
        } as any);

        const [filter, update] = findOneAndUpdate.mock.calls[0];
        expect(filter).toEqual({
            '_id': 'doc-1',
            'rules.uuid': { $eq: 'rule-1' },
        });
        // Per-field $set — NOT { 'rules.$': {...} } which would wipe omitted fields.
        expect(update).toEqual({
            $set: {
                'rules.$.title': 'New title',
                'rules.$.severity': 'high',
            },
        });
    });

    it('omits undefined fields from the $set', async () => {
        const { repo, findOneAndUpdate } = buildRepo();

        await repo.updateRule('doc-1', 'rule-1', {
            title: 'Only title',
            severity: undefined,
            path: undefined,
        } as any);

        const [, update] = findOneAndUpdate.mock.calls[0];
        expect(update).toEqual({ $set: { 'rules.$.title': 'Only title' } });
    });

    it('does not issue an empty $set when the patch has no concrete fields', async () => {
        const { repo, findOneAndUpdate, findOne } = buildRepo();

        await repo.updateRule('doc-1', 'rule-1', {
            severity: undefined,
        } as any);

        // Empty $set is rejected by Mongo — must fall back to a read.
        expect(findOneAndUpdate).not.toHaveBeenCalled();
        expect(findOne).toHaveBeenCalledWith(
            { '_id': 'doc-1', 'rules.uuid': { $eq: 'rule-1' } },
            expect.anything(),
        );
    });

    it('returns the rule it wrote, not every rule of the organization', async () => {
        const { repo, findOneAndUpdate } = buildRepo();

        await repo.updateRule('doc-1', 'rule-1', { title: 'New' } as any);

        const [, , options] = findOneAndUpdate.mock.calls[0];
        expect(options.projection.rules).toEqual({
            $elemMatch: { uuid: { $eq: 'rule-1' } },
        });
    });

    it('matches a ruleId sent as an object literally, never as an operator', async () => {
        const { repo, findOneAndUpdate } = buildRepo();
        const injected = { $ne: null } as unknown as string;

        await repo.updateRule('doc-1', injected, { title: 'New' } as any);

        const [filter, , options] = findOneAndUpdate.mock.calls[0];
        expect(filter['rules.uuid']).toEqual({ $eq: injected });
        expect(options.projection.rules.$elemMatch.uuid).toEqual({
            $eq: injected,
        });
    });
});

describe('KodyRulesRepository writes keyed by a rule id', () => {
    const injected = { $ne: null } as unknown as string;
    const buildRepo = () => {
        const exec = jest.fn().mockResolvedValue({ acknowledged: true });
        const query = { exec, lean: () => ({ exec }) };
        const updateOne = jest.fn().mockReturnValue(query);
        const findOneAndUpdate = jest.fn().mockReturnValue(query);
        const modelMock = { updateOne, findOneAndUpdate } as any;
        return {
            repo: new KodyRulesRepository(modelMock, {} as any),
            updateOne,
            findOneAndUpdate,
        };
    };

    it('deleteRule pulls only the rule whose id equals the one given', async () => {
        const { repo, updateOne } = buildRepo();

        // Distinct values, so a swapped uuid/ruleId would show.
        await repo.deleteRule('doc-1', injected);

        const [filter, update] = updateOne.mock.calls[0];
        expect(filter).toEqual({ _id: { $eq: 'doc-1' } });
        expect(update).toEqual({
            $pull: { rules: { uuid: { $eq: injected } } },
        });

        await repo.deleteRule(injected, 'rule-1');
        expect(updateOne.mock.calls[1][0]).toEqual({
            _id: { $eq: injected },
        });
    });

    it('updateRuleFieldsByOrganization patches only the rule whose id equals the one given', async () => {
        const { repo, findOneAndUpdate } = buildRepo();

        await repo.updateRuleFieldsByOrganization('org-1', injected, {
            title: 'New',
        } as any);

        const [filter, , options] = findOneAndUpdate.mock.calls[0];
        expect(filter['rules.uuid']).toEqual({ $eq: injected });
        expect(options.projection.rules.$elemMatch.uuid).toEqual({
            $eq: injected,
        });
    });
});

describe('KodyRulesRepository.updateRulesFields', () => {
    const build = (bulkWrite: jest.Mock) =>
        new KodyRulesRepository({ bulkWrite } as any, {} as any);

    it('writes every rule that has a field to set, in one unordered batch', async () => {
        const bulkWrite = jest.fn().mockResolvedValue({ matchedCount: 2 });

        const failed = await build(bulkWrite).updateRulesFields(
            'org-1',
            'doc-1',
            [
                { ruleId: 'r1', patch: { status: KodyRulesStatus.PAUSED } },
                // Nothing to set: no op for it.
                { ruleId: 'r2', patch: { status: undefined } },
                { ruleId: 'r3', patch: { lockedByPlan: false } },
            ],
        );

        expect(failed).toEqual([]);
        const [ops, options] = bulkWrite.mock.calls[0];
        expect(ops).toEqual([
            {
                updateOne: {
                    filter: {
                        '_id': { $eq: 'doc-1' },
                        'organizationId': { $eq: 'org-1' },
                        'rules.uuid': { $eq: 'r1' },
                    },
                    update: {
                        $set: { 'rules.$.status': KodyRulesStatus.PAUSED },
                    },
                },
            },
            {
                updateOne: {
                    filter: {
                        '_id': { $eq: 'doc-1' },
                        'organizationId': { $eq: 'org-1' },
                        'rules.uuid': { $eq: 'r3' },
                    },
                    update: { $set: { 'rules.$.lockedByPlan': false } },
                },
            },
        ]);
        expect(options).toEqual({ ordered: false });
    });

    it('checks which rules exist when the write reports no count', async () => {
        const bulkWrite = jest.fn().mockResolvedValue({});
        const findOne = jest.fn(() => ({
            lean: () => ({ exec: async () => ({ rules: [] }) }),
        }));
        const repository = new KodyRulesRepository(
            { bulkWrite, findOne } as any,
            {} as any,
        );

        await expect(
            repository.updateRulesFields('org-1', 'doc-1', [
                { ruleId: 'r1', patch: { lockedByPlan: true } },
            ]),
        ).resolves.toEqual(['r1']);
    });

    it('reports a rule that matched nothing as not written', async () => {
        const bulkWrite = jest.fn().mockResolvedValue({ matchedCount: 1 });
        const findOne = jest.fn(() => ({
            lean: () => ({
                exec: async () => ({ rules: [{ uuid: 'r1' }] }),
            }),
        }));
        const repository = new KodyRulesRepository(
            { bulkWrite, findOne } as any,
            {} as any,
        );

        const failed = await repository.updateRulesFields('org-1', 'doc-1', [
            { ruleId: 'r1', patch: { lockedByPlan: true } },
            // Removed between the read and the write.
            { ruleId: 'gone', patch: { lockedByPlan: true } },
        ]);

        expect(failed).toEqual(['gone']);
    });

    it('sends nothing when no rule has a field to set', async () => {
        const bulkWrite = jest.fn();

        expect(
            await build(bulkWrite).updateRulesFields('org-1', 'doc-1', [
                { ruleId: 'r1', patch: {} },
            ]),
        ).toEqual([]);
        expect(bulkWrite).not.toHaveBeenCalled();
    });

    it('returns the rules whose write failed, by their position in the batch', async () => {
        const bulkWrite = jest
            .fn()
            .mockRejectedValue({ writeErrors: [{ index: 1 }] });

        const failed = await build(bulkWrite).updateRulesFields(
            'org-1',
            'doc-1',
            [
                { ruleId: 'r1', patch: { lockedByPlan: true } },
                { ruleId: 'r2', patch: { lockedByPlan: true } },
                { ruleId: 'r3', patch: { lockedByPlan: true } },
            ],
        );

        expect(failed).toEqual(['r2']);
    });

    it('rethrows an error that names no failed write', async () => {
        const bulkWrite = jest.fn().mockRejectedValue(new Error('timeout'));

        await expect(
            build(bulkWrite).updateRulesFields('org-1', 'doc-1', [
                { ruleId: 'r1', patch: { lockedByPlan: true } },
            ]),
        ).rejects.toThrow('timeout');
    });
});
