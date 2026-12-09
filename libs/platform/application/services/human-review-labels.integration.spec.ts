import { AutomationCodeReviewService } from '@libs/automation/infrastructure/adapters/services/processAutomation/strategies/automationCodeReview';
import { getMappedPlatform } from '@libs/common/utils/webhooks';
import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';
import { HumanReviewReconciliation2026120500000100 } from '@libs/core/infrastructure/database/typeorm/migrations/2026120500000100-HumanReviewReconciliation';
import { approvalPrMetadataKey } from '@libs/code-review/domain/approval/approval-pr-metadata';
import { randomUUID } from 'node:crypto';
import { DataSource, EntitySchema } from 'typeorm';
import { AutomationExecutionRepository } from '@libs/automation/infrastructure/adapters/repositories/automationExecution.repository';
import { Octokit } from '@octokit/rest';
import { CodeManagementService } from '../../infrastructure/adapters/services/codeManagement.service';
import { RequestChangesOrApproveStage } from '@libs/code-review/pipeline/stages/finish-process-review.stage';
import { GithubService } from '../../infrastructure/adapters/services/github/github.service';
import { HumanReviewReconciliationService } from './human-review-reconciliation.service';
import { HumanReviewLabelRetries2026120400000200 } from '@libs/core/infrastructure/database/typeorm/migrations/2026120400000200-HumanReviewLabelRetries';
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
            providerHost: 'github.com',
        };
        beforeAll(async () => {
            await db.initialize();
            await db.transaction(async (tx) => {
                await tx.query(
                    "SELECT pg_advisory_xact_lock(hashtext('test-human-review-labels-migration'))",
                );
                await tx.query('CREATE SCHEMA IF NOT EXISTS kodus_workflow');
                const migration = new HumanReviewLabels2026120400000100();
                await migration.up(tx.queryRunner!);
                await migration.up(tx.queryRunner!);
                await new HumanReviewLabelRetries2026120400000200().up(
                    tx.queryRunner!,
                );
                await new HumanReviewReconciliation2026120500000100().up(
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

        it('reports allowlisted scheduling and provider diagnostics for the affected scope', async () => {
            const failure = Object.assign(
                new Error('private response payload'),
                { status: 403 },
            );
            const database = { query: jest.fn().mockRejectedValue(failure) };
            const service = new HumanReviewReconciliationService(
                database as any,
                {} as any,
                {} as any,
                {} as any,
            );
            const log = jest
                .spyOn(service['logger'], 'error')
                .mockImplementation(() => undefined);
            try {
                await service.refresh(target, true);
                const event = log.mock.calls.at(-1)?.[0];
                expect(event).toMatchObject({
                    metadata: {
                        operation: 'schedule',
                        causeCode: 'provider_http_error',
                        httpStatus: 403,
                        ...target.organizationAndTeamData,
                        key: expect.stringContaining(target.repository.id),
                    },
                });
                expect(JSON.stringify(event)).not.toContain('private response');
            } finally {
                log.mockRestore();
            }
        });

        it.each([
            ['resolved', PlatformType.GITHUB],
            ['implemented', PlatformType.GITHUB],
            ['cloud resolved', PlatformType.BITBUCKET],
            ['head changed', PlatformType.GITHUB],
            ...[
                PlatformType.GITLAB,
                PlatformType.AZURE_REPOS,
                PlatformType.FORGEJO,
                PlatformType.BITBUCKET,
            ].flatMap((p) =>
                ['resolved', 'head changed', 'error', 'new clean'].map(
                    (mode) => [mode, p],
                ),
            ),
        ] as [string, PlatformType][])(
            'rechecks prior findings against the same clean review (%s, %s)',
            async (mode, platform) => {
                // Session-local execution tables keep fixture data isolated, even on a shared test database.
                const executions = new EntitySchema({
                    name: 'automation_execution',
                    columns: {
                        uuid: { type: 'uuid', primary: true },
                        status: { type: String },
                        dataExecution: { type: 'jsonb' },
                        createdAt: { type: Date },
                        repositoryId: { type: String },
                        pullRequestNumber: { type: Number },
                        teamAutomation: { type: 'uuid' },
                    },
                });
                const pool = new DataSource({
                    ...db.options,
                    entities: [executions],
                    extra: { max: 1 },
                });
                await pool.initialize();
                try {
                    await pool.query(
                        'CREATE TEMP TABLE automation_execution(uuid uuid PRIMARY KEY,status text,"dataExecution" jsonb,"createdAt" timestamptz DEFAULT clock_timestamp(),"repositoryId" text,"pullRequestNumber" int,"teamAutomation" uuid)',
                    );
                    await pool.query(
                        'CREATE TEMP TABLE code_review_execution(automation_execution_id uuid,stage_name text,message text)',
                    );
                    const uuid = randomUUID();
                    const pr = {
                        ...target,
                        platform,
                        prNumber: 42,
                        providerHost:
                            platform === PlatformType.GITHUB
                                ? 'github.com'
                                : 'code.example',
                    };
                    const live = {
                        head: { sha: 'clean' },
                        base: { sha: 'base' },
                        labels: [],
                        state: 'open',
                        prURL: `https://${pr.providerHost}/test/sample/pull/42`,
                    };
                    const pending = {
                        headSha: 'clean',
                        baseSha: 'base',
                        metadataKey: approvalPrMetadataKey(live),
                        reason: 'Automatic approval is disabled.',
                        commentIds: ['11'],
                    };
                    let resolved = false;
                    let implemented = false;
                    const git = {
                        getPullRequest: async () => live,
                        getPullRequestReviewThreads: jest.fn(async () => [
                            { id: '11', isResolved: resolved },
                        ]),
                        getPullRequestReviewComments: jest.fn(async () => [
                            { id: '11', threadId: '11', isResolved: resolved },
                        ]),
                    };
                    const latest = async () =>
                        (
                            await pool.query(
                                'SELECT * FROM automation_execution WHERE uuid=$1',
                                [uuid],
                            )
                        )[0];
                    const service = new HumanReviewReconciliationService(
                        pool,
                        git as any,
                        new AutomationExecutionRepository(
                            pool.getRepository(executions) as any,
                        ) as any,
                        {
                            getApprovalLabelConfig: async () => ({
                                humanReviewLabelEnabled: false,
                            }),
                        } as any,
                        undefined,
                        {
                            findByNumberAndRepositoryId: async () => ({
                                files: [
                                    {
                                        suggestions: [
                                            {
                                                comment: { id: '11' },
                                                implementationStatus:
                                                    implemented
                                                        ? 'implemented'
                                                        : 'not_implemented',
                                            },
                                        ],
                                    },
                                ],
                            }),
                        } as any,
                    );
                    const url = live.prURL;
                    const payloads = {
                        [PlatformType.GITHUB]: {
                            pull_request: { number: 42, html_url: url },
                        },
                        [PlatformType.FORGEJO]: {
                            pull_request: { number: 42, html_url: url },
                        },
                        [PlatformType.GITLAB]: {
                            object_attributes: { iid: 42, url },
                        },
                        [PlatformType.AZURE_REPOS]: {
                            resource: { pullRequestId: 42, url },
                        },
                        [PlatformType.BITBUCKET]: {
                            isDataCenterEvent: mode !== 'cloud resolved',
                            pullrequest: {
                                id: 42,
                                links:
                                    mode === 'cloud resolved'
                                        ? { html: { href: url } }
                                        : { self: [{ href: url }] },
                            },
                        },
                    };
                    const pullRequest = getMappedPlatform(
                        platform,
                    ).mapPullRequest({ payload: payloads[platform] as never });
                    const handler = jest.fn().mockResolvedValueOnce({
                        statusInfo: { status: 'success' },
                        pendingHumanReview: pending,
                    });
                    const nextRun = randomUUID();
                    const ids = [uuid, nextRun];
                    const automation = new AutomationCodeReviewService(
                        {} as any,
                        {} as any,
                        {
                            find: async () => [],
                            findLatestExecutionByFilters: async () => null,
                            createCodeReview: async (run) => {
                                const id = ids.shift();
                                await pool.query(
                                    'INSERT INTO automation_execution VALUES ($1,$2,$3,DEFAULT,$4,$5,$6)',
                                    [
                                        id,
                                        run.status,
                                        run.dataExecution,
                                        run.repositoryId,
                                        run.pullRequestNumber,
                                        run.teamAutomation.uuid,
                                    ],
                                );
                                return { execution: { uuid: id } };
                            },
                            updateCodeReview: async (
                                { uuid: id },
                                run,
                                message,
                                stage,
                            ) => {
                                await pool.query(
                                    'UPDATE automation_execution SET status=$2,"dataExecution"=$3 WHERE uuid=$1',
                                    [id, run.status, run.dataExecution],
                                );
                                await pool.query(
                                    'INSERT INTO code_review_execution VALUES ($1,$2,$3)',
                                    [id, stage, message],
                                );
                            },
                        } as any,
                        { findOne: async () => ({ name: 'test' }) } as any,
                        { handlePullRequest: handler } as any,
                        {
                            acquire: async () => ({
                                isReleased: () => false,
                                release: async () => {},
                            }),
                        } as any,
                        { execute: async () => {} } as any,
                        service,
                    );
                    const run = () =>
                        automation.run!({
                            ...pr,
                            platformType: platform,
                            pullRequest,
                            branch: 'feature',
                            action: 'synchronize',
                        });
                    await run();
                    const [initialTimeline] = await pool.query(
                        'SELECT message FROM code_review_execution WHERE automation_execution_id=$1',
                        [uuid],
                    );
                    expect(
                        (await latest()).dataExecution.humanReview,
                    ).toBeUndefined();
                    const [scheduled] = await pool.query(
                        "SELECT key FROM kodus_workflow.human_review_labels WHERE target->>'teamAutomationId'=$1 AND target->>'prNumber'='42' AND target->>'platform'=$2",
                        [target.teamAutomationId, platform],
                    );
                    for (let step = 1; step <= 9; step++) {
                        const [row] = await pool.query(
                            'SELECT pending_checks,extract(epoch FROM next_check-now()) AS remaining FROM kodus_workflow.human_review_labels WHERE key=$1',
                            [scheduled.key],
                        );
                        expect(row.pending_checks).toBe(Math.min(step, 8));
                        expect(Number(row.remaining)).toBeGreaterThan(
                            59 * Math.min(180, 2 ** (step - 1)),
                        );
                        if (step < 9) {
                            await pool.query(
                                'UPDATE kodus_workflow.human_review_labels SET next_check=now() WHERE key=$1',
                                [scheduled.key],
                            );
                            await service.retryDue();
                        }
                    }
                    expect(
                        git.getPullRequestReviewComments,
                    ).toHaveBeenCalledTimes(
                        platform === PlatformType.GITHUB ? 0 : 9,
                    );
                    expect(
                        git.getPullRequestReviewThreads,
                    ).toHaveBeenCalledTimes(
                        platform === PlatformType.GITHUB ? 9 : 0,
                    );
                    const finalStatus =
                        mode === 'error'
                            ? 'error'
                            : mode === 'new clean'
                              ? 'success'
                              : 'skipped';
                    handler.mockImplementationOnce(async () => {
                        expect(
                            await pool.query(
                                'SELECT key FROM kodus_workflow.human_review_labels WHERE key=$1',
                                [scheduled.key],
                            ),
                        ).toHaveLength(1);
                        return {
                            statusInfo: { status: finalStatus },
                            unchangedReviewedHead: finalStatus === 'skipped',
                            errors:
                                finalStatus === 'error'
                                    ? [{ severity: 'critical' }]
                                    : [],
                        };
                    });
                    await run();
                    expect(
                        await pool.query(
                            'SELECT status FROM automation_execution WHERE uuid=$1',
                            [nextRun],
                        ),
                    ).toEqual([{ status: finalStatus }]);
                    resolved = [
                        'resolved',
                        'cloud resolved',
                        'head changed',
                        'error',
                        'new clean',
                    ].includes(mode);
                    implemented = mode === 'implemented';
                    if (mode === 'head changed') live.head.sha = 'newer';
                    await pool.query(
                        'UPDATE kodus_workflow.human_review_labels SET next_check=now() WHERE key=$1',
                        [scheduled.key],
                    );
                    await service.retryDue();
                    const result = await latest();
                    const [timeline] = await pool.query(
                        'SELECT message FROM code_review_execution WHERE automation_execution_id=$1',
                        [uuid],
                    );
                    if (['head changed', 'error', 'new clean'].includes(mode)) {
                        expect(
                            result.dataExecution.humanReview,
                        ).toBeUndefined();
                        expect(timeline.message).toBe(initialTimeline.message);
                    } else {
                        expect(result.dataExecution.humanReview).toEqual({
                            headSha: 'clean',
                            baseSha: 'base',
                            reason: pending.reason,
                        });
                        expect(
                            result.dataExecution.pendingHumanReview,
                        ).toBeUndefined();
                        expect(timeline.message).toContain(pending.reason);
                    }
                } finally {
                    await pool.destroy();
                }
            },
        );

        it.each(['unchanged', 'changed'])(
            // Whether a rebase changed anything is decided by the rebase stage
            // and the handler (their specs); this follows their result to the label.
            'puts the label back when the run after a rebase carries the clean review to the new head (#2896, %s)',
            async (mode) => {
                const executions = new EntitySchema({
                    name: 'automation_execution',
                    columns: {
                        uuid: { type: 'uuid', primary: true },
                        status: { type: String },
                        dataExecution: { type: 'jsonb' },
                        createdAt: { type: Date },
                        repositoryId: { type: String },
                        pullRequestNumber: { type: Number },
                        teamAutomation: { type: 'uuid' },
                    },
                });
                const pool = new DataSource({
                    ...db.options,
                    entities: [executions],
                    extra: { max: 1 },
                });
                await pool.initialize();
                try {
                    await pool.query(
                        'CREATE TEMP TABLE automation_execution(uuid uuid PRIMARY KEY,status text,"dataExecution" jsonb,"createdAt" timestamptz DEFAULT clock_timestamp(),"repositoryId" text,"pullRequestNumber" int,"teamAutomation" uuid)',
                    );
                    const pr = { ...target, prNumber: 43 };
                    const url = 'https://github.com/test/sample/pull/43';
                    const live = {
                        head: { sha: 'clean' },
                        base: { sha: 'base' },
                        state: 'open',
                        prURL: url,
                    };
                    const labels = new Set<string>();
                    const service = new HumanReviewReconciliationService(
                        pool,
                        {
                            getPullRequest: async () => ({
                                ...live,
                                labels: [...labels],
                            }),
                            updateHumanReviewLabel: async ({ name, add }) => {
                                if (add) labels.add(name);
                                else labels.delete(name);
                            },
                        } as any,
                        new AutomationExecutionRepository(
                            pool.getRepository(executions) as any,
                        ) as any,
                        {
                            getApprovalLabelConfig: async () => ({
                                humanReviewLabelEnabled: true,
                                humanReviewLabelName: 'ready',
                            }),
                        } as any,
                    );
                    const reason = 'Automatic approval is disabled.';
                    const handler = jest.fn().mockResolvedValueOnce({
                        statusInfo: { status: 'success' },
                        humanReview: {
                            headSha: 'clean',
                            baseSha: 'base',
                            reason,
                        },
                    });
                    const automation = new AutomationCodeReviewService(
                        {} as any,
                        {} as any,
                        {
                            find: async () => [],
                            findLatestExecutionByFilters: async () => null,
                            createCodeReview: async (run) => {
                                const id = randomUUID();
                                await pool.query(
                                    'INSERT INTO automation_execution VALUES ($1,$2,$3,DEFAULT,$4,$5,$6)',
                                    [
                                        id,
                                        run.status,
                                        run.dataExecution,
                                        run.repositoryId,
                                        run.pullRequestNumber,
                                        run.teamAutomation.uuid,
                                    ],
                                );
                                return { execution: { uuid: id } };
                            },
                            updateCodeReview: async ({ uuid: id }, run) => {
                                await pool.query(
                                    'UPDATE automation_execution SET status=$2,"dataExecution"=$3 WHERE uuid=$1',
                                    [id, run.status, run.dataExecution],
                                );
                            },
                        } as any,
                        { findOne: async () => ({ name: 'test' }) } as any,
                        { handlePullRequest: handler } as any,
                        {
                            acquire: async () => ({
                                isReleased: () => false,
                                release: async () => {},
                            }),
                        } as any,
                        { execute: async () => {} } as any,
                        service,
                    );
                    const run = () =>
                        automation.run!({
                            ...pr,
                            platformType: PlatformType.GITHUB,
                            pullRequest: getMappedPlatform(
                                PlatformType.GITHUB,
                            ).mapPullRequest({
                                payload: {
                                    pull_request: { number: 43, html_url: url },
                                } as never,
                            }),
                            branch: 'feature',
                            action: 'synchronize',
                        });
                    await run();
                    expect([...labels]).toEqual(['ready']);

                    // Rebased onto a newer base and force-pushed.
                    live.head.sha = 'rebased';
                    live.base.sha = 'base-2';
                    await service.refresh(pr, false, true);
                    expect([...labels]).toEqual([]);

                    // The pipeline's verdict on the rebase: no change since
                    // the clean review keeps it ready at the new head; a
                    // changed file gets reviewed and, here, a finding.
                    handler.mockResolvedValueOnce(
                        mode === 'unchanged'
                            ? {
                                  statusInfo: {
                                      status: 'skipped',
                                      message: 'Rebase Without Changes',
                                  },
                                  humanReview: {
                                      headSha: 'rebased',
                                      baseSha: 'base-2',
                                      reason,
                                  },
                              }
                            : { statusInfo: { status: 'success' } },
                    );
                    await run();
                    expect([...labels]).toEqual(
                        mode === 'unchanged' ? ['ready'] : [],
                    );
                } finally {
                    await pool.query(
                        "DELETE FROM kodus_workflow.human_review_labels WHERE target->>'teamAutomationId'=$1 AND target->>'prNumber'='43'",
                        [target.teamAutomationId],
                    );
                    await pool.destroy();
                }
            },
        );

        it('adds, invalidates, retries and renames only the owned label, checking the latest run and live head', async () => {
            let head = 'first';
            let state = 'open';
            let changedFilesCount: number | undefined;
            let userAddsDuringWrite = false;
            let reads = 0;
            const writes: string[] = [];
            let humanRemoval: string | undefined;
            let pushDuringWrite = false;
            let fail = false;
            const labels = new Set(['maintenance']);
            const definitions = new Set(labels);
            const viewer = { login: 'review-bot', id: 'bot-id' };
            const attributed = new Map<string, string>();
            const fetch = async (url: string, options: RequestInit) => {
                const path = new URL(url).pathname;
                let body: unknown;
                if (options.method === 'POST' || options.method === 'DELETE')
                    writes.push(options.method + ' ' + path);
                if (
                    options.method === 'GET' &&
                    path === '/repos/test/sample/pulls/9'
                ) {
                    reads++;
                    body = {
                        number: 9,
                        html_url: 'https://github.com/test/sample/pull/9',
                        state,
                        changed_files: changedFilesCount,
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
                    if (userAddsDuringWrite) {
                        labels.add(added[0]);
                        attributed.set(added[0], 'fixture-author');
                        userAddsDuringWrite = false;
                    }
                    for (const label of added) {
                        if (!labels.has(label))
                            attributed.set(label, viewer.login);
                        labels.add(label);
                    }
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
                    options.method === 'GET' &&
                    path.endsWith('/issues/9/timeline')
                ) {
                    const events = [...attributed].map(([name, login]) => ({
                        event: 'labeled',
                        label: { name },
                        actor: {
                            login,
                            node_id:
                                login === viewer.login ? viewer.id : 'other-id',
                        },
                    }));
                    body = humanRemoval
                        ? [
                              ...events,
                              {
                                  event: 'unlabeled',
                                  label: { name: humanRemoval },
                                  actor: {
                                      login: 'fixture-author',
                                      node_id: 'other-id',
                                  },
                                  created_at: '2026-01-02T00:00:00Z',
                              },
                          ]
                        : events;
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
                    getViewer: async () => viewer,
                    instanceOctokit: async () => octokit,
                    getGithubAuthDetails: async () => ({ org: 'test' }),
                    _prStateMap: new Map([['open', 'open']]),
                    logger: { error: jest.fn(), warn: jest.fn() },
                },
            );
            const config = {
                approvalSettingsMayVaryByDirectory: false,
                reviewSettingsError: false,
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
                    getFilesByPullRequestId: async () => [
                        { filename: 'src/a.ts' },
                    ],
                    platformIntegrationFactory: {
                        getCodeManagementService: () => github,
                    },
                },
            );
            let historyUnavailable = false;
            const storedFindings: unknown[] = [];
            const finish = new RequestChangesOrApproveStage(
                git,
                {} as any,
                {} as any,
                {} as any,
                {} as any,
                {
                    findByNumberAndRepositoryId: async () => {
                        if (historyUnavailable)
                            throw new Error('Read interrupted');
                        return { files: [{ suggestions: storedFindings }] };
                    },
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
                uuid: randomUUID(),
                createdAt: new Date('2026-01-01'),
                status: 'success',
                dataExecution: {
                    platformType: 'GITHUB',
                    providerHost: 'github.com',
                    humanReview: await reviewed(),
                },
            };
            const service = new HumanReviewReconciliationService(
                db,
                git,
                { findLatestExecutionByFilters: async () => latest } as any,
                { getApprovalLabelConfig: async () => config } as any,
            );
            const refresh = (track = true) => service.refresh(target, track);
            await refresh();
            expect([...labels]).toEqual(['maintenance', 'ready']);
            config.approvalSettingsMayVaryByDirectory = true;
            config.humanReviewLabelName = 'directory-label';
            for (const count of [undefined, 2]) {
                changedFilesCount = count;
                await refresh(false);
                expect([...labels]).toEqual(['maintenance', 'ready']);
            }
            changedFilesCount = 1;
            await refresh(false);
            expect([...labels]).toEqual(['maintenance', 'directory-label']);
            config.approvalSettingsMayVaryByDirectory = false;
            config.humanReviewLabelName = 'ready';
            state = 'closed';
            await refresh(false);
            expect([...labels]).toEqual(['maintenance']);
            state = 'open';
            await refresh(true);
            expect([...labels]).toEqual(['maintenance', 'ready']);
            const beforeNoChange = [...writes];
            latest.status = 'in_progress';
            await refresh(false);
            const [tracked] = await db.query(
                "SELECT managed FROM kodus_workflow.human_review_labels WHERE target->>'teamAutomationId'=$1",
                [target.teamAutomationId],
            );
            expect(tracked).toEqual({ managed: 'ready' });
            latest.status = 'success';
            await refresh(false);
            expect(writes).toEqual(beforeNoChange);
            latest.status = 'success';
            head = 'second';
            await refresh(false);
            expect([...labels]).toEqual(['maintenance']);
            await refresh(); // Late completion of the older run.
            expect([...labels]).toEqual(['maintenance']);
            latest = {
                uuid: randomUUID(),
                createdAt: new Date('2026-01-01'),
                status: 'success',
                dataExecution: {
                    platformType: 'GITHUB',
                    providerHost: 'github.com',
                    humanReview: await reviewed(),
                },
            };
            await Promise.all([refresh(), refresh()]);
            expect([...labels]).toEqual(['maintenance', 'ready']);
            const warnings = jest.spyOn(service['logger'], 'warn');
            config.reviewSettingsError = true;
            await refresh(false);
            expect([...labels]).toEqual(['maintenance', 'ready']);
            expect(warnings).toHaveBeenCalledWith(
                expect.objectContaining({
                    metadata: expect.objectContaining({
                        causeCode: 'settings_unavailable',
                        operation: 'read_settings',
                        ...target.organizationAndTeamData,
                        key: expect.any(String),
                    }),
                }),
            );
            warnings.mockRestore();
            config.reviewSettingsError = false;
            config.humanReviewLabelName = 'READY';
            await refresh(false);
            expect([...labels]).toEqual(['maintenance', 'ready']);
            config.humanReviewLabelName = 'handoff';
            await refresh(false);
            expect([...labels]).toEqual(['maintenance', 'handoff']);
            config.humanReviewLabelEnabled = false;
            await refresh(false);
            expect([...labels]).toEqual(['maintenance']);
            state = 'closed';
            await service.refresh(target, false, true);
            expect(
                await db.query(
                    "SELECT key FROM kodus_workflow.human_review_labels WHERE target->>'teamAutomationId'=$1 AND target->>'prNumber'=$2",
                    [target.teamAutomationId, String(target.prNumber)],
                ),
            ).toEqual([]);
            state = 'open';
            await service.refresh(target, true, true);
            const disabledReads = reads;
            await refresh(false);
            expect(reads).toBe(disabledReads);
            config.reviewSettingsError = true;
            await refresh(false);
            for (let attempt = 1; attempt <= 10; attempt++) {
                const [scheduled] = await db.query(
                    "SELECT failures,next_check='infinity' AS suspended,CASE WHEN isfinite(next_check) THEN extract(epoch from (next_check-now())) END AS seconds FROM kodus_workflow.human_review_labels WHERE target->>'teamAutomationId'=$1",
                    [target.teamAutomationId],
                );
                expect(scheduled.failures).toBe(attempt);
                expect(scheduled.suspended).toBe(attempt === 10);
                if (attempt < 10) {
                    expect(Number(scheduled.seconds)).toBeGreaterThan(
                        59 * Math.min(360, 2 ** (attempt - 1)),
                    );
                    await db.query(
                        "UPDATE kodus_workflow.human_review_labels SET next_check=now() WHERE target->>'teamAutomationId'=$1",
                        [target.teamAutomationId],
                    );
                    await service.retryDue();
                }
            }
            await service.retryDue();
            expect(reads).toBe(disabledReads);
            config.reviewSettingsError = false;
            config.humanReviewLabelEnabled = true;
            fail = true;
            await refresh();
            expect(labels.has('handoff')).toBe(true);
            const persisted = async () =>
                db.query(
                    "SELECT key, managed FROM kodus_workflow.human_review_labels WHERE target->>'teamAutomationId'=$1",
                    [target.teamAutomationId],
                );
            const [owned] = await persisted();
            expect(owned.managed).toBe('handoff');
            await db.query(
                'UPDATE kodus_workflow.human_review_labels SET next_check=now() WHERE key=$1',
                [owned.key],
            );
            const siblings = [
                { ...target, prNumber: 10 },
                {
                    ...target,
                    organizationAndTeamData: {
                        ...target.organizationAndTeamData,
                        organizationId: randomUUID(),
                    },
                },
            ];
            const siblingKeys = siblings.map(() => randomUUID());
            for (const [index, sibling] of siblings.entries()) {
                await db.query(
                    "INSERT INTO kodus_workflow.human_review_labels(key,target,managed,next_check) VALUES ($1,$2,'sibling',now()+interval '1 hour')",
                    [siblingKeys[index], sibling],
                );
            }
            labels.delete('handoff');
            await service.retryDue();
            expect(labels.has('handoff')).toBe(true);
            const records = await persisted();
            expect(
                records.find((r: { key: string }) => r.key === owned.key)
                    .managed,
            ).toBe('handoff');
            for (const key of siblingKeys)
                expect(records).toContainEqual({ key, managed: 'sibling' });
            humanRemoval = 'handoff';
            labels.delete('handoff');
            await refresh(false);
            await refresh(false);
            expect([...labels]).toEqual(['maintenance']);
            latest.uuid = randomUUID();
            latest.createdAt = new Date('2026-01-03');
            await refresh();
            expect(labels.has('handoff')).toBe(true);
            humanRemoval = undefined;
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
            latest.status = 'success';
            config.humanReviewLabelName = 'user-owned';
            latest.dataExecution.providerHost = 'different.example';
            await refresh();
            expect(labels.has('user-owned')).toBe(false);
            latest.dataExecution.providerHost = target.providerHost;
            userAddsDuringWrite = true;
            await refresh();
            expect(labels.has('user-owned')).toBe(true);
            config.humanReviewLabelEnabled = false;
            await refresh(false);
            expect(labels.has('user-owned')).toBe(true);
            historyUnavailable = true;
            expect(await reviewed()).toBeUndefined();
            historyUnavailable = false;
            storedFindings.push({
                deliveryStatus: 'sent',
                implementationStatus: 'not_implemented',
            });
            expect(await reviewed()).toBeUndefined();
        });
    },
);
