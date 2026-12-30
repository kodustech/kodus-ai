import mongoose from 'mongoose';

import { JobStatus } from '@libs/core/workflow/domain/enums/job-status.enum';

import { resolveMongoTestGate } from '../../../test/integration/mongo-test-uri';
import {
    LOST_SCAN_CONFIRM_MS,
    LOST_SCAN_JOB_MESSAGE,
    LOST_SCAN_QUIET_MS,
    LOST_SCAN_UNSTARTED_MS,
    LostScanJobs,
} from '../application/lost-scan-jobs';
import { SecurityScanStatus } from '../domain/security-scan.types';
import { SecurityScanSchema } from './security-scan.model';
import { SecurityScanRepository } from './security-scan.repository';

const MIN = 60 * 1000;
const ago = (ms: number) => new Date(Date.now() - ms);

const gate = resolveMongoTestGate('kodus_test', false);
(gate.shouldSkip ? describe.skip : describe)(
    'Deep scans whose next job will never run, with MongoDB',
    () => {
        const db = mongoose.createConnection();
        const model = db.model('SecurityScanLostJobs', SecurityScanSchema);
        const ended = jest.fn();
        const repository = new SecurityScanRepository(model as any, undefined, {
            ended,
        } as any);

        beforeAll(async () => {
            await db.openUri(gate.mongoUri, {
                dbName: 'kodus_security_scan_lost_jobs_it',
            });
            await model.syncIndexes();
        });
        afterAll(async () => {
            await db.dropDatabase();
            await db.close();
        });
        beforeEach(async () => {
            await model.deleteMany({});
            ended.mockReset();
        });

        let repoId = 0;
        /** Inserted raw, so its updatedAt is what the test says. */
        async function insertScan(fields: Record<string, unknown>) {
            const id = String(++repoId);
            const repository = { platform: 'github', host: 'github.com', id };
            const { insertedId } = await model.collection.insertOne({
                organizationId: 'org-1',
                teamId: 'team-1',
                repository,
                status: SecurityScanStatus.QUEUED,
                activeKey: `org-1:github:github.com:${id}`,
                budget: {},
                spend: { usd: 1.25, inputTokens: 1000, outputTokens: 200 },
                reported: [{ title: 'partial finding' }],
                createdAt: ago(60 * MIN),
                updatedAt: ago(30 * MIN),
                ...fields,
            });
            return String(insertedId);
        }
        const read = (uuid: string) =>
            model.collection.findOne({
                _id: new mongoose.Types.ObjectId(uuid),
            });

        function sweepWith(job: Record<string, unknown>, ready = 0) {
            return new LostScanJobs(
                repository,
                {
                    findMany: async () => ({ data: [job] }),
                } as any,
                {
                    consumerCount: async () => 1,
                    readyCount: async () => ready,
                },
            );
        }

        it('fails a queued scan whose continuation was dead-lettered unstarted, freeing its repository and keeping its spend and findings', async () => {
            const uuid = await insertScan({});
            const sweep = sweepWith({
                id: 'job-08a54565',
                status: JobStatus.PENDING,
                createdAt: ago(LOST_SCAN_UNSTARTED_MS + 10 * MIN),
                startedAt: null,
            });

            await expect(sweep.run()).resolves.toBe(0);
            const seen = await read(uuid);
            // While queued it holds its repository.
            await expect(
                model.collection.insertOne({ activeKey: seen!.activeKey }),
            ).rejects.toThrow(/duplicate key/);
            expect(seen?.status).toBe(SecurityScanStatus.QUEUED);
            expect(seen?.unstartedJobSeen?.jobId).toBe('job-08a54565');
            // The sighting does not move the clocks that read updatedAt.
            expect(seen?.updatedAt.getTime()).toBeLessThan(
                Date.now() - 29 * MIN,
            );

            await model.collection.updateOne(
                { _id: new mongoose.Types.ObjectId(uuid) },
                {
                    $set: {
                        'unstartedJobSeen.at': ago(LOST_SCAN_CONFIRM_MS + MIN),
                    },
                },
            );
            await expect(sweep.run()).resolves.toBe(1);

            const failed = await read(uuid);
            expect(failed?.status).toBe(SecurityScanStatus.FAILED);
            expect(failed?.error).toBe(LOST_SCAN_JOB_MESSAGE);
            expect(failed?.finishedAt).toBeTruthy();
            expect(failed?.activeKey).toBeUndefined();
            expect(failed?.unstartedJobSeen).toBeUndefined();
            expect(failed?.spend).toEqual({
                usd: 1.25,
                inputTokens: 1000,
                outputTokens: 200,
            });
            expect(failed?.reported).toEqual([{ title: 'partial finding' }]);
            expect(ended).toHaveBeenCalledTimes(1);

            // The repository can be scanned again: the one-active-scan
            // index takes a new key for it.
            await expect(
                model.collection.insertOne({
                    organizationId: 'org-1',
                    repository: failed!.repository,
                    status: SecurityScanStatus.QUEUED,
                    activeKey: seen!.activeKey,
                }),
            ).resolves.toBeTruthy();
        });

        it('never fails a scan a job runs under a live lease, even with a failed newest job', async () => {
            const uuid = await insertScan({
                status: SecurityScanStatus.RUNNING,
                runningJobId: 'job-live',
                leaseExpiresAt: new Date(Date.now() + 20 * MIN),
            });

            await expect(
                sweepWith({
                    id: 'job-old',
                    status: JobStatus.FAILED,
                    updatedAt: ago(30 * MIN),
                }).run(),
            ).resolves.toBe(0);
            expect((await read(uuid))?.status).toBe(SecurityScanStatus.RUNNING);
            await expect(
                repository.failUnclaimedQueued(uuid, LOST_SCAN_QUIET_MS, 'x'),
            ).resolves.toBe(false);
        });

        it('never fails a queued scan still holding a live lease', async () => {
            const uuid = await insertScan({
                runningJobId: 'job-live',
                leaseExpiresAt: new Date(Date.now() + 20 * MIN),
            });

            await expect(
                sweepWith({
                    id: 'job-old',
                    status: JobStatus.FAILED,
                    updatedAt: ago(30 * MIN),
                }).run(),
            ).resolves.toBe(0);
            expect((await read(uuid))?.status).toBe(SecurityScanStatus.QUEUED);
        });

        it('leaves a scan queued or handed off moments ago', async () => {
            const uuid = await insertScan({ updatedAt: ago(30_000) });

            await expect(
                sweepWith({
                    id: 'job-1',
                    status: JobStatus.COMPLETED,
                    updatedAt: ago(30 * MIN),
                }).run(),
            ).resolves.toBe(0);
            expect((await read(uuid))?.status).toBe(SecurityScanStatus.QUEUED);
        });

        it('leaves a scan whose job is recently queued', async () => {
            const uuid = await insertScan({});
            const sweep = sweepWith({
                id: 'job-1',
                status: JobStatus.PENDING,
                createdAt: ago(2 * MIN),
            });

            await sweep.run();
            await sweep.run();
            const doc = await read(uuid);
            expect(doc?.status).toBe(SecurityScanStatus.QUEUED);
            expect(doc?.activeKey).toBeTruthy();
            expect(doc?.unstartedJobSeen).toBeUndefined();
        });

        it('forgets a sighting once the job is seen in a backlog, without moving updatedAt', async () => {
            const uuid = await insertScan({});
            const job = {
                id: 'job-1',
                status: JobStatus.PENDING,
                createdAt: ago(LOST_SCAN_UNSTARTED_MS + 10 * MIN),
            };

            await sweepWith(job, 0).run();
            expect((await read(uuid))?.unstartedJobSeen?.jobId).toBe('job-1');

            await sweepWith(job, 2).run();
            const doc = await read(uuid);
            expect(doc?.unstartedJobSeen).toBeUndefined();
            expect(doc?.status).toBe(SecurityScanStatus.QUEUED);
            expect(doc?.updatedAt.getTime()).toBeLessThan(
                Date.now() - 29 * MIN,
            );
        });

        it('reads the queued scans of every organization through the active-scan index', async () => {
            await insertScan({});
            await insertScan({ status: SecurityScanStatus.COMPLETED });
            const explained: any = await model
                .find({
                    status: SecurityScanStatus.QUEUED,
                    activeKey: { $exists: true },
                    updatedAt: { $lt: new Date() },
                })
                .explain('queryPlanner');
            expect(
                JSON.stringify(explained.queryPlanner.winningPlan),
            ).toContain('one_active_scan_per_repository');
        });

        it('does not fail a scan a job claimed between the read and the write', async () => {
            const uuid = await insertScan({});
            const [candidate] = await repository.findUnclaimedQueued(
                LOST_SCAN_QUIET_MS,
                10,
            );
            expect(candidate.uuid).toBe(uuid);

            await repository.claim(uuid, 'job-2', 40 * MIN);

            await expect(
                repository.failUnclaimedQueued(
                    uuid,
                    LOST_SCAN_QUIET_MS,
                    LOST_SCAN_JOB_MESSAGE,
                ),
            ).resolves.toBe(false);
            expect((await read(uuid))?.status).toBe(SecurityScanStatus.RUNNING);
        });
    },
);
