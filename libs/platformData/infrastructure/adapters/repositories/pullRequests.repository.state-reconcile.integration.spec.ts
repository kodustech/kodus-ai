/**
 * The writes behind the PR state reconciliation: which open PRs it picks, that
 * the close it stores never overwrites a close or merge already stored, and
 * that recording a check leaves `updatedAt` alone.
 *
 * Runs against a REAL MongoDB in a throwaway database.
 */
import mongoose, { Connection, Model } from 'mongoose';

import { PullRequestsRepository } from './pullRequests.repository';
import {
    PullRequestsModel,
    PullRequestsSchema,
} from './schemas/pullRequests.model';
import { resolveMongoTestGate } from '../../../../../test/integration/mongo-test-uri';

const gate = resolveMongoTestGate('kodus_test', false);
const TEST_DB = 'kodus_pr_state_reconcile_it';
const ORG = 'org-reconcile-it';
const OLD = new Date('2026-01-01T00:00:00.000Z');

const pr = (
    repositoryId: string,
    number: number,
    over: Record<string, unknown> = {},
) => ({
    organizationId: ORG,
    number,
    title: `PR ${number}`,
    status: 'open',
    merged: false,
    provider: 'github',
    repository: { id: repositoryId, name: `repo-${repositoryId}` },
    files: [],
    createdAt: OLD,
    updatedAt: OLD,
    ...over,
});

let connection: Connection | null = null;
let available = false;

