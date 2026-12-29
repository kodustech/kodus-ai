import { ApprovalRecheckRequest } from '@libs/code-review/domain/approval/approval-recheck.contract';
import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';
import { PullRequestState } from '@libs/core/domain/enums/pullRequestState.enum';
import { ReviewCadenceType } from '@libs/core/infrastructure/config/types/general/codeReview.type';

import { PullRequestApprovalCheckService } from '../pull-request-approval-check.service';

// The wait between claims follows Jest's clock, like `Date.now`.
jest.mock('node:timers/promises', () => ({
    setTimeout: (ms: number) =>
        new Promise((resolve) => globalThis.setTimeout(resolve, ms)),
}));

jest.mock('@libs/core/log/logger', () => {
    const logger = { log: jest.fn(), error: jest.fn(), warn: jest.fn() };
    return { createLogger: () => logger, logger };
});
const { logger } = jest.requireMock('@libs/core/log/logger') as {
    logger: Record<'log' | 'error' | 'warn', jest.Mock>;
};

const workspace = { organizationId: 'org-1', teamId: 'team-1' };

const deliveredPr = (commentId = 'c-1') => ({
    number: 77,
    provider: PlatformType.GITLAB,
    repository: { id: 'repo-b', name: 'Repo B' },
    suggestions: [{ comment: { id: commentId } }],
});

const request = (
    overrides: Partial<ApprovalRecheckRequest> = {},
): ApprovalRecheckRequest => ({
    platformType: PlatformType.GITLAB,
    organizationAndTeamData: workspace,
    teamAutomationId: 'team-automation-1',
    repository: { id: 'repo-b', name: 'Repo B' },
    prNumber: 77,
    trigger: { kind: 'thread_resolved', commentId: 'c-1' },
    ...overrides,
});

const makeService = () => {
    const claim = { release: jest.fn().mockResolvedValue(true) };
    const deps = {
        teamService: {
            findTeamsWithIntegrations: jest
                .fn()
                .mockResolvedValue([
                    { uuid: 'team-1', organization: { uuid: 'org-1' } },
                ]),
        },
        parametersService: {
            findOne: jest.fn().mockResolvedValue({
                team: { uuid: 'team-1' },
                configValue: {
                    repositories: [{ id: 'repo-b', name: 'Repo B' }],
                },
            }),
        },
        pullRequestService: {
            setApprovalReasonDeliveryFailure: jest.fn().mockResolvedValue(true),
            findPullRequestsWithDeliveredSuggestions: jest
                .fn()
                .mockResolvedValue([deliveredPr()]),
            findPullRequestsWithoutDeliveredSuggestionsForApproval: jest
                .fn()
                .mockResolvedValue([]),
            findOpenPullRequestsWithKodyChangeRequest: jest
                .fn()
                .mockResolvedValue([]),
        },
        codeBaseConfigService: {
            // Plain automatic approval (no named policy), as legacy settings
            // resolve.
            getConfig: jest.fn().mockResolvedValue({
                reviewCadence: { type: ReviewCadenceType.AUTOMATIC },
                configLevel: 'repository',
            }),
        },
        codeManagementService: {
            connectionIdFor: jest.fn().mockResolvedValue(undefined),
            getPullRequest: jest
                .fn()
                .mockResolvedValue({ head: { sha: 'same-sha' } }),
            getPullRequestReviewComments: jest
                .fn()
                .mockResolvedValue([{ id: 'c-1', isResolved: true }]),
            checkIfPullRequestShouldBeApproved: jest
                .fn()
                .mockResolvedValue(undefined),
            getReviewStatusByPullRequest: jest.fn(),
            getAllCommentsInPullRequest: jest.fn().mockResolvedValue([]),
        },
        automationExecutionService: {
            update: jest.fn().mockResolvedValue(undefined),
            findEligiblePullRequestRefsForApprovalByPeriodAndTeamAutomationId:
                jest.fn().mockResolvedValue([
                    {
                        repositoryId: 'repo-b',
                        pullRequestNumber: 77,
                        mayAllowNoComments: false,
                    },
                ]),
            findEligiblePullRequestRefForApproval: jest.fn().mockResolvedValue({
                repositoryId: 'repo-b',
                pullRequestNumber: 77,
                mayAllowNoComments: false,
            }),
            find: jest.fn().mockResolvedValue([]),
            findLatestExecutionByFilters: jest.fn().mockResolvedValue({
                dataExecution: { lastAnalyzedCommit: 'same-sha' },
            }),
        },
        automationService: {
            find: jest.fn().mockResolvedValue([{ uuid: 'automation-1' }]),
        },
        teamAutomationService: {
            find: jest
                .fn()
                .mockResolvedValue([
                    { uuid: 'team-automation-1', team: { uuid: 'team-1' } },
                ]),
        },
        pullRequestMessagesService: {
            findOne: jest.fn().mockResolvedValue(null),
        },
        distributedLockService: {
            acquire: jest.fn().mockResolvedValue({
                release: jest.fn().mockResolvedValue(undefined),
            }),
            claim: jest.fn().mockResolvedValue(claim),
        },
        conditionalApprovalAccess: {
            isEnabled: jest.fn().mockResolvedValue(true),
        },
        ownChangeRequest: {
            withdrawIfResolved: jest.fn().mockResolvedValue(undefined),
        },
    };
    const service = new PullRequestApprovalCheckService(
        deps.teamService as any,
        deps.parametersService as any,
        deps.pullRequestService as any,
        deps.codeBaseConfigService as any,
        deps.codeManagementService as any,
        deps.automationExecutionService as any,
        deps.automationService as any,
        deps.teamAutomationService as any,
        deps.pullRequestMessagesService as any,
        deps.distributedLockService as any,
        deps.conditionalApprovalAccess as any,
        undefined,
        { evaluate: jest.fn() } as any,
        deps.ownChangeRequest as any,
        { assess: jest.fn() } as any,
        { getRebaseInterdiff: jest.fn() } as any,
    );
    return { service, deps, claim };
};

