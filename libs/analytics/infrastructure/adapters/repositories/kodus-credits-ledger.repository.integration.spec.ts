/**
 * The ledger's state writes against a real MongoDB, in a throwaway database:
 * a charge moves only while pending and only within its organization.
 */
import { KodusChargeSpanIndex2026121600000000 } from '@libs/core/infrastructure/database/typeorm/migrations/2026121600000000-KodusChargeSpanIndex';
import { mongoMigrationClient } from '@libs/core/infrastructure/database/mongo/mongo-migration-client';
jest.mock(
    '@libs/core/infrastructure/database/mongo/mongo-migration-client',
    () => ({
        mongoMigrationsSkipped: () => false,
        mongoMigrationClient: jest.fn(),
    }),
);
import { MONGO_LONG_QUERY_MAX_TIME_MS } from '@libs/core/infrastructure/database/mongo/query-timeout';
import mongoose, { Connection, Model } from 'mongoose';

import { KodusCreditsLedgerRepository } from './kodus-credits-ledger.repository';
import {
    KodusCreditChargeModel,
    KodusCreditChargeModelSchema,
} from './schemas/kodusCreditCharge.model';
import { resolveMongoTestGate } from '../../../../../test/integration/mongo-test-uri';

// Runs in CI (TEST_MONGODB_URI); skips locally without it.
const gate = resolveMongoTestGate('kodus_test', false);
const TEST_DB = 'kodus_credits_ledger_it';

