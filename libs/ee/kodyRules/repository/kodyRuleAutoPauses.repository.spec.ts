import { MONGO_QUERY_MAX_TIME_MS } from '@libs/core/infrastructure/database/mongo/query-timeout';

import { KodyRuleAutoPausesRepository } from './kodyRuleAutoPauses.repository';

const pausedAt = new Date('2026-12-01T06:00:00Z');

const record = {
    organizationId: 'org-1',
    ruleId: 'rule-1',
    ruleTitle: 'Use the logger',
    repositoryId: 'repo-1',
    directoryId: null,
    origin: null,
    state: 'unused' as const,
    pausedAt,
    windowStart: new Date('2026-10-20T06:00:00Z'),
    windowEnd: pausedAt,
    triggers: 0,
    implemented: 0,
    rate: 0,
    thumbsUp: 0,
    thumbsDown: 0,
    resumedAt: null,
    resumedBy: null,
};

// A query as the repository chains it.
const chain = (result: unknown) => {
    const query: Record<string, jest.Mock> = {};
    for (const step of ['sort', 'limit', 'select', 'lean', 'maxTimeMS']) {
        query[step] = jest.fn(() => query);
    }
    query.exec = jest.fn().mockResolvedValue(result);
    return query;
};

describe('KodyRuleAutoPausesRepository', () => {
    it('records a pause once: a retried write keeps the first record', async () => {
        const exec = jest.fn().mockResolvedValue({});
        const updateOne = jest.fn().mockReturnValue({ exec });
        const repo = new KodyRuleAutoPausesRepository({ updateOne } as any);

        await repo.recordPause(record);

        expect(updateOne).toHaveBeenCalledWith(
            { organizationId: 'org-1', ruleId: 'rule-1', pausedAt },
            { $setOnInsert: record },
            { upsert: true },
        );
    });

    describe('recordResume', () => {
        const resumedAt = new Date('2026-12-03T10:00:00Z');
        const resumedBy = { userId: 'u-1', userEmail: 'admin@example.com' };
        const resumeWith = (result: unknown) => {
            const exec = jest.fn().mockResolvedValue(result);
            const updateOne = jest.fn().mockReturnValue({ exec });
            return {
                repo: new KodyRuleAutoPausesRepository({ updateOne } as any),
                updateOne,
            };
        };

        // One upsert on the pause's key: it closes the record the cron wrote,
        // or inserts it closed when that write failed or has not landed yet;
        // the cron's insert-only write then keeps it.
        it('closes the record of that pause, or inserts it closed', async () => {
            const { repo, updateOne } = resumeWith({ upsertedCount: 0 });

            await expect(
                repo.recordResume({ ...record, resumedAt, resumedBy }),
            ).resolves.toBe(false);

            const { resumedAt: _at, resumedBy: _by, ...asPaused } = record;
            expect(updateOne).toHaveBeenCalledWith(
                { organizationId: 'org-1', ruleId: 'rule-1', pausedAt },
                {
                    $setOnInsert: asPaused,
                    $set: { resumedAt, resumedBy },
                },
                { upsert: true },
            );
        });

        it('reports true when the record of the pause was missing', async () => {
            const { repo } = resumeWith({ upsertedCount: 1 });

            await expect(
                repo.recordResume({ ...record, resumedAt, resumedBy: null }),
            ).resolves.toBe(true);
        });
    });

    describe('findHistory', () => {
        const build = (rows: unknown[], total: number, first: unknown) => {
            const page = chain(rows);
            const oldest = chain(first);
            const count = chain(total);
            const model = {
                find: jest.fn().mockReturnValue(page),
                findOne: jest.fn().mockReturnValue(oldest),
                countDocuments: jest.fn().mockReturnValue(count),
            };
            return {
                repo: new KodyRuleAutoPausesRepository(model as any),
                model,
                page,
                oldest,
                count,
            };
        };

        it('lists one organization, newest first, with the total and the first pause', async () => {
            const { repo, model, page, oldest, count } = build(
                [{ ...record, _id: { toString: () => 'id-1' } }],
                3,
                { pausedAt: new Date('2026-10-23T06:00:00Z') },
            );

            const result = await repo.findHistory({
                organizationId: 'org-1',
                limit: 20,
            });

            expect(model.find).toHaveBeenCalledWith({
                organizationId: 'org-1',
            });
            expect(page.sort).toHaveBeenCalledWith({ pausedAt: -1, _id: -1 });
            expect(page.limit).toHaveBeenCalledWith(20);
            expect(model.countDocuments).toHaveBeenCalledWith({
                organizationId: 'org-1',
            });
            expect(model.findOne).toHaveBeenCalledWith({
                organizationId: 'org-1',
            });
            expect(oldest.sort).toHaveBeenCalledWith({ pausedAt: 1 });
            expect(oldest.select).toHaveBeenCalledWith({ pausedAt: 1 });
            for (const query of [page, count, oldest]) {
                expect(query.maxTimeMS).toHaveBeenCalledWith(
                    MONGO_QUERY_MAX_TIME_MS,
                );
            }
            expect(result).toEqual({
                records: [
                    expect.objectContaining({ id: 'id-1', ruleId: 'rule-1' }),
                ],
                total: 3,
                firstPausedAt: new Date('2026-10-23T06:00:00Z'),
            });
            expect(result.records[0]).not.toHaveProperty('_id');
        });

        it('narrows to repositories and a directory, and pages after the last record', async () => {
            const { repo, model } = build([], 0, null);
            const after = {
                pausedAt,
                id: '64b7f0c2a1b2c3d4e5f60718',
            };

            const result = await repo.findHistory({
                organizationId: 'org-1',
                repositoryIds: ['global', 'repo-1'],
                directoryId: 'dir-1',
                after,
                limit: 20,
            });

            const scope = {
                organizationId: 'org-1',
                repositoryId: { $in: ['global', 'repo-1'] },
                directoryId: 'dir-1',
            };
            expect(model.countDocuments).toHaveBeenCalledWith(scope);
            // The first pause is of the whole scope, not of this page.
            expect(model.findOne).toHaveBeenCalledWith(scope);
            const [filter] = model.find.mock.calls[0];
            expect(filter).toEqual({
                ...scope,
                $or: [
                    { pausedAt: { $lt: pausedAt } },
                    { pausedAt, _id: { $lt: expect.anything() } },
                ],
            });
            expect(String(filter.$or[1]._id.$lt)).toBe(after.id);
            expect(result.firstPausedAt).toBeNull();
        });
    });
});
