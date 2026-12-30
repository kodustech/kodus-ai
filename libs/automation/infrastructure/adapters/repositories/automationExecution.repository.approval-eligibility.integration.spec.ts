/**
 * INTEGRATION TEST — AutomationExecutionRepository.findEligiblePullRequestRefForApproval
 * against a real Postgres. An approval re-check reads one PR through it: a
 * finished review makes the PR eligible, one still running keeps it out. The
 * mocked unit spec only shows the SQL it builds, not the rows it picks.
 *
 * Locally, an unreachable Postgres skips the suite with a warning, like
 * automationExecution.repository.pull-requests.integration.spec.ts. In CI it
 * fails.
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

(process.env.SKIP_INTEGRATION === 'true' ? describe.skip : describe)(
    'AutomationExecutionRepository.findEligiblePullRequestRefForApproval (integration, real Postgres)',
    () => {
        let canRun = true;
        let repository: AutomationExecutionRepository;

        const org = randomUUID();
        const team = randomUUID();
        const automation = randomUUID();
        const otherAutomation = randomUUID();
        const REPO = '9300000001';
        const OTHER_REPO = '9300000002';

        const daysAgo = (days: number) =>
            new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();

        const seed = async (row: {
            automation?: string;
            repositoryId?: string;
            pullRequestNumber: number;
            status: string;
            createdAt?: string;
            data?: Record<string, unknown>;
        }) => {
            const createdAt = row.createdAt ?? daysAgo(0);
            await dataSource.query(
                `INSERT INTO automation_execution
                    (uuid, "createdAt", "updatedAt", status, "dataExecution",
                     "pullRequestNumber", "repositoryId", team_automation_id, origin)
                 VALUES ($1, $2, $2, $3, $4, $5, $6, $7, 'webhook')`,
                [
                    randomUUID(),
                    createdAt,
                    row.status,
                    JSON.stringify({ platformType: 'GITHUB', ...row.data }),
                    row.pullRequestNumber,
                    row.repositoryId ?? REPO,
                    row.automation ?? automation,
                ],
            );
        };

        // Seeding over a shared database can outlast Jest's 5 s hook default.
        const HOOK_TIMEOUT_MS = 30_000;

        const eligible = (pullRequestNumber: number, repositoryId = REPO) =>
            repository.findEligiblePullRequestRefForApproval(
                automation,
                repositoryId,
                pullRequestNumber,
            );

        beforeAll(async () => {
            try {
                await dataSource.initialize();
            } catch (error) {
                const code = (error as { code?: string })?.code ?? '';
                if (UNREACHABLE.has(code) && !process.env.CI) {
                    canRun = false;
                    console.warn(
                        `[integration] Postgres unreachable (${code}): the approval eligibility read was NOT exercised.`,
                    );
                    return;
                }
                throw error;
            }

            repository = new AutomationExecutionRepository(
                dataSource.getRepository(AutomationExecutionModel),
            );

            await dataSource.query(
                `INSERT INTO organizations (uuid, name) VALUES ($1, 'it-approval-eligibility-org')`,
                [org],
            );
            await dataSource.query(
                `INSERT INTO teams (uuid, name, organization_id) VALUES ($1, 'it-approval-eligibility-team', $2)`,
                [team, org],
            );
            await dataSource.query(
                `INSERT INTO team_automations (uuid, "teamUuid") VALUES ($1, $3), ($2, $3)`,
                [automation, otherAutomation, team],
            );

            // PR 1: one review, long before any cron window.
            await seed({
                pullRequestNumber: 1,
                status: 'success',
                createdAt: daysAgo(30),
            });
            // PR 2: a finished review, and another one running.
            await seed({ pullRequestNumber: 2, status: 'success' });
            await seed({ pullRequestNumber: 2, status: 'in_progress' });
            // PR 3: a partial review that recorded an approval decision.
            await seed({
                pullRequestNumber: 3,
                status: 'partial_error',
                data: { approvalDecision: { kind: 'approve' } },
            });
            // PR 4: only failed or skipped runs.
            await seed({ pullRequestNumber: 4, status: 'error' });
            await seed({ pullRequestNumber: 4, status: 'skipped' });
            // PR 5: reviewed by another automation only.
            await seed({
                automation: otherAutomation,
                pullRequestNumber: 5,
                status: 'success',
            });
            // PR 6: a finished review; the running ones are another
            // repository's PR 6 and another automation's.
            await seed({ pullRequestNumber: 6, status: 'success' });
            await seed({
                repositoryId: OTHER_REPO,
                pullRequestNumber: 6,
                status: 'in_progress',
            });
            await seed({
                automation: otherAutomation,
                pullRequestNumber: 6,
                status: 'in_progress',
            });
            // PR 7: Kody approved it in an old review; a newer one did not.
            await seed({
                pullRequestNumber: 7,
                status: 'success',
                createdAt: daysAgo(20),
                data: {
                    kodyApproved: { headSha: 'head-a', baseSha: 'base-a' },
                },
            });
            await seed({ pullRequestNumber: 7, status: 'success' });
        }, HOOK_TIMEOUT_MS);

        afterAll(async () => {
            if (!dataSource.isInitialized) return;
            const automations = [automation, otherAutomation];
            await dataSource.query(
                `DELETE FROM automation_execution WHERE team_automation_id = ANY($1::uuid[])`,
                [automations],
            );
            await dataSource.query(
                `DELETE FROM team_automations WHERE uuid = ANY($1::uuid[])`,
                [automations],
            );
            await dataSource.query(`DELETE FROM teams WHERE uuid = $1`, [team]);
            await dataSource.query(
                `DELETE FROM organizations WHERE uuid = $1`,
                [org],
            );
            await dataSource.destroy();
        }, HOOK_TIMEOUT_MS);

        it('takes a finished review of any age', async () => {
            if (!canRun) return;
            await expect(eligible(1)).resolves.toEqual({
                repositoryId: REPO,
                pullRequestNumber: 1,
                mayAllowNoComments: false,
                kodyApproved: false,
            });
        });

        it('leaves out a PR with a review still running', async () => {
            if (!canRun) return;
            await expect(eligible(2)).resolves.toBeNull();
        });

        it('takes a partial review and reads its approval decision', async () => {
            if (!canRun) return;
            await expect(eligible(3)).resolves.toEqual({
                repositoryId: REPO,
                pullRequestNumber: 3,
                mayAllowNoComments: true,
                kodyApproved: true,
            });
        });

        it('leaves out a PR whose runs failed or were skipped', async () => {
            if (!canRun) return;
            await expect(eligible(4)).resolves.toBeNull();
        });

        it("leaves out another automation's review", async () => {
            if (!canRun) return;
            await expect(eligible(5)).resolves.toBeNull();
        });

        it('is not held by a review running on another repository or automation', async () => {
            if (!canRun) return;
            await expect(eligible(6)).resolves.toEqual({
                repositoryId: REPO,
                pullRequestNumber: 6,
                mayAllowNoComments: false,
                kodyApproved: false,
            });
            await expect(eligible(6, OTHER_REPO)).resolves.toBeNull();
        });

        it("reads an approval of Kody's own from any of the PR's reviews", async () => {
            if (!canRun) return;
            await expect(eligible(7)).resolves.toEqual({
                repositoryId: REPO,
                pullRequestNumber: 7,
                mayAllowNoComments: false,
                kodyApproved: true,
            });
        });
    },
);
