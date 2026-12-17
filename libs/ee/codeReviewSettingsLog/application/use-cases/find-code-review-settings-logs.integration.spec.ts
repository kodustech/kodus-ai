/**
 * The activity log query against a real MongoDB, in a throwaway database: who
 * sees what is decided by the filter, so a mocked repository proves nothing.
 */
import mongoose, { Connection } from 'mongoose';

import { resolveMongoTestGate } from '../../../../../test/integration/mongo-test-uri';

import { CodeReviewSettingsLogRepository } from '../../infrastructure/adapters/repository/codeReviewSettingsLog.repository';
import {
    CodeReviewSettingsLogModel,
    CodeReviewSettingsLogSchema,
} from '../../infrastructure/adapters/repository/schemas/codeReviewSettingsLog.model';
import { FindCodeReviewSettingsLogsUseCase } from './find-code-review-settings-logs.use-case';

// Runs in CI (TEST_MONGODB_URI); skips locally without it.
const gate = resolveMongoTestGate('kodus_test', false);

const ORG = 'org-1';
const start = Date.parse('2026-01-01T00:00:00.000Z');
const at = (minute: number) => new Date(start + minute * 60_000);

const log = (minute: number, overrides: Record<string, unknown> = {}) => ({
    organizationId: ORG,
    action: 'edit',
    userInfo: { userId: 'u', userEmail: 'dev@example.com' },
    repository: { id: 'repo-a' },
    changedData: [
        { description: `change ${minute}`, actionDescription: 'Edited' },
    ],
    createdAt: at(minute),
    ...overrides,
});
const described = (description: string) => ({
    changedData: [{ description }],
});

(gate.shouldSkip ? describe.skip : describe)(
    'activity log query (real MongoDB)',
    () => {
        let connection: Connection;
        let scope: string[] | null;
        let useCase: FindCodeReviewSettingsLogsUseCase;

        beforeAll(async () => {
            connection = await mongoose
                .createConnection(gate.mongoUri, {
                    dbName: 'kodus_activity_log_it',
                    serverSelectionTimeoutMS: 5000,
                })
                .asPromise();
            const repository = new CodeReviewSettingsLogRepository(
                connection.model(
                    CodeReviewSettingsLogModel.name,
                    CodeReviewSettingsLogSchema,
                ) as any,
            );
            useCase = new FindCodeReviewSettingsLogsUseCase(
                repository as any,
                { user: { uuid: 'u', organization: { uuid: ORG } } } as any,
                {
                    ensure: async () => undefined,
                    getRepositoryScope: async () => scope,
                } as any,
            );
        }, 30_000);

        beforeEach(async () => {
            scope = null;
            await connection.dropDatabase();
        });

        afterAll(async () => {
            await connection?.dropDatabase();
            await connection?.close();
        });

        // The driver, not the model: some entries miss required fields.
        const seed = (logs: Record<string, unknown>[]) =>
            connection
                .collection('codeReviewSettingsLog')
                .insertMany(logs as any);
        const find = async (filters: Record<string, unknown>) => {
            const { logs, total } = await useCase.execute(filters as any);
            return {
                total,
                minutes: logs.map(
                    ({ createdAt }) => (createdAt.getTime() - start) / 60_000,
                ),
            };
        };

        it('reaches the logs older than the first page', async () => {
            await seed(Array.from({ length: 250 }, (_, minute) => log(minute)));

            expect(await find({ page: 3 })).toEqual({
                total: 250,
                minutes: Array.from({ length: 50 }, (_, i) => 49 - i),
            });

            expect(await find({ startDate: at(3), endDate: at(5) })).toEqual({
                total: 3,
                minutes: [5, 4, 3],
            });
            expect(await find({ search: 'CHANGE 7' })).toEqual({
                total: 11,
                minutes: [79, 78, 77, 76, 75, 74, 73, 72, 71, 70, 7],
            });
            expect(
                await find({
                    search: 'change 7',
                    startDate: at(0),
                    endDate: at(10),
                }),
            ).toEqual({ total: 1, minutes: [7] });
        });

        it('searches email, description and action, and skips missing fields', async () => {
            await seed([
                log(1, { userInfo: { userEmail: 'Needle@example.com' } }),
                log(2, described('a NEEDLE here')),
                log(3, { changedData: [{}, { actionDescription: 'needle' }] }),
                log(4, { userInfo: null, changedData: null }),
                log(5, { userInfo: {}, changedData: [] }),
                log(6, { organizationId: 'org-2', ...described('needle') }),
            ]);

            expect(await find({ search: 'needle' })).toEqual({
                total: 3,
                minutes: [3, 2, 1],
            });
        });

        it.each(['a.b', 'a*b', '(a', 'a+b', '[a', '$a', 'a\\b', 'a|b', '^a?'])(
            'matches %s literally',
            async (text) => {
                await seed([
                    log(1, described(`x ${text} y`)),
                    log(2, described('aXb aab ab')),
                ]);

                expect(await find({ search: text })).toEqual({
                    total: 1,
                    minutes: [1],
                });
            },
        );

        it('keeps other repositories out of the rows and of the total', async () => {
            await seed([
                log(1, described('secret a')),
                log(2, {
                    ...described('secret b'),
                    repository: { id: 'repo-b' },
                }),
                log(3, { ...described('secret c'), repository: undefined }),
                log(4, described('public a')),
            ]);

            expect(await find({ search: 'secret' })).toEqual({
                total: 3,
                minutes: [3, 2, 1],
            });

            scope = ['repo-a'];
            expect(await find({})).toEqual({ total: 2, minutes: [4, 1] });
            expect(await find({ search: 'secret' })).toEqual({
                total: 1,
                minutes: [1],
            });
            expect(await find({ repositoryId: 'repo-a' })).toEqual({
                total: 2,
                minutes: [4, 1],
            });
            for (const filters of [
                { repositoryId: 'repo-b' },
                { repositoryId: 'repo-b', search: 'secret' },
            ]) {
                expect(await find(filters)).toEqual({ total: 0, minutes: [] });
            }

            scope = ['repo-a', 'repo-b'];
            expect(
                await find({ repositoryId: 'repo-b', search: 'secret' }),
            ).toEqual({ total: 1, minutes: [2] });

            scope = [];
            for (const filters of [{}, { search: 'secret' }]) {
                expect(await find(filters)).toEqual({ total: 0, minutes: [] });
            }
        });
    },
);
