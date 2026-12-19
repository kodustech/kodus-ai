/**
 * INTEGRATION TEST — AutomationExecutionRepository.findUnconcludedChecks and
 * mergeCheckRun against a real Postgres. The watchdog finishes a review check
 * the run could not conclude (#1849) from these two, so the jsonb filters,
 * the newer-run rule and the in-place merge must hold on real rows.
 *
 * Locally, an unreachable Postgres skips the suite with a warning, like
 * automationExecution.repository.data-key.integration.spec.ts. In CI it fails.
 */
require('dotenv').config();

import { randomUUID } from 'node:crypto';
import { KodusDataSource } from '@libs/core/infrastructure/database/typeorm/kodus-data-source';

import { AutomationExecutionRepository } from './automationExecution.repository';
import { AutomationExecutionModel } from './schemas/automationExecution.model';

import { ENTITIES } from '@libs/core/infrastructure/database/typeorm/entities';

const dataSource = new KodusDataSource({
    type: 'postgres',
    host: process.env.TEST_PG_HOST ?? 'localhost',
    port: parseInt(
        process.env.TEST_PG_PORT ?? process.env.API_PG_DB_PORT ?? '5432',
        10,
    ),
    username:
        process.env.TEST_PG_USER ??
        process.env.API_PG_DB_USERNAME ??
        'kodusdev',
    password:
        process.env.TEST_PG_PASSWORD ??
        process.env.API_PG_DB_PASSWORD ??
        'kodusdev',
    database:
        process.env.TEST_PG_DB ?? process.env.API_PG_DB_DATABASE ?? 'kodus_db',
    logging: false,
    synchronize: false,
    entities: ENTITIES,
});

const UNREACHABLE = new Set([
    'ECONNREFUSED',
    'ENOTFOUND',
    'EAI_AGAIN',
    'ETIMEDOUT',
]);

const MAX_ATTEMPTS = 12;

