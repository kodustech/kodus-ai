/**
 * Monthly spend attributes each model to the BYOK credential that paid for it.
 * The pairs must come from the `tu_cred_byok_v1` index, not from fetching
 * every BYOK span of the month (21.7M spans examined for 6.9k returned in
 * production), and must be exactly the pairs the spans recorded.
 *
 * Runs against a REAL MongoDB in a throwaway database.
 */
import { MONGO_QUERY_MAX_TIME_MS } from '@libs/core/infrastructure/database/mongo/query-timeout';
import { ANALYTICS_READ_PREFERENCE } from '@libs/core/infrastructure/database/mongo/read-preference';
import mongoose, { Connection, Model } from 'mongoose';

import { ensureTokenUsageIndexes } from '@libs/core/infrastructure/database/mongo/token-usage/ensure-indexes';

import {
    ObservabilityTelemetryModel,
    ObservabilityTelemetryModelSchema,
} from './schemas/observabilityTelemetry.model';
import { TokenUsageRepository } from './tokenUsage.repository';
import { resolveMongoTestGate } from '../../../../../test/integration/mongo-test-uri';

// Runs in CI (TEST_MONGODB_URI); skips locally without it, fails in CI
// when the URI is missing instead of passing with nothing asserted.
// No API_MG_DB_HOST fallback: that is a docker-network hostname that never
// resolves from the host, so a local .env carrying it must skip, not fail.
const gate = resolveMongoTestGate('kodus_test', false);
const TEST_DB = 'kodus_token_usage_cred_it';
const ORG = 'org-cred-it';
const start = new Date('2026-11-01T00:00:00Z');
const end = new Date('2026-11-30T23:59:59Z');

const span = (tu: Record<string, unknown>, at = '2026-11-10T12:00:00Z') => ({
    name: 'llm',
    correlationId: 'c',
    duration: 1,
    timestamp: new Date(at),
    attributes: { organizationId: ORG, tu: { sys: false, ...tu } },
});

let connection: Connection | null = null;
let available = false;