describe('PullRequestApprovalCheckService.recheck', () => {
    beforeEach(() => jest.clearAllMocks());

    it('approves the PR once its last finding is resolved', async () => {
        const { service, deps, claim } = makeService();

        await expect(service.recheck(request())).resolves.toEqual({
            outcome: 'approved',
        });

        expect(
            deps.codeManagementService.checkIfPullRequestShouldBeApproved,
        ).toHaveBeenCalledTimes(1);
        expect(deps.distributedLockService.claim).toHaveBeenCalledWith(
            'APPROVAL_CHECK:org-1:repo-b:77',
            expect.any(Number),
        );
        expect(claim.release).toHaveBeenCalledTimes(1);
        expect(logger.log).toHaveBeenCalledWith(
            expect.objectContaining({
                message: 'Approval re-check on PR#77: approved',
                metadata: expect.objectContaining({
                    trigger: 'thread_resolved',
                    platformType: PlatformType.GITLAB,
                    repositoryId: 'repo-b',
                }),
            }),
        );
    });

    it('reads the PR alone, with no review-age window and its delivered findings', async () => {
        const { service, deps } = makeService();

        await service.recheck(request());

        expect(
            deps.automationExecutionService
                .findEligiblePullRequestRefForApproval,
        ).toHaveBeenCalledWith('team-automation-1', 'repo-b', 77);
        expect(
            deps.automationExecutionService
                .findEligiblePullRequestRefsForApprovalByPeriodAndTeamAutomationId,
        ).not.toHaveBeenCalled();
        expect(
            deps.pullRequestService.findPullRequestsWithDeliveredSuggestions,
        ).toHaveBeenCalledWith('org-1', [77], PullRequestState.OPENED, [
            { repositoryId: 'repo-b', number: 77 },
        ]);
    });

    it('holds without approving while a finding is still open', async () => {
        const { service, deps } = makeService();
        deps.codeManagementService.getPullRequestReviewComments.mockResolvedValue(
            [{ id: 'c-1', isResolved: false }],
        );

        await expect(service.recheck(request())).resolves.toEqual({
            outcome: 'not-approved',
        });
        expect(
            deps.codeManagementService.checkIfPullRequestShouldBeApproved,
        ).not.toHaveBeenCalled();
    });

    it("skips a resolved thread that is not one of Kody's findings, before any provider read", async () => {
        const { service, deps } = makeService();

        await expect(
            service.recheck(
                request({
                    trigger: { kind: 'thread_resolved', commentId: '999' },
                }),
            ),
        ).resolves.toEqual({ outcome: 'skipped', reason: 'not-a-kody-thread' });
        expect(
            deps.codeManagementService.getPullRequest,
        ).not.toHaveBeenCalled();
        expect(
            deps.codeManagementService.getPullRequestReviewComments,
        ).not.toHaveBeenCalled();
    });

    it('matches the resolved thread whatever the type its id was stored with', async () => {
        const { service, deps } = makeService();
        deps.pullRequestService.findPullRequestsWithDeliveredSuggestions.mockResolvedValue(
            [{ ...deliveredPr(), suggestions: [{ comment: { id: 4242 } }] }],
        );
        deps.codeManagementService.getPullRequestReviewComments.mockResolvedValue(
            [{ id: 4242, isResolved: true }],
        );

        await expect(
            service.recheck(
                request({
                    trigger: { kind: 'thread_resolved', commentId: '4242' },
                }),
            ),
        ).resolves.toEqual({ outcome: 'approved' });
    });

    it('leaves a PR with no finished review, or one under review, alone', async () => {
        const { service, deps } = makeService();
        deps.automationExecutionService.findEligiblePullRequestRefForApproval.mockResolvedValue(
            null,
        );

        await expect(service.recheck(request())).resolves.toEqual({
            outcome: 'skipped',
            reason: 'no-eligible-review',
        });
        expect(
            deps.pullRequestService.findPullRequestsWithDeliveredSuggestions,
        ).not.toHaveBeenCalled();
    });

    it('leaves a repository the team does not review alone', async () => {
        const { service, deps } = makeService();

        await expect(
            service.recheck(request({ repository: { id: 'repo-x' } })),
        ).resolves.toEqual({
            outcome: 'skipped',
            reason: 'repository-not-configured',
        });
        expect(
            deps.automationExecutionService
                .findEligiblePullRequestRefForApproval,
        ).not.toHaveBeenCalled();
    });

    it('checks a PR with no delivered finding when its review saved a decision', async () => {
        const { service, deps } = makeService();
        deps.automationExecutionService.findEligiblePullRequestRefForApproval.mockResolvedValue(
            {
                repositoryId: 'repo-b',
                pullRequestNumber: 77,
                mayAllowNoComments: true,
            },
        );
        deps.pullRequestService.findPullRequestsWithDeliveredSuggestions.mockResolvedValue(
            [],
        );
        deps.pullRequestService.findPullRequestsWithoutDeliveredSuggestionsForApproval.mockResolvedValue(
            [{ ...deliveredPr(), suggestions: [] }],
        );
        const check = jest
            .spyOn(service as any, 'checkPullRequest')
            .mockResolvedValue(true);

        await expect(
            service.recheck(request({ trigger: { kind: 'labels_changed' } })),
        ).resolves.toEqual({ outcome: 'approved' });

        expect(
            deps.pullRequestService
                .findPullRequestsWithoutDeliveredSuggestionsForApproval,
        ).toHaveBeenCalledWith(
            'org-1',
            [{ repositoryId: 'repo-b', pullRequestNumber: 77 }],
            PullRequestState.OPENED,
        );
        expect(check).toHaveBeenCalledWith(
            expect.objectContaining({
                workspace,
                teamAutomationId: 'team-automation-1',
                pr: expect.objectContaining({ number: 77, suggestions: [] }),
            }),
        );
    });

    describe('an approval the host removed on a push', () => {
        const makeCandidate = (
            restored: boolean,
            ref: Record<string, boolean> = {},
        ) => {
            const made = makeService();
            made.deps.automationExecutionService.findEligiblePullRequestRefForApproval.mockResolvedValue(
                {
                    repositoryId: 'repo-b',
                    pullRequestNumber: 77,
                    mayAllowNoComments: false,
                    kodyApproved: true,
                    ...ref,
                },
            );
            const restore = jest
                .spyOn(made.service as any, 'restoreApprovalRemovedOnPush')
                .mockResolvedValue(restored);
            const check = jest
                .spyOn(made.service as any, 'checkPullRequest')
                .mockResolvedValue(false);
            return { ...made, restore, check };
        };
        const withoutFindings = (
            deps: ReturnType<typeof makeService>['deps'],
        ) => {
            deps.pullRequestService.findPullRequestsWithDeliveredSuggestions.mockResolvedValue(
                [],
            );
            deps.pullRequestService.findPullRequestsWithoutDeliveredSuggestionsForApproval.mockResolvedValue(
                [{ ...deliveredPr(), suggestions: [] }],
            );
        };

        it('gives it back, and needs nothing from the regular check', async () => {
            const { service, deps, claim, restore, check } =
                makeCandidate(true);

            await expect(service.recheck(request())).resolves.toEqual({
                outcome: 'approved',
            });

            expect(restore.mock.calls).toEqual([
                [
                    {
                        organizationAndTeamData: workspace,
                        pr: deliveredPr(),
                        teamAutomationId: 'team-automation-1',
                        afterEvent: true,
                        configFor: expect.any(Function),
                    },
                ],
            ]);
            expect(check).not.toHaveBeenCalled();
            expect(
                deps.pullRequestService
                    .findOpenPullRequestsWithKodyChangeRequest,
            ).toHaveBeenCalledTimes(1);
            expect(deps.distributedLockService.claim).toHaveBeenCalledTimes(1);
            expect(claim.release).toHaveBeenCalledTimes(1);
        });

        it('checks the PR as usual when there is none to give back', async () => {
            const { service, restore, check } = makeCandidate(false);
            check.mockResolvedValue(true);

            await expect(service.recheck(request())).resolves.toEqual({
                outcome: 'approved',
            });

            expect(restore).toHaveBeenCalledTimes(1);
            expect(check).toHaveBeenCalledTimes(1);
        });

        it('looks for none on a PR Kody never approved', async () => {
            const { service, restore, check } = makeCandidate(true, {
                kodyApproved: false,
            });

            await expect(service.recheck(request())).resolves.toEqual({
                outcome: 'not-approved',
            });

            expect(restore).not.toHaveBeenCalled();
            expect(check).toHaveBeenCalledTimes(1);
        });

        it.each([
            [true, 'approved'],
            [false, 'not-approved'],
        ])(
            'reads a PR approved with no findings for that alone (restored: %s)',
            async (restored, outcome) => {
                const { service, deps, restore, check } =
                    makeCandidate(restored);
                withoutFindings(deps);

                await expect(
                    service.recheck(
                        request({ trigger: { kind: 'labels_changed' } }),
                    ),
                ).resolves.toEqual({ outcome });

                expect(restore).toHaveBeenCalledTimes(1);
                expect(check).not.toHaveBeenCalled();
            },
        );

        it('resolves the settings for the changed files only where a directory has its own', async () => {
            const { service, deps, restore } = makeCandidate(true);
            await service.recheck(request());
            deps.parametersService.findOne.mockResolvedValue({
                team: { uuid: 'team-1' },
                configValue: {
                    repositories: [
                        {
                            id: 'repo-b',
                            name: 'Repo B',
                            directories: [{ path: 'src' }],
                        },
                    ],
                },
            });
            await service.recheck(request());

            for (const [input] of restore.mock.calls as any[]) {
                await input.configFor(['src/a.ts']);
            }

            const repository = { id: 'repo-b', name: 'Repo B' };
            expect(deps.codeBaseConfigService.getConfig.mock.calls).toEqual([
                [workspace, repository, []],
                [workspace, repository, [{ filename: 'src/a.ts' }]],
            ]);
        });
    });

    it('leaves a closed PR alone', async () => {
        const { service, deps } = makeService();
        deps.pullRequestService.findPullRequestsWithDeliveredSuggestions.mockResolvedValue(
            [],
        );

        await expect(service.recheck(request())).resolves.toEqual({
            outcome: 'skipped',
            reason: 'pull-request-not-open',
        });
    });

    // One stored PR per repository id and number in an organization: another
    // host's PR under the same id and number is not this event's PR.
    it("leaves another provider's PR with the same repository id and number alone", async () => {
        const { service, deps } = makeService();
        deps.pullRequestService.findPullRequestsWithDeliveredSuggestions.mockResolvedValue(
            [{ ...deliveredPr(), provider: PlatformType.GITHUB }],
        );
        const check = jest.spyOn(service as any, 'checkPullRequest');

        await expect(service.recheck(request())).resolves.toEqual({
            outcome: 'skipped',
            reason: 'pull-request-not-open',
        });
        expect(check).not.toHaveBeenCalled();
    });

    it("does not withdraw a change request stored for another provider's PR", async () => {
        const { service, deps } = makeService();
        deps.pullRequestService.findOpenPullRequestsWithKodyChangeRequest.mockResolvedValue(
            [
                {
                    number: 77,
                    provider: PlatformType.GITHUB,
                    repository: { id: 'repo-b', name: 'Repo B' },
                    kodyChangeRequest: {
                        requestedAt: '2026-12-01T00:00:00.000Z',
                    },
                },
            ],
        );

        await expect(service.recheck(request())).resolves.toEqual({
            outcome: 'approved',
        });
        expect(deps.ownChangeRequest.withdrawIfResolved).not.toHaveBeenCalled();
    });

    it('finds the team automation when the event did not carry it', async () => {
        const { service, deps } = makeService();

        await service.recheck(request({ teamAutomationId: undefined }));

        expect(deps.teamAutomationService.find).toHaveBeenCalledWith({
            team: { uuid: 'team-1' },
            automation: { uuid: 'automation-1' },
        });
        expect(
            deps.automationExecutionService
                .findEligiblePullRequestRefForApproval,
        ).toHaveBeenCalledWith('team-automation-1', 'repo-b', 77);
    });

    it("withdraws Kody's change request on the PR once its findings are resolved", async () => {
        const { service, deps } = makeService();
        const marked = {
            number: 77,
            provider: PlatformType.GITLAB,
            repository: { id: 'repo-b', name: 'Repo B' },
            kodyChangeRequest: { requestedAt: '2026-12-01T00:00:00.000Z' },
        };
        deps.pullRequestService.findOpenPullRequestsWithKodyChangeRequest.mockResolvedValue(
            [marked],
        );

        await service.recheck(request());

        expect(
            deps.pullRequestService.findOpenPullRequestsWithKodyChangeRequest,
        ).toHaveBeenCalledWith('org-1', { repositoryId: 'repo-b', number: 77 });
        expect(deps.ownChangeRequest.withdrawIfResolved).toHaveBeenCalledWith(
            expect.objectContaining({
                organizationAndTeamData: workspace,
                pullRequest: marked,
            }),
        );
    });

    describe('one check per PR at a time', () => {
        afterEach(() => jest.useRealTimers());

        it('waits for a check already running on the PR, then runs', async () => {
            jest.useFakeTimers();
            const { service, deps, claim } = makeService();
            deps.distributedLockService.claim
                .mockResolvedValueOnce(null)
                .mockResolvedValueOnce(null)
                .mockResolvedValue(claim);
            const check = jest
                .spyOn(service as any, 'checkPullRequest')
                .mockResolvedValue(false);

            const pending = service.recheck(request());
            await jest.advanceTimersByTimeAsync(2_000);

            await expect(pending).resolves.toEqual({
                outcome: 'not-approved',
            });
            expect(deps.distributedLockService.claim).toHaveBeenCalledTimes(3);
            expect(check).toHaveBeenCalledTimes(1);
        });

        // That check may have read the PR before this event: the event is
        // decided after it, however long it takes, not dropped.
        it('waits out a slow check on the PR, then runs', async () => {
            jest.useFakeTimers();
            const { service, deps, claim } = makeService();
            let taken = true;
            deps.distributedLockService.claim.mockImplementation(async () =>
                taken ? null : claim,
            );
            const check = jest
                .spyOn(service as any, 'checkPullRequest')
                .mockResolvedValue(true);

            const pending = service.recheck(request());
            await jest.advanceTimersByTimeAsync(150_000);
            expect(check).not.toHaveBeenCalled();
            taken = false;
            await jest.advanceTimersByTimeAsync(1_000);

            await expect(pending).resolves.toEqual({ outcome: 'approved' });
            expect(check).toHaveBeenCalledTimes(1);
        });

        // The wait is not the check's own time: its deadline for hold
        // reasons and reassessments counts from when it holds the PR.
        it('counts its deadline from when it holds the PR, not from the event', async () => {
            jest.useFakeTimers();
            const { service, deps, claim } = makeService();
            let taken = true;
            deps.distributedLockService.claim.mockImplementation(async () =>
                taken ? null : claim,
            );
            let msLeft: number | undefined;
            jest.spyOn(service as any, 'checkPullRequest').mockImplementation(
                async () => {
                    msLeft =
                        (service as any).pass.reasonWriteDeadline - Date.now();
                    return false;
                },
            );

            const pending = service.recheck(request());
            await jest.advanceTimersByTimeAsync(182_000);
            taken = false;
            await jest.advanceTimersByTimeAsync(1_000);

            await expect(pending).resolves.toEqual({ outcome: 'not-approved' });
            expect(msLeft).toBe(3 * 60 * 1000);
        });

        // The claim lapses by itself after three minutes; past that, still
        // taken means a re-check that started after this event holds it.
        it('leaves the PR to the check that took it after this event', async () => {
            jest.useFakeTimers();
            const { service, deps } = makeService();
            deps.distributedLockService.claim.mockResolvedValue(null);
            const check = jest.spyOn(service as any, 'checkPullRequest');

            const pending = service.recheck(request());
            await jest.advanceTimersByTimeAsync(3 * 60 * 1000 + 10_000);

            await expect(pending).resolves.toEqual({
                outcome: 'skipped',
                reason: 'busy',
            });
            expect(check).not.toHaveBeenCalled();
        });

        it('makes the cron skip a PR a re-check is on', async () => {
            const { service, deps } = makeService();
            deps.distributedLockService.claim.mockResolvedValue(null);
            const check = jest.spyOn(service as any, 'checkPullRequest');

            await service.runAll();

            expect(deps.distributedLockService.claim).toHaveBeenCalledWith(
                'APPROVAL_CHECK:org-1:repo-b:77',
                expect.any(Number),
            );
            expect(check).not.toHaveBeenCalled();
        });

        it('lets the cron check a PR when the lock table cannot be read, as before', async () => {
            const { service, deps } = makeService();
            deps.distributedLockService.claim.mockRejectedValue(
                new Error('connection refused'),
            );
            const check = jest
                .spyOn(service as any, 'checkPullRequest')
                .mockResolvedValue(false);

            await service.runAll();

            expect(check).toHaveBeenCalledTimes(1);
        });
    });

    it('gives each re-check its own pass, apart from the cron run', async () => {
        const { service } = makeService();
        const seen: number[] = [];
        jest.spyOn(service as any, 'checkPullRequest').mockImplementation(
            async () => {
                const pass = (service as any).pass;
                seen.push(pass.riskReassessments.total);
                // A pass that spent its reassessment budget.
                pass.riskReassessments.total = 30;
                return false;
            },
        );

        await service.runAll();
        await Promise.all([
            service.recheck(request()),
            service.recheck(request()),
        ]);

        expect(seen).toEqual([0, 0, 0]);
    });

    it('reports a failed re-check without throwing, for the cron to retry', async () => {
        const { service, deps, claim } = makeService();
        deps.automationExecutionService.findEligiblePullRequestRefForApproval.mockRejectedValue(
            new Error('db down'),
        );

        await expect(service.recheck(request())).resolves.toEqual({
            outcome: 'skipped',
            reason: 'failed',
        });
        expect(claim.release).toHaveBeenCalledTimes(1);
        expect(logger.error).toHaveBeenCalledWith(
            expect.objectContaining({
                message: 'Approval re-check on PR#77 failed',
            }),
        );
    });
});
