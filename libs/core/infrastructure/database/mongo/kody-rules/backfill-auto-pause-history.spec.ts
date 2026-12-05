import {
    autoPauseRecordsFromRules,
    backfillKodyRuleAutoPauses,
} from './backfill-auto-pause-history';

const pause = (pausedAt: string, over: Record<string, unknown> = {}) => ({
    state: 'ignored',
    pausedAt: new Date(pausedAt),
    windowStart: new Date('2026-09-22T06:00:00Z'),
    windowEnd: new Date(pausedAt),
    triggers: 14,
    implemented: 2,
    rate: 0.14,
    thumbsUp: 0,
    thumbsDown: 1,
    digestedAt: new Date('2026-10-26T09:00:00Z'),
    ...over,
});

const rule = (over: Record<string, unknown> = {}) => ({
    uuid: 'rule-1',
    title: 'Use the logger',
    repositoryId: 'repo-1',
    directoryId: 'dir-1',
    origin: 'past_reviews',
    status: 'paused',
    ...over,
});

describe('autoPauseRecordsFromRules', () => {
    it('a rule still paused gives one open record with the rule as it is', () => {
        expect(
            autoPauseRecordsFromRules('org-1', [
                rule({ autoPause: pause('2026-10-22T06:00:00Z') }),
            ]),
        ).toEqual([
            {
                organizationId: 'org-1',
                ruleId: 'rule-1',
                ruleTitle: 'Use the logger',
                repositoryId: 'repo-1',
                directoryId: 'dir-1',
                origin: 'past_reviews',
                state: 'ignored',
                pausedAt: new Date('2026-10-22T06:00:00Z'),
                windowStart: new Date('2026-09-22T06:00:00Z'),
                windowEnd: new Date('2026-10-22T06:00:00Z'),
                triggers: 14,
                implemented: 2,
                rate: 0.14,
                thumbsUp: 0,
                thumbsDown: 1,
                resumedAt: null,
                resumedBy: null,
            },
        ]);
    });

    it('a resumed rule gives a record closed at its resume, by nobody known', () => {
        const [record] = autoPauseRecordsFromRules('org-1', [
            rule({
                status: 'active',
                lastAutoPause: pause('2026-10-22T06:00:00Z'),
                resumedAt: new Date('2026-10-28T12:00:00Z'),
            }),
        ]);

        expect(record).toEqual(
            expect.objectContaining({
                pausedAt: new Date('2026-10-22T06:00:00Z'),
                resumedAt: new Date('2026-10-28T12:00:00Z'),
                resumedBy: null,
            }),
        );
    });

    it('a rule paused again keeps both pauses; the earlier one closed by the resume between them', () => {
        const records = autoPauseRecordsFromRules('org-1', [
            rule({
                autoPause: pause('2026-11-20T06:00:00Z', { state: 'noisy' }),
                lastAutoPause: pause('2026-10-22T06:00:00Z'),
                resumedAt: new Date('2026-10-28T12:00:00Z'),
            }),
        ]);

        expect(
            records.map((r) => [r.state, r.pausedAt, r.resumedAt]),
        ).toEqual([
            ['noisy', new Date('2026-11-20T06:00:00Z'), null],
            [
                'ignored',
                new Date('2026-10-22T06:00:00Z'),
                new Date('2026-10-28T12:00:00Z'),
            ],
        ]);
    });

    it('leaves the resume unknown when the stored one predates the pause', () => {
        const [record] = autoPauseRecordsFromRules('org-1', [
            rule({
                lastAutoPause: pause('2026-10-22T06:00:00Z'),
                resumedAt: new Date('2026-10-01T00:00:00Z'),
            }),
        ]);

        expect(record.resumedAt).toBeNull();
    });

    it('reads dates stored as strings, and a global rule with no directory', () => {
        const [record] = autoPauseRecordsFromRules('org-1', [
            rule({
                repositoryId: undefined,
                directoryId: undefined,
                origin: undefined,
                autoPause: {
                    ...pause('2026-10-22T06:00:00Z'),
                    pausedAt: '2026-10-22T06:00:00.000Z',
                    windowStart: '2026-09-22T06:00:00.000Z',
                    windowEnd: '2026-10-22T06:00:00.000Z',
                },
            }),
        ]);

        expect(record).toEqual(
            expect.objectContaining({
                repositoryId: 'global',
                directoryId: null,
                origin: null,
                pausedAt: new Date('2026-10-22T06:00:00Z'),
                windowStart: new Date('2026-09-22T06:00:00Z'),
            }),
        );
    });

    it.each([
        ['a rule never auto-paused', rule()],
        ['a rule with no id', rule({ uuid: undefined, autoPause: pause('2026-10-22T06:00:00Z') })],
        ['a pause with no date', rule({ autoPause: { ...pause('2026-10-22T06:00:00Z'), pausedAt: null } })],
    ])('skips %s', (_label, stored) => {
        expect(autoPauseRecordsFromRules('org-1', [stored])).toEqual([]);
    });
});

describe('backfillKodyRuleAutoPauses', () => {
    const fakeDb = (docs: unknown[], upsertedCount = 1) => {
        const bulkWrite = jest.fn().mockResolvedValue({ upsertedCount });
        const find = jest.fn().mockReturnValue({
            async *[Symbol.asyncIterator]() {
                yield* docs;
            },
        });
        const db = {
            collection: jest.fn((name: string) =>
                name === 'kodyRules' ? { find } : { bulkWrite },
            ),
        };
        return { db, find, bulkWrite };
    };

    const doc = {
        organizationId: 'org-1',
        rules: [rule({ autoPause: pause('2026-10-22T06:00:00Z') })],
    };

    it('upserts each pause on its unique key, keeping a record already there', async () => {
        const { db, bulkWrite } = fakeDb([doc]);

        const result = await backfillKodyRuleAutoPauses(db as any, {
            log: () => undefined,
        });

        expect(db.collection).toHaveBeenCalledWith('kodyRuleAutoPauses');
        const [operations, options] = bulkWrite.mock.calls[0];
        expect(options).toEqual({ ordered: false });
        expect(operations).toEqual([
            {
                updateOne: {
                    filter: {
                        organizationId: 'org-1',
                        ruleId: 'rule-1',
                        pausedAt: new Date('2026-10-22T06:00:00Z'),
                    },
                    update: {
                        $setOnInsert: expect.objectContaining({
                            ruleTitle: 'Use the logger',
                            resumedAt: null,
                            createdAt: expect.any(Date),
                            updatedAt: expect.any(Date),
                        }),
                    },
                    upsert: true,
                },
            },
        ]);
        expect(result).toEqual({ organizations: 1, records: 1, inserted: 1 });
    });

    it('a dry run writes nothing', async () => {
        const { db, bulkWrite } = fakeDb([doc]);

        const result = await backfillKodyRuleAutoPauses(db as any, {
            log: () => undefined,
            dryRun: true,
        });

        expect(bulkWrite).not.toHaveBeenCalled();
        expect(result).toEqual({ organizations: 1, records: 1, inserted: 0 });
    });
});
