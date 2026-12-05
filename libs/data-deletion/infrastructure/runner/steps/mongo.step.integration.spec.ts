/**
 * INTEGRATION TEST: MongoStep against a real MongoDB (TEST_MONGODB_URI), with
 * the organization's user ids faked. Covers the time-series log collection,
 * whose delete filters on its metaField. Skips locally without the URI.
 */
import { randomUUID } from 'node:crypto';
import mongoose, { Connection } from 'mongoose';

import { resolveMongoTestGate } from '../../../../../test/integration/mongo-test-uri';
import { MongoStep } from './mongo.step';

const gate = resolveMongoTestGate('kodus_test', false);

(gate.shouldSkip ? describe.skip : describe)(
    'MongoStep (integration, real MongoDB)',
    () => {
        let connection: Connection;
        const dbName = `deletion_it_${randomUUID().slice(0, 8)}`;

        beforeAll(async () => {
            connection = await mongoose
                .createConnection(gate.mongoUri, {
                    dbName,
                    serverSelectionTimeoutMS: 2_000,
                })
                .asPromise();
            await connection.db.createCollection('observability_logs_ts', {
                timeseries: { timeField: 'timestamp', metaField: 'metadata' },
            });
        }, 30_000);

        afterAll(async () => {
            if (connection) {
                await connection.db.dropDatabase().catch(() => undefined);
                await connection.close();
            }
        });

        const seed = async (organizationId: string, userId: string) => {
            await connection.collection('pullRequests').insertMany(
                Array.from({ length: 2_500 }, (_, i) => ({
                    organizationId,
                    number: i,
                })),
            );
            await connection
                .collection('observability_telemetry')
                .insertOne({ attributes: { organizationId } });
            await connection.collection('kodus-agent-sessions').insertOne({
                sessionData: { organizationId },
            });
            await connection.collection('observability_logs_ts').insertMany([
                {
                    timestamp: new Date(),
                    metadata: { organizationId },
                    message: 'a',
                },
                {
                    timestamp: new Date(),
                    metadata: { organizationId },
                    message: 'b',
                },
            ]);
            await connection.collection('ruleLikes').insertOne({ userId });
        };

        const count = async (collection: string, filter: object) =>
            connection.collection(collection).countDocuments(filter);

        it("deletes the organization's documents everywhere, in batches, and leaves other organizations alone", async () => {
            const org = randomUUID();
            const other = randomUUID();
            const user = randomUUID();
            const otherUser = randomUUID();
            await seed(org, user);
            await seed(other, otherUser);
            const users = {
                query: jest.fn().mockResolvedValue([{ uuid: user }]),
            };
            const checkpoint = jest.fn().mockResolvedValue(true);
            const step = new MongoStep(connection, users as any);

            const outcome = await step.run({
                deletionId: 'del-1',
                organizationId: org,
                state: undefined,
                steps: {},
                report: {},
                checkpoint,
            } as any);

            expect(outcome).toMatchObject({ status: 'done' });
            expect(await count('pullRequests', { organizationId: org })).toBe(
                0,
            );
            expect(
                await count('observability_telemetry', {
                    'attributes.organizationId': org,
                }),
            ).toBe(0);
            expect(
                await count('kodus-agent-sessions', {
                    'sessionData.organizationId': org,
                }),
            ).toBe(0);
            expect(
                await count('observability_logs_ts', {
                    'metadata.organizationId': org,
                }),
            ).toBe(0);
            expect(await count('ruleLikes', { userId: user })).toBe(0);

            expect(await count('pullRequests', { organizationId: other })).toBe(
                2_500,
            );
            expect(
                await count('observability_logs_ts', {
                    'metadata.organizationId': other,
                }),
            ).toBe(2);
            expect(await count('ruleLikes', { userId: otherUser })).toBe(1);

            expect((outcome as any).data.deleted).toMatchObject({
                pullRequests: 2_500,
                observability_logs_ts: 2,
                ruleLikes: 1,
            });
            // Progress is saved between batches, so a crash resumes there.
            expect(checkpoint.mock.calls.length).toBeGreaterThanOrEqual(3);
        });

        it('resumes after a crash without counting twice', async () => {
            const org = randomUUID();
            await seed(org, randomUUID());
            const step = new MongoStep(connection, {
                query: jest.fn().mockResolvedValue([]),
            } as any);

            const outcome = await step.run({
                deletionId: 'del-1',
                organizationId: org,
                state: {
                    status: 'waiting',
                    data: { deleted: { pullRequests: 1_000 } },
                },
                steps: {},
                report: {},
                checkpoint: jest.fn().mockResolvedValue(true),
            } as any);

            expect((outcome as any).data.deleted.pullRequests).toBe(3_500);
            expect(await count('pullRequests', { organizationId: org })).toBe(
                0,
            );
        });
    },
);
