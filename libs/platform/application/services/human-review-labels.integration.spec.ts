import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';
import { Octokit } from '@octokit/rest';
import { CodeManagementService } from '../../infrastructure/adapters/services/codeManagement.service';
import { RequestChangesOrApproveStage } from '@libs/code-review/pipeline/stages/finish-process-review.stage';
import { GithubService } from '../../infrastructure/adapters/services/github/github.service';
import { HumanReviewLabelsService } from './human-review-labels.service';
import { HumanReviewLabels2026120400000100 } from '@libs/core/infrastructure/database/typeorm/migrations/2026120400000100-HumanReviewLabels';
import { readyForHumanReview } from '@libs/code-review/domain/approval/ready-for-human-review';

(process.env.SKIP_INTEGRATION === 'true' ? describe.skip : describe)(
    'GitHub human review label lifecycle',
    () => {
        const db = new DataSource({
            type: 'postgres',
            host: process.env.TEST_PG_HOST ?? 'localhost',
            port: Number(
                process.env.TEST_PG_PORT ?? process.env.API_PG_DB_PORT ?? 5432,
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
                process.env.TEST_PG_DB ??
                process.env.API_PG_DB_DATABASE ??
                'kodus_db',
        });
        const target = {
            organizationAndTeamData: {
                organizationId: randomUUID(),
                teamId: randomUUID(),
            },
            teamAutomationId: randomUUID(),
            repository: { id: '17', name: 'sample', fullName: 'test/sample' },
            prNumber: 9,
        };
        beforeAll(async () => {
            await db.initialize();
            await db.transaction(async (tx) => {
                await tx.query(
                    "SELECT pg_advisory_xact_lock(hashtext('test-human-review-labels-migration'))",
                );
                await tx.query('CREATE SCHEMA IF NOT EXISTS kodus_workflow');
                const [row] = await tx.query(
                    "SELECT to_regclass('kodus_workflow.human_review_labels') AS existing",
                );
                if (!row.existing)
                    await new HumanReviewLabels2026120400000100().up(
                        tx.queryRunner!,
                    );
            });
        });
        afterAll(async () => {
            if (db.isInitialized) {
                await db.query(
                    "DELETE FROM kodus_workflow.human_review_labels WHERE target->>'teamAutomationId'=$1",
                    [target.teamAutomationId],
                );
                await db.destroy();
            }
        });

        it('adds, invalidates, retries and renames only the owned label, checking the latest run and live head', async () => {
            let head = 'first';
            let pushDuringWrite = false;
            let fail = false;
            const labels = new Set(['maintenance']);
            const definitions = new Set(labels);
            const fetch = async (url: string, options: RequestInit) => {
                const path = new URL(url).pathname;
                let body: unknown;
                if (
                    options.method === 'GET' &&
                    path === '/repos/test/sample/pulls/9'
                ) {
                    body = {
                        number: 9,
                        state: 'open',
                        head: { sha: head },
                        base: { sha: 'base' },
                        labels: [...labels].map((name) => ({ name })),
                    };
                } else if (
                    options.method === 'GET' &&
                    path.startsWith('/repos/test/sample/labels/')
                ) {
                    const name = decodeURIComponent(path.split('/').pop()!);
                    if (!definitions.has(name))
                        return Response.json(
                            { message: 'Missing label' },
                            { status: 404 },
                        );
                    body = { name };
                } else if (
                    options.method === 'POST' &&
                    path === '/repos/test/sample/labels'
                ) {
                    const { name } = JSON.parse(String(options.body));
                    definitions.add(name);
                    body = { name };
                } else if (
                    options.method === 'POST' &&
                    path === '/repos/test/sample/issues/9/labels'
                ) {
                    const { labels: added } = JSON.parse(String(options.body));
                    for (const label of added) labels.add(label);
                    if (pushDuringWrite) {
                        head = 'pushed';
                        pushDuringWrite = false;
                    }
                    if (fail) {
                        fail = false;
                        return Response.json(
                            { message: 'response lost' },
                            { status: 502 },
                        );
                    }
                    body = [...labels];
                } else if (
                    options.method === 'DELETE' &&
                    path.startsWith('/repos/test/sample/issues/9/labels/')
                ) {
                    labels.delete(decodeURIComponent(path.split('/').pop()!));
                    body = [...labels];
                } else
                    throw new Error(
                        'Unexpected GitHub call ' + options.method + ' ' + path,
                    );
                return Response.json(body);
            };
            const octokit = new Octokit({
                request: { fetch },
                log: {
                    debug: jest.fn(),
                    info: jest.fn(),
                    warn: jest.fn(),
                    error: jest.fn(),
                },
            });
            const github = Object.assign(
                Object.create(GithubService.prototype),
                {
                    instanceOctokit: async () => octokit,
                    getGithubAuthDetails: async () => ({ org: 'test' }),
                    _prStateMap: new Map([['open', 'open']]),
                    logger: { error: jest.fn(), warn: jest.fn() },
                },
            );
            const config = {
                humanReviewLabelEnabled: true,
                humanReviewLabelName: 'ready',
            };
            const git = Object.assign(
                Object.create(CodeManagementService.prototype),
                {
                    integrationService: {
                        resolveCodeManagementConnection: async () => ({
                            platform: 'GITHUB',
                            integration: { uuid: 'fixture' },
                        }),
                    },
                    platformIntegrationFactory: {
                        getCodeManagementService: () => github,
                    },
                },
            );
            const storedFindings: unknown[] = [];
            const finish = new RequestChangesOrApproveStage(
                git,
                {} as any,
                {} as any,
                {} as any,
                {} as any,
                {
                    findByNumberAndRepositoryId: async () => ({
                        files: [{ suggestions: storedFindings }],
                    }),
                } as any,
            );
            const reviewed = async () =>
                readyForHumanReview(
                    await finish.execute({
                        mainReviewCompleted: true,
                        statusInfo: { status: 'success' },
                        platformType: 'GITHUB',
                        ...target,
                        codeReviewConfig: { pullRequestApprovalActive: false },
                        changedFiles: [{ filename: 'a.txt' }],
                        lastAnalyzedCommit: { sha: head },
                        pullRequest: {
                            number: target.prNumber,
                            head: { sha: head },
                            base: { sha: 'base' },
                        },
                        lineComments: [],
                    } as any),
                );
            let latest = {
                status: 'success',
                dataExecution: { humanReview: await reviewed() },
            };
            const service = new HumanReviewLabelsService(
                db,
                git,
                { findLatestExecutionByFilters: async () => latest } as any,
                { getConfig: async () => config } as any,
            );
            const refresh = (track = true) => service.refresh(target, track);
            await refresh();
            expect([...labels]).toEqual(['maintenance', 'ready']);
            head = 'second';
            await refresh(false);
            expect([...labels]).toEqual(['maintenance']);
            await refresh(); // Late completion of the older run.
            expect([...labels]).toEqual(['maintenance']);
            latest = {
                status: 'success',
                dataExecution: { humanReview: await reviewed() },
            };
            await Promise.all([refresh(), refresh()]);
            expect([...labels]).toEqual(['maintenance', 'ready']);
            config.humanReviewLabelName = 'handoff';
            await refresh(false);
            expect([...labels]).toEqual(['maintenance', 'handoff']);
            config.humanReviewLabelEnabled = false;
            await refresh(false);
            expect([...labels]).toEqual(['maintenance']);
            config.humanReviewLabelEnabled = true;
            fail = true;
            await refresh();
            expect(labels.has('handoff')).toBe(true);
            head = 'third';
            await refresh(false);
            expect([...labels]).toEqual(['maintenance']);
            latest.dataExecution.humanReview = await reviewed();
            pushDuringWrite = true;
            await refresh();
            expect([...labels]).toEqual(['maintenance']);
            config.humanReviewLabelName = 'maintenance';
            latest.dataExecution.humanReview = await reviewed();
            await refresh();
            latest.status = 'skipped';
            await refresh(false);
            expect([...labels]).toEqual(['maintenance']);
            storedFindings.push({
                deliveryStatus: 'sent',
                implementationStatus: 'not_implemented',
            });
            expect(await reviewed()).toBeUndefined();
        });
    },
);