(gate.shouldSkip ? describe.skip : describe)(
    'KodusCreditsLedgerRepository state writes (real MongoDB)',
    () => {
        let connection: Connection;
        let model: Model<KodusCreditChargeModel>;
        let ledger: KodusCreditsLedgerRepository;
        const settledAt = new Date('2026-11-01T00:00:00Z');
        const charge = (
            spanId: string,
            organizationId: string,
            status: string,
            extra: Record<string, unknown> = {},
        ) => ({
            spanId,
            organizationId,
            status,
            modelId: 'kodus:model',
            tokens: {
                input: 1,
                output: 1,
                reasoning: 0,
                cacheRead: 0,
                cacheWrite: 0,
            },
            amountUsd: 0.01,
            spanAt: new Date('2026-11-20T00:00:00Z'),
            ...extra,
        });
        const stored = async (spanId: string) =>
            (await model.findOne({ spanId }).lean().exec()) as any;

        beforeAll(async () => {
            connection = await mongoose
                .createConnection(gate.mongoUri, {
                    dbName: TEST_DB,
                    autoIndex: false,
                    serverSelectionTimeoutMS: 5000,
                })
                .asPromise();
            await connection.dropDatabase();
            model = connection.model<KodusCreditChargeModel>(
                KodusCreditChargeModel.name,
                KodusCreditChargeModelSchema,
            );
            ledger = new KodusCreditsLedgerRepository(
                {} as any,
                model as any,
                {} as any,
            );
        }, 30_000);

        beforeEach(async () => {
            await model.deleteMany({});
            await model.collection.insertMany([
                charge('pending-1', 'org-1', 'pending'),
                charge('settled-1', 'org-1', 'debited', {
                    debitedAt: settledAt,
                }),
                charge('other-org', 'org-2', 'pending'),
                // Pending and in org-1, but never passed: proves the writes
                // follow the span ids and not just organization + status.
                charge('unlisted-1', 'org-1', 'pending'),
            ] as any[]);
        });

        afterAll(async () => {
            await connection?.dropDatabase();
            await connection?.close();
        });

        it('builds the unique lookup index twice safely without autoIndex', async () => {
            const close = jest.fn();
            (mongoMigrationClient as jest.Mock).mockResolvedValue({
                db: connection.db,
                close,
            });
            const migration = new KodusChargeSpanIndex2026121600000000();
            await migration.up();
            await migration.up();
            expect(close).toHaveBeenCalledTimes(2);
            const indexes = await model.collection.indexes();
            expect(
                indexes.find((index) => index.name === 'spanId_1'),
            ).toMatchObject({ key: { spanId: 1 }, unique: true });
            await expect(
                model.collection.insertOne(
                    charge('pending-1', 'org-1', 'pending') as any,
                ),
            ).rejects.toMatchObject({ code: 11000 });
        });

        it('reports a refused unique index without exposing the duplicate key or stopping startup', async () => {
            const isolated = connection.useDb(TEST_DB + '_duplicates');
            const close = jest.fn();
            (mongoMigrationClient as jest.Mock).mockResolvedValue({
                db: isolated.db,
                close,
            });
            const log = jest.spyOn(console, 'log').mockImplementation(() => {});
            try {
                const charges = isolated.collection('kodus_credit_charges');
                await charges.insertMany([
                    { spanId: 'private-duplicate' },
                    { spanId: 'private-duplicate' },
                ]);
                await new KodusChargeSpanIndex2026121600000000().up();
                expect(close).toHaveBeenCalledTimes(1);
                expect(log.mock.calls).toEqual([
                    [
                        '[release-indexes] ERROR kodus_credit_charges.spanId_1 not built (code 11000), fix by hand: existing documents break this unique index; deduplicate them',
                    ],
                ]);
                const unsafe = isolated.model(
                    KodusCreditChargeModel.name,
                    KodusCreditChargeModelSchema,
                );
                const repo = new KodusCreditsLedgerRepository(
                    {} as any,
                    unsafe,
                    {} as any,
                );
                const entry = charge('another', 'org-1', 'pending') as any;
                await expect(repo.journalCharges([entry])).rejects.toThrow(
                    new Error('Kodus credits require a unique spanId index'),
                );
                await expect(
                    repo.findPendingCharges('org-1', 5),
                ).rejects.toThrow(
                    new Error('Kodus credits require a unique spanId index'),
                );
                expect(await charges.countDocuments()).toBe(2);
                await charges.deleteOne({ spanId: 'private-duplicate' });
                await charges.createIndex({ spanId: 1 }, { unique: true });
                await repo.journalCharges([entry]);
                expect(
                    await charges.countDocuments({ spanId: 'another' }),
                ).toBe(1);
            } finally {
                log.mockRestore();
                await isolated.dropDatabase();
            }
        });

        it('filters old exports before journal lookup but retains long runs and legacy rows', async () => {
            await model.collection.createIndex({ spanId: 1 }, { unique: true });
            const telemetry = connection.model(
                'LateSpan',
                new mongoose.Schema({}, { strict: false }),
            );
            const repo = new KodusCreditsLedgerRepository(
                telemetry as any,
                model,
                {} as any,
            );
            const ago = (minutes: number) =>
                new Date(settledAt.getTime() - minutes * 60000);
            const row = (start: number, published?: number) => ({
                _id: new mongoose.Types.ObjectId(),
                timestamp: ago(start),
                ...(published === undefined
                    ? {}
                    : { kodusPublishedAt: ago(published) }),
                attributes: {
                    'organizationId': 'org-1',
                    'gen_ai.response.model': 'kodus:model',
                    'tu': { total: 1 },
                },
            });
            const replay = row(240, 1);
            const old = row(85, 84);
            const long = { ...row(80, 1), createdAt: ago(26) };
            const legacy = row(70);
            const recent = row(10, 9);
            await telemetry.collection.insertMany([
                replay,
                row(1600, 1),
                row(240, 220),
                old,
                long,
                legacy,
                recent,
            ]);
            const aggregate = jest.spyOn(telemetry.collection, 'aggregate');
            const spans = await repo.findKodusRoutedSpans({
                organizationId: 'org-1',
                after: ago(90),
                publishedAfter: ago(15),
                upTo: settledAt,
                limit: 10,
            });
            expect(aggregate.mock.calls).toEqual([
                [
                    [
                        {
                            $match: {
                                'attributes.organizationId': 'org-1',
                                'timestamp': { $gt: ago(90), $lte: settledAt },
                                'attributes.tu.total': { $gt: 0 },
                                '$expr': {
                                    $regexMatch: {
                                        input: {
                                            $ifNull: [
                                                {
                                                    $getField: {
                                                        field: 'gen_ai.response.model',
                                                        input: '$attributes',
                                                    },
                                                },
                                                '',
                                            ],
                                        },
                                        regex: '^kodus:',
                                    },
                                },
                            },
                        },
                        {
                            $match: {
                                $or: [
                                    { kodusPublishedAt: { $gt: ago(15) } },
                                    { kodusPublishedAt: null },
                                    { timestamp: { $gt: ago(15) } },
                                ],
                            },
                        },
                        {
                            $unionWith: {
                                coll: telemetry.collection.name,
                                pipeline: [
                                    {
                                        $match: {
                                            'attributes.organizationId':
                                                'org-1',
                                            'attributes.tu.total': { $gt: 0 },
                                            '$expr': expect.any(Object),
                                            'kodusPublishedAt': {
                                                $gt: ago(15),
                                            },
                                            'timestamp': {
                                                $gt: ago(1455),
                                                $lte: ago(90),
                                            },
                                        },
                                    },
                                ],
                            },
                        },
                        { $sort: { timestamp: 1 } },
                        { $set: { journalId: { $toString: '$_id' } } },
                        {
                            $lookup: {
                                from: 'kodus_credit_charges',
                                localField: 'journalId',
                                foreignField: 'spanId',
                                as: 'charges',
                            },
                        },
                        { $match: { 'charges.0': { $exists: false } } },
                        { $limit: 10 },
                        {
                            $project: {
                                '_id': 1,
                                'correlationId': 1,
                                'timestamp': 1,
                                'attributes.teamId': 1,
                                'attributes.prNumber': 1,
                                'attributes.tu': 1,
                                'attributes.kodusReceipt': 1,
                            },
                        },
                    ],
                    { maxTimeMS: MONGO_LONG_QUERY_MAX_TIME_MS },
                ],
            ]);
            aggregate.mockRestore();
            expect(spans.map((s) => s._id)).toEqual([
                replay._id,
                long._id,
                legacy._id,
                recent._id,
            ]);
        });

        it('keeps a full overlap from hiding new and late spans', async () => {
            await model.collection.createIndex({ spanId: 1 }, { unique: true });
            const telemetry = connection.model(
                'OverlapSpan',
                new mongoose.Schema({}, { strict: false }),
            );
            const repo = new KodusCreditsLedgerRepository(
                telemetry as any,
                model,
                {} as any,
            );
            const span = (offset: number) => ({
                _id: new mongoose.Types.ObjectId(),
                timestamp: new Date(settledAt.getTime() + offset),
                attributes: {
                    'organizationId': 'org-1',
                    'gen_ai.response.model': 'kodus:model',
                    'tu': { total: 1 },
                },
            });
            const previous = Array.from({ length: 2000 }, (_, i) =>
                span(i * 400),
            );
            const latest = span(810000);
            await telemetry.collection.insertMany([...previous, latest]);
            await model.collection.insertMany(
                previous.map((row) =>
                    charge(String(row._id), 'org-1', 'debited'),
                ) as any[],
            );
            const read = () =>
                repo.findKodusRoutedSpans({
                    organizationId: 'org-1',
                    after: new Date(settledAt.getTime() - 1),
                    upTo: new Date(settledAt.getTime() + 900000),
                    limit: 2000,
                });
            const unseen = await read();
            expect(unseen).toHaveLength(1);
            expect(unseen[0]._id).toEqual(latest._id);
            await model.collection.insertOne(
                charge(String(latest._id), 'org-1', 'pending') as any,
            );
            const late = span(400);
            await telemetry.collection.insertOne(late);
            expect((await read()).map((row) => row._id)).toEqual([late._id]);
        });

        it("debits only the organization's pending charges", async () => {
            const at = new Date('2026-11-20T12:00:00Z');

            await ledger.markChargesDebited(
                'org-1',
                ['pending-1', 'settled-1', 'other-org'],
                at,
            );

            expect(await stored('pending-1')).toMatchObject({
                status: 'debited',
                debitedAt: at,
            });
            // Settled by another pass: keeps its own debitedAt.
            expect((await stored('settled-1')).debitedAt).toEqual(settledAt);
            // Another organization's charge is untouched.
            expect(await stored('other-org')).toMatchObject({
                status: 'pending',
            });
            expect((await stored('other-org')).debitedAt).toBeUndefined();
            // A pending charge of the same organization that was not listed.
            expect(await stored('unlisted-1')).toMatchObject({
                status: 'pending',
            });
            expect((await stored('unlisted-1')).debitedAt).toBeUndefined();
        });

        it("records a debit error only on the organization's pending charges", async () => {
            await ledger.recordChargeError(
                'org-1',
                ['pending-1', 'settled-1', 'other-org'],
                'billing down',
            );

            expect((await stored('pending-1')).lastError).toBe('billing down');
            expect((await stored('settled-1')).lastError).toBeUndefined();
            expect((await stored('other-org')).lastError).toBeUndefined();
            expect((await stored('unlisted-1')).lastError).toBeUndefined();
        });
    },
);
