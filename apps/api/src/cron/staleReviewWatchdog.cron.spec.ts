import { AutomationStatus } from '@libs/automation/domain/automation/enum/automation-status';
import { AUTOMATION_EXECUTION_SERVICE_TOKEN } from '@libs/automation/domain/automationExecution/contracts/automation-execution.service';
import {
    CheckConclusion,
    CheckStatus,
} from '@libs/core/infrastructure/pipeline/interfaces/checks-adapter.interface';
import { ChecksAdapterFactory } from '@libs/core/infrastructure/pipeline/services/checks-adapter.factory';
import { DistributedLockService } from '@libs/core/workflow/infrastructure/distributed-lock.service';
import { createLogger } from '@libs/core/log/logger';
import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';
import { Test, TestingModule } from '@nestjs/testing';
import { StaleReviewWatchdogCronProvider } from './staleReviewWatchdog.cron';

jest.mock('@libs/core/log/logger', () => ({
    createLogger: jest.fn().mockReturnValue({
        log: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
    }),
}));

describe('StaleReviewWatchdogCronProvider', () => {
    let provider: StaleReviewWatchdogCronProvider;
    let automationExecutionService: {
        findStaleInProgress: jest.Mock;
        updateCodeReview: jest.Mock;
        finalizeInProgressStageLogs: jest.Mock;
        findUnconcludedChecks: jest.Mock;
        isCheckRunSuperseded: jest.Mock;
        mergeCheckRun: jest.Mock;
    };
    let checksAdapter: {
        updateCheckRun: jest.Mock;
        isCheckRunOpen: jest.Mock;
    };
    let checksAdapterFactory: { getAdapter: jest.Mock };
    let lock: { release: jest.Mock };
    let distributedLockService: { acquire: jest.Mock };

    const NOW = new Date('2026-12-08T12:00:00.000Z');
    const STALE_MESSAGE =
        'Code review interrupted — the review process stopped unexpectedly (e.g. service restart) and did not complete. Push a new commit or start a new review to retry.';

    const staleExecutionWithCheck = {
        uuid: 'stale-uuid-1',
        pullRequestNumber: 42,
        repositoryId: 'repo-1',
        updatedAt: new Date('2026-01-01T00:00:00Z'),
        dataExecution: {
            platformType: 'GITHUB',
            organizationAndTeamData: {
                organizationId: 'org-1',
                teamId: 'team-1',
            },
            checkRun: {
                id: 123456,
                headSha: 'abc123',
                repository: { owner: 'owner', name: 'repo' },
            },
        },
    };

    const staleExecutionWithoutCheck = {
        uuid: 'stale-uuid-2',
        pullRequestNumber: 43,
        repositoryId: 'repo-1',
        updatedAt: new Date('2026-01-01T00:00:00Z'),
        dataExecution: {
            platformType: 'GITHUB',
            organizationAndTeamData: {
                organizationId: 'org-1',
                teamId: 'team-1',
            },
        },
    };

    beforeEach(async () => {
        // Only the clock: the cron awaits real promises.
        jest.useFakeTimers({
            now: NOW,
            doNotFake: [
                'hrtime',
                'nextTick',
                'performance',
                'queueMicrotask',
                'setImmediate',
                'clearImmediate',
                'setInterval',
                'clearInterval',
                'setTimeout',
                'clearTimeout',
            ],
        });
        automationExecutionService = {
            findStaleInProgress: jest.fn().mockResolvedValue([]),
            updateCodeReview: jest.fn().mockResolvedValue({}),
            finalizeInProgressStageLogs: jest.fn().mockResolvedValue(0),
            findUnconcludedChecks: jest.fn().mockResolvedValue([]),
            isCheckRunSuperseded: jest.fn().mockResolvedValue(false),
            mergeCheckRun: jest.fn().mockResolvedValue(true),
        };
        checksAdapter = {
            updateCheckRun: jest.fn().mockResolvedValue(true),
            isCheckRunOpen: jest.fn().mockResolvedValue(true),
        };
        checksAdapterFactory = {
            getAdapter: jest.fn().mockReturnValue(checksAdapter),
        };
        lock = { release: jest.fn() };
        distributedLockService = {
            acquire: jest.fn().mockResolvedValue(lock),
        };

        const module: TestingModule = await Test.createTestingModule({
            providers: [
                StaleReviewWatchdogCronProvider,
                {
                    provide: AUTOMATION_EXECUTION_SERVICE_TOKEN,
                    useValue: automationExecutionService,
                },
                {
                    provide: ChecksAdapterFactory,
                    useValue: checksAdapterFactory,
                },
                {
                    provide: DistributedLockService,
                    useValue: distributedLockService,
                },
            ],
        }).compile();

        provider = module.get(StaleReviewWatchdogCronProvider);
    });

    afterEach(() => {
        jest.clearAllMocks();
        jest.useRealTimers();
    });

    it('does nothing when the lock is not acquired', async () => {
        distributedLockService.acquire.mockResolvedValue(null);

        await provider.handleCron();

        expect(
            automationExecutionService.findStaleInProgress,
        ).not.toHaveBeenCalled();
    });

    it('does nothing when there are no stale executions', async () => {
        await provider.handleCron();

        expect(
            automationExecutionService.updateCodeReview,
        ).not.toHaveBeenCalled();
        expect(lock.release).toHaveBeenCalled();
    });

    it('marks stale executions as error and finalizes the orphaned check run', async () => {
        automationExecutionService.findStaleInProgress.mockResolvedValue([
            staleExecutionWithCheck,
        ]);
        automationExecutionService.finalizeInProgressStageLogs.mockResolvedValue(
            2,
        );

        await provider.handleCron();

        expect(
            automationExecutionService.finalizeInProgressStageLogs,
        ).toHaveBeenCalledWith(
            'stale-uuid-1',
            AutomationStatus.ERROR,
            expect.any(String),
        );

        expect(
            automationExecutionService.updateCodeReview,
        ).toHaveBeenCalledWith(
            { uuid: 'stale-uuid-1' },
            expect.objectContaining({ status: AutomationStatus.ERROR }),
            expect.any(String),
            'Kody Review Finished',
        );

        expect(checksAdapter.updateCheckRun).toHaveBeenCalledWith(
            expect.objectContaining({
                checkRunId: 123456,
                repository: { owner: 'owner', name: 'repo' },
                status: CheckStatus.COMPLETED,
                conclusion: CheckConclusion.FAILURE,
            }),
        );
        expect(lock.release).toHaveBeenCalled();
    });

    it('reaps executions without persisted check run info (legacy rows)', async () => {
        automationExecutionService.findStaleInProgress.mockResolvedValue([
            staleExecutionWithoutCheck,
        ]);

        await provider.handleCron();

        expect(
            automationExecutionService.updateCodeReview,
        ).toHaveBeenCalledWith(
            { uuid: 'stale-uuid-2' },
            expect.objectContaining({ status: AutomationStatus.ERROR }),
            expect.any(String),
            'Kody Review Finished',
        );
        expect(checksAdapter.updateCheckRun).not.toHaveBeenCalled();
    });

    it('reaps a PR review whose heartbeat went quiet long before the 180-min fallback', async () => {
        const now = Date.now();
        jest.spyOn(Date, 'now').mockReturnValue(now);

        await provider.handleCron();

        // Heartbeated pass: PR reviews beat every 60s, so 15 quiet minutes
        // means the owning process is gone. CLI rows have no heartbeat and
        // are left to the long fallback.
        expect(
            automationExecutionService.findStaleInProgress,
        ).toHaveBeenCalledWith(new Date(now - 15 * 60 * 1000), 100, {
            excludeOrigins: ['cli'],
        });
        // Fallback pass for every IN_PROGRESS row, CLI included.
        expect(
            automationExecutionService.findStaleInProgress,
        ).toHaveBeenCalledWith(new Date(now - 180 * 60 * 1000), 100);

        (Date.now as jest.Mock).mockRestore();
    });

    it('reaps a row returned by both passes only once', async () => {
        automationExecutionService.findStaleInProgress.mockResolvedValue([
            staleExecutionWithoutCheck,
        ]);

        await provider.handleCron();

        expect(
            automationExecutionService.updateCodeReview,
        ).toHaveBeenCalledTimes(1);
    });

    it('keeps reaping remaining executions when one fails', async () => {
        automationExecutionService.findStaleInProgress.mockResolvedValue([
            staleExecutionWithCheck,
            staleExecutionWithoutCheck,
        ]);
        automationExecutionService.updateCodeReview
            .mockRejectedValueOnce(new Error('db error'))
            .mockResolvedValueOnce({});

        await provider.handleCron();

        expect(
            automationExecutionService.updateCodeReview,
        ).toHaveBeenCalledTimes(2);
        expect(lock.release).toHaveBeenCalled();
    });

    // Under the lock's 10 minutes, so a pass never outlives its lock.
    it('stops reaping once the pass has run 8 minutes, and leaves the rest for the next one', async () => {
        automationExecutionService.findStaleInProgress.mockResolvedValue([
            staleExecutionWithCheck,
            staleExecutionWithoutCheck,
        ]);
        automationExecutionService.findUnconcludedChecks.mockResolvedValue([
            { ...staleExecutionWithCheck, uuid: 'finished-uuid-1' },
        ]);
        automationExecutionService.updateCodeReview.mockImplementationOnce(
            async () => {
                jest.setSystemTime(NOW.getTime() + 8 * 60 * 1000 + 1);
                return {};
            },
        );

        await provider.handleCron();

        expect(
            automationExecutionService.updateCodeReview,
        ).toHaveBeenCalledTimes(1);
        // The sweep after it has no time left either.
        expect(
            automationExecutionService.mergeCheckRun,
        ).not.toHaveBeenCalledWith('finished-uuid-1', expect.anything());
        expect((createLogger as jest.Mock)().warn).toHaveBeenCalledWith(
            expect.objectContaining({
                message: 'Stale review watchdog stopped at its time budget',
                metadata: expect.objectContaining({
                    pass: 'reap',
                    processed: 1,
                    left: 1,
                }),
            }),
        );
        expect(lock.release).toHaveBeenCalled();
    });

    // A reaped run's conclusion is recorded like the pipeline's, so a post
    // the platform refuses is retried by the pass below (#1849).
    describe('concluding the check of a reaped run', () => {
        const interrupted = {
            conclusion: CheckConclusion.FAILURE,
            output: {
                title: 'Code Review Interrupted',
                summary: STALE_MESSAGE,
            },
        };

        it('records the interrupted conclusion as concluded', async () => {
            automationExecutionService.findStaleInProgress.mockResolvedValue([
                staleExecutionWithCheck,
            ]);

            await provider.handleCron();

            expect(
                automationExecutionService.mergeCheckRun,
            ).toHaveBeenCalledWith('stale-uuid-1', {
                ...interrupted,
                concludedAt: NOW.toISOString(),
                concludedBy: 'watchdog',
            });
        });

        it('leaves a refused conclusion for the next pass', async () => {
            automationExecutionService.findStaleInProgress.mockResolvedValue([
                staleExecutionWithCheck,
            ]);
            checksAdapter.updateCheckRun.mockResolvedValue(false);

            await provider.handleCron();

            expect(
                automationExecutionService.mergeCheckRun,
            ).toHaveBeenCalledWith('stale-uuid-1', interrupted);
        });

        it('does not overwrite a conclusion the run posted before it died', async () => {
            automationExecutionService.findStaleInProgress.mockResolvedValue([
                {
                    ...staleExecutionWithCheck,
                    dataExecution: {
                        ...staleExecutionWithCheck.dataExecution,
                        checkRun: {
                            ...staleExecutionWithCheck.dataExecution.checkRun,
                            conclusion: CheckConclusion.SUCCESS,
                            concludedAt: '2026-01-01T00:00:00.000Z',
                        },
                    },
                },
            ]);

            await provider.handleCron();

            expect(
                automationExecutionService.updateCodeReview,
            ).toHaveBeenCalledWith(
                { uuid: 'stale-uuid-1' },
                {
                    status: AutomationStatus.ERROR,
                    errorMessage: STALE_MESSAGE,
                },
                STALE_MESSAGE,
                'Kody Review Finished',
            );
            expect(checksAdapter.updateCheckRun).not.toHaveBeenCalled();
            expect(
                automationExecutionService.mergeCheckRun,
            ).not.toHaveBeenCalled();
        });

        it('leaves a check a newer run took over to that run', async () => {
            automationExecutionService.findStaleInProgress.mockResolvedValue([
                staleExecutionWithCheck,
            ]);
            automationExecutionService.isCheckRunSuperseded.mockResolvedValue(
                true,
            );

            await provider.handleCron();

            expect(
                automationExecutionService.isCheckRunSuperseded,
            ).toHaveBeenCalledWith('stale-uuid-1');
            expect(
                automationExecutionService.updateCodeReview,
            ).toHaveBeenCalledWith(
                { uuid: 'stale-uuid-1' },
                {
                    status: AutomationStatus.ERROR,
                    errorMessage: STALE_MESSAGE,
                },
                STALE_MESSAGE,
                'Kody Review Finished',
            );
            // Owned elsewhere: not worth reading the platform for.
            expect(checksAdapter.isCheckRunOpen).not.toHaveBeenCalled();
            expect(checksAdapter.updateCheckRun).not.toHaveBeenCalled();
            // Kept for the sweep, which concludes it once no newer run owns it.
            expect(
                automationExecutionService.mergeCheckRun,
            ).toHaveBeenCalledWith('stale-uuid-1', interrupted);
        });

        it('leaves a check a newer run takes over while it is read to that run', async () => {
            automationExecutionService.findStaleInProgress.mockResolvedValue([
                staleExecutionWithCheck,
            ]);
            automationExecutionService.isCheckRunSuperseded
                .mockResolvedValueOnce(false)
                .mockResolvedValueOnce(true);

            await provider.handleCron();

            expect(checksAdapter.isCheckRunOpen).toHaveBeenCalled();
            expect(checksAdapter.updateCheckRun).not.toHaveBeenCalled();
            expect(
                automationExecutionService.mergeCheckRun,
            ).toHaveBeenCalledWith('stale-uuid-1', interrupted);
        });

        it('posts nothing when it cannot tell whether a newer run took the check over', async () => {
            automationExecutionService.findStaleInProgress.mockResolvedValue([
                staleExecutionWithCheck,
            ]);
            automationExecutionService.isCheckRunSuperseded.mockRejectedValue(
                new Error('db error'),
            );

            await provider.handleCron();

            expect(checksAdapter.updateCheckRun).not.toHaveBeenCalled();
            expect(
                automationExecutionService.mergeCheckRun,
            ).toHaveBeenCalledWith('stale-uuid-1', interrupted);
        });

        it('records a check already closed on the platform, without posting', async () => {
            automationExecutionService.findStaleInProgress.mockResolvedValue([
                staleExecutionWithCheck,
            ]);
            checksAdapter.isCheckRunOpen.mockResolvedValue(false);

            await provider.handleCron();

            expect(checksAdapter.isCheckRunOpen).toHaveBeenCalledWith({
                checkRunId: 123456,
                organizationAndTeamData: {
                    organizationId: 'org-1',
                    teamId: 'team-1',
                },
                repository: { owner: 'owner', name: 'repo' },
            });
            expect(checksAdapter.updateCheckRun).not.toHaveBeenCalled();
            expect(
                automationExecutionService.mergeCheckRun,
            ).toHaveBeenCalledWith('stale-uuid-1', {
                concludedAt: NOW.toISOString(),
                concludedBy: 'platform',
            });
        });

        it('leaves the check to the sweep when the platform cannot tell', async () => {
            automationExecutionService.findStaleInProgress.mockResolvedValue([
                staleExecutionWithCheck,
            ]);
            checksAdapter.isCheckRunOpen.mockResolvedValue(null);

            await provider.handleCron();

            expect(checksAdapter.updateCheckRun).not.toHaveBeenCalled();
            expect(
                automationExecutionService.mergeCheckRun,
            ).toHaveBeenCalledWith('stale-uuid-1', interrupted);
        });

        it('posts the conclusion the run recorded before it died, not "Interrupted"', async () => {
            const output = {
                title: 'Code Review Complete',
                summary:
                    'Review finished successfully. Suggestions (if any) were posted as PR/file comments.',
            };
            automationExecutionService.findStaleInProgress.mockResolvedValue([
                {
                    ...staleExecutionWithCheck,
                    dataExecution: {
                        ...staleExecutionWithCheck.dataExecution,
                        checkRun: {
                            ...staleExecutionWithCheck.dataExecution.checkRun,
                            conclusion: CheckConclusion.SUCCESS,
                            output,
                        },
                    },
                },
            ]);

            await provider.handleCron();

            expect(checksAdapter.updateCheckRun).toHaveBeenCalledWith({
                checkRunId: staleExecutionWithCheck.dataExecution.checkRun.id,
                organizationAndTeamData: {
                    organizationId: 'org-1',
                    teamId: 'team-1',
                },
                repository:
                    staleExecutionWithCheck.dataExecution.checkRun.repository,
                status: CheckStatus.COMPLETED,
                conclusion: CheckConclusion.SUCCESS,
                output,
            });
            expect(
                automationExecutionService.mergeCheckRun,
            ).toHaveBeenCalledWith('stale-uuid-1', {
                conclusion: CheckConclusion.SUCCESS,
                output,
                concludedAt: NOW.toISOString(),
                concludedBy: 'watchdog',
            });
        });
    });

    // A finished run whose conclusion never reached the platform leaves the
    // check in progress, blocking merges, until something posts it (#1849).
    describe('concluding checks finished runs left open', () => {
        const logger = (createLogger as jest.Mock)();

        const finished = (
            overrides: {
                uuid?: string;
                status?: AutomationStatus;
                errorMessage?: string;
                platformType?: PlatformType;
                checkRun?: Record<string, unknown>;
            } = {},
        ) => ({
            uuid: overrides.uuid ?? 'finished-uuid-1',
            status: overrides.status ?? AutomationStatus.ERROR,
            errorMessage: overrides.errorMessage,
            dataExecution: {
                platformType: overrides.platformType ?? PlatformType.GITHUB,
                organizationAndTeamData: {
                    organizationId: 'org-1',
                    teamId: 'team-1',
                },
                checkRun: {
                    id: 654321,
                    headSha: 'abc123',
                    repository: { owner: 'owner', name: 'repo' },
                    ...overrides.checkRun,
                },
            },
        });

        it('looks back 24 hours, past a 5-minute grace, up to 12 attempts', async () => {
            const now = Date.now();
            jest.spyOn(Date, 'now').mockReturnValue(now);

            await provider.handleCron();

            expect(
                automationExecutionService.findUnconcludedChecks,
            ).toHaveBeenCalledWith({
                createdAfter: new Date(now - 24 * 60 * 60 * 1000),
                settledBefore: new Date(now - 5 * 60 * 1000),
                maxAttempts: 12,
                limit: 100,
            });

            (Date.now as jest.Mock).mockRestore();
        });

        it('runs even when no review is stale', async () => {
            await provider.handleCron();

            expect(
                automationExecutionService.findUnconcludedChecks,
            ).toHaveBeenCalled();
        });

        it('posts the conclusion the run recorded', async () => {
            const output = {
                title: 'Kody review passed · Human approval required',
                summary: 'Automatic approval is disabled.',
            };
            automationExecutionService.findUnconcludedChecks.mockResolvedValue([
                finished({
                    status: AutomationStatus.SUCCESS,
                    checkRun: {
                        conclusion: CheckConclusion.SUCCESS,
                        output,
                    },
                }),
            ]);

            await provider.handleCron();

            expect(checksAdapter.updateCheckRun).toHaveBeenCalledWith({
                checkRunId: 654321,
                organizationAndTeamData: {
                    organizationId: 'org-1',
                    teamId: 'team-1',
                },
                repository: { owner: 'owner', name: 'repo' },
                status: CheckStatus.COMPLETED,
                conclusion: CheckConclusion.SUCCESS,
                output,
            });
            expect(
                automationExecutionService.mergeCheckRun,
            ).toHaveBeenCalledWith('finished-uuid-1', {
                conclusion: CheckConclusion.SUCCESS,
                output,
                concludedAt: NOW.toISOString(),
                concludedBy: 'watchdog',
            });
        });

        it.each([
            [
                AutomationStatus.ERROR,
                'request to https://llm.internal/v1?key=sk-test failed: ECONNRESET',
                CheckConclusion.FAILURE,
                {
                    title: 'Code Review Failed',
                    summary:
                        'An error occurred during the review. Please check the logs for details.',
                },
            ],
            [
                AutomationStatus.PARTIAL_ERROR,
                undefined,
                CheckConclusion.NEUTRAL,
                {
                    title: 'Code Review Completed with Warnings',
                    summary:
                        'Review finished, but one or more non-critical stages failed. See details below.',
                },
            ],
            [
                AutomationStatus.SKIPPED,
                'No new commits since the last run.',
                CheckConclusion.SKIPPED,
                {
                    title: 'Code Review Skipped',
                    summary: 'Review skipped.',
                },
            ],
            [
                AutomationStatus.SUCCESS,
                undefined,
                CheckConclusion.SUCCESS,
                {
                    title: 'Code Review Complete',
                    summary:
                        'Review finished successfully. Suggestions (if any) were posted as PR/file comments.',
                },
            ],
        ])(
            'derives the conclusion of a %s run that recorded none, never from its stored error',
            async (status, errorMessage, conclusion, output) => {
                automationExecutionService.findUnconcludedChecks.mockResolvedValue(
                    [finished({ status, errorMessage })],
                );

                await provider.handleCron();

                expect(checksAdapter.updateCheckRun).toHaveBeenCalledWith({
                    checkRunId: 654321,
                    organizationAndTeamData: {
                        organizationId: 'org-1',
                        teamId: 'team-1',
                    },
                    repository: { owner: 'owner', name: 'repo' },
                    status: CheckStatus.COMPLETED,
                    conclusion,
                    output,
                });
            },
        );

        // The pipeline posted SKIPPED for an org out of credits, then failed to
        // record it: the row's ERROR must not turn the check into a failure.
        it('does not overwrite a check already closed on the platform', async () => {
            automationExecutionService.findUnconcludedChecks.mockResolvedValue([
                finished({ status: AutomationStatus.ERROR }),
            ]);
            checksAdapter.isCheckRunOpen.mockResolvedValue(false);

            await provider.handleCron();

            expect(checksAdapter.updateCheckRun).not.toHaveBeenCalled();
            expect(
                automationExecutionService.mergeCheckRun,
            ).toHaveBeenCalledWith('finished-uuid-1', {
                concludedAt: NOW.toISOString(),
                concludedBy: 'platform',
            });
            expect(logger.log).toHaveBeenCalledWith({
                message: 'Found a review check already closed on the platform',
                context: 'StaleReviewWatchdogCronProvider',
                metadata: {
                    executionUuid: 'finished-uuid-1',
                    checkRunId: 654321,
                    platformType: PlatformType.GITHUB,
                    organizationId: 'org-1',
                    pullRequestNumber: undefined,
                    status: AutomationStatus.ERROR,
                    conclusion: CheckConclusion.FAILURE,
                    source: 'derived',
                    attempt: 1,
                },
            });
        });

        it('counts a platform that cannot tell as an attempt, and posts nothing', async () => {
            automationExecutionService.findUnconcludedChecks.mockResolvedValue([
                finished({ checkRun: { sweepAttempts: 4 } }),
            ]);
            checksAdapter.isCheckRunOpen.mockResolvedValue(null);

            await provider.handleCron();

            expect(checksAdapter.updateCheckRun).not.toHaveBeenCalled();
            expect(
                automationExecutionService.mergeCheckRun,
            ).toHaveBeenCalledWith('finished-uuid-1', { sweepAttempts: 5 });
        });

        it('asks who owns the check after reading the platform, right before posting', async () => {
            automationExecutionService.findUnconcludedChecks.mockResolvedValue([
                finished(),
            ]);

            await provider.handleCron();

            expect(
                automationExecutionService.isCheckRunSuperseded,
            ).toHaveBeenCalledWith('finished-uuid-1');
            const [read] =
                checksAdapter.isCheckRunOpen.mock.invocationCallOrder;
            const [before, after] =
                automationExecutionService.isCheckRunSuperseded.mock
                    .invocationCallOrder;
            const [post] =
                checksAdapter.updateCheckRun.mock.invocationCallOrder;
            expect(before).toBeLessThan(read);
            expect(read).toBeLessThan(after);
            expect(after).toBeLessThan(post);
        });

        it('does not read the platform for a check a newer review owns', async () => {
            automationExecutionService.findUnconcludedChecks.mockResolvedValue([
                finished(),
            ]);
            automationExecutionService.isCheckRunSuperseded.mockResolvedValue(
                true,
            );

            await provider.handleCron();

            expect(checksAdapter.isCheckRunOpen).not.toHaveBeenCalled();
            expect(checksAdapter.updateCheckRun).not.toHaveBeenCalled();
        });

        // A review that starts on the same commit after the rows were picked
        // takes the check over.
        it('leaves a check a newer review took after selection to that review', async () => {
            automationExecutionService.findUnconcludedChecks.mockResolvedValue([
                finished(),
            ]);
            automationExecutionService.isCheckRunSuperseded
                .mockResolvedValueOnce(false)
                .mockResolvedValueOnce(true);

            await provider.handleCron();

            expect(checksAdapter.isCheckRunOpen).toHaveBeenCalled();
            expect(checksAdapter.updateCheckRun).not.toHaveBeenCalled();
            expect(
                automationExecutionService.mergeCheckRun,
            ).not.toHaveBeenCalled();
            expect(logger.log).toHaveBeenCalledWith({
                message: 'Left a review check to the newer review that owns it',
                context: 'StaleReviewWatchdogCronProvider',
                metadata: {
                    executionUuid: 'finished-uuid-1',
                    checkRunId: 654321,
                    platformType: PlatformType.GITHUB,
                    organizationId: 'org-1',
                    pullRequestNumber: undefined,
                    status: AutomationStatus.ERROR,
                    conclusion: CheckConclusion.FAILURE,
                    source: 'derived',
                    attempt: 1,
                },
            });
            expect(logger.log).toHaveBeenCalledWith(
                expect.objectContaining({
                    message: 'Concluded 0 of 1 review checks left open',
                    metadata: expect.objectContaining({
                        found: 1,
                        concluded: 0,
                        superseded: 1,
                    }),
                }),
            );
        });

        // A database problem must not spend the attempts of every check it
        // touches.
        it('posts nothing, and counts no attempt, when it cannot tell who owns the check', async () => {
            automationExecutionService.findUnconcludedChecks.mockResolvedValue([
                finished({ checkRun: { sweepAttempts: 4 } }),
            ]);
            automationExecutionService.isCheckRunSuperseded.mockRejectedValue(
                new Error('db error'),
            );

            await provider.handleCron();

            expect(checksAdapter.updateCheckRun).not.toHaveBeenCalled();
            expect(
                automationExecutionService.mergeCheckRun,
            ).not.toHaveBeenCalled();
            expect(logger.warn).toHaveBeenCalledWith(
                expect.objectContaining({
                    message:
                        'Could not tell who owns a review check, left for the next pass',
                    metadata: expect.objectContaining({
                        executionUuid: 'finished-uuid-1',
                        attempt: 5,
                    }),
                }),
            );
        });

        it('stops taking rows once the pass has run 8 minutes, and leaves the rest for the next one', async () => {
            automationExecutionService.findUnconcludedChecks.mockResolvedValue([
                finished({ uuid: 'finished-uuid-1' }),
                finished({ uuid: 'finished-uuid-2' }),
            ]);
            checksAdapter.updateCheckRun.mockImplementationOnce(async () => {
                jest.setSystemTime(NOW.getTime() + 8 * 60 * 1000 + 1);
                return true;
            });

            await provider.handleCron();

            expect(checksAdapter.updateCheckRun).toHaveBeenCalledTimes(1);
            expect(
                automationExecutionService.mergeCheckRun,
            ).not.toHaveBeenCalledWith('finished-uuid-2', expect.anything());
            expect(logger.warn).toHaveBeenCalledWith(
                expect.objectContaining({
                    message: 'Stale review watchdog stopped at its time budget',
                    metadata: expect.objectContaining({
                        pass: 'sweep',
                        processed: 1,
                        left: 1,
                    }),
                }),
            );
            expect(lock.release).toHaveBeenCalled();
        });

        it('posts nothing through an adapter that cannot read a check', async () => {
            automationExecutionService.findUnconcludedChecks.mockResolvedValue([
                finished(),
            ]);
            delete (checksAdapter as Partial<typeof checksAdapter>)
                .isCheckRunOpen;

            await provider.handleCron();

            expect(checksAdapter.updateCheckRun).not.toHaveBeenCalled();
            expect(
                automationExecutionService.mergeCheckRun,
            ).toHaveBeenCalledWith('finished-uuid-1', { sweepAttempts: 1 });
            expect(logger.warn).toHaveBeenCalledWith({
                message: 'Could not conclude a review check left open',
                context: 'StaleReviewWatchdogCronProvider',
                metadata: {
                    executionUuid: 'finished-uuid-1',
                    checkRunId: 654321,
                    platformType: PlatformType.GITHUB,
                    organizationId: 'org-1',
                    pullRequestNumber: undefined,
                    status: AutomationStatus.ERROR,
                    conclusion: CheckConclusion.FAILURE,
                    source: 'derived',
                    attempt: 1,
                    reason: 'unknown',
                },
            });
        });

        it('posts a Forgejo status through its own adapter', async () => {
            automationExecutionService.findUnconcludedChecks.mockResolvedValue([
                finished({
                    platformType: PlatformType.FORGEJO,
                    checkRun: { id: 'sha:abc123' },
                }),
            ]);

            await provider.handleCron();

            expect(checksAdapterFactory.getAdapter).toHaveBeenCalledWith(
                PlatformType.FORGEJO,
            );
            expect(checksAdapter.updateCheckRun).toHaveBeenCalledWith({
                checkRunId: 'sha:abc123',
                organizationAndTeamData: {
                    organizationId: 'org-1',
                    teamId: 'team-1',
                },
                repository: { owner: 'owner', name: 'repo' },
                status: CheckStatus.COMPLETED,
                conclusion: CheckConclusion.FAILURE,
                output: {
                    title: 'Code Review Failed',
                    summary:
                        'An error occurred during the review. Please check the logs for details.',
                },
            });
        });

        it('counts a refused post as an attempt', async () => {
            automationExecutionService.findUnconcludedChecks.mockResolvedValue([
                finished({ checkRun: { sweepAttempts: 2 } }),
            ]);
            checksAdapter.updateCheckRun.mockResolvedValue(false);

            await provider.handleCron();

            expect(
                automationExecutionService.mergeCheckRun,
            ).toHaveBeenCalledWith('finished-uuid-1', { sweepAttempts: 3 });
        });

        it('gives up, and says so, after the last attempt', async () => {
            automationExecutionService.findUnconcludedChecks.mockResolvedValue([
                finished({ checkRun: { sweepAttempts: 11 } }),
            ]);
            checksAdapter.updateCheckRun.mockResolvedValue(false);

            await provider.handleCron();

            expect(
                automationExecutionService.mergeCheckRun,
            ).toHaveBeenCalledWith('finished-uuid-1', { sweepAttempts: 12 });
            expect(logger.warn).toHaveBeenCalledWith({
                message: 'Giving up concluding a review check left open',
                context: 'StaleReviewWatchdogCronProvider',
                metadata: {
                    executionUuid: 'finished-uuid-1',
                    checkRunId: 654321,
                    platformType: PlatformType.GITHUB,
                    organizationId: 'org-1',
                    pullRequestNumber: undefined,
                    status: AutomationStatus.ERROR,
                    conclusion: CheckConclusion.FAILURE,
                    source: 'derived',
                    attempt: 12,
                },
            });
        });

        it('counts a row it cannot post for as an attempt', async () => {
            const row = finished();
            delete (row.dataExecution as Record<string, unknown>)
                .organizationAndTeamData;
            automationExecutionService.findUnconcludedChecks.mockResolvedValue([
                row,
            ]);

            await provider.handleCron();

            expect(checksAdapter.updateCheckRun).not.toHaveBeenCalled();
            expect(
                automationExecutionService.mergeCheckRun,
            ).toHaveBeenCalledWith('finished-uuid-1', { sweepAttempts: 1 });
        });

        it('keeps going when one row fails', async () => {
            automationExecutionService.findUnconcludedChecks.mockResolvedValue([
                finished({ uuid: 'finished-uuid-1' }),
                finished({ uuid: 'finished-uuid-2' }),
            ]);
            checksAdapter.updateCheckRun
                .mockRejectedValueOnce(new Error('socket hang up'))
                .mockResolvedValueOnce(true);
            automationExecutionService.mergeCheckRun
                .mockRejectedValueOnce(new Error('db error'))
                .mockResolvedValue(true);

            await provider.handleCron();

            expect(
                automationExecutionService.mergeCheckRun,
            ).toHaveBeenLastCalledWith('finished-uuid-2', {
                conclusion: CheckConclusion.FAILURE,
                output: {
                    title: 'Code Review Failed',
                    summary:
                        'An error occurred during the review. Please check the logs for details.',
                },
                concludedAt: NOW.toISOString(),
                concludedBy: 'watchdog',
            });
            expect(lock.release).toHaveBeenCalled();
        });

        it('still runs when the reap pass fails', async () => {
            automationExecutionService.findStaleInProgress.mockRejectedValue(
                new Error('db error'),
            );

            await provider.handleCron();

            expect(
                automationExecutionService.findUnconcludedChecks,
            ).toHaveBeenCalled();
            expect(lock.release).toHaveBeenCalled();
        });
    });
});