(gate.shouldSkip ? describe.skip : describe)(
    'TokenUsageRepository.getModelCredentialPairs (real MongoDB)',
    () => {
        let model: Model<ObservabilityTelemetryModel>;
        let repository: TokenUsageRepository;

        beforeAll(async () => {
            const uri = gate.mongoUri;
            connection = await mongoose
                .createConnection(uri, {
                    dbName: TEST_DB,
                    serverSelectionTimeoutMS: 2000,
                })
                .asPromise();
            available = true;
            await connection.dropDatabase();
            model = connection.model<ObservabilityTelemetryModel>(
                ObservabilityTelemetryModel.name,
                ObservabilityTelemetryModelSchema,
            );
            await model.collection.insertMany([
                span({ isByok: true, model: 'gpt-5', credentialId: 'cred-a' }),
                span({ isByok: true, model: 'gpt-5', credentialId: 'cred-a' }),
                span({
                    isByok: true,
                    model: 'claude-5',
                    credentialId: 'cred-b',
                }),
                // BYOK with no credential (env key): no pair.
                span({ isByok: true, model: 'gemini-3', credentialId: '' }),
                // Not BYOK: no pair even with a credential.
                span({ isByok: false, model: 'gpt-5', credentialId: 'cred-c' }),
                // Outside the month: no pair.
                span(
                    { isByok: true, model: 'gpt-4', credentialId: 'cred-d' },
                    '2026-10-15T12:00:00Z',
                ),
            ] as any[]);
            await ensureTokenUsageIndexes(connection.db as any);
            await connection
                .collection('kodus_credit_charges')
                .createIndex({ spanId: 1 }, { unique: true });
            repository = new TokenUsageRepository(model as any, {} as any);
        }, 30_000);

        afterAll(async () => {
            if (connection) {
                if (available) await connection.dropDatabase();
                await connection.close();
            }
        });

        const query = { organizationId: ORG, start, end, byok: true } as any;

        it('returns each (model, credential) pair the month recorded, once', async () => {
            const pairs = await repository.getModelCredentialPairs(query);

            expect(
                pairs.map((p) => `${p.model}:${p.credentialId}`).sort(),
            ).toEqual(['claude-5:cred-b', 'gpt-5:cred-a']);
        });

        it('answers from the index without fetching a span', async () => {
            const aggregate = jest.spyOn(model, 'aggregate');
            await repository.getModelCredentialPairs(query);
            const pipeline = aggregate.mock.calls[0][0] as any[];
            aggregate.mockRestore();

            const explained: any = await model.collection
                .aggregate(pipeline)
                .explain('executionStats');
            const stats =
                explained.executionStats ??
                explained.stages?.[0]?.$cursor?.executionStats;

            expect(stats.totalDocsExamined).toBe(0);
            expect(JSON.stringify(explained)).toContain('tu_cred_byok_v1');
        });

        it.each(['getUsageOverview', 'getUsageByReview'] as const)(
            'keeps %s covered before the journal join',
            async (method) => {
                const org = 'coverage-' + method;
                const doc = span({
                    isByok: true,
                    model: 'gpt-5',
                    credentialId: 'own',
                });
                await model.collection.insertMany(
                    Array.from({ length: 64 }, (_, i) => ({
                        ...doc,
                        timestamp: new Date(doc.timestamp.getTime() + i),
                        attributes: {
                            ...doc.attributes,
                            organizationId: org,
                            prNumber: 42,
                        },
                    })) as any[],
                );
                await connection!.collection('kodus_credit_charges').insertOne({
                    spanId: 'coverage-' + org,
                    organizationId: org,
                    spanAt: doc.timestamp,
                    amountUsd: 1,
                });
                const repo = new TokenUsageRepository(model, {
                    tieredInputThresholds: async () => new Map(),
                } as any);
                const aggregate = jest.spyOn(model, 'aggregate');
                await repo[method]({
                    ...query,
                    organizationId: org,
                    splitCredentials: method === 'getUsageOverview',
                    gatewayIds: [],
                });
                const pipeline = aggregate.mock.calls[0][0] as any[];
                const options = aggregate.mock.results[0].value.options;
                aggregate.mockRestore();
                const review = method === 'getUsageByReview';
                expect(options).toEqual({
                    maxTimeMS: MONGO_QUERY_MAX_TIME_MS,
                    readPreference: ANALYTICS_READ_PREFERENCE,
                    ...(review && { allowDiskUse: true }),
                });
                expect(pipeline.map((stage) => Object.keys(stage))).toEqual(
                    [
                        '$match',
                        '$project',
                        '$set',
                        '$match',
                        '$unionWith',
                        ...(review
                            ? [
                                  '$group',
                                  '$group',
                                  '$setWindowFields',
                                  '$match',
                                  '$unwind',
                                  '$replaceRoot',
                                  '$project',
                              ]
                            : ['$project', '$facet']),
                    ].map((stage) => [stage]),
                );
                expect(pipeline[0]).toEqual({
                    $match: {
                        'attributes.organizationId': org,
                        'timestamp': { $gte: start, $lte: end },
                        'attributes.tu.isByok': true,
                        ...(review && {
                            'attributes.prNumber': { $type: 'number' },
                            'correlationId': { $gt: '' },
                        }),
                    },
                });
                const branch = pipeline[4].$unionWith;
                expect(branch.coll).toBe('observability_telemetry');
                expect(branch.pipeline[0]).toEqual({
                    $match: {
                        $and: [
                            pipeline[0].$match,
                            {
                                'attributes.tu.model': {
                                    $gte: 'fireworks/accounts/fireworks/models/',
                                    $lt: 'fireworks/accounts/fireworks/models0',
                                },
                            },
                        ],
                    },
                });
                expect(branch.pipeline[1]).toEqual(pipeline[1]);
                expect(branch.pipeline[2]).toEqual(pipeline[2]);
                expect(pipeline[3]).toEqual({ $match: { legacy: false } });
                expect(branch.pipeline[3]).toEqual({
                    $match: { legacy: true },
                });
                expect(branch.pipeline[4]).toEqual({
                    $set: { legacySpanId: { $toString: '$_id' } },
                });
                expect(branch.pipeline[5]).toEqual({
                    $lookup: {
                        from: 'kodus_credit_charges',
                        localField: 'legacySpanId',
                        foreignField: 'spanId',
                        as: 'debits',
                    },
                });
                const explained: any = await model.collection
                    .aggregate(pipeline)
                    .explain('executionStats');
                const stats =
                    explained.executionStats ??
                    explained.stages?.[0]?.$cursor?.executionStats;
                expect(stats.totalDocsExamined).toBe(0);
                expect(stats.nReturned).toBe(64);
                const secondary = explained.stages.find(
                    (stage: any) => stage.$unionWith,
                ).$unionWith.pipeline[0].$cursor.executionStats;
                expect(secondary.nReturned).toBe(0);
                expect(JSON.stringify(secondary.executionStages)).toContain(
                    'tu_legacy_fireworks_v1',
                );
                // Mongo may examine one boundary key from the next tenant.
                expect(secondary.totalKeysExamined).toBeLessThanOrEqual(1);
                expect(secondary.totalDocsExamined).toBe(0);
                expect(JSON.stringify(explained)).toContain('tu_cover_byok_v6');
                await model.collection.insertOne({
                    ...doc,
                    attributes: {
                        ...doc.attributes,
                        organizationId: org,
                        prNumber: 42,
                        tu: {
                            ...doc.attributes.tu,
                            model: 'fireworks/accounts/fireworks/models/glm-5p3',
                        },
                    },
                } as any);
                const legacyPlan: any = await model.collection
                    .aggregate(pipeline)
                    .explain('executionStats');
                const legacyStats = legacyPlan.stages.find(
                    (stage: any) => stage.$unionWith,
                ).$unionWith.pipeline[0].$cursor.executionStats;
                expect(legacyStats.nReturned).toBe(1);
                expect(legacyStats.totalDocsExamined).toBe(0);
            },
        );

        it('covers the all-usage cursor and preserves the original provider outside the journal window', async () => {
            const org = 'all-historical';
            const id =
                'fireworks/accounts/fireworks/models/deepseek-v4-pro-0813';
            const repo = new TokenUsageRepository(model, {
                tieredInputThresholds: async () => new Map(),
            } as any);
            const docs = ['kodus', 'openai_compatible'].map((provider) => {
                const doc = span(
                    {
                        isByok: true,
                        credentialId: provider,
                        model: id,
                        input: 1000000,
                        output: 0,
                        total: 1000000,
                        cacheRead: 0,
                        cacheWrite: 0,
                        reasoning: 0,
                    },
                    '2026-10-12T12:00:00Z',
                );
                return {
                    ...doc,
                    attributes: {
                        ...doc.attributes,
                        'organizationId': org,
                        'gen_ai.response.model': provider + ':' + id,
                    },
                };
            });
            await model.collection.insertMany(docs as any[]);
            const aggregate = jest.spyOn(model, 'aggregate');
            const report = await repo.getUsageOverview({
                organizationId: org,
                start: new Date('2026-10-12T11:59:59Z'),
                end: new Date('2026-10-12T12:00:01Z'),
                byok: false,
                splitCredentials: true,
                gatewayIds: [],
            });
            const pipeline = aggregate.mock.calls[0][0] as any[];
            aggregate.mockRestore();
            const explain: any = await model.collection
                .aggregate(pipeline)
                .explain('executionStats');
            expect(
                explain.stages[0].$cursor.executionStats.totalDocsExamined,
            ).toBe(0);
            const plan = explain.stages[0].$cursor.queryPlanner.winningPlan;
            // The slot-based engine nests the logical plan under queryPlan.
            let scan = plan.queryPlan ?? plan;
            while (scan.inputStage) scan = scan.inputStage;
            expect(scan.indexName).toBe('tu_cover_sys_v5');
            expect(
                report.byModel.find((r) => r.credentialId === 'kodus')
                    ?.kodusCost?.total,
            ).toBe(1.32);
            expect(
                report.byModel.find(
                    (r) => r.credentialId === 'openai_compatible',
                )?.kodusCost,
            ).toBeUndefined();
        });

        it('avoids per-span journal lookups for an own-key organization', async () => {
            const repo = new TokenUsageRepository(model, {
                tieredInputThresholds: async () => new Map(),
            } as any);
            const aggregate = jest.spyOn(model, 'aggregate');
            try {
                await repo.getUsageOverview({
                    ...query,
                    models: 'gpt-5',
                    splitCredentials: true,
                    gatewayIds: [],
                });
                await repo.getDailyUsage({
                    ...query,
                    models: 'gpt-5',
                    gatewayIds: [],
                });
                expect(
                    aggregate.mock.calls.map(([stages]) =>
                        stages?.map((stage) => Object.keys(stage)[0]),
                    ),
                ).toEqual([
                    ['$match', '$project', '$facet'],
                    ['$match', '$group', '$project'],
                ]);
            } finally {
                aggregate.mockRestore();
            }
        });

        it.each(['forward', 'reverse'])(
            'keeps same-day spend on each rotated key in %s insertion order',
            async (order) => {
                const organizationId = 'rotation-' + order;
                const id = 'fireworks/accounts/fireworks/models/glm-5p3';
                const docs = ['own', 'old', 'new'].map((credentialId, i) => {
                    const doc = span({
                        model: id,
                        credentialId,
                        isByok: true,
                        input: 1000000,
                        output: 0,
                        total: 1000000,
                        cacheRead: 0,
                        cacheWrite: 0,
                        reasoning: 0,
                    });
                    const amount = credentialId === 'old' ? 1.25 : 1.5;
                    return {
                        ...doc,
                        attributes: {
                            ...doc.attributes,
                            organizationId,
                            ...(i > 0 && {
                                kodusReceipt: {
                                    pricing: {
                                        inputPerMillion: amount,
                                        outputPerMillion: 4.4,
                                    },
                                },
                                kodusAmountUsd: amount,
                            }),
                        },
                    };
                });
                if (order === 'reverse') docs.reverse();
                await model.collection.insertMany(docs as any[]);
                const repo = new TokenUsageRepository(model, {
                    tieredInputThresholds: async () => new Map(),
                } as any);
                const query = {
                    organizationId,
                    start,
                    end,
                    byok: true,
                    models: id,
                    splitCredentials: true,
                };
                for (const rows of [
                    await repo.getDailyUsage(query),
                    await repo.getSummaryByModel(query),
                    (await repo.getUsageOverview(query)).byModel,
                ]) {
                    expect(
                        rows
                            .map((r) => [r.credentialId, r.kodusCost?.total])
                            .sort(),
                    ).toEqual([
                        ['new', 1.5],
                        ['old', 1.25],
                        ['own', undefined],
                    ]);
                    expect(
                        rows.reduce(
                            (sum, r) => sum + (r.kodusCost?.total ?? 0),
                            0,
                        ),
                    ).toBe(2.75);
                }
            },
        );

        it.each([
            ['deepseek-v4-pro-0813', 0.9504, 0.2436],
            ['deepseek-v4p1-flash', 0.1582, 0.2436],
            ['deepseek-v4-flash-0731', 0.1582, 0.2436],
            ['glm-5p2', 1.084, 1.156],
            ['kimi-k2p7-code', 0.894, 1.156],
        ] as const)(
            'prices %s across the catalog change before merging a review',
            async (suffix, before, after) => {
                const id = 'fireworks/accounts/fireworks/models/' + suffix;
                const org = 'history-' + suffix;
                const docs = ['2026-10-10', '2026-11-10'].map((day) => {
                    const doc = span(
                        {
                            model: id,
                            credentialId: 'gateway',
                            isByok: true,
                            input: 1000000,
                            output: 100000,
                            total: 1100000,
                            cacheRead: 600000,
                            cacheWrite: 0,
                            reasoning: 0,
                        },
                        day + 'T12:00:00Z',
                    );
                    return {
                        ...doc,
                        attributes: {
                            ...doc.attributes,
                            organizationId: org,
                            prNumber: 42,
                        },
                    };
                });
                await model.collection.insertMany(docs as any[]);
                const repo = new TokenUsageRepository(model, {
                    tieredInputThresholds: async () => new Map(),
                } as any);
                const query = {
                    organizationId: org,
                    start: new Date('2026-10-01'),
                    end,
                    byok: true,
                    models: id,
                    splitCredentials: true,
                    gatewayIds: ['gateway'],
                };
                const overview = await repo.getUsageOverview(query);
                for (const rows of [
                    overview.daily,
                    await repo.getDailyUsageByPr(query),
                    await repo.getDailyUsage(query),
                ])
                    expect(rows.map((r) => r.kodusCost?.total)).toEqual([
                        before,
                        after,
                    ]);
                for (const rows of [
                    overview.byPr,
                    overview.byArea,
                    overview.byTaskArea,
                    overview.byModel,
                    await repo.getUsageByReview(query),
                    await repo.getUsageByPr(query),
                    await repo.getSummaryByModel(query),
                ]) {
                    expect(rows).toHaveLength(1);
                    expect(rows[0].kodusCost?.total).toBe(before + after);
                    const old =
                        suffix === 'deepseek-v4-pro-0813'
                            ? [1.32, 3.96, 0.044]
                            : suffix === 'glm-5p2'
                              ? [1.4, 4.4, 0.14]
                              : suffix === 'kimi-k2p7-code'
                                ? [0.95, 4, 0.19]
                                : [0.22, 0.66, 0.007];
                    const current = suffix.startsWith('deepseek')
                        ? [0.3, 1.2, 0.006]
                        : [1.4, 4.4, 0.26];
                    expect(
                        rows[0].kodusRates
                            ?.map((rate) => [
                                rate.inputPerMillion,
                                rate.outputPerMillion,
                                rate.cacheReadPerMillion,
                            ])
                            .sort(),
                    ).toEqual([old, current].sort());
                }
            },
        );

        it('keeps a confirmed gateway model with no historical rate out of customer costs', async () => {
            const org = 'unknown-history';
            const doc = span(
                {
                    model: 'fireworks/accounts/fireworks/models/glm-5p3',
                    credentialId: 'gw',
                    isByok: true,
                    input: 1000000,
                    total: 1000000,
                },
                '2026-10-10T00:00:00Z',
            );
            await model.collection.insertOne({
                ...doc,
                attributes: {
                    ...doc.attributes,
                    organizationId: org,
                    prNumber: 42,
                },
            } as any);
            const repo = new TokenUsageRepository(model, {
                tieredInputThresholds: async () => new Map(),
            } as any);
            const rows = await repo.getUsageByReview({
                organizationId: org,
                byok: true,
                start: new Date('2026-10-01'),
                end,
                gatewayIds: ['gw'],
            });
            expect(
                rows.map((r) => [
                    r.kodusPricingMissing,
                    r.kodusRates,
                    r.kodusCost?.total,
                ]),
            ).toEqual([[true, [], 0]]);
        });

        it.each([true, false])(
            'prices removed keys and delayed sweeps without crossing tenants or overriding receipts (BYOK %s)',
            async (byok) => {
                const id =
                    'fireworks/accounts/fireworks/models/deepseek-v4-pro-0813';
                const org = 'journal-history-' + byok;
                const docs = [
                    'journal-only',
                    'removed',
                    'own',
                    'removed',
                    'removed',
                    'removed',
                    'journal-only',
                ].map((credentialId, i) => {
                    const doc = span(
                        {
                            model: id,
                            credentialId,
                            isByok: true,
                            input: 1000000,
                            cacheRead: 0,
                            cacheWrite: 0,
                            output: 0,
                            total: 1000000,
                            reasoning: 0,
                        },
                        i === 4
                            ? '2026-11-07T12:00:00Z'
                            : '2026-10-1' + i + 'T12:00:00Z',
                    );
                    return {
                        ...doc,
                        attributes: {
                            ...doc.attributes,
                            prNumber: 42,
                            organizationId: org,
                            ...(i === 3 && {
                                kodusReceipt: {
                                    pricing: {
                                        inputPerMillion: 8,
                                        outputPerMillion: 2,
                                    },
                                },
                                kodusAmountUsd: 8,
                            }),
                        },
                    };
                });
                const { insertedIds } = await model.collection.insertMany(
                    docs as any[],
                );
                const journal = connection!.collection('kodus_credit_charges');
                await journal.insertOne({
                    spanId: 'unrelated-' + org,
                    organizationId: org,
                    amountUsd: 200,
                    spanAt: docs[0].timestamp,
                });
                await journal.insertMany(
                    docs.slice(0, 6).map((_, i) => ({
                        spanId: String(insertedIds[i]),
                        spanAt: docs[i].timestamp,
                        organizationId: i === 2 ? 'unrelated' : org,
                        amountUsd: [0.31, 0, 90, 100, 1.32, 0.5][i],
                        status: i === 1 ? 'unpriced' : 'debited',
                        pricingAsOf:
                            i === 5
                                ? 'unknown'
                                : i === 4
                                  ? '2026-09-09'
                                  : '2026-11-03',
                    })),
                );
                const repo = new TokenUsageRepository(model, {
                    tieredInputThresholds: async () => new Map(),
                } as any);
                const query = {
                    organizationId: org,
                    start: new Date('2026-10-01'),
                    end,
                    byok,
                    models: id,
                    gatewayIds: [],
                };
                const overview = await repo.getUsageOverview({
                    ...query,
                    splitCredentials: true,
                });
                for (const rows of [
                    overview.daily,
                    await repo.getDailyUsageByPr(query),
                    await repo.getDailyUsage(query),
                ]) {
                    expect(rows.map((r) => r.kodusCost?.total)).toEqual([
                        0.31,
                        0,
                        undefined,
                        8,
                        0.5,
                        1.32,
                        1.32,
                    ]);
                    expect(rows[4].kodusUnallocatedUsd).toBe(0.5);
                    expect(rows[1].kodusRates).toEqual([]);
                    expect(rows[1].kodusPricingMissing).toBe(true);
                    expect(
                        rows[5].kodusRates?.map((p) => p.inputPerMillion),
                    ).toEqual([1.32]);
                    expect(
                        rows[0].kodusRates?.map((p) => p.inputPerMillion),
                    ).toEqual([0.3]);
                    for (const row of rows)
                        expect(row).not.toHaveProperty('credentialId');
                }
                expect(overview.byModel).toHaveLength(3);
                expect(
                    Math.round(
                        (overview.byModel.find(
                            (r) => r.credentialId === 'journal-only',
                        )?.kodusCost?.total ?? NaN) * 1e6,
                    ),
                ).toBe(1_630_000);
                for (const rows of [
                    overview.byPr,
                    overview.byArea,

                    await repo.getUsageByReview(query),
                    await repo.getUsageByPr(query),
                ]) {
                    expect(rows).toHaveLength(2);
                    expect(
                        rows.find((r) => r.kodusCost)?.kodusUnallocatedUsd,
                    ).toBe(0.5);
                    expect(
                        Math.round(
                            (rows.find((r) => r.kodusCost)?.kodusCost?.total ??
                                NaN) * 1e6,
                        ),
                    ).toBe(11_450_000);
                    expect(rows.find((r) => !r.kodusCost)?.input).toBe(1000000);
                }
            },
        );

        it('prices each legacy gateway call before merging cache buckets across overview facets', async () => {
            const id = 'fireworks/accounts/fireworks/models/glm-5p3-flash';
            const docs = ['gateway', 'gateway', 'gateway', 'own'].map(
                (credentialId, i) => {
                    const doc = span({
                        model: id,
                        credentialId,
                        isByok: true,
                        input: i === 0 ? 0 : 10,
                        output: 0,
                        total: i === 0 ? 0 : 10,
                        cacheRead: i === 0 ? 100 : 0,
                        cacheWrite: 0,
                        reasoning: 0,
                    });
                    return {
                        ...doc,
                        attributes: { ...doc.attributes, prNumber: 42 },
                    };
                },
            );
            await model.collection.insertMany(docs as any[]);
            const repo = new TokenUsageRepository(model, {
                tieredInputThresholds: async () => new Map(),
            } as any);
            const query = {
                organizationId: ORG,
                start,
                end,
                byok: true,
                models: id,
                splitCredentials: true,
                gatewayIds: ['gateway'],
            };
            const overview = await repo.getUsageOverview(query);
            // 100 cache reads cost 3 microdollars. Each 10-token call
            // rounds from 1.5 to 2 independently. The own key stays separate.
            for (const rows of [
                overview.daily,
                overview.byPr,
                overview.byArea,
                overview.byTaskArea,
                overview.byModel,
                await repo.getSummaryByModel(query),
                await repo.getDailyUsage(query),
                await repo.getUsageByPr(query),
                await repo.getDailyUsageByPr(query),
                await repo.getUsageByReview(query),
            ]) {
                expect(rows).toHaveLength(2);
                expect(rows.find((r) => r.kodusCost)?.kodusCost).toEqual({
                    input: 0.000003,
                    output: 0,
                    cacheWrite: 0,
                    cacheRead: 0.000003,
                    total: 0.000007,
                });
                expect(rows.find((r) => !r.kodusCost)?.input).toBe(10);
            }
            for (const rows of [
                overview.daily,
                overview.byPr,
                overview.byArea,
                overview.byTaskArea,
                await repo.getUsageByPr(query),
                await repo.getDailyUsageByPr(query),
                await repo.getUsageByReview(query),
            ]) {
                for (const row of rows)
                    expect(row).not.toHaveProperty('credentialId');
            }
        });

        it.each([
            ['glm-5p2', 1000000, 0, 0, 1.4],
            ['glm-5p3-flash', 830, 0, 0, 0.000124],
            ['glm-5p3', 129, 105, 9, 0.000101],
        ] as const)(
            'uses wallet rounding for %s on a retired key identified by a receipt',
            async (suffix, input, cacheRead, output, expected) => {
                const id = 'fireworks/accounts/fireworks/models/' + suffix;
                const doc = span(
                    {
                        model: id,
                        credentialId: 'retired',
                        isByok: true,
                        input,
                        output,
                        total: input + output,
                        cacheRead,
                        cacheWrite: 0,
                        reasoning: 0,
                    },
                    '2026-11-11T12:00:00Z',
                );
                const prDoc = {
                    ...doc,
                    attributes: { ...doc.attributes, prNumber: 45 },
                };
                const receipt = {
                    ...doc,
                    timestamp: new Date('2026-11-12T12:00:00Z'),
                    attributes: {
                        ...prDoc.attributes,
                        kodusReceipt: {
                            pricing: {
                                inputPerMillion: 7,
                                outputPerMillion: 8,
                            },
                        },
                        kodusAmountUsd: 7,
                    },
                };
                await model.collection.insertMany([prDoc, receipt] as any[]);
                const repo = new TokenUsageRepository(model, {
                    tieredInputThresholds: async () => new Map(),
                } as any);
                const query = {
                    organizationId: ORG,
                    start: doc.timestamp,
                    end,
                    byok: true,
                    models: id,
                    splitCredentials: true,
                    gatewayIds: ['new'],
                };
                const overview = await repo.getUsageOverview(query);
                expect(overview.daily.map((r) => r.kodusCost?.total)).toEqual([
                    expected,
                    7,
                ]);
                expect(overview.byModel[0].kodusCost?.total).toBe(7 + expected);
                const report = { ...query, splitCredentials: undefined };
                for (const rows of [
                    await repo.getUsageByPr(report),
                    await repo.getUsageByReview(report),
                    await repo.getUsageByArea(report),
                ]) {
                    expect(rows.map((r) => r.kodusCost?.total)).toEqual([
                        7 + expected,
                    ]);
                    expect(rows[0]).not.toHaveProperty('credentialId');
                }
                for (const rows of [
                    await repo.getDailyUsageByPr(report),
                    await repo.getDailyUsage(report),
                ]) {
                    expect(rows.map((r) => r.kodusCost?.total)).toEqual([
                        expected,
                        7,
                    ]);
                    for (const row of rows)
                        expect(row).not.toHaveProperty('credentialId');
                }
            },
        );

        it('groups the serving rate before merging daily costs and the overview', async () => {
            const id = 'kimi-k3.1-pro';
            const docs = [0.5, 0.25].map((rate) => {
                const doc = span({
                    isByok: true,
                    model: id,
                    input: 1000000,
                    output: 0,
                    cacheRead: 0,
                    cacheWrite: 0,
                    total: 1000000,
                    reasoning: 0,
                });
                return {
                    ...doc,
                    attributes: {
                        ...doc.attributes,
                        kodusReceipt: {
                            pricing: {
                                inputPerMillion: rate,
                                outputPerMillion: 5,
                            },
                        },
                        kodusAmountUsd: rate,
                    },
                };
            });
            // Excess cache on a third span must not reduce either earlier input.
            const excess = span({
                isByok: true,
                model: id,
                input: 1,
                output: 0,
                cacheRead: 1000000,
                cacheWrite: 0,
                total: 1,
                reasoning: 0,
            });
            await model.collection.insertMany([
                ...docs,
                {
                    ...excess,
                    attributes: {
                        ...excess.attributes,
                        kodusReceipt: docs[0].attributes.kodusReceipt,
                        kodusAmountUsd: 0.5,
                    },
                },
            ] as any[]);
            const repo = new TokenUsageRepository(model, {
                tieredInputThresholds: async () => new Map(),
            } as any);
            const query = {
                organizationId: ORG,
                start,
                end,
                byok: true,
                models: id,
            };
            const daily = await repo.getDailyUsage(query);
            const overview = await repo.getUsageOverview(query);
            const cost = {
                input: 0.75,
                output: 0,
                cacheRead: 0.5,
                cacheWrite: 0,
                total: 1.25,
            };
            for (const row of [daily[0], overview.byModel[0]]) {
                expect(
                    row.kodusRates?.map((rate) => rate.inputPerMillion).sort(),
                ).toEqual([0.25, 0.5]);
            }
            expect(daily.map((r) => r.kodusCost)).toEqual([cost]);
            expect(overview.byModel.map((r) => r.kodusCost)).toEqual([cost]);
        });
    },
);