(gate.shouldSkip ? describe.skip : describe)(
    'pull request state reconciliation writes (real MongoDB)',
    () => {
        let model: Model<PullRequestsModel>;
        let repository: PullRequestsRepository;

        beforeAll(async () => {
            connection = await mongoose
                .createConnection(gate.mongoUri, {
                    dbName: TEST_DB,
                    serverSelectionTimeoutMS: 2000,
                })
                .asPromise();
            available = true;
            await connection.dropDatabase();
            model = connection.model<PullRequestsModel>(
                PullRequestsModel.name,
                PullRequestsSchema,
            );
            await model.init();
            repository = new PullRequestsRepository(model as any);
        }, 30_000);

        beforeEach(async () => {
            await model.deleteMany({});
        });

        afterAll(async () => {
            if (connection) {
                if (available) await connection.dropDatabase();
                await connection.close();
            }
        });

        const read = (repositoryId: string, number: number) =>
            model.collection.findOne({
                'organizationId': ORG,
                'repository.id': repositoryId,
                number,
            });

        it('picks open PRs of the given repositories not checked since the cutoff, never checked first', async () => {
            const cutoff = new Date('2026-12-10T00:00:00.000Z');
            await model.collection.insertMany([
                pr('A', 1, { stateCheckedAt: new Date('2026-12-01') }),
                pr('A', 2),
                pr('A', 3, { stateCheckedAt: new Date('2026-12-11') }),
                pr('A', 4, { status: 'closed' }),
                pr('A', 5, { merged: true }),
                pr('B', 6),
                pr('A', 7, { organizationId: 'other-org' }),
            ] as any[]);

            const found = await repository.findOpenPullRequestsToReconcile(
                ORG,
                ['A'],
                cutoff,
                10,
            );

            expect(found).toEqual([
                { number: 2, repositoryId: 'A', observedUpdatedAt: OLD },
                { number: 1, repositoryId: 'A', observedUpdatedAt: OLD },
            ]);
            expect(
                await repository.findOpenPullRequestsToReconcile(
                    ORG,
                    ['A'],
                    cutoff,
                    1,
                ),
            ).toEqual([
                { number: 2, repositoryId: 'A', observedUpdatedAt: OLD },
            ]);
            expect(
                await repository.findOpenPullRequestsToReconcile(
                    ORG,
                    [],
                    cutoff,
                    10,
                ),
            ).toEqual([]);
        });

        it('stores the close of an open PR only, and moves its updatedAt', async () => {
            await model.collection.insertMany([
                pr('A', 1),
                pr('A', 2),
                pr('B', 1),
                pr('A', 1, { organizationId: 'other-org' }),
            ] as any[]);
            const checkedAt = new Date('2026-12-16T10:00:00.000Z');

            const stored = await repository.closeReconciledPullRequest(
                ORG,
                'A',
                1,
                {
                    merged: true,
                    closedAt: '2026-12-09T13:00:00Z',
                    checkedAt,
                    observedUpdatedAt: OLD,
                },
            );

            expect(stored).toBe(true);
            const doc = await read('A', 1);
            expect(doc).toMatchObject({
                status: 'closed',
                merged: true,
                closedAt: '2026-12-09T13:00:00Z',
                stateCheckedAt: checkedAt,
            });
            expect(doc!.updatedAt.getTime()).toBeGreaterThan(OLD.getTime());

            const untouched = await model.collection
                .find({
                    $or: [
                        {
                            'organizationId': ORG,
                            'repository.id': 'A',
                            'number': 2,
                        },
                        {
                            'organizationId': ORG,
                            'repository.id': 'B',
                            'number': 1,
                        },
                        { organizationId: 'other-org' },
                    ],
                })
                .toArray();
            expect(untouched).toHaveLength(3);
            for (const sibling of untouched) {
                expect(sibling).toMatchObject({
                    status: 'open',
                    merged: false,
                    updatedAt: OLD,
                });
                expect(sibling.stateCheckedAt).toBeUndefined();
            }
        });

        it('leaves a PR changed after it was read as it is (a reopen stored meanwhile)', async () => {
            const reopenedAt = new Date('2026-12-16T09:59:59.000Z');
            await model.collection.insertOne(
                pr('A', 1, { updatedAt: reopenedAt }) as any,
            );

            const stored = await repository.closeReconciledPullRequest(
                ORG,
                'A',
                1,
                {
                    merged: false,
                    closedAt: '2026-12-16T09:00:00Z',
                    checkedAt: new Date('2026-12-16T10:00:00.000Z'),
                    observedUpdatedAt: OLD,
                },
            );

            expect(stored).toBe(false);
            expect(await read('A', 1)).toMatchObject({
                status: 'open',
                merged: false,
                updatedAt: reopenedAt,
            });
        });

        it('never overwrites a close or merge already stored', async () => {
            await model.collection.insertMany([
                pr('A', 1, {
                    status: 'closed',
                    merged: true,
                    closedAt: '2026-12-01T00:00:00Z',
                }),
                pr('A', 2, { status: 'closed', closedAt: '2026-12-02' }),
            ] as any[]);

            for (const number of [1, 2]) {
                expect(
                    await repository.closeReconciledPullRequest(
                        ORG,
                        'A',
                        number,
                        {
                            merged: false,
                            closedAt: '2026-12-16T00:00:00Z',
                            checkedAt: new Date(),
                        },
                    ),
                ).toBe(false);
            }
            expect(await read('A', 1)).toMatchObject({
                status: 'closed',
                merged: true,
                closedAt: '2026-12-01T00:00:00Z',
            });
            expect(await read('A', 2)).toMatchObject({
                status: 'closed',
                closedAt: '2026-12-02',
            });
        });

        it('records a check on the named PRs only, without moving updatedAt', async () => {
            await model.collection.insertMany([
                pr('A', 1),
                pr('A', 2),
                pr('B', 1),
                pr('A', 1, { organizationId: 'other-org' }),
            ] as any[]);
            const checkedAt = new Date('2026-12-16T10:00:00.000Z');

            await repository.markPullRequestStateChecked(
                ORG,
                'A',
                [1],
                checkedAt,
            );

            const checked = await read('A', 1);
            expect(checked!.stateCheckedAt).toEqual(checkedAt);
            expect(checked!.updatedAt).toEqual(OLD);
            expect(checked!.status).toBe('open');
            expect((await read('A', 2))!.stateCheckedAt).toBeUndefined();
            expect((await read('B', 1))!.stateCheckedAt).toBeUndefined();
            expect(
                (await model.collection.findOne({
                    organizationId: 'other-org',
                }))!.stateCheckedAt,
            ).toBeUndefined();
        });
    },
);