(process.env.SKIP_INTEGRATION === 'true' ? describe.skip : describe)(
    'AutomationExecutionRepository unconcluded checks (integration, real Postgres)',
    () => {
        let canRun = true;
        let repository: AutomationExecutionRepository;

        const org = randomUUID();
        const team = randomUUID();
        const automation = randomUUID();
        const REPO = '9300000001';
        let nextPr = 1;

        const openCheck = (id: string | number = randomUUID()) => ({
            id,
            headSha: 'abc123',
            repository: { owner: 'owner', name: 'repo' },
        });

        const seed = async (row: {
            status?: string;
            createdMinutesAgo?: number;
            updatedMinutesAgo?: number;
            pullRequestNumber?: number;
            data?: Record<string, unknown>;
        }): Promise<string> => {
            const uuid = randomUUID();
            // Dates from JS, like the filter's: the columns are timestamps
            // without time zone, so both sides must be written the same way.
            const minutesAgo = (minutes: number) =>
                new Date(Date.now() - minutes * 60 * 1000);
            await dataSource.query(
                `INSERT INTO automation_execution
                    (uuid, "createdAt", "updatedAt", status, "dataExecution",
                     "pullRequestNumber", "repositoryId", team_automation_id, origin)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'webhook')`,
                [
                    uuid,
                    minutesAgo(row.createdMinutesAgo ?? 60),
                    minutesAgo(row.updatedMinutesAgo ?? 30),
                    row.status ?? 'error',
                    JSON.stringify({ platformType: 'GITHUB', ...row.data }),
                    row.pullRequestNumber ?? nextPr++,
                    REPO,
                    automation,
                ],
            );
            return uuid;
        };

        const unconcluded = async (): Promise<string[]> => {
            const now = Date.now();
            const rows = await repository.findUnconcludedChecks({
                createdAfter: new Date(now - 24 * 60 * 60 * 1000),
                settledBefore: new Date(now - 5 * 60 * 1000),
                maxAttempts: MAX_ATTEMPTS,
                limit: 500,
            });
            return rows.map((row) => row.uuid);
        };

        const dataOf = async (uuid: string) => {
            const [row] = await dataSource.query(
                `SELECT "dataExecution", "updatedAt" FROM automation_execution WHERE uuid = $1`,
                [uuid],
            );
            return row;
        };

        beforeAll(async () => {
            try {
                await dataSource.initialize();
            } catch (error) {
                const code = (error as { code?: string })?.code ?? '';
                if (UNREACHABLE.has(code) && !process.env.CI) {
                    canRun = false;
                    console.warn(
                        `[integration] Postgres unreachable (${code}): the unconcluded-check queries were NOT exercised.`,
                    );
                    return;
                }
                throw error;
            }

            repository = new AutomationExecutionRepository(
                dataSource.getRepository(AutomationExecutionModel),
            );

            await dataSource.query(
                `INSERT INTO organizations (uuid, name) VALUES ($1, 'it-unconcluded-org')`,
                [org],
            );
            await dataSource.query(
                `INSERT INTO teams (uuid, name, organization_id) VALUES ($1, 'it-unconcluded-team', $2)`,
                [team, org],
            );
            await dataSource.query(
                `INSERT INTO team_automations (uuid, "teamUuid") VALUES ($1, $2)`,
                [automation, team],
            );
        }, 60_000);

        afterAll(async () => {
            if (!dataSource.isInitialized) return;
            await dataSource.query(
                `DELETE FROM automation_execution WHERE team_automation_id = $1`,
                [automation],
            );
            await dataSource.query(
                `DELETE FROM team_automations WHERE uuid = $1`,
                [automation],
            );
            await dataSource.query(`DELETE FROM teams WHERE uuid = $1`, [team]);
            await dataSource.query(
                `DELETE FROM organizations WHERE uuid = $1`,
                [org],
            );
            await dataSource.destroy();
        });

        describe('findUnconcludedChecks', () => {
            it.each(['success', 'partial_error', 'error', 'skipped'])(
                'returns a finished %s row whose check is still open',
                async (status) => {
                    if (!canRun) return;
                    const uuid = await seed({
                        status,
                        data: { checkRun: openCheck() },
                    });

                    expect(await unconcluded()).toContain(uuid);
                },
            );

            it('keeps the stored reference on the returned entity', async () => {
                if (!canRun) return;
                const checkRun = { ...openCheck(987), sweepAttempts: 2 };
                const uuid = await seed({ data: { checkRun } });

                const now = Date.now();
                const rows = await repository.findUnconcludedChecks({
                    createdAfter: new Date(now - 24 * 60 * 60 * 1000),
                    settledBefore: new Date(now - 5 * 60 * 1000),
                    maxAttempts: MAX_ATTEMPTS,
                    limit: 500,
                });

                expect(
                    rows.find((row) => row.uuid === uuid)?.dataExecution
                        ?.checkRun,
                ).toEqual(checkRun);
            });

            it.each([
                [
                    'the check was concluded',
                    {
                        data: {
                            checkRun: {
                                ...openCheck(),
                                concludedAt: '2026-12-07T10:00:00.000Z',
                            },
                        },
                    },
                ],
                ['the row has no check', {}],
                [
                    'the run is still in progress',
                    { status: 'in_progress', data: { checkRun: openCheck() } },
                ],
                [
                    'the row was written within the grace window',
                    { updatedMinutesAgo: 1, data: { checkRun: openCheck() } },
                ],
                [
                    'the row is older than the window',
                    {
                        createdMinutesAgo: 25 * 60,
                        updatedMinutesAgo: 25 * 60,
                        data: { checkRun: openCheck() },
                    },
                ],
                [
                    'the attempts ran out',
                    {
                        data: {
                            checkRun: {
                                ...openCheck(),
                                sweepAttempts: MAX_ATTEMPTS,
                            },
                        },
                    },
                ],
            ] as const)('skips a row when %s', async (_case, row) => {
                if (!canRun) return;
                const uuid = await seed(row);

                expect(await unconcluded()).not.toContain(uuid);
            });

            it('leaves a check reused by a newer run on the same PR to that run', async () => {
                if (!canRun) return;
                const pr = nextPr++;
                const shared = openCheck(5551);
                const older = await seed({
                    pullRequestNumber: pr,
                    createdMinutesAgo: 120,
                    data: { checkRun: shared },
                });
                const newer = await seed({
                    pullRequestNumber: pr,
                    createdMinutesAgo: 60,
                    data: {
                        checkRun: {
                            ...shared,
                            concludedAt: '2026-12-07T10:00:00.000Z',
                        },
                    },
                });

                const found = await unconcluded();
                expect(found).not.toContain(older);
                expect(found).not.toContain(newer);
            });

            it('waits while a newer run on the same PR is in progress', async () => {
                if (!canRun) return;
                const pr = nextPr++;
                const older = await seed({
                    pullRequestNumber: pr,
                    createdMinutesAgo: 120,
                    data: { checkRun: openCheck() },
                });
                await seed({
                    pullRequestNumber: pr,
                    status: 'in_progress',
                    createdMinutesAgo: 10,
                    updatedMinutesAgo: 0,
                });

                expect(await unconcluded()).not.toContain(older);
            });

            it('still concludes an older check once a newer run used a check of its own', async () => {
                if (!canRun) return;
                const pr = nextPr++;
                const older = await seed({
                    pullRequestNumber: pr,
                    createdMinutesAgo: 120,
                    data: { checkRun: openCheck('sha:old-head') },
                });
                await seed({
                    pullRequestNumber: pr,
                    status: 'success',
                    createdMinutesAgo: 60,
                    data: {
                        checkRun: {
                            ...openCheck('sha:new-head'),
                            concludedAt: '2026-12-07T10:00:00.000Z',
                        },
                    },
                });

                expect(await unconcluded()).toContain(older);
            });

            it('leaves a check shared with a newer run on another PR to that run', async () => {
                if (!canRun) return;
                // Two PRs on one commit share Forgejo's status and can share a
                // reused GitHub check.
                const shared = openCheck('sha:same-head');
                const older = await seed({
                    createdMinutesAgo: 120,
                    data: { checkRun: shared },
                });
                await seed({
                    status: 'success',
                    createdMinutesAgo: 60,
                    data: {
                        checkRun: {
                            ...shared,
                            concludedAt: '2026-12-07T10:00:00.000Z',
                        },
                    },
                });

                expect(await unconcluded()).not.toContain(older);
            });

            it('does not wait for a run on another PR with a check of its own', async () => {
                if (!canRun) return;
                const older = await seed({
                    createdMinutesAgo: 120,
                    data: { checkRun: openCheck() },
                });
                await seed({
                    status: 'in_progress',
                    createdMinutesAgo: 10,
                    updatedMinutesAgo: 0,
                    data: { checkRun: openCheck() },
                });

                expect(await unconcluded()).toContain(older);
            });

            it('returns the oldest rows first, up to the limit', async () => {
                if (!canRun) return;
                const oldest = await seed({
                    createdMinutesAgo: 23 * 60 + 5,
                    data: { checkRun: openCheck() },
                });
                const second = await seed({
                    createdMinutesAgo: 23 * 60 + 4,
                    data: { checkRun: openCheck() },
                });
                await seed({
                    createdMinutesAgo: 23 * 60 + 3,
                    data: { checkRun: openCheck() },
                });

                const now = Date.now();
                const rows = await repository.findUnconcludedChecks({
                    createdAfter: new Date(now - (23 * 60 + 10) * 60 * 1000),
                    settledBefore: new Date(now - 5 * 60 * 1000),
                    maxAttempts: MAX_ATTEMPTS,
                    limit: 2,
                });

                expect(rows.map((row) => row.uuid)).toEqual([oldest, second]);
            });
        });

        // The reaper's guard: the rule the scan above applies, for one row.
        describe('isCheckRunSuperseded', () => {
            it('is superseded while a newer run on the same PR is in progress', async () => {
                if (!canRun) return;
                const pr = nextPr++;
                const stale = await seed({
                    pullRequestNumber: pr,
                    status: 'in_progress',
                    createdMinutesAgo: 30,
                    data: { checkRun: openCheck(81) },
                });
                await seed({
                    pullRequestNumber: pr,
                    status: 'in_progress',
                    createdMinutesAgo: 8,
                    updatedMinutesAgo: 0,
                });

                await expect(
                    repository.isCheckRunSuperseded(stale),
                ).resolves.toBe(true);
            });

            it('is superseded by a newer run on another PR that shares the check', async () => {
                if (!canRun) return;
                const shared = openCheck('sha:reaped-head');
                const stale = await seed({
                    status: 'in_progress',
                    createdMinutesAgo: 30,
                    data: { checkRun: shared },
                });
                await seed({
                    status: 'success',
                    createdMinutesAgo: 8,
                    data: { checkRun: shared },
                });

                await expect(
                    repository.isCheckRunSuperseded(stale),
                ).resolves.toBe(true);
            });

            it('is not superseded by a finished newer run with a check of its own', async () => {
                if (!canRun) return;
                const pr = nextPr++;
                const stale = await seed({
                    pullRequestNumber: pr,
                    status: 'in_progress',
                    createdMinutesAgo: 30,
                    data: { checkRun: openCheck(82) },
                });
                await seed({
                    pullRequestNumber: pr,
                    status: 'success',
                    createdMinutesAgo: 8,
                    data: { checkRun: openCheck(83) },
                });

                await expect(
                    repository.isCheckRunSuperseded(stale),
                ).resolves.toBe(false);
            });

            it('is not superseded with no newer run, nor for a missing row', async () => {
                if (!canRun) return;
                const stale = await seed({
                    status: 'in_progress',
                    createdMinutesAgo: 30,
                    data: { checkRun: openCheck(84) },
                });

                await expect(
                    repository.isCheckRunSuperseded(stale),
                ).resolves.toBe(false);
                await expect(
                    repository.isCheckRunSuperseded(randomUUID()),
                ).resolves.toBe(false);
            });
        });

        describe('mergeCheckRun', () => {
            it('merges into the stored check and leaves every other key alone', async () => {
                if (!canRun) return;
                const uuid = await seed({
                    data: {
                        lastAnalyzedCommit: { sha: 'abc123' },
                        checkRun: openCheck(42),
                    },
                });
                const before = await dataOf(uuid);

                const merged = await repository.mergeCheckRun(uuid, {
                    concludedAt: '2026-12-07T10:00:00.000Z',
                    concludedBy: 'watchdog',
                });

                const after = await dataOf(uuid);
                expect(merged).toBe(true);
                expect(after.dataExecution).toEqual({
                    platformType: 'GITHUB',
                    lastAnalyzedCommit: { sha: 'abc123' },
                    checkRun: {
                        ...openCheck(42),
                        concludedAt: '2026-12-07T10:00:00.000Z',
                        concludedBy: 'watchdog',
                    },
                });
                // The heartbeat and the watchdog's grace read updatedAt.
                expect(after.updatedAt).toEqual(before.updatedAt);
            });

            it('creates the check when the row has none', async () => {
                if (!canRun) return;
                const uuid = await seed({});

                await repository.mergeCheckRun(uuid, openCheck(7));

                expect((await dataOf(uuid)).dataExecution).toEqual({
                    platformType: 'GITHUB',
                    checkRun: openCheck(7),
                });
            });

            it('leaves the other runs of the PR untouched', async () => {
                if (!canRun) return;
                const pr = nextPr++;
                const target = await seed({
                    pullRequestNumber: pr,
                    data: { checkRun: openCheck(61) },
                });
                const sibling = await seed({
                    pullRequestNumber: pr,
                    data: { checkRun: openCheck(62) },
                });
                const before = await dataOf(sibling);

                await repository.mergeCheckRun(target, { sweepAttempts: 1 });

                expect(await dataOf(sibling)).toEqual(before);
            });

            it('reports a missing row', async () => {
                if (!canRun) return;
                await expect(
                    repository.mergeCheckRun(randomUUID(), {
                        sweepAttempts: 1,
                    }),
                ).resolves.toBe(false);
            });
        });

        describe('update', () => {
            const concluded = {
                ...openCheck(77),
                conclusion: 'SUCCESS',
                concludedAt: '2026-12-07T10:00:00.000Z',
                concludedBy: 'pipeline',
            };

            it('keeps the stored check when the write carries a dataExecution without it', async () => {
                if (!canRun) return;
                const uuid = await seed({
                    status: 'in_progress',
                    data: { checkRun: concluded },
                });

                await repository.update(
                    { uuid },
                    {
                        status: 'success' as never,
                        dataExecution: { platformType: 'GITHUB', reviewed: 3 },
                    },
                );

                const [row] = await dataSource.query(
                    `SELECT status, "dataExecution" FROM automation_execution WHERE uuid = $1`,
                    [uuid],
                );
                expect(row).toEqual({
                    status: 'success',
                    dataExecution: {
                        platformType: 'GITHUB',
                        reviewed: 3,
                        checkRun: concluded,
                    },
                });
            });

            it('keeps the stored check over a stale copy in the write', async () => {
                if (!canRun) return;
                const uuid = await seed({ data: { checkRun: concluded } });

                await repository.update(
                    { uuid },
                    {
                        dataExecution: {
                            platformType: 'GITHUB',
                            checkRun: openCheck(77),
                        },
                    },
                );

                expect((await dataOf(uuid)).dataExecution).toEqual({
                    platformType: 'GITHUB',
                    checkRun: concluded,
                });
            });

            it('writes the dataExecution as given when no check is stored', async () => {
                if (!canRun) return;
                const uuid = await seed({});

                await repository.update(
                    { uuid },
                    { dataExecution: { platformType: 'GITLAB', reviewed: 1 } },
                );

                expect((await dataOf(uuid)).dataExecution).toEqual({
                    platformType: 'GITLAB',
                    reviewed: 1,
                });
            });

            it('leaves the dataExecution alone when the write has none', async () => {
                if (!canRun) return;
                const uuid = await seed({ data: { checkRun: concluded } });
                const before = (await dataOf(uuid)).dataExecution;

                await repository.update({ uuid }, { errorMessage: 'stopped' });

                const [row] = await dataSource.query(
                    `SELECT "errorMessage", "dataExecution" FROM automation_execution WHERE uuid = $1`,
                    [uuid],
                );
                expect(row).toEqual({
                    errorMessage: 'stopped',
                    dataExecution: before,
                });
            });
        });
    },
);
