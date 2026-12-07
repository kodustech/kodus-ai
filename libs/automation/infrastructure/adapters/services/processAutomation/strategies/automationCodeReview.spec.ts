import { getMappedPlatform } from '@libs/common/utils/webhooks';
import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';
jest.mock('@libs/core/observability', () => ({
    getObservability: () => ({
        getContext: () => ({ correlationId: 'corr-1' }),
    }),
}));

import { AutomationCodeReviewService } from './automationCodeReview';
import { isPrReviewInProgressError } from '@libs/code-review/domain/errors/pr-review-in-progress.error';

const makePayload = (overrides: Record<string, unknown> = {}) => ({
    organizationAndTeamData: { organizationId: 'org-1', teamId: 'team-1' },
    repository: { id: 'repo-1', name: 'repo-name' },
    pullRequest: { number: 42 },
    branch: 'feature-branch',
    platformType: 'github',
    teamAutomationId: 'team-automation-1',
    action: 'synchronize',
    ...overrides,
});

describe('AutomationCodeReviewService', () => {
    let service: AutomationCodeReviewService;
    let teamAutomationService: Record<string, jest.Mock>;
    let automationService: Record<string, jest.Mock>;
    let automationExecutionService: Record<string, jest.Mock>;
    let organizationService: { findOne: jest.Mock };
    let codeReviewHandlerService: Record<string, jest.Mock>;
    let distributedLockService: { acquire: jest.Mock };
    let enqueueImplementationCheckUseCase: { execute: jest.Mock };
    let lock: { release: jest.Mock; isReleased: jest.Mock };

    const refreshHumanReviewLabel = jest.fn();
    beforeEach(() => {
        refreshHumanReviewLabel.mockClear();
        lock = {
            release: jest.fn().mockResolvedValue(undefined),
            isReleased: jest.fn().mockReturnValue(false),
        };
        teamAutomationService = { register: jest.fn() };
        automationService = { find: jest.fn() };
        automationExecutionService = {
            find: jest.fn().mockResolvedValue([]),
            createCodeReview: jest.fn().mockResolvedValue({
                execution: { uuid: 'execution-1' },
            }),
            updateCodeReview: jest.fn(),
            updateStageLog: jest.fn(),
            findLatestExecutionByFilters: jest.fn().mockResolvedValue(null),
            // The execution heartbeat fires on a timer; without this a slow
            // run (the mutation gate's) crashes the test process.
            touchInProgress: jest.fn().mockResolvedValue(undefined),
            findById: jest.fn().mockResolvedValue(null),
        };
        organizationService = {
            findOne: jest.fn().mockResolvedValue({ name: 'org-name' }),
        };
        codeReviewHandlerService = {
            handlePullRequest: jest.fn().mockResolvedValue({
                statusInfo: { status: 'success' },
            }),
            notifyCommandReviewRefused: jest.fn().mockResolvedValue(undefined),
        };
        distributedLockService = { acquire: jest.fn().mockResolvedValue(lock) };
        enqueueImplementationCheckUseCase = {
            execute: jest.fn().mockResolvedValue('job-1'),
        };

        service = new AutomationCodeReviewService(
            teamAutomationService as any,
            automationService as any,
            automationExecutionService as any,
            organizationService as any,
            codeReviewHandlerService as any,
            distributedLockService as any,
            enqueueImplementationCheckUseCase as any,
            { refresh: refreshHumanReviewLabel } as any,
        );
    });

    it.each(['empty result', 'exception', 'prevalidation'])(
        'reconciles a failed same-head review after persisting %s',
        async (mode) => {
            if (mode === 'exception')
                codeReviewHandlerService.handlePullRequest.mockRejectedValueOnce(
                    new Error('unavailable'),
                );
            if (mode === 'empty result')
                codeReviewHandlerService.handlePullRequest.mockResolvedValueOnce(
                    undefined,
                );
            await service.run!(
                makePayload({
                    platformType: 'GITHUB',
                    pullRequest: {
                        number: 42,
                        prURL: 'https://github.com/test/repo/pull/42',
                    },
                    ...(mode === 'prevalidation' && {
                        validationError: { errorType: 'unverified' },
                    }),
                }),
            );
            expect(
                automationExecutionService.updateCodeReview,
            ).toHaveBeenCalledWith(
                expect.anything(),
                expect.objectContaining({ status: 'error' }),
                expect.any(String),
                undefined,
            );
            expect(refreshHumanReviewLabel).toHaveBeenLastCalledWith(
                expect.objectContaining({ prNumber: 42, platform: 'GITHUB' }),
                false,
            );
            expect(
                refreshHumanReviewLabel.mock.invocationCallOrder.at(-1),
            ).toBeGreaterThan(
                automationExecutionService.updateCodeReview.mock.invocationCallOrder.at(
                    -1,
                )!,
            );
        },
    );
    it.each([
        [
            true,
            'https://dc.example:8443/projects/X/repos/app/pull-requests/42',
            'dc.example:8443',
        ],
        [
            false,
            'https://bitbucket.org/x/app/pull-requests/42',
            'bitbucket.org',
        ],
        [true, undefined, undefined],
        [false, '', undefined],
        [true, 'relative/path', undefined],
        [true, 'ftp://dc.example/42', undefined],
    ] as const)(
        'maps Bitbucket webhook identity through automation (DC %s, %s)',
        async (dc, url, host) => {
            const mapper = getMappedPlatform(PlatformType.BITBUCKET);
            const pullRequest = mapper.mapPullRequest({
                payload: {
                    isDataCenterEvent: dc,
                    pullrequest: {
                        id: 42,
                        prURL: ' ',
                        links: dc
                            ? { self: [{ href: url }] }
                            : { html: { href: url } },
                    },
                } as never,
            });
            await service.run!(
                makePayload({
                    platformType: PlatformType.BITBUCKET,
                    pullRequest,
                }),
            );
            if (host) {
                expect(refreshHumanReviewLabel).toHaveBeenCalledWith(
                    expect.objectContaining({
                        platform: PlatformType.BITBUCKET,
                        providerHost: host,
                        prNumber: 42,
                    }),
                    false,
                );
            } else expect(refreshHumanReviewLabel).not.toHaveBeenCalled();
        },
    );

    it.each([false, true])(
        'stores the human disposition independently of the GitHub label setting (%s)',
        async (enabled) => {
            const humanReview = {
                headSha: 'head',
                baseSha: 'base',
                reason: 'Automatic approval is disabled.',
            };
            codeReviewHandlerService.handlePullRequest.mockResolvedValue({
                humanReview,
                humanReviewLabelEnabled: enabled,
                statusInfo: { status: 'success' },
                lastAnalyzedCommit: { sha: 'head' },
            });
            await service.run!(
                makePayload({
                    platformType: 'GITHUB',
                    pullRequest: {
                        number: 42,
                        url: 'https://github.com/test/repo/pull/42',
                    },
                    reviewDirective: 'canary-private-directive',
                }),
            );
            expect(
                automationExecutionService.updateCodeReview,
            ).toHaveBeenCalledWith(
                { uuid: 'execution-1' },
                {
                    status: 'success',
                    errorMessage: undefined,
                    dataExecution: {
                        platformType: 'GITHUB',
                        providerHost: 'github.com',
                        organizationAndTeamData: {
                            organizationId: 'org-1',
                            teamId: 'team-1',
                        },
                        pullRequestNumber: 42,
                        repositoryId: 'repo-1',
                        humanReview,
                        lastAnalyzedCommit: { sha: 'head' },
                        heavy: false,
                        reviewMode: 'balanced',
                    },
                },
                'Kody review passed · Human approval required. Automatic approval is disabled.',
                'Kody Review Finished',
            );
            expect(
                refreshHumanReviewLabel.mock.calls.map((call) => call[1]),
            ).toEqual([false, true]);
            expect(
                JSON.stringify(refreshHumanReviewLabel.mock.calls),
            ).not.toContain('canary-private-directive');
        },
    );

    // A refused `@kody review` used to return a string that the caller chain
    // ignores, so the job was marked COMPLETED and the request vanished with
    // no review, no retry and nothing on the PR (#1700). Commands now raise,
    // which lets the job processor reschedule them.
    describe('when the PR lock is already held', () => {
        beforeEach(() => {
            distributedLockService.acquire.mockResolvedValue(null);
        });

        it.each(['command', 'command-force'])(
            'raises so the request can be retried (origin %s)',
            async (origin) => {
                const error = await service.run!(
                    makePayload({ origin, triggerCommentId: 7 }),
                ).catch((raised) => raised);

                expect(isPrReviewInProgressError(error)).toBe(true);
                expect(error.gate).toBe('lock');
                expect(error.target).toEqual(
                    expect.objectContaining({
                        organizationAndTeamData: {
                            organizationId: 'org-1',
                            teamId: 'team-1',
                        },
                        repository: { id: 'repo-1', name: 'repo-name' },
                        pullRequest: { number: 42 },
                        platformType: 'github',
                        triggerCommentId: 7,
                    }),
                );
            },
        );

        it('still drops an automation-triggered run quietly', async () => {
            await expect(
                service.run!(makePayload({ origin: undefined })),
            ).resolves.toBeDefined();
        });

        // Recomputing the deadline from "now" on every retry would let it
        // slide indefinitely, so the only stop left would be the attempt
        // cap — safe today only because the lock TTL is short.
        it('anchors the retry deadline on the holder, not on the collision', async () => {
            const holderCreatedAt = new Date(Date.now() - 12 * 60_000);
            automationExecutionService.find.mockResolvedValue([
                { uuid: 'execution-1', createdAt: holderCreatedAt },
            ]);

            const error = await service.run!(
                makePayload({ origin: 'command' }),
            ).catch((raised) => raised);

            expect(error.holderVisibleUntil).toEqual(
                new Date(holderCreatedAt.getTime() + 30 * 60_000),
            );
        });

        it('falls back to now when the holder has no execution row yet', async () => {
            automationExecutionService.find.mockResolvedValue([]);

            const error = await service.run!(
                makePayload({ origin: 'command' }),
            ).catch((raised) => raised);

            expect(error.holderVisibleUntil.getTime()).toBeGreaterThan(
                Date.now() + 29 * 60_000,
            );
        });

        it('never starts the pipeline', async () => {
            await service.run!(makePayload({ origin: 'command' })).catch(
                () => undefined,
            );

            expect(
                codeReviewHandlerService.handlePullRequest,
            ).not.toHaveBeenCalled();
        });
    });

    // The lock auto-releases after its 60s TTL, so a command arriving later
    // takes it cleanly and is refused by the active-execution check instead.
    // Both gates drop the request, so both have to raise.
    describe('when an execution is already in progress', () => {
        beforeEach(() => {
            automationExecutionService.find.mockResolvedValue([
                { uuid: 'execution-1' },
            ]);
        });

        it('raises so the request can be retried', async () => {
            const error = await service.run!(
                makePayload({ origin: 'command', triggerCommentId: 7 }),
            ).catch((raised) => raised);

            expect(isPrReviewInProgressError(error)).toBe(true);
            expect(error.gate).toBe('execution');
            expect(error.target.pullRequest).toEqual({ number: 42 });
        });

        it('still drops an automation-triggered run quietly', async () => {
            await expect(
                service.run!(makePayload({ origin: undefined })),
            ).resolves.toBeDefined();
        });

        it('releases the lock it acquired', async () => {
            await service.run!(makePayload({ origin: 'command' })).catch(
                () => undefined,
            );

            expect(lock.release).toHaveBeenCalled();
        });

        it('does not report the refusal as an execution error', async () => {
            await service.run!(makePayload({ origin: 'command' })).catch(
                () => undefined,
            );

            expect(
                automationExecutionService.updateCodeReview,
            ).not.toHaveBeenCalled();
        });
    });

    // A worker killed mid-review (deploy, OOM) never writes a terminal
    // status, so its row stays IN_PROGRESS. The gate used to trust that row
    // for 30 minutes from its creation, refusing `@kody start-review` with
    // "already reviewing" while nothing ran. Liveness now comes from a
    // heartbeat the running review keeps writing to the row.
    describe('when an in-progress row was left by a review that died', () => {
        const minutesAgo = (minutes: number) =>
            new Date(Date.now() - minutes * 60_000);

        // Evaluates the gate's filter the way Postgres would, so the test
        // exercises the query the gate actually sends.
        const matches = (row: Record<string, any>, filter: any) =>
            Object.entries(filter).every(([key, expected]: [string, any]) => {
                if (expected?.type === 'moreThanOrEqual') {
                    return row[key] >= expected.value;
                }
                if (key === 'status') {
                    return row.status === expected;
                }
                return true;
            });

        const withRows = (rows: Array<Record<string, any>>) =>
            automationExecutionService.find.mockImplementation(
                async (filter: any) =>
                    rows.filter((row) => matches(row, filter)),
            );

        it('does not block a new review once the row stopped heartbeating', async () => {
            withRows([
                {
                    uuid: 'dead-execution',
                    status: 'in_progress',
                    createdAt: minutesAgo(15),
                    updatedAt: minutesAgo(15),
                },
            ]);

            await service.run!(makePayload({ origin: 'command' }));

            expect(
                codeReviewHandlerService.handlePullRequest,
            ).toHaveBeenCalled();
        });

        it('still blocks while the holder keeps heartbeating', async () => {
            withRows([
                {
                    uuid: 'live-execution',
                    status: 'in_progress',
                    createdAt: minutesAgo(15),
                    updatedAt: minutesAgo(0.5),
                },
            ]);

            const error = await service.run!(
                makePayload({ origin: 'command' }),
            ).catch((raised) => raised);

            expect(isPrReviewInProgressError(error)).toBe(true);
            expect(error.gate).toBe('execution');
            expect(
                codeReviewHandlerService.handlePullRequest,
            ).not.toHaveBeenCalled();
        });
    });

    describe('while the review runs', () => {
        beforeEach(() => {
            jest.useFakeTimers();
            automationExecutionService.touchInProgress = jest
                .fn()
                .mockResolvedValue(undefined);
        });

        afterEach(() => {
            jest.useRealTimers();
        });

        it('heartbeats its execution row and stops once it finishes', async () => {
            let finishReview!: (value: unknown) => void;
            codeReviewHandlerService.handlePullRequest.mockReturnValue(
                new Promise((resolve) => (finishReview = resolve)),
            );

            const run = service.run!(makePayload({ origin: 'command' }));
            await jest.advanceTimersByTimeAsync(0);
            expect(
                codeReviewHandlerService.handlePullRequest,
            ).toHaveBeenCalled();

            await jest.advanceTimersByTimeAsync(3 * 60_000);
            const beats =
                automationExecutionService.touchInProgress.mock.calls.length;
            expect(beats).toBeGreaterThanOrEqual(2);
            expect(
                automationExecutionService.touchInProgress,
            ).toHaveBeenCalledWith('execution-1');

            finishReview({ statusInfo: { status: 'success' } });
            await run;
            await jest.advanceTimersByTimeAsync(10 * 60_000);

            expect(
                automationExecutionService.touchInProgress,
            ).toHaveBeenCalledTimes(beats);
        });

        it('keeps reviewing when a heartbeat write fails', async () => {
            automationExecutionService.touchInProgress.mockRejectedValue(
                new Error('postgres blip'),
            );
            let finishReview!: (value: unknown) => void;
            codeReviewHandlerService.handlePullRequest.mockReturnValue(
                new Promise((resolve) => (finishReview = resolve)),
            );

            const run = service.run!(makePayload({ origin: 'command' }));
            await jest.advanceTimersByTimeAsync(2 * 60_000);
            finishReview({ statusInfo: { status: 'success' } });

            await expect(run).resolves.toBe('Automation executed successfully');
        });
    });

    // Losing the lock service must not become "the PR is busy" — that would
    // turn an infrastructure blip into an endlessly deferred review.
    describe('when the lock service itself fails', () => {
        it('runs the review anyway', async () => {
            distributedLockService.acquire.mockRejectedValue(
                new Error('postgres unreachable'),
            );

            await service.run!(makePayload({ origin: 'command' }));

            expect(
                codeReviewHandlerService.handlePullRequest,
            ).toHaveBeenCalled();
        });
    });

    // A commit pushed while the review ran was checked before the review
    // stored its suggestions, so they stayed not_implemented (#2182).
    // #2037: after a rebase the PR diff at the reviewed commit is read against
    // the base branch; a PR retargeted since then must not use the new one.
    describe('the stored execution', () => {
        const build = (result: Record<string, unknown>) =>
            (service as any)._buildExecutionData(
                makePayload({
                    pullRequest: { number: 42, base: { ref: 'develop' } },
                }),
                result,
            );

        it('records the base branch the reviewed commit was compared against', () => {
            expect(
                build({ lastAnalyzedCommit: { sha: 'reviewed-sha' } }),
            ).toEqual(
                expect.objectContaining({
                    lastAnalyzedCommit: { sha: 'reviewed-sha' },
                    reviewedBaseBranch: 'develop',
                }),
            );
        });

        it('records the mode it reviewed in, balanced unless heavy (#2578)', () => {
            const sha = { lastAnalyzedCommit: { sha: 'reviewed-sha' } };
            expect(build({ ...sha, heavy: true })).toEqual(
                expect.objectContaining({ heavy: true, reviewMode: 'heavy' }),
            );
            expect(build(sha)).toEqual(
                expect.objectContaining({
                    heavy: false,
                    reviewMode: 'balanced',
                }),
            );
            expect(build({ lastAnalyzedCommit: undefined })).not.toHaveProperty(
                'reviewMode',
            );
        });

        // #2872: the commit, not only the branch: a stacked PR's base branch
        // can be rewritten, and its tip then leads to another diff.
        it('records the base commit the reviewed commit was compared against', () => {
            expect(
                build({
                    lastAnalyzedCommit: { sha: 'reviewed-sha' },
                    reviewedBaseSha: 'base-at-review',
                }),
            ).toEqual(
                expect.objectContaining({ reviewedBaseSha: 'base-at-review' }),
            );
        });

        it('records no base commit when the review read none', () => {
            expect(
                build({ lastAnalyzedCommit: { sha: 'reviewed-sha' } }),
            ).not.toHaveProperty('reviewedBaseSha');
        });

        it('records no base branch when no commit was reviewed', () => {
            const data = build({
                lastAnalyzedCommit: undefined,
                reviewedBaseSha: 'base-at-review',
            });
            expect(data).not.toHaveProperty('reviewedBaseBranch');
            expect(data).not.toHaveProperty('reviewedBaseSha');
        });

        it('preserves shared risk and intentional agent skips when a later stage did not complete review', () => {
            const riskAssessment = {
                status: 'unavailable',
                reason: 'Assessment failed.',
            };
            const customAgentRiskSkips = [
                { id: 'agent', reason: 'risk-unavailable' },
            ];
            expect(build({ riskAssessment, customAgentRiskSkips })).toEqual(
                expect.objectContaining({
                    riskAssessment,
                    customAgentRiskSkips,
                }),
            );
        });

        it('records the no-license notice on a skipped run, so the next push stays quiet (#2594)', () => {
            const postedAt = '2026-11-22T12:00:00.000Z';
            expect(
                build({
                    lastAnalyzedCommit: undefined,
                    licenseNoticePostedAt: postedAt,
                }),
            ).toEqual(
                expect.objectContaining({ licenseNoticePostedAt: postedAt }),
            );
            expect(build({ lastAnalyzedCommit: undefined })).not.toHaveProperty(
                'licenseNoticePostedAt',
            );
        });
    });

    describe('when the review finishes', () => {
        const reviewResult = (overrides: Record<string, unknown> = {}) => ({
            statusInfo: { status: 'success' },
            lastAnalyzedCommit: { sha: 'reviewed-sha' },
            ...overrides,
        });

        it.each([
            ['success', {}],
            ['partial_error', { errors: [{ severity: 'partial' }] }],
        ])(
            'checks implementation against the reviewed commit (%s)',
            async (_status, overrides) => {
                codeReviewHandlerService.handlePullRequest.mockResolvedValue(
                    reviewResult(overrides),
                );

                await service.run!(makePayload());

                expect(
                    enqueueImplementationCheckUseCase.execute,
                ).toHaveBeenCalledWith({
                    organizationAndTeamData: {
                        organizationId: 'org-1',
                        teamId: 'team-1',
                    },
                    repository: { id: 'repo-1', name: 'repo-name' },
                    pullRequestNumber: 42,
                    commitSha: 'reviewed-sha',
                    trigger: 'review_completed',
                    platformType: 'github',
                });
            },
        );

        it('enqueues only after the execution is persisted', async () => {
            codeReviewHandlerService.handlePullRequest.mockResolvedValue(
                reviewResult(),
            );

            await service.run!(makePayload());

            const persistedAt =
                automationExecutionService.updateCodeReview.mock.invocationCallOrder.at(
                    -1,
                );
            const enqueuedAt =
                enqueueImplementationCheckUseCase.execute.mock
                    .invocationCallOrder[0];
            expect(enqueuedAt).toBeGreaterThan(persistedAt!);
        });

        it.each([
            ['error', { errors: [{ severity: 'critical' }] }],
            ['skipped', { statusInfo: { status: 'skipped' } }],
            ['no reviewed commit', { lastAnalyzedCommit: undefined }],
        ])('does not check when %s', async (_case, overrides) => {
            codeReviewHandlerService.handlePullRequest.mockResolvedValue(
                reviewResult(overrides),
            );

            await service.run!(makePayload());

            expect(
                enqueueImplementationCheckUseCase.execute,
            ).not.toHaveBeenCalled();
        });

        // Without a SUCCESS row the check would diff from an older review.
        it('does not check when the execution could not be persisted', async () => {
            codeReviewHandlerService.handlePullRequest.mockResolvedValue(
                reviewResult(),
            );
            automationExecutionService.updateCodeReview.mockRejectedValue(
                new Error('postgres unreachable'),
            );

            await service.run!(makePayload());

            expect(
                enqueueImplementationCheckUseCase.execute,
            ).not.toHaveBeenCalled();
        });

        it('a failed enqueue does not fail the review', async () => {
            codeReviewHandlerService.handlePullRequest.mockResolvedValue(
                reviewResult(),
            );
            enqueueImplementationCheckUseCase.execute.mockRejectedValue(
                new Error('queue down'),
            );

            await expect(service.run!(makePayload())).resolves.toBe(
                'Automation executed successfully',
            );
        });
    });

    // The pipeline stores its platform check on the row while it runs. The
    // final write must keep it: the stale-review watchdog concludes, from
    // there, a check the run could not (#1849).
    describe('keeping the stored check', () => {
        const checkRun = {
            id: 77,
            headSha: 'reviewed-sha',
            repository: { owner: 'owner', name: 'repo' },
            conclusion: 'FAILURE',
            output: { title: 'Code Review Failed', summary: 'unreachable' },
        };

        const finalWrite = () =>
            automationExecutionService.updateCodeReview.mock.calls.at(-1)![1];

        beforeEach(() => {
            automationExecutionService.findById.mockResolvedValue({
                uuid: 'execution-1',
                dataExecution: { platformType: 'github', checkRun },
            });
        });

        it.each([
            [
                'finished',
                () =>
                    codeReviewHandlerService.handlePullRequest.mockResolvedValue(
                        { statusInfo: { status: 'error' }, errors: [{}] },
                    ),
            ],
            [
                'returned no result',
                () =>
                    codeReviewHandlerService.handlePullRequest.mockResolvedValue(
                        undefined,
                    ),
            ],
            [
                'threw',
                () =>
                    codeReviewHandlerService.handlePullRequest.mockRejectedValue(
                        new Error('pipeline escaped'),
                    ),
            ],
        ])('keeps it when the run %s', async (_case, arrange) => {
            arrange();

            await service.run!(makePayload());

            expect(automationExecutionService.findById).toHaveBeenCalledWith(
                'execution-1',
            );
            expect(finalWrite()).toEqual(
                expect.objectContaining({
                    status: 'error',
                    dataExecution: expect.objectContaining({ checkRun }),
                }),
            );
        });

        it('lets the run data win over every other stored key', async () => {
            automationExecutionService.findById.mockResolvedValue({
                uuid: 'execution-1',
                dataExecution: {
                    checkRun,
                    lastAnalyzedCommit: { sha: 'stale' },
                },
            });
            codeReviewHandlerService.handlePullRequest.mockResolvedValue({
                statusInfo: { status: 'success' },
                lastAnalyzedCommit: { sha: 'reviewed-sha' },
            });

            await service.run!(makePayload());

            expect(finalWrite().dataExecution).toEqual(
                expect.objectContaining({
                    checkRun,
                    lastAnalyzedCommit: { sha: 'reviewed-sha' },
                }),
            );
        });

        it('writes no check for a run that never stored one', async () => {
            automationExecutionService.findById.mockResolvedValue({
                uuid: 'execution-1',
                dataExecution: { platformType: 'github' },
            });

            await service.run!(makePayload());

            expect(finalWrite().dataExecution).not.toHaveProperty('checkRun');
        });

        it('still writes the final status when the row cannot be read', async () => {
            automationExecutionService.findById.mockRejectedValue(
                new Error('postgres unreachable'),
            );

            await expect(service.run!(makePayload())).resolves.toBe(
                'Automation executed successfully',
            );
            expect(finalWrite()).toEqual(
                expect.objectContaining({ status: 'success' }),
            );
            expect(finalWrite().dataExecution).not.toHaveProperty('checkRun');
        });
    });
});
