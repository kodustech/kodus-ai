import CodeBaseConfigService from '@libs/ee/codeBase/codeBaseConfig.service';
import { ApprovalPoliciesService } from '@libs/code-review/pipeline/services/approval-policies.service';
import { OwnChangeRequestService } from '@libs/code-review/pipeline/services/own-change-request.service';
import { frozenContext } from '../../../../../test/fixtures/frozen-pipeline-context';
import { RequestChangesOrApproveStage } from '@libs/code-review/pipeline/stages/finish-process-review.stage';
import { CommentManagerService } from '@libs/code-review/infrastructure/adapters/services/commentManager.service';
import { AutomationStatus } from '@libs/automation/domain/automation/enum/automation-status';
import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';
import { PullRequestState } from '@libs/core/domain/enums/pullRequestState.enum';
import { ReviewCadenceType } from '@libs/core/infrastructure/config/types/general/codeReview.type';
import { PullRequestReviewState } from '@libs/platform/domain/platformIntegrations/types/codeManagement/pullRequests.type';
import { formatApprovalReasonComment } from '@libs/code-review/infrastructure/approval/approval-reason-comment';
import { PullRequestApprovalCheckService } from '../pull-request-approval-check.service';
import {
    prRiskConfigurationKey,
    prRiskDescriptionKey,
} from '@libs/code-review/domain/risk/risk-configuration';
import { approvalPrMetadataKey } from '@libs/code-review/domain/approval/approval-pr-metadata';

// The wait for a reassessment slot follows Jest's clock, like `Date.now`.
jest.mock('node:timers/promises', () => ({
    setTimeout: (ms: number) =>
        new Promise((resolve) => globalThis.setTimeout(resolve, ms)),
}));

jest.mock('@libs/core/log/logger', () => ({
    createLogger: () => ({
        log: jest.fn(),
        error: jest.fn(),
        warn: jest.fn(),
    }),
}));

describe('PullRequestApprovalCheckService', () => {
    const makeTeam = () => ({
        uuid: 'team-1',
        organization: { uuid: 'org-1' },
    });

    const makeParameter = () => ({
        team: { uuid: 'team-1' },
        configValue: {
            repositories: [
                { id: 'repo-a', name: 'Repo A' },
                { id: 'repo-b', name: 'Repo B' },
            ],
        },
    });

    const makeOpenPr = (prNumber: number, repositoryId: string) => ({
        number: prNumber,
        provider: PlatformType.GITLAB,
        repository: {
            id: repositoryId,
            name: repositoryId === 'repo-a' ? 'Repo A' : 'Repo B',
        },
        suggestions: [],
    });

    const makeCron = () => {
        const teamService = {
            findTeamsWithIntegrations: jest
                .fn()
                .mockResolvedValue([makeTeam()]),
        } as any;

        const parametersService = {
            findOne: jest.fn().mockResolvedValue(makeParameter()),
        } as any;

        const pullRequestService = {
            setApprovalReasonDeliveryFailure: jest.fn().mockResolvedValue(true),
            findPullRequestsWithDeliveredSuggestions: jest
                .fn()
                .mockResolvedValue([]),
            findPullRequestsWithoutDeliveredSuggestionsForApproval: jest
                .fn()
                .mockResolvedValue([]),
            findOpenPullRequestsWithKodyChangeRequest: jest
                .fn()
                .mockResolvedValue([]),
            hasOpenKodyChangeRequest: jest.fn().mockResolvedValue(true),
            clearKodyChangeRequest: jest.fn().mockResolvedValue(true),
        } as any;

        const codeBaseConfigService = {
            getConfig: jest.fn().mockResolvedValue({
                pullRequestApprovalActive: true,
            }),
        } as any;

        const codeManagementService = {
            connectionIdFor: jest.fn().mockResolvedValue(undefined),
            approvePullRequest: jest.fn().mockResolvedValue(undefined),
            getPullRequest: jest.fn(),
            getPullRequestReviewThreads: jest.fn(),
            getPullRequestReviewComments: jest.fn().mockResolvedValue([]),
            getFilesByPullRequestId: jest.fn(),
            checkIfPullRequestShouldBeApproved: jest
                .fn()
                .mockResolvedValue(undefined),
            getReviewStatusByPullRequest: jest.fn(),
            getAllCommentsInPullRequest: jest.fn().mockResolvedValue([]),
            dismissOwnPullRequestChangeRequests: jest.fn().mockResolvedValue(1),
            createIssueComment: jest.fn().mockResolvedValue(undefined),
            updateIssueComment: jest.fn().mockResolvedValue(undefined),
        } as any;

        const automationExecutionService = {
            update: jest.fn().mockResolvedValue(undefined),
            findEligiblePullRequestRefsForApprovalByPeriodAndTeamAutomationId:
                jest.fn().mockResolvedValue([]),
            find: jest.fn().mockResolvedValue([]),
            findLatestExecutionByFilters: jest.fn().mockResolvedValue(null),
        } as any;

        const automationService = {
            find: jest.fn().mockResolvedValue([{ uuid: 'automation-1' }]),
        } as any;

        const teamAutomationService = {
            find: jest
                .fn()
                .mockResolvedValue([
                    { uuid: 'team-automation-1', team: { uuid: 'team-1' } },
                ]),
        } as any;

        const pullRequestMessagesService = {
            findOne: jest.fn().mockResolvedValue(null),
        } as any;

        const lock = {
            release: jest.fn().mockResolvedValue(undefined),
        };

        const distributedLockService = {
            acquire: jest.fn().mockResolvedValue(lock),
            claim: jest.fn().mockResolvedValue({
                release: jest.fn().mockResolvedValue(true),
            }),
        } as any;
        const conditionalApprovalAccess = {
            isEnabled: jest.fn().mockResolvedValue(true),
        };
        const organizationParameters = {
            findByKey: jest.fn().mockResolvedValue(undefined),
        };
        const approvalPolicies = { evaluate: jest.fn() };
        const prRiskAssessment = { assess: jest.fn() };

        const cron = new PullRequestApprovalCheckService(
            teamService,
            parametersService,
            pullRequestService,
            codeBaseConfigService,
            codeManagementService,
            automationExecutionService,
            automationService,
            teamAutomationService,
            pullRequestMessagesService,
            distributedLockService,
            conditionalApprovalAccess as any,
            organizationParameters as any,
            approvalPolicies as any,
            // The real service: what the cron withdraws is decided there.
            new OwnChangeRequestService(
                codeManagementService,
                pullRequestService,
            ),
            prRiskAssessment as any,
        );

        return {
            cron,
            deps: {
                approvalPolicies,
                prRiskAssessment,
                teamService,
                parametersService,
                pullRequestService,
                codeBaseConfigService,
                codeManagementService,
                automationExecutionService,
                automationService,
                teamAutomationService,
                pullRequestMessagesService,
                distributedLockService,
                conditionalApprovalAccess,
                organizationParameters,
                lock,
            },
        };
    };

    const namedPolicyCase = () => {
        const { cron, deps } = makeCron();
        const live = {
            head: { sha: 'head' },
            base: { sha: 'base' },
            title: 'Docs',
            body: '',
            user: { login: 'alice' },
            labels: ['ready'],
        };
        const reviewed = {
            kind: 'approve',
            reason: 'Approved by policy “Docs”.',
            matchedPolicy: { id: 'docs', name: 'Docs' },
            reviewedHeadSha: 'head',
            reviewedBaseSha: 'base',
            reviewedMetadataKey: approvalPrMetadataKey(live),
        };
        const execution = {
            uuid: 'execution-1',
            status: AutomationStatus.SUCCESS,
            dataExecution: {
                approvalDecision: reviewed,
                lastAnalyzedCommit: { sha: 'head' },
                approvalReviewSummary: {
                    complete: true,
                    lineFindings: 0,
                    prFindings: 0,
                },
            },
        };
        const input = {
            organizationAndTeamData: {
                organizationId: 'org-1',
                teamId: 'team-1',
            },
            pr: makeOpenPr(1, 'repo-a'),
            teamAutomationId: 'team-automation-1',
            codeReviewConfig: {
                pullRequestApprovalActive: true,
                riskAssessmentActive: false,
                approvalPolicies: [{ id: 'docs', name: 'Docs', enabled: true }],
            },
        };
        deps.automationExecutionService.findLatestExecutionByFilters.mockResolvedValue(
            execution,
        );
        deps.automationExecutionService.find.mockResolvedValue([]);
        deps.codeManagementService.getPullRequest.mockResolvedValue(live);
        deps.codeManagementService.getReviewStatusByPullRequest
            .mockResolvedValueOnce(PullRequestReviewState.PENDING)
            .mockResolvedValue(PullRequestReviewState.APPROVED);
        deps.approvalPolicies.evaluate.mockResolvedValue({
            decision: reviewed,
            eligibility: {},
        });
        return {
            cron,
            deps,
            input,
            live,
            reviewed,
            execution,
            run: () => (cron as any).shouldApprovePR(input),
        };
    };

    it('timestamps a cron approval before provider I/O so a delayed failure stays older', async () => {
        const startedAt = '2026-11-10T10:00:00.000Z';
        jest.useFakeTimers({ now: new Date(startedAt) });
        try {
            const { deps, run } = namedPolicyCase();
            deps.codeManagementService.approvePullRequest.mockImplementation(
                async () => {
                    jest.setSystemTime(new Date('2026-11-10T10:00:02.000Z'));
                },
            );
            deps.codeManagementService.createIssueComment.mockRejectedValue(
                new Error('Provider failed'),
            );
            expect(await run()).toBe(true);
            expect(
                deps.pullRequestService.setApprovalReasonDeliveryFailure.mock
                    .calls[0][3].occurredAt,
            ).toBe(startedAt);
        } finally {
            jest.useRealTimers();
        }
    });

    describe('approval reason writes', () => {
        const request = {
            organizationAndTeamData: {
                organizationId: 'org-1',
                teamId: 'team-1',
            },
            repository: { id: 'repo-a', name: 'repo-a' },
            prNumber: 1,
        };
        const hold = { kind: 'hold', reason: 'The review is not clean.' };

        // A comment queued behind GitHub's write throttle still posts after a
        // raced timeout; recording it as failed let the next run post a
        // second one.
        it('waits for a slow write instead of recording it as failed', async () => {
            jest.useFakeTimers();
            try {
                const { cron, deps } = makeCron();
                deps.codeManagementService.createIssueComment.mockImplementation(
                    () =>
                        new Promise((resolve) =>
                            setTimeout(() => resolve({ id: 7 }), 60_000),
                        ),
                );
                const post = (cron as any).postConditionalApprovalReason(
                    request,
                    PlatformType.GITHUB,
                    hold,
                );
                await jest.advanceTimersByTimeAsync(60_000);
                await post;

                expect(
                    deps.codeManagementService.createIssueComment,
                ).toHaveBeenCalledTimes(1);
                expect(
                    deps.pullRequestService.setApprovalReasonDeliveryFailure.mock.calls.every(
                        (call) => call[3] === null,
                    ),
                ).toBe(true);
            } finally {
                jest.useRealTimers();
            }
        });

        it('leaves a hold for the next run after the write deadline but still posts an approval', async () => {
            const { cron, deps } = makeCron();
            (cron as any).idlePass.reasonWriteDeadline = Date.now() - 1;

            await (cron as any).postConditionalApprovalReason(
                request,
                PlatformType.GITHUB,
                hold,
            );
            expect(
                deps.codeManagementService.getAllCommentsInPullRequest,
            ).not.toHaveBeenCalled();
            expect(
                deps.pullRequestService.setApprovalReasonDeliveryFailure,
            ).not.toHaveBeenCalled();

            deps.codeManagementService.createIssueComment.mockResolvedValue({
                id: 8,
            });
            await (cron as any).postConditionalApprovalReason(
                request,
                PlatformType.GITHUB,
                { kind: 'approve', reason: 'Approved by policy “Docs”.' },
            );
            expect(
                deps.codeManagementService.createIssueComment,
            ).toHaveBeenCalledTimes(1);
        });
    });

    it('approves a new named policy on its exact reviewed head and publishes the policy name', async () => {
        const { deps, run } = namedPolicyCase();
        expect(await run()).toBe(true);
        expect(deps.approvalPolicies.evaluate).toHaveBeenCalledWith(
            expect.objectContaining({ reviewClean: true, risk: undefined }),
        );
        expect(
            deps.codeManagementService.approvePullRequest,
        ).toHaveBeenCalledWith(
            expect.objectContaining({ headSha: 'head' }),
            PlatformType.GITLAB,
        );
        expect(
            deps.codeManagementService.createIssueComment,
        ).toHaveBeenCalledWith(
            expect.objectContaining({ body: expect.stringContaining('Docs') }),
            PlatformType.GITLAB,
        );
        expect(
            deps.codeManagementService.checkIfPullRequestShouldBeApproved,
        ).not.toHaveBeenCalled();
    });

    it.each([undefined, -1, 1])(
        'holds a named approval with %s recorded line findings and no delivered comments',
        async (lineFindings) => {
            const { deps, execution, run } = namedPolicyCase();
            Object.assign(execution.dataExecution.approvalReviewSummary, {
                lineFindings,
            });

            expect(await run()).toBe(false);
            expect(deps.approvalPolicies.evaluate).not.toHaveBeenCalled();
            expect(
                deps.codeManagementService.approvePullRequest,
            ).not.toHaveBeenCalled();
            expect(
                deps.codeManagementService.createIssueComment,
            ).toHaveBeenCalledWith(
                expect.objectContaining({
                    body: expect.stringContaining(
                        'Review findings could not be verified.',
                    ),
                }),
                PlatformType.GITLAB,
            );
        },
    );

    it.each([
        { name: 'one ID', commentIds: ['finding-1'] },
        { name: 'duplicate IDs', commentIds: ['finding-1', 'finding-1'] },
        {
            name: 'whitespace-padded duplicates',
            commentIds: ['finding-1', ' finding-1 '],
        },
    ])(
        'holds a named approval when $name cannot cover two findings',
        async ({ commentIds }) => {
            const { input, deps, execution, run } = namedPolicyCase();
            execution.dataExecution.approvalReviewSummary.lineFindings = 2;
            Object.assign(input.pr, {
                suggestions: commentIds.map((id) => ({ comment: { id } })),
            });
            deps.codeManagementService.getPullRequestReviewComments.mockResolvedValue(
                [{ id: 'finding-1', isResolved: true }],
            );

            expect(await run()).toBe(false);
            expect(deps.approvalPolicies.evaluate).not.toHaveBeenCalled();
            expect(
                deps.codeManagementService.approvePullRequest,
            ).not.toHaveBeenCalled();
            expect(
                deps.codeManagementService.createIssueComment,
            ).toHaveBeenCalledWith(
                expect.objectContaining({
                    body: expect.stringContaining(
                        'Review findings could not be verified.',
                    ),
                }),
                PlatformType.GITLAB,
            );
        },
    );

    it('holds when an older comment cannot cover a current finding', async () => {
        const { input, deps, execution, run } = namedPolicyCase();
        Object.assign(execution.dataExecution.approvalReviewSummary, {
            lineFindings: 2,
            lineCommentIds: ['finding-1', 'finding-2'],
        });
        const storedCommentIds = ['finding-1', 'old'];
        Object.assign(input.pr, {
            suggestions: storedCommentIds.map((id) => ({ comment: { id } })),
        });
        deps.codeManagementService.getPullRequestReviewComments.mockResolvedValue(
            storedCommentIds.map((id) => ({ id, isResolved: true })),
        );

        expect(await run()).toBe(false);
        expect(
            deps.codeManagementService.approvePullRequest,
        ).not.toHaveBeenCalled();
        expect(
            deps.codeManagementService.createIssueComment,
        ).toHaveBeenCalledWith(
            expect.objectContaining({
                body: expect.stringContaining(
                    'Review findings could not be verified.',
                ),
            }),
            PlatformType.GITLAB,
        );
    });

    it('approves matching comment IDs and holds when the recorded IDs are duplicates', async () => {
        const { input, deps, execution, run } = namedPolicyCase();
        const summary = execution.dataExecution.approvalReviewSummary;
        Object.assign(summary, {
            lineFindings: 2,
            lineCommentIds: ['finding-1', 'finding-2'],
        });
        Object.assign(input.pr, {
            suggestions: [' finding-1 ', 'finding-2'].map((id) => ({
                comment: { id },
            })),
        });
        deps.codeManagementService.getPullRequestReviewComments.mockResolvedValue(
            [
                { id: 'finding-1', isResolved: true },
                { id: 'finding-2', isResolved: true },
            ],
        );

        expect(await run()).toBe(true);
        expect(
            deps.codeManagementService.approvePullRequest,
        ).toHaveBeenCalledTimes(1);

        // Start a fresh cron attempt with the same stored suggestions.
        deps.codeManagementService.getReviewStatusByPullRequest.mockResolvedValueOnce(
            PullRequestReviewState.PENDING,
        );
        Object.assign(summary, {
            lineCommentIds: ['finding-1', ' finding-1 '],
        });
        expect(await run()).toBe(false);
        expect(
            deps.codeManagementService.approvePullRequest,
        ).toHaveBeenCalledTimes(1);
        expect(
            deps.codeManagementService.createIssueComment,
        ).toHaveBeenLastCalledWith(
            expect.objectContaining({
                body: expect.stringContaining(
                    'Review findings could not be verified.',
                ),
            }),
            PlatformType.GITLAB,
        );
    });

    it('holds a named approval when a recorded finding was not published', async () => {
        const { input, deps, execution, run } = namedPolicyCase();
        Object.assign(execution.dataExecution.approvalReviewSummary, {
            lineFindings: 2,
            lineCommentIds: ['finding-1', null],
        });
        Object.assign(input.pr, {
            suggestions: [
                { comment: { id: 'finding-1' } },
                { comment: { id: 'old' } },
            ],
        });
        deps.codeManagementService.getPullRequestReviewComments.mockResolvedValue(
            [
                { id: 'finding-1', isResolved: true },
                { id: 'old', isResolved: true },
            ],
        );

        expect(await run()).toBe(false);
        expect(
            deps.codeManagementService.approvePullRequest,
        ).not.toHaveBeenCalled();
        expect(
            deps.codeManagementService.createIssueComment,
        ).toHaveBeenCalledWith(
            expect.objectContaining({
                body: expect.stringContaining(
                    'Some review findings have no verifiable publication.',
                ),
            }),
            PlatformType.GITLAB,
        );
    });

    it.each([
        { name: 'absent delivered records', suggestions: undefined },
        {
            name: 'a delivered record with a missing comment ID',
            suggestions: [{ comment: {} }],
        },
    ])(
        'holds a named approval with $name even after a clean review',
        async ({ suggestions }) => {
            const { input, deps, run } = namedPolicyCase();
            Object.assign(input.pr, { suggestions });

            expect(await run()).toBe(false);
            expect(
                deps.codeManagementService.getPullRequestReviewComments,
            ).not.toHaveBeenCalled();
            expect(
                deps.codeManagementService.approvePullRequest,
            ).not.toHaveBeenCalled();
            expect(
                deps.codeManagementService.createIssueComment,
            ).toHaveBeenCalledWith(
                expect.objectContaining({
                    body: expect.stringContaining(
                        'Review findings could not be verified.',
                    ),
                }),
                PlatformType.GITLAB,
            );
        },
    );

    it('approves a named policy whose open thread is a finding the implementation check marked implemented', async () => {
        const { input, deps, run } = namedPolicyCase();
        Object.assign(input.pr, {
            suggestions: [
                {
                    comment: { id: 'finding-1' },
                    implementationStatus: 'implemented',
                },
                { comment: { id: 'finding-2' } },
            ],
        });
        deps.codeManagementService.getPullRequestReviewComments.mockResolvedValue(
            [
                { id: 'finding-1', isResolved: false },
                { id: 'finding-2', isResolved: true },
            ],
        );

        expect(await run()).toBe(true);
        expect(
            deps.codeManagementService.approvePullRequest,
        ).toHaveBeenCalledTimes(1);
    });

    it('holds a named approval while a partially implemented finding is open', async () => {
        const { input, deps, run } = namedPolicyCase();
        Object.assign(input.pr, {
            suggestions: [
                {
                    comment: { id: 'finding-1' },
                    implementationStatus: 'partially_implemented',
                },
            ],
        });
        deps.codeManagementService.getPullRequestReviewComments.mockResolvedValue(
            [{ id: 'finding-1', isResolved: false }],
        );

        expect(await run()).toBe(false);
        expect(
            deps.codeManagementService.approvePullRequest,
        ).not.toHaveBeenCalled();
        expect(
            deps.codeManagementService.createIssueComment,
        ).toHaveBeenCalledWith(
            expect.objectContaining({
                body: formatApprovalReasonComment(
                    'hold',
                    'Review findings remain unresolved.',
                ),
            }),
            PlatformType.GITLAB,
        );
    });

    it('holds a named approval when a delivered finding cannot be verified', async () => {
        const { input, deps, run } = namedPolicyCase();
        Object.assign(input.pr, {
            suggestions: [{ comment: { id: 'finding-1' } }],
        });
        deps.codeManagementService.getPullRequestReviewComments.mockResolvedValue(
            null,
        );

        expect(await run()).toBe(false);
        expect(deps.approvalPolicies.evaluate).not.toHaveBeenCalled();
        expect(
            deps.codeManagementService.approvePullRequest,
        ).not.toHaveBeenCalled();
        expect(
            deps.codeManagementService.createIssueComment,
        ).toHaveBeenCalledWith(
            expect.objectContaining({
                body: expect.stringContaining(
                    'Review findings could not be verified.',
                ),
            }),
            PlatformType.GITLAB,
        );
    });

    it.each([
        AutomationStatus.PARTIAL_ERROR,
        AutomationStatus.ERROR,
        AutomationStatus.IN_PROGRESS,
    ])(
        'never exposes an older clean approval behind the latest %s execution',
        async (status) => {
            const { deps, execution, run } = namedPolicyCase();
            deps.automationExecutionService.findLatestExecutionByFilters.mockResolvedValue(
                { ...execution, status },
            );
            expect(await run()).toBe(false);
            expect(deps.approvalPolicies.evaluate).not.toHaveBeenCalled();
            expect(
                deps.codeManagementService.approvePullRequest,
            ).not.toHaveBeenCalled();
        },
    );

    it('preserves an approval already on the host when policies change', async () => {
        const { deps, run } = namedPolicyCase();
        deps.codeManagementService.getReviewStatusByPullRequest
            .mockReset()
            .mockResolvedValue(PullRequestReviewState.APPROVED);
        expect(await run()).toBe(false);
        expect(
            deps.codeManagementService.getReviewStatusByPullRequest,
        ).toHaveBeenCalled();
        expect(deps.approvalPolicies.evaluate).not.toHaveBeenCalled();
        expect(
            deps.codeManagementService.createIssueComment,
        ).not.toHaveBeenCalled();
    });

    it.each(['same', 'head', 'base'])(
        'recovers pipeline-origin reason delivery only on the confirmed snapshot: %s',
        async (snapshot) => {
            const { deps, input, reviewed, live, execution, run } =
                namedPolicyCase();
            deps.pullRequestService.setApprovalReasonDeliveryFailure.mockImplementation(
                async (_org, _repo, _number, failure) => {
                    (input.pr as any).approvalReasonDeliveryFailure = failure;
                    return true;
                },
            );
            deps.codeManagementService.createIssueComment
                .mockRejectedValueOnce(
                    new Error('Transient publication failure'),
                )
                .mockResolvedValue({ id: 42 });
            const manager = new CommentManagerService(
                {} as any,
                {} as any,
                {} as any,
                {} as any,
                deps.codeManagementService,
                deps.pullRequestService,
            );
            const stage = new RequestChangesOrApproveStage(
                deps.codeManagementService,
                { emit: jest.fn() } as any,
                { resolve: async () => null } as any,
                manager,
                new OwnChangeRequestService(
                    deps.codeManagementService,
                    deps.pullRequestService,
                ),
                deps.pullRequestService,
            );
            const result = await stage.execute(
                frozenContext({
                    organizationAndTeamData: input.organizationAndTeamData,
                    repository: input.pr.repository,
                    pullRequest: structuredClone({
                        number: input.pr.number,
                        ...live,
                    }),
                    lineComments: [],
                    codeReviewConfig: input.codeReviewConfig,
                    approvalDecision: reviewed,
                    platformType: PlatformType.GITLAB,
                }) as any,
            );
            expect(result.errors).toEqual(
                expect.arrayContaining([
                    expect.objectContaining({
                        substage: 'approval-reason-publication',
                    }),
                ]),
            );
            expect(
                deps.codeManagementService.approvePullRequest,
            ).toHaveBeenCalledTimes(1);
            // The cron must repair delivery even though the review ended partial.
            execution.status = AutomationStatus.PARTIAL_ERROR;
            if (snapshot !== 'same') live[snapshot].sha = 'new-sha';
            expect(await run()).toBe(false);
            expect(
                deps.codeManagementService.createIssueComment,
            ).toHaveBeenCalledTimes(snapshot === 'same' ? 2 : 1);
            expect(
                deps.codeManagementService.approvePullRequest,
            ).toHaveBeenCalledTimes(1);
            expect(deps.approvalPolicies.evaluate).not.toHaveBeenCalled();
            if (snapshot === 'same') {
                expect(
                    (input.pr as any).approvalReasonDeliveryFailure,
                ).toBeNull();
                expect(
                    deps.codeManagementService.createIssueComment.mock
                        .calls[1][0].body,
                ).toContain(reviewed.reason);
                await run();
                expect(
                    deps.codeManagementService.createIssueComment,
                ).toHaveBeenCalledTimes(2);
            } else {
                expect(
                    (input.pr as any).approvalReasonDeliveryFailure,
                ).toMatchObject({
                    decision: 'approve',
                    reviewedHeadSha: 'head',
                    reviewedBaseSha: 'base',
                });
            }
        },
    );

    it('retries a failed named-policy reason on the next cron pass without approving twice', async () => {
        const { deps, input, execution, run } = namedPolicyCase();
        deps.pullRequestService.setApprovalReasonDeliveryFailure.mockImplementation(
            async (_org, _repo, _number, failure) => {
                (input.pr as any).approvalReasonDeliveryFailure = failure;
                return true;
            },
        );
        deps.codeManagementService.createIssueComment
            .mockRejectedValueOnce(
                new Error('Provider temporarily unavailable'),
            )
            .mockResolvedValue({ id: 42 });
        expect(await run()).toBe(true);
        expect((input.pr as any).approvalReasonDeliveryFailure).toMatchObject({
            decision: 'approve',
            reviewedHeadSha: 'head',
            reviewedBaseSha: 'base',
        });
        // A cron approval may use a policy edited after the saved review.
        // Retry its original reason, rather than attributing another policy.
        execution.dataExecution.approvalDecision.reason =
            'A different saved review decision.';
        expect(await run()).toBe(false);
        expect(
            deps.codeManagementService.approvePullRequest,
        ).toHaveBeenCalledTimes(1);
        expect(deps.approvalPolicies.evaluate).toHaveBeenCalledTimes(1);
        expect(
            deps.codeManagementService.createIssueComment,
        ).toHaveBeenCalledTimes(2);
        expect((input.pr as any).approvalReasonDeliveryFailure).toBeNull();
        expect(
            deps.codeManagementService.createIssueComment.mock.calls[1][0].body,
        ).toContain('Approved by policy “Docs”.');
        await run();
        expect(
            deps.codeManagementService.createIssueComment,
        ).toHaveBeenCalledTimes(2);
    });

    it.each(['head', 'base', 'unbound', 'hold'])(
        'does not attribute an existing approval to a stale or unrelated failed reason (%s)',
        async (mismatch) => {
            const { deps, input, run } = namedPolicyCase();
            const failure = {
                decision: mismatch === 'hold' ? 'hold' : 'approve',
                reason: 'Approved by policy “Docs”.',
                occurredAt: new Date().toISOString(),
                reviewedHeadSha:
                    mismatch === 'head'
                        ? 'old'
                        : mismatch === 'unbound'
                          ? undefined
                          : 'head',
                reviewedBaseSha: mismatch === 'base' ? 'old' : 'base',
            };
            (input.pr as any).approvalReasonDeliveryFailure = failure;
            deps.codeManagementService.getReviewStatusByPullRequest
                .mockReset()
                .mockResolvedValue(PullRequestReviewState.APPROVED);
            expect(await run()).toBe(false);
            if (mismatch === 'head' || mismatch === 'base')
                expect(
                    deps.codeManagementService.getPullRequest,
                ).toHaveBeenCalled();
            else
                expect(
                    deps.codeManagementService.getPullRequest,
                ).not.toHaveBeenCalled();
            expect((input.pr as any).approvalReasonDeliveryFailure).toBe(
                failure,
            );
            expect(
                deps.pullRequestService.setApprovalReasonDeliveryFailure,
            ).not.toHaveBeenCalled();
            expect(
                deps.codeManagementService.approvePullRequest,
            ).not.toHaveBeenCalled();
            expect(
                deps.codeManagementService.createIssueComment,
            ).not.toHaveBeenCalled();
        },
    );

    it('keeps a failed approval reason pending when its retry snapshot cannot be read', async () => {
        const { deps, input, reviewed, run } = namedPolicyCase();
        const failure = {
            decision: 'approve',
            reason: reviewed.reason,
            occurredAt: new Date().toISOString(),
            reviewedHeadSha: 'head',
            reviewedBaseSha: 'base',
        };
        (input.pr as any).approvalReasonDeliveryFailure = failure;
        deps.codeManagementService.getReviewStatusByPullRequest
            .mockReset()
            .mockResolvedValue(PullRequestReviewState.APPROVED);
        deps.codeManagementService.getPullRequest.mockRejectedValue(
            new Error('Provider unavailable'),
        );
        expect(await run()).toBe(false);
        expect(deps.codeManagementService.getPullRequest).toHaveBeenCalled();
        expect(
            deps.codeManagementService.createIssueComment,
        ).not.toHaveBeenCalled();
        expect(
            deps.pullRequestService.setApprovalReasonDeliveryFailure,
        ).not.toHaveBeenCalled();
        expect((input.pr as any).approvalReasonDeliveryFailure).toBe(failure);
    });

    it('publishes no-match outcomes and never falls back to the old generic approval path', async () => {
        const { deps, input, run } = namedPolicyCase();
        input.codeReviewConfig.approvalPolicies = [];
        deps.approvalPolicies.evaluate.mockResolvedValue({
            decision: {
                kind: 'out-of-scope',
                reason: 'No approval policy matched. Docs: Required labels did not match.',
            },
            eligibility: {},
        });
        expect(await run()).toBe(false);
        expect(
            deps.codeManagementService.createIssueComment,
        ).toHaveBeenCalledWith(
            expect.objectContaining({
                body: expect.stringContaining('No approval policy matched'),
            }),
            PlatformType.GITLAB,
        );
        expect(
            deps.codeManagementService.approvePullRequest,
        ).not.toHaveBeenCalled();
        expect(
            deps.codeManagementService.checkIfPullRequestShouldBeApproved,
        ).not.toHaveBeenCalled();
    });

    it('holds PR-level findings that have no verified resolution', async () => {
        const { deps, execution, run } = namedPolicyCase();
        execution.dataExecution.approvalReviewSummary.prFindings = 1;
        expect(await run()).toBe(false);
        expect(deps.approvalPolicies.evaluate).not.toHaveBeenCalled();
    });

    it.each([false, undefined])(
        'does not approve an unresolved or missing delivered finding: %p',
        async (isResolved) => {
            const { deps, execution, input, run } = namedPolicyCase();
            execution.dataExecution.approvalReviewSummary.lineFindings = 1;
            input.pr.suggestions = [{ comment: { id: 'c-1' } }] as any;
            deps.codeManagementService.getPullRequestReviewComments.mockResolvedValue(
                isResolved === undefined ? [] : [{ id: 'c-1', isResolved }],
            );
            expect(await run()).toBe(false);
            expect(deps.approvalPolicies.evaluate).not.toHaveBeenCalled();
        },
    );

    it('rechecks old delivered findings even when an incremental review adds none', async () => {
        const { deps, input, run } = namedPolicyCase();
        input.pr.suggestions = [{ comment: { id: 'c-1' } }] as any;
        deps.codeManagementService.getPullRequestReviewComments.mockResolvedValue(
            [{ id: 'c-1', isResolved: false }],
        );
        expect(await run()).toBe(false);
        expect(deps.approvalPolicies.evaluate).not.toHaveBeenCalled();
    });

    it('allows resolved delivered findings through the policy check', async () => {
        const { deps, input, execution, run } = namedPolicyCase();
        execution.dataExecution.approvalReviewSummary.lineFindings = 1;
        input.pr.suggestions = [{ comment: { id: 'c-1' } }] as any;
        deps.codeManagementService.getPullRequestReviewComments.mockResolvedValue(
            [{ id: 'c-1', isResolved: true }],
        );
        expect(await run()).toBe(true);
    });

    it('holds if an evaluation sees a fresh failed rerun before approving', async () => {
        const { deps, execution, run } = namedPolicyCase();
        deps.automationExecutionService.findLatestExecutionByFilters
            .mockResolvedValueOnce(execution)
            .mockResolvedValue({
                ...execution,
                uuid: 'execution-2',
                status: AutomationStatus.ERROR,
            });
        expect(await run()).toBe(false);
        expect(
            deps.codeManagementService.approvePullRequest,
        ).not.toHaveBeenCalled();
    });

    it.each(['head', 'base', 'labels', 'body'])(
        'holds when %s changes after the policy decision',
        async (field) => {
            const { deps, live, run } = namedPolicyCase();
            const changed = {
                ...live,
                [field]:
                    field === 'head' || field === 'base'
                        ? { sha: 'new' }
                        : field === 'labels'
                          ? []
                          : 'New description',
            };
            deps.codeManagementService.getPullRequest
                .mockResolvedValueOnce(live)
                .mockResolvedValue(changed);
            expect(await run()).toBe(false);
            expect(
                deps.codeManagementService.approvePullRequest,
            ).not.toHaveBeenCalled();
        },
    );

    // Only the fixed-condition pass runs before a usable assessment exists.
    const onlyFixedConditionPasses = (evaluate: jest.Mock) =>
        evaluate.mock.calls.every(([call]) => call.fixedConditionsOnly);

    it('does not approve with risk enabled and no current shared assessment', async () => {
        const { deps, input, run } = namedPolicyCase();
        input.codeReviewConfig.riskAssessmentActive = true;
        expect(await run()).toBe(false);
        expect(onlyFixedConditionPasses(deps.approvalPolicies.evaluate)).toBe(
            true,
        );
    });

    it('spends no risk reassessment on a PR the policies hold without risk', async () => {
        const { deps, input, run } = namedPolicyCase();
        input.codeReviewConfig.riskAssessmentActive = true;
        deps.approvalPolicies.evaluate.mockResolvedValue({
            decision: {
                kind: 'hold',
                reason: 'No approval policy matched.',
            },
            eligibility: {},
        });
        expect(await run()).toBe(false);
        expect(deps.approvalPolicies.evaluate).toHaveBeenCalledWith(
            expect.objectContaining({ fixedConditionsOnly: true }),
        );
        expect(deps.prRiskAssessment.assess).not.toHaveBeenCalled();
    });

    it('persists eligibility for cron reuse without mutating review evidence', async () => {
        const { deps, reviewed, execution, run } = namedPolicyCase();
        const eligibility = { key: { status: 'eligible', key: 'key' } };
        deps.approvalPolicies.evaluate.mockResolvedValue({
            decision: reviewed,
            eligibility,
        });
        expect(await run()).toBe(true);
        expect(deps.automationExecutionService.update).toHaveBeenCalledWith(
            { uuid: execution.uuid },
            {
                dataExecution: {
                    ...execution.dataExecution,
                    approvalPolicyEligibility: eligibility,
                },
            },
        );
    });

    it('does not evaluate a saved conditional policy when access is disabled', async () => {
        const { cron, deps } = makeCron();
        deps.conditionalApprovalAccess.isEnabled.mockResolvedValue(false);

        const result = await (cron as any).shouldApprovePR({
            organizationAndTeamData: {
                organizationId: 'org-1',
                teamId: 'team-1',
            },
            pr: makeOpenPr(77, 'repo-b'),
            codeReviewConfig: {
                pullRequestApprovalActive: true,
                approvalLabels: ['auto-approve'],
            },
            teamAutomationId: 'team-automation-1',
        });

        expect(result).toBe(false);
        expect(deps.conditionalApprovalAccess.isEnabled).toHaveBeenCalled();
        expect(
            deps.codeManagementService.getPullRequest,
        ).not.toHaveBeenCalled();
        expect(
            deps.codeManagementService.checkIfPullRequestShouldBeApproved,
        ).not.toHaveBeenCalled();
    });

    it('scopes the delivered-suggestions read to the eligible (repository, PR) pairs', async () => {
        const { cron, deps } = makeCron();
        deps.automationExecutionService.findEligiblePullRequestRefsForApprovalByPeriodAndTeamAutomationId.mockResolvedValue(
            [
                { repositoryId: 'repo-b', pullRequestNumber: 2 },
                { repositoryId: 'repo-b', pullRequestNumber: 3 },
                { repositoryId: 'repo-c', pullRequestNumber: 5 },
            ],
        );
        deps.pullRequestService.findPullRequestsWithDeliveredSuggestions.mockResolvedValue(
            [],
        );
        jest.spyOn(cron as any, 'shouldApprovePR').mockResolvedValue(false);

        await cron.runAll();

        const [, , , pullRequestRefs] =
            deps.pullRequestService.findPullRequestsWithDeliveredSuggestions
                .mock.calls[0];
        expect(pullRequestRefs).toEqual([
            { repositoryId: 'repo-b', number: 2 },
            { repositoryId: 'repo-b', number: 3 },
            { repositoryId: 'repo-c', number: 5 },
        ]);
    });

    it('processes a successful PR when a different PR is in progress for the same team', async () => {
        const { cron, deps } = makeCron();

        deps.automationExecutionService.findEligiblePullRequestRefsForApprovalByPeriodAndTeamAutomationId.mockResolvedValue(
            [{ repositoryId: 'repo-b', pullRequestNumber: 2 }],
        );

        deps.pullRequestService.findPullRequestsWithDeliveredSuggestions.mockResolvedValue(
            [makeOpenPr(2, 'repo-b')],
        );

        const shouldApproveSpy = jest
            .spyOn(cron as any, 'shouldApprovePR')
            .mockResolvedValue(false);

        await cron.runAll();

        expect(
            deps.pullRequestService.findPullRequestsWithDeliveredSuggestions,
        ).toHaveBeenCalledWith('org-1', [2], expect.anything(), [
            { repositoryId: 'repo-b', number: 2 },
        ]);
        expect(
            deps.pullRequestService
                .findPullRequestsWithoutDeliveredSuggestionsForApproval,
        ).not.toHaveBeenCalled();
        expect(shouldApproveSpy).toHaveBeenCalledTimes(1);
        expect(shouldApproveSpy).toHaveBeenCalledWith(
            expect.objectContaining({
                teamAutomationId: 'team-automation-1',
                pr: expect.objectContaining({ number: 2 }),
            }),
        );
        expect(deps.lock.release).toHaveBeenCalledTimes(1);
    });

    it('skips approval when PR head has new commit since last reviewed commit', async () => {
        const { cron, deps } = makeCron();

        deps.automationExecutionService.findLatestExecutionByFilters = jest
            .fn()
            .mockResolvedValue({
                dataExecution: { lastAnalyzedCommit: 'old-sha' },
            });

        deps.codeManagementService.getPullRequest = jest
            .fn()
            .mockResolvedValue({ head: { sha: 'new-sha' } });

        deps.codeManagementService.getPullRequestReviewComments.mockResolvedValue(
            [{ id: 'c-1', body: 'Resolved', isResolved: true }],
        );

        const result = await (cron as any).shouldApprovePR({
            organizationAndTeamData: {
                organizationId: 'org-1',
                teamId: 'team-1',
            },
            pr: makeOpenPr(77, 'repo-b'),
            codeReviewConfig: {
                reviewCadence: { type: ReviewCadenceType.AUTO_PAUSE },
                configLevel: 'repository',
            },
            teamAutomationId: 'team-automation-1',
        });

        expect(result).toBe(false);
        expect(
            deps.codeManagementService.checkIfPullRequestShouldBeApproved,
        ).not.toHaveBeenCalled();
    });

    it('approves when PR head matches last successful reviewed commit for automatic mode', async () => {
        const { cron, deps } = makeCron();

        deps.automationExecutionService.findLatestExecutionByFilters = jest
            .fn()
            .mockResolvedValue({
                dataExecution: { lastAnalyzedCommit: 'same-sha' },
            });

        deps.codeManagementService.getPullRequestReviewComments.mockResolvedValue(
            [{ id: 'c-1', body: 'Resolved', isResolved: true }],
        );

        deps.automationExecutionService.find.mockResolvedValue([]);

        const result = await (cron as any).shouldApprovePR({
            organizationAndTeamData: {
                organizationId: 'org-1',
                teamId: 'team-1',
            },
            pr: {
                ...makeOpenPr(77, 'repo-b'),
                suggestions: [{ comment: { id: 'c-1' } }],
            },
            codeReviewConfig: {
                reviewCadence: { type: ReviewCadenceType.AUTOMATIC },
                configLevel: 'repository',
            },
            teamAutomationId: 'team-automation-1',
            currentPullRequest: { head: { sha: 'same-sha' } },
        });

        expect(result).toBe(true);
        expect(
            deps.codeManagementService.getPullRequest,
        ).not.toHaveBeenCalled();
        expect(
            deps.codeManagementService.checkIfPullRequestShouldBeApproved,
        ).toHaveBeenCalled();
    });

    it('skips clean PRs without a label scope before provider and execution reads', async () => {
        const { cron, deps } = makeCron();

        const result = await (cron as any).shouldApprovePR({
            organizationAndTeamData: {
                organizationId: 'org-1',
                teamId: 'team-1',
            },
            pr: makeOpenPr(77, 'repo-b'),
            codeReviewConfig: { pullRequestApprovalActive: true },
            teamAutomationId: 'team-automation-1',
        });

        expect(result).toBe(false);
        expect(
            deps.automationExecutionService.findLatestExecutionByFilters,
        ).not.toHaveBeenCalled();
        expect(
            deps.codeManagementService.getPullRequest,
        ).not.toHaveBeenCalled();
    });

    it('approves a clean zero-comment PR after its configured label is added', async () => {
        const { cron, deps } = makeCron();
        deps.codeManagementService.getReviewStatusByPullRequest
            .mockResolvedValueOnce(PullRequestReviewState.NONE)
            .mockResolvedValueOnce(PullRequestReviewState.APPROVED);
        deps.automationExecutionService.findLatestExecutionByFilters.mockResolvedValue(
            {
                dataExecution: {
                    lastAnalyzedCommit: 'same-sha',
                    approvalDecision: { kind: 'out-of-scope' },
                },
            },
        );
        deps.codeManagementService.getPullRequest = jest
            .fn()
            .mockResolvedValue({
                head: { sha: 'same-sha' },
                labels: ['ready'],
                user: { login: 'alice' },
            });
        deps.codeManagementService.getPullRequestReviewComments.mockResolvedValue(
            [],
        );

        const result = await (cron as any).shouldApprovePR({
            organizationAndTeamData: {
                organizationId: 'org-1',
                teamId: 'team-1',
            },
            pr: makeOpenPr(77, 'repo-b'),
            codeReviewConfig: {
                pullRequestApprovalActive: true,
                approvalLabels: ['ready'],
            },
            teamAutomationId: 'team-automation-1',
        });

        expect(result).toBe(true);
        expect(
            deps.codeManagementService.checkIfPullRequestShouldBeApproved,
        ).toHaveBeenCalled();
        expect(
            deps.codeManagementService.createIssueComment,
        ).toHaveBeenCalledWith(
            expect.objectContaining({
                body: expect.stringContaining('Automatic approval'),
            }),
            PlatformType.GITLAB,
        );
    });

    it.each([false, true])(
        'revalidates the shared risk configuration before cron approval (changed=%s)',
        async (changed) => {
            const { cron, deps } = makeCron();
            deps.codeManagementService.getReviewStatusByPullRequest
                .mockResolvedValueOnce(PullRequestReviewState.NONE)
                .mockResolvedValueOnce(PullRequestReviewState.APPROVED);
            deps.codeManagementService.getPullRequest.mockResolvedValue({
                head: { sha: 'same-sha' },
                base: { sha: 'same-base' },
                user: { login: 'alice' },
            });
            deps.automationExecutionService.findLatestExecutionByFilters.mockResolvedValue(
                {
                    dataExecution: {
                        lastAnalyzedCommit: 'same-sha',
                        approvalDecision: { kind: 'approve' },
                        approvalRisk: {
                            level: 'low',
                            reviewedHeadSha: 'same-sha',
                            reason: 'No material risk.',
                        },
                        riskAssessment: {
                            status: 'assessed',
                            riskIdentified: false,
                            reason: 'No material risk.',
                            snapshot: {
                                organizationId: 'org-1',
                                repositoryId: 'repo-b',
                                prNumber: 77,
                                baseSha: 'same-base',
                                headSha: 'same-sha',
                                assessmentKey: 'key',
                                configurationKey: prRiskConfigurationKey({}),
                                descriptionKey: prRiskDescriptionKey({}),
                            },
                        },
                    },
                },
            );
            const result = await (cron as any).shouldApprovePR({
                organizationAndTeamData: {
                    organizationId: 'org-1',
                    teamId: 'team-1',
                },
                pr: makeOpenPr(77, 'repo-b'),
                codeReviewConfig: {
                    pullRequestApprovalActive: true,
                    riskAssessmentActive: true,
                    ...(changed
                        ? {
                              riskCriteria: [
                                  {
                                      id: 'access',
                                      name: 'Access',
                                      enabled: true,
                                      instructions: 'Check tenant isolation.',
                                  },
                              ],
                          }
                        : {}),
                },
                teamAutomationId: 'team-automation-1',
            });
            expect(result).toBe(!changed);
            if (changed)
                expect(
                    deps.codeManagementService
                        .checkIfPullRequestShouldBeApproved,
                ).not.toHaveBeenCalled();
            else
                expect(
                    deps.codeManagementService
                        .checkIfPullRequestShouldBeApproved,
                ).toHaveBeenCalledTimes(1);
        },
    );

    describe('a PR whose text changed after its review', () => {
        const live = {
            title: 'Fix the sheet',
            body: 'Eval run linked after CI.',
            head: { sha: 'same-sha' },
            base: { sha: 'same-base' },
            user: { login: 'alice' },
        };
        const snapshot = {
            organizationId: 'org-1',
            repositoryId: 'repo-b',
            prNumber: 77,
            baseSha: 'same-base',
            headSha: 'same-sha',
            assessmentKey: 'key',
            configurationKey: prRiskConfigurationKey({}),
            descriptionKey: prRiskDescriptionKey({
                title: 'Fix the sheet',
                body: 'Before the edit.',
            }),
        };
        const execution = (riskAssessment: unknown) => ({
            uuid: 'execution-1',
            dataExecution: {
                lastAnalyzedCommit: 'same-sha',
                approvalDecision: { kind: 'approve' },
                approvalRisk: {
                    level: 'low',
                    reviewedHeadSha: 'same-sha',
                    reason: 'No material risk.',
                },
                riskAssessment,
            },
        });
        const run = (cron: any) =>
            cron.shouldApprovePR({
                organizationAndTeamData: {
                    organizationId: 'org-1',
                    teamId: 'team-1',
                },
                pr: makeOpenPr(77, 'repo-b'),
                codeReviewConfig: {
                    pullRequestApprovalActive: true,
                    riskAssessmentActive: true,
                },
                teamAutomationId: 'team-automation-1',
            });
        const fresh = (riskIdentified: boolean) => ({
            status: 'assessed',
            riskIdentified,
            reason: riskIdentified ? 'Changes billing.' : 'Only styling.',
            snapshot: {
                ...snapshot,
                descriptionKey: prRiskDescriptionKey(live),
            },
        });

        it('assesses the same commits again instead of asking for a review, and stores it', async () => {
            const { cron, deps } = makeCron();
            deps.codeManagementService.getReviewStatusByPullRequest
                .mockResolvedValueOnce(PullRequestReviewState.NONE)
                .mockResolvedValueOnce(PullRequestReviewState.APPROVED);
            deps.codeManagementService.getPullRequest.mockResolvedValue(live);
            deps.automationExecutionService.findLatestExecutionByFilters.mockResolvedValue(
                execution({
                    status: 'assessed',
                    riskIdentified: false,
                    reason: 'No material risk.',
                    snapshot,
                }),
            );
            deps.prRiskAssessment.assess.mockResolvedValue({
                assessment: fresh(false),
            });

            expect(await run(cron)).toBe(true);
            expect(deps.prRiskAssessment.assess).toHaveBeenCalledWith(
                expect.objectContaining({
                    pullRequest: expect.objectContaining({
                        number: 77,
                        body: 'Eval run linked after CI.',
                        head: { sha: 'same-sha' },
                    }),
                }),
            );
            expect(deps.automationExecutionService.update).toHaveBeenCalledWith(
                { uuid: 'execution-1' },
                {
                    dataExecution: expect.objectContaining({
                        riskAssessment: fresh(false),
                        approvalRisk: expect.objectContaining({ level: 'low' }),
                    }),
                },
            );
            expect(
                deps.codeManagementService.checkIfPullRequestShouldBeApproved,
            ).toHaveBeenCalledTimes(1);
        });

        it('holds with the shared reason when the new assessment finds risk', async () => {
            const { cron, deps } = makeCron();
            deps.codeManagementService.getPullRequest.mockResolvedValue(live);
            deps.automationExecutionService.findLatestExecutionByFilters.mockResolvedValue(
                execution({
                    status: 'assessed',
                    riskIdentified: false,
                    reason: 'No material risk.',
                    snapshot,
                }),
            );
            deps.prRiskAssessment.assess.mockResolvedValue({
                assessment: fresh(true),
            });

            expect(await run(cron)).toBe(false);
            expect(
                deps.codeManagementService.checkIfPullRequestShouldBeApproved,
            ).not.toHaveBeenCalled();
            expect(
                deps.codeManagementService.createIssueComment,
            ).toHaveBeenCalledWith(
                expect.objectContaining({
                    body: expect.stringContaining(
                        'Risk was identified in this PR.',
                    ),
                }),
                expect.anything(),
            );
        });

        it('keys a failed reassessment to the new text, so the next pass reuses it', async () => {
            const { cron, deps } = makeCron();
            deps.codeManagementService.getPullRequest.mockResolvedValue(live);
            deps.automationExecutionService.findLatestExecutionByFilters.mockResolvedValue(
                execution({
                    status: 'assessed',
                    riskIdentified: false,
                    reason: 'No material risk.',
                    snapshot,
                }),
            );
            deps.prRiskAssessment.assess.mockResolvedValue({
                assessment: {
                    status: 'unavailable',
                    reason: 'Risk assessment could not run with the available model credits.',
                },
            });

            expect(await run(cron)).toBe(false);
            const stored =
                deps.automationExecutionService.update.mock.calls[0][1]
                    .dataExecution.riskAssessment;
            expect(stored.snapshot.descriptionKey).toBe(
                prRiskDescriptionKey(live),
            );

            deps.automationExecutionService.findLatestExecutionByFilters.mockResolvedValue(
                execution(stored),
            );
            deps.codeManagementService.createIssueComment.mockClear();
            expect(await run(cron)).toBe(false);
            expect(deps.prRiskAssessment.assess).toHaveBeenCalledTimes(1);
        });

        it('retries a failure that may pass after a backoff, and stops after the last attempt', async () => {
            const { cron, deps } = makeCron();
            const now = jest.spyOn(Date, 'now');
            let clock = 1_000_000;
            now.mockImplementation(() => clock);
            deps.codeManagementService.getPullRequest.mockResolvedValue(live);
            let current: any = execution({
                status: 'assessed',
                riskIdentified: false,
                reason: 'No material risk.',
                snapshot,
            });
            deps.automationExecutionService.findLatestExecutionByFilters.mockImplementation(
                async () => current,
            );
            deps.automationExecutionService.update.mockImplementation(
                async (_: unknown, { dataExecution }: any) => {
                    current = { ...current, dataExecution };
                },
            );
            deps.prRiskAssessment.assess.mockResolvedValue({
                assessment: {
                    status: 'unavailable',
                    reason: 'Rate limited.',
                    failure: {
                        category: 'RATE_LIMIT',
                        errorName: 'APICallError',
                        httpStatus: 429,
                    },
                },
            });
            // Each pass is its own cron run, with its own reassessment budget.
            const nextRun = () => {
                (cron as any).idlePass.riskReassessments = {
                    total: 0,
                    byOrg: new Map(),
                };
                return run(cron);
            };
            try {
                await nextRun();
                expect(current.dataExecution.riskRetry).toMatchObject({
                    attempts: 1,
                    retryAfter: clock + 2 * 60 * 1000,
                });
                // Before the backoff: the stored failure stands.
                clock += 60 * 1000;
                await nextRun();
                expect(deps.prRiskAssessment.assess).toHaveBeenCalledTimes(1);
                for (let attempt = 2; attempt <= 6; attempt++) {
                    clock = current.dataExecution.riskRetry.retryAfter;
                    await nextRun();
                    expect(deps.prRiskAssessment.assess).toHaveBeenCalledTimes(
                        attempt,
                    );
                }
                expect(current.dataExecution.riskRetry).toEqual(
                    expect.not.objectContaining({
                        retryAfter: expect.anything(),
                    }),
                );
                clock += 24 * 60 * 60 * 1000;
                await nextRun();
                expect(deps.prRiskAssessment.assess).toHaveBeenCalledTimes(6);
            } finally {
                now.mockRestore();
            }
        });

        it('retries at once a rate limit the review itself stored', async () => {
            const { cron, deps } = makeCron();
            deps.codeManagementService.getPullRequest.mockResolvedValue(live);
            deps.automationExecutionService.findLatestExecutionByFilters.mockResolvedValue(
                execution({
                    status: 'unavailable',
                    reason: 'Rate limited.',
                    failure: {
                        category: 'RATE_LIMIT',
                        errorName: 'APICallError',
                        httpStatus: 429,
                    },
                    snapshot: {
                        ...snapshot,
                        descriptionKey: prRiskDescriptionKey(live),
                    },
                }),
            );
            deps.prRiskAssessment.assess.mockResolvedValue({
                assessment: fresh(false),
            });
            await run(cron);
            expect(deps.prRiskAssessment.assess).toHaveBeenCalledTimes(1);
        });

        it('does not retry a failure the same input repeats', async () => {
            const { cron, deps } = makeCron();
            deps.codeManagementService.getPullRequest.mockResolvedValue(live);
            deps.automationExecutionService.findLatestExecutionByFilters.mockResolvedValue(
                execution({
                    status: 'assessed',
                    riskIdentified: false,
                    reason: 'No material risk.',
                    snapshot,
                }),
            );
            deps.prRiskAssessment.assess.mockResolvedValue({
                assessment: {
                    status: 'unavailable',
                    reason: 'The diff is too large.',
                    failure: {
                        category: 'CONTEXT_OVERFLOW',
                        errorName: 'RiskPromptTooLargeError',
                        code: 'diff_too_large',
                    },
                },
            });
            await run(cron);
            expect(
                deps.automationExecutionService.update.mock.calls[0][1]
                    .dataExecution.riskRetry,
            ).toBeUndefined();
        });

        it('approves a zero-comment PR the review held on risk once this head is assessed low', async () => {
            const { cron, deps } = makeCron();
            deps.codeManagementService.getReviewStatusByPullRequest
                .mockResolvedValueOnce(PullRequestReviewState.NONE)
                .mockResolvedValueOnce(PullRequestReviewState.APPROVED);
            deps.codeManagementService.getPullRequest.mockResolvedValue(live);
            const held = execution({
                status: 'assessed',
                riskIdentified: true,
                reason: 'Changes billing.',
                snapshot,
            });
            held.dataExecution.approvalDecision = {
                kind: 'hold',
                reason: 'Risk was identified in this PR.',
                heldBy: 'risk',
            } as any;
            held.dataExecution.approvalRisk = {
                level: 'medium',
                reviewedHeadSha: 'same-sha',
                reason: 'Changes billing.',
            };
            deps.automationExecutionService.findLatestExecutionByFilters.mockResolvedValue(
                held,
            );
            deps.prRiskAssessment.assess.mockResolvedValue({
                assessment: fresh(false),
            });

            expect(await run(cron)).toBe(true);
            expect(
                deps.codeManagementService.checkIfPullRequestShouldBeApproved,
            ).toHaveBeenCalledTimes(1);
        });

        it('still waits for a review when the review held a head whose risk was already low', async () => {
            const { cron, deps } = makeCron();
            deps.codeManagementService.getPullRequest.mockResolvedValue(live);
            const held = execution({
                status: 'assessed',
                riskIdentified: false,
                reason: 'No material risk.',
                snapshot,
            });
            held.dataExecution.approvalDecision = {
                kind: 'hold',
                reason: 'The PR changes a team-marked sensitive path: a.ts.',
            } as any;
            deps.automationExecutionService.findLatestExecutionByFilters.mockResolvedValue(
                held,
            );
            deps.prRiskAssessment.assess.mockResolvedValue({
                assessment: fresh(false),
            });

            expect(await run(cron)).toBe(false);
            expect(
                deps.codeManagementService.checkIfPullRequestShouldBeApproved,
            ).not.toHaveBeenCalled();
        });

        it('stores an assessment the final check had to make and approves on a later pass', async () => {
            const { cron, deps } = makeCron();
            deps.codeManagementService.getReviewStatusByPullRequest.mockResolvedValue(
                PullRequestReviewState.NONE,
            );
            // Current when the pass starts; edited again before the final read.
            deps.codeManagementService.getPullRequest
                .mockResolvedValueOnce(live)
                .mockResolvedValue({ ...live, body: 'Edited once more.' });
            deps.automationExecutionService.findLatestExecutionByFilters.mockResolvedValue(
                execution({
                    status: 'assessed',
                    riskIdentified: false,
                    reason: 'No material risk.',
                    snapshot: {
                        ...snapshot,
                        descriptionKey: prRiskDescriptionKey(live),
                    },
                }),
            );
            deps.prRiskAssessment.assess.mockResolvedValue({
                assessment: {
                    ...fresh(false),
                    snapshot: {
                        ...snapshot,
                        descriptionKey: prRiskDescriptionKey({
                            ...live,
                            body: 'Edited once more.',
                        }),
                    },
                },
            });

            expect(await run(cron)).toBe(false);
            expect(deps.prRiskAssessment.assess).toHaveBeenCalledTimes(1);
            expect(
                deps.codeManagementService.checkIfPullRequestShouldBeApproved,
            ).not.toHaveBeenCalled();
            const stored =
                deps.automationExecutionService.update.mock.calls[0][1]
                    .dataExecution;
            expect(stored.riskAssessment.snapshot.descriptionKey).toBe(
                prRiskDescriptionKey({ ...live, body: 'Edited once more.' }),
            );

            // Next pass, the head unchanged: it approves with what was stored.
            deps.automationExecutionService.findLatestExecutionByFilters.mockResolvedValue(
                { uuid: 'execution-1', dataExecution: stored },
            );
            deps.codeManagementService.getReviewStatusByPullRequest
                .mockReset()
                .mockResolvedValueOnce(PullRequestReviewState.NONE)
                .mockResolvedValueOnce(PullRequestReviewState.APPROVED);
            expect(await run(cron)).toBe(true);
            expect(deps.prRiskAssessment.assess).toHaveBeenCalledTimes(1);
            expect(
                deps.codeManagementService.checkIfPullRequestShouldBeApproved,
            ).toHaveBeenCalledTimes(1);
        });

        it('spends no reassessment on a PR the approval scope already holds', async () => {
            const { cron, deps } = makeCron();
            deps.codeManagementService.getPullRequest.mockResolvedValue({
                ...live,
                labels: [],
            });
            deps.automationExecutionService.findLatestExecutionByFilters.mockResolvedValue(
                execution({
                    status: 'assessed',
                    riskIdentified: false,
                    reason: 'No material risk.',
                    snapshot,
                }),
            );

            expect(
                await (cron as any).shouldApprovePR({
                    organizationAndTeamData: {
                        organizationId: 'org-1',
                        teamId: 'team-1',
                    },
                    pr: makeOpenPr(77, 'repo-b'),
                    codeReviewConfig: {
                        pullRequestApprovalActive: true,
                        riskAssessmentActive: true,
                        approvalLabels: ['ready'],
                    },
                    teamAutomationId: 'team-automation-1',
                }),
            ).toBe(false);
            expect(deps.prRiskAssessment.assess).not.toHaveBeenCalled();
        });

        it('starts at most five reassessments per organization in one run', async () => {
            const { cron, deps } = makeCron();
            deps.prRiskAssessment.assess.mockResolvedValue({
                assessment: fresh(false),
            });
            const lookups = [];
            for (let i = 0; i < 6; i++)
                lookups.push(
                    await (cron as any).currentSharedRisk({
                        organizationAndTeamData: {
                            organizationId: 'org-1',
                            teamId: 'team-1',
                        },
                        repository: { id: 'repo-b', name: 'repo-b' },
                        prNumber: 77,
                        pullRequest: live,
                        config: { riskAssessmentActive: true },
                        execution: execution({
                            status: 'assessed',
                            riskIdentified: false,
                            reason: 'No material risk.',
                            snapshot,
                        }),
                    }),
                );
            expect(deps.prRiskAssessment.assess).toHaveBeenCalledTimes(5);
            expect(lookups.at(-1)).toEqual({ deferred: true });
        });

        describe('in an approval re-check', () => {
            const SLOT_HOLD_MS = 5 * 60 * 1000;
            const slotKey = (slot: number) =>
                `APPROVAL_RISK_REASSESSMENT:org-1:${slot}`;
            // Each re-check runs its own pass, many at once across workers.
            const recheckPass = (reasonWriteDeadline: number) => ({
                reasonWriteDeadline,
                riskReassessments: { total: 0, byOrg: new Map() },
                pullRequestMessages: new Map(),
                sharesOrgBudget: true,
            });
            const lookUp = (
                cron: any,
                reasonWriteDeadline = Date.now() + 3 * 60 * 1000,
            ) =>
                cron.passes.run(recheckPass(reasonWriteDeadline), () =>
                    cron.currentSharedRisk({
                        organizationAndTeamData: {
                            organizationId: 'org-1',
                            teamId: 'team-1',
                        },
                        repository: { id: 'repo-b', name: 'repo-b' },
                        prNumber: 77,
                        pullRequest: live,
                        config: { riskAssessmentActive: true },
                        execution: execution({
                            status: 'assessed',
                            riskIdentified: false,
                            reason: 'No material risk.',
                            snapshot,
                        }),
                    }),
                );

            afterEach(() => jest.useRealTimers());

            it("holds one of the organization's five slots while the reassessment runs, then hands it back", async () => {
                const { cron, deps } = makeCron();
                deps.prRiskAssessment.assess.mockResolvedValue({
                    assessment: fresh(false),
                });
                const slot = { release: jest.fn().mockResolvedValue(true) };
                deps.distributedLockService.claim
                    .mockResolvedValueOnce(null)
                    .mockResolvedValueOnce(null)
                    .mockResolvedValueOnce(slot);

                const lookup = await lookUp(cron);

                expect(lookup.reassessed).toBe(true);
                expect(deps.prRiskAssessment.assess).toHaveBeenCalledTimes(1);
                expect(deps.distributedLockService.claim.mock.calls).toEqual([
                    [slotKey(0), SLOT_HOLD_MS],
                    [slotKey(1), SLOT_HOLD_MS],
                    [slotKey(2), SLOT_HOLD_MS],
                ]);
                expect(slot.release).toHaveBeenCalledTimes(1);
                expect(
                    deps.prRiskAssessment.assess.mock.invocationCallOrder[0],
                ).toBeLessThan(slot.release.mock.invocationCallOrder[0]);
            });

            it('hands the slot back when the reassessment fails', async () => {
                const { cron, deps } = makeCron();
                deps.prRiskAssessment.assess.mockRejectedValue(
                    new Error('provider down'),
                );
                const slot = { release: jest.fn().mockResolvedValue(true) };
                deps.distributedLockService.claim.mockResolvedValue(slot);

                await expect(lookUp(cron)).resolves.toEqual({});
                expect(slot.release).toHaveBeenCalledTimes(1);
            });

            // A PR reviewed more than seven days ago has no cron run to
            // fall back on: a burst on other PRs delays it, it does not drop it.
            it('waits for a slot another re-check hands back', async () => {
                jest.useFakeTimers();
                const { cron, deps } = makeCron();
                deps.prRiskAssessment.assess.mockResolvedValue({
                    assessment: fresh(false),
                });
                const slot = { release: jest.fn().mockResolvedValue(true) };
                let busy = true;
                deps.distributedLockService.claim.mockImplementation(
                    async () => (busy ? null : slot),
                );

                const pending = lookUp(cron);
                await jest.advanceTimersByTimeAsync(4_000);
                expect(deps.prRiskAssessment.assess).not.toHaveBeenCalled();
                busy = false;
                await jest.advanceTimersByTimeAsync(1_000);

                await expect(pending).resolves.toEqual({
                    risk: fresh(false),
                    reassessed: true,
                });
                expect(deps.distributedLockService.claim).toHaveBeenCalledTimes(
                    6,
                );
                expect(
                    deps.distributedLockService.claim,
                ).toHaveBeenLastCalledWith(slotKey(0), SLOT_HOLD_MS);
                expect(slot.release).toHaveBeenCalledTimes(1);
            });

            it('leaves the reassessment when no slot frees before its deadline', async () => {
                jest.useFakeTimers();
                const { cron, deps } = makeCron();
                deps.distributedLockService.claim.mockResolvedValue(null);

                const pending = lookUp(cron, Date.now() + 20_000);
                await jest.advanceTimersByTimeAsync(20_000);

                await expect(pending).resolves.toEqual({ deferred: true });
                expect(deps.prRiskAssessment.assess).not.toHaveBeenCalled();
                // Sweeps at 0, 5, 10 and 15 seconds; the next would end past
                // the deadline.
                expect(deps.distributedLockService.claim).toHaveBeenCalledTimes(
                    20,
                );
                expect((cron as any).logger.warn).toHaveBeenCalledWith({
                    message:
                        'Risk reassessment for PR#77 not started: every slot of the organization stayed taken by other re-checks',
                    context: 'PullRequestApprovalCheckService',
                    metadata: { organizationId: 'org-1', prNumber: 77 },
                });
            });

            it('waits at most two minutes for a slot', async () => {
                jest.useFakeTimers();
                const { cron, deps } = makeCron();
                deps.distributedLockService.claim.mockResolvedValue(null);

                const pending = lookUp(cron);
                await jest.advanceTimersByTimeAsync(2 * 60 * 1000);

                await expect(pending).resolves.toEqual({ deferred: true });
                // 24 sweeps, the last at 115 seconds.
                expect(deps.distributedLockService.claim).toHaveBeenCalledTimes(
                    24 * 5,
                );
            });

            it('defers the reassessment when the slots cannot be read', async () => {
                const { cron, deps } = makeCron();
                deps.distributedLockService.claim.mockRejectedValue(
                    new Error('connection refused'),
                );

                await expect(lookUp(cron)).resolves.toEqual({ deferred: true });
                expect(deps.prRiskAssessment.assess).not.toHaveBeenCalled();
            });

            it('takes no shared slot in the cron run, which keeps its own limit', async () => {
                const { cron, deps } = makeCron();
                deps.prRiskAssessment.assess.mockResolvedValue({
                    assessment: fresh(false),
                });

                await (cron as any).currentSharedRisk({
                    organizationAndTeamData: {
                        organizationId: 'org-1',
                        teamId: 'team-1',
                    },
                    repository: { id: 'repo-b', name: 'repo-b' },
                    prNumber: 77,
                    pullRequest: live,
                    config: { riskAssessmentActive: true },
                    execution: execution({
                        status: 'assessed',
                        riskIdentified: false,
                        reason: 'No material risk.',
                        snapshot,
                    }),
                });

                expect(deps.prRiskAssessment.assess).toHaveBeenCalledTimes(1);
                expect(
                    deps.distributedLockService.claim,
                ).not.toHaveBeenCalled();
            });
        });

        it('still waits for a review when the commits changed', async () => {
            const { cron, deps } = makeCron();
            deps.codeManagementService.getPullRequest.mockResolvedValue({
                ...live,
                base: { sha: 'moved-base' },
            });
            deps.automationExecutionService.findLatestExecutionByFilters.mockResolvedValue(
                execution({
                    status: 'assessed',
                    riskIdentified: false,
                    reason: 'No material risk.',
                    snapshot,
                }),
            );

            expect(await run(cron)).toBe(false);
            expect(deps.prRiskAssessment.assess).not.toHaveBeenCalled();
        });
    });

    it('holds a clean zero-comment PR that changes a sensitive path without requiring labels', async () => {
        const { cron, deps } = makeCron();
        deps.automationExecutionService.findLatestExecutionByFilters.mockResolvedValue(
            {
                uuid: 'exec-sensitive',
                dataExecution: {
                    lastAnalyzedCommit: 'same-sha',
                    approvalDecision: { kind: 'hold' },
                },
            },
        );
        deps.codeManagementService.getPullRequest.mockResolvedValue({
            head: { sha: 'same-sha' },
            user: { login: 'alice' },
        });
        deps.codeManagementService.getFilesByPullRequestId.mockResolvedValue([
            { filename: 'src/qa-approval/smoke.ts' },
        ]);

        const result = await (cron as any).shouldApprovePR({
            organizationAndTeamData: {
                organizationId: 'org-1',
                teamId: 'team-1',
            },
            pr: makeOpenPr(77, 'repo-b'),
            codeReviewConfig: {
                pullRequestApprovalActive: true,
                approvalSensitivePaths: ['src/qa-approval/**'],
            },
            teamAutomationId: 'team-automation-1',
        });

        expect(result).toBe(false);
        expect(
            deps.codeManagementService.createIssueComment,
        ).toHaveBeenCalledWith(
            expect.objectContaining({
                body: expect.stringContaining('src/qa-approval/smoke.ts'),
            }),
            PlatformType.GITLAB,
        );
        // The app shows the sensitive-path hold, not the review's stale one.
        const [filter, written] =
            deps.automationExecutionService.update.mock.calls.at(-1);
        expect(filter).toEqual({ uuid: 'exec-sensitive' });
        expect(written.dataExecution.approvalRecheck).toMatchObject({
            kind: 'hold',
            reason: expect.stringContaining('src/qa-approval/smoke.ts'),
        });
        expect(written.dataExecution.approvalDecision).toEqual({
            kind: 'hold',
        });
    });

    it('approves a clean zero-comment PR outside sensitive paths without requiring labels', async () => {
        const { cron, deps } = makeCron();
        deps.codeManagementService.getReviewStatusByPullRequest
            .mockResolvedValueOnce(PullRequestReviewState.NONE)
            .mockResolvedValueOnce(PullRequestReviewState.APPROVED);
        deps.automationExecutionService.findLatestExecutionByFilters.mockResolvedValue(
            {
                dataExecution: {
                    lastAnalyzedCommit: 'same-sha',
                    approvalDecision: { kind: 'approve' },
                },
            },
        );
        deps.codeManagementService.getPullRequest.mockResolvedValue({
            head: { sha: 'same-sha' },
            user: { login: 'alice' },
        });
        deps.codeManagementService.getFilesByPullRequestId.mockResolvedValue([
            { filename: 'src/qa-approval-clean/smoke.ts' },
        ]);

        const result = await (cron as any).shouldApprovePR({
            organizationAndTeamData: {
                organizationId: 'org-1',
                teamId: 'team-1',
            },
            pr: makeOpenPr(78, 'repo-b'),
            codeReviewConfig: {
                pullRequestApprovalActive: true,
                approvalSensitivePaths: ['src/qa-approval/**'],
            },
            teamAutomationId: 'team-automation-1',
        });

        expect(result).toBe(true);
        expect(
            deps.codeManagementService.checkIfPullRequestShouldBeApproved,
        ).toHaveBeenCalled();
        expect(
            deps.codeManagementService.createIssueComment,
        ).toHaveBeenCalledWith(
            expect.objectContaining({
                body: expect.stringContaining('Automatic approval completed'),
            }),
            PlatformType.GITLAB,
        );
    });

    it('repairs a missing reason comment for an already approved PR', async () => {
        const { cron, deps } = makeCron();
        deps.automationExecutionService.findLatestExecutionByFilters.mockResolvedValue(
            {
                dataExecution: {
                    lastAnalyzedCommit: 'same-sha',
                    approvalDecision: { kind: 'approve' },
                },
            },
        );
        deps.codeManagementService.getPullRequest.mockResolvedValue({
            head: { sha: 'same-sha' },
            labels: ['ready'],
            user: { login: 'alice' },
        });
        deps.codeManagementService.getPullRequestReviewComments.mockResolvedValue(
            [],
        );
        deps.codeManagementService.getReviewStatusByPullRequest.mockResolvedValue(
            PullRequestReviewState.APPROVED,
        );

        const result = await (cron as any).shouldApprovePR({
            organizationAndTeamData: {
                organizationId: 'org-1',
                teamId: 'team-1',
            },
            pr: makeOpenPr(77, 'repo-b'),
            codeReviewConfig: {
                pullRequestApprovalActive: true,
                approvalLabels: ['ready'],
            },
            teamAutomationId: 'team-automation-1',
        });

        expect(result).toBe(false);
        expect(
            deps.codeManagementService.checkIfPullRequestShouldBeApproved,
        ).not.toHaveBeenCalled();
        expect(
            deps.codeManagementService.createIssueComment,
        ).toHaveBeenCalledTimes(1);
    });

    it.each(['missing', 'existing', 'already-current'])(
        'reconciles an approved partial execution with a %s explanation',
        async (commentState) => {
            const { cron, deps } = makeCron();
            const reason = 'The reviewed change is low risk.';
            const body = formatApprovalReasonComment('approve', reason);
            deps.automationExecutionService.findLatestExecutionByFilters.mockResolvedValue(
                {
                    status: AutomationStatus.PARTIAL_ERROR,
                    dataExecution: {
                        lastAnalyzedCommit: 'same-sha',
                        approvalDecision: { kind: 'approve', reason },
                        approvalRisk: {
                            level: 'low',
                            reason,
                            reviewedHeadSha: 'same-sha',
                        },
                    },
                },
            );
            deps.codeManagementService.getPullRequest.mockResolvedValue({
                head: { sha: 'same-sha' },
            });
            deps.codeManagementService.getReviewStatusByPullRequest.mockResolvedValue(
                PullRequestReviewState.APPROVED,
            );
            if (commentState !== 'missing') {
                deps.codeManagementService.getAllCommentsInPullRequest.mockResolvedValue(
                    [
                        {
                            id: 42,
                            body:
                                commentState === 'already-current'
                                    ? body
                                    : formatApprovalReasonComment(
                                          'hold',
                                          'Old reason.',
                                      ),
                        },
                    ],
                );
            }

            expect(
                await (cron as any).shouldApprovePR({
                    organizationAndTeamData: {
                        organizationId: 'org-1',
                        teamId: 'team-1',
                    },
                    pr: makeOpenPr(77, 'repo-b'),
                    codeReviewConfig: {
                        pullRequestApprovalActive: true,
                        approvalRiskActive: true,
                    },
                    teamAutomationId: 'team-automation-1',
                }),
            ).toBe(false);
            expect(
                deps.codeManagementService.checkIfPullRequestShouldBeApproved,
            ).not.toHaveBeenCalled();
            if (commentState === 'missing') {
                expect(
                    deps.codeManagementService.createIssueComment,
                ).toHaveBeenCalledWith(
                    expect.objectContaining({ body }),
                    PlatformType.GITLAB,
                );
                expect(
                    deps.codeManagementService.updateIssueComment,
                ).not.toHaveBeenCalled();
            } else if (commentState === 'existing') {
                expect(
                    deps.codeManagementService.updateIssueComment,
                ).toHaveBeenCalledWith(
                    expect.objectContaining({ body, commentId: 42 }),
                    PlatformType.GITLAB,
                );
                expect(
                    deps.codeManagementService.createIssueComment,
                ).not.toHaveBeenCalled();
            } else {
                expect(
                    deps.codeManagementService.createIssueComment,
                ).not.toHaveBeenCalled();
                expect(
                    deps.codeManagementService.updateIssueComment,
                ).not.toHaveBeenCalled();
            }
        },
    );

    it.each([PullRequestReviewState.NONE, null, 'provider-error', 'new-head'])(
        'does not replay a partial approval when host verification is %s',
        async (hostState) => {
            const { cron, deps } = makeCron();
            deps.automationExecutionService.findLatestExecutionByFilters.mockResolvedValue(
                {
                    status: AutomationStatus.PARTIAL_ERROR,
                    dataExecution: {
                        lastAnalyzedCommit: 'same-sha',
                        approvalDecision: {
                            kind: 'approve',
                            reason: 'Low risk.',
                        },
                        approvalRisk: {
                            level: 'low',
                            reviewedHeadSha: 'same-sha',
                        },
                    },
                },
            );
            deps.codeManagementService.getPullRequest.mockResolvedValue({
                head: {
                    sha: hostState === 'new-head' ? 'new-sha' : 'same-sha',
                },
            });
            if (hostState === 'provider-error') {
                deps.codeManagementService.getReviewStatusByPullRequest.mockRejectedValue(
                    new Error('Unavailable'),
                );
            } else {
                deps.codeManagementService.getReviewStatusByPullRequest.mockResolvedValue(
                    hostState === 'new-head'
                        ? PullRequestReviewState.APPROVED
                        : hostState,
                );
            }

            expect(
                await (cron as any).shouldApprovePR({
                    organizationAndTeamData: {
                        organizationId: 'org-1',
                        teamId: 'team-1',
                    },
                    pr: makeOpenPr(77, 'repo-b'),
                    codeReviewConfig: {
                        pullRequestApprovalActive: true,
                        approvalRiskActive: true,
                    },
                    teamAutomationId: 'team-automation-1',
                }),
            ).toBe(false);
            expect(
                deps.codeManagementService.checkIfPullRequestShouldBeApproved,
            ).not.toHaveBeenCalled();
            for (const [args] of deps.codeManagementService.createIssueComment
                .mock.calls) {
                expect(args.body).not.toContain('Automatic approval completed');
            }
            if (hostState !== PullRequestReviewState.NONE) {
                expect(
                    deps.codeManagementService.createIssueComment,
                ).not.toHaveBeenCalled();
            }
        },
    );

    it('updates the existing approval reason instead of posting another comment', async () => {
        const { cron, deps } = makeCron();
        deps.codeManagementService.getAllCommentsInPullRequest.mockResolvedValue(
            [
                {
                    id: 42,
                    threadId: 99,
                    body: '<!-- kodus-conditional-approval -->\n**Automatic approval held:** Old reason.',
                },
            ],
        );

        await (cron as any).postConditionalApprovalReason(
            {
                organizationAndTeamData: {
                    organizationId: 'org-1',
                    teamId: 'team-1',
                },
                repository: { id: 'repo-1', name: 'api' },
                prNumber: 7,
            },
            PlatformType.AZURE_REPOS,
            { kind: 'hold', reason: 'Sensitive path needs a person.' },
        );

        expect(
            deps.codeManagementService.updateIssueComment,
        ).toHaveBeenCalledWith(
            expect.objectContaining({
                commentId: 42,
                threadId: 99,
                body: expect.stringContaining('Sensitive path needs a person.'),
            }),
            PlatformType.AZURE_REPOS,
        );
        expect(
            deps.codeManagementService.createIssueComment,
        ).not.toHaveBeenCalled();
    });

    it('does not create a reason comment when the provider lookup fails', async () => {
        const { cron, deps } = makeCron();
        deps.codeManagementService.getAllCommentsInPullRequest.mockResolvedValue(
            null,
        );

        await (cron as any).postConditionalApprovalReason(
            {
                organizationAndTeamData: {
                    organizationId: 'org-1',
                    teamId: 'team-1',
                },
                repository: { id: 'repo-1', name: 'api' },
                prNumber: 7,
            },
            PlatformType.AZURE_REPOS,
            { kind: 'hold', reason: 'A person should review this.' },
        );

        expect(
            deps.codeManagementService.createIssueComment,
        ).not.toHaveBeenCalled();
        expect(
            deps.codeManagementService.getAllCommentsInPullRequest,
        ).toHaveBeenCalledWith(
            expect.objectContaining({ failOnError: true }),
            PlatformType.AZURE_REPOS,
        );
        expect((cron as any).logger.warn).toHaveBeenCalledWith(
            expect.objectContaining({
                metadata: expect.objectContaining({
                    operation: 'getAllCommentsInPullRequest',
                }),
            }),
        );
        expect(
            deps.pullRequestService.setApprovalReasonDeliveryFailure,
        ).toHaveBeenCalledWith(
            'org-1',
            'repo-1',
            7,
            {
                decision: 'hold',
                reason: 'A person should review this.',
                occurredAt: expect.any(String),
            },
            { notAfter: expect.any(String) },
        );
    });

    it('reports a refused guarded write instead of silently losing the status', async () => {
        const { cron, deps } = makeCron();
        deps.pullRequestService.setApprovalReasonDeliveryFailure.mockResolvedValue(
            false,
        );
        await (cron as any).recordApprovalReasonDelivery(
            {
                organizationAndTeamData: {
                    organizationId: 'org',
                    teamId: 'team',
                },
                repository: { id: 'repo', name: 'api' },
                prNumber: 1,
            },
            {
                decision: 'approve',
                reason: 'Reason',
                occurredAt: '2026-11-10T10:00:00.000Z',
            },
            { notAfter: '2026-11-10T10:00:00.000Z' },
        );
        expect((cron as any).logger.warn).toHaveBeenCalledWith(
            expect.objectContaining({
                message: expect.stringContaining(
                    'PR missing or notice superseded',
                ),
                metadata: expect.objectContaining({
                    repositoryId: 'repo',
                    prNumber: 1,
                }),
            }),
        );
    });

    it('clears a prior delivery failure when the reason is already on the PR', async () => {
        const { cron, deps } = makeCron();
        deps.codeManagementService.getAllCommentsInPullRequest.mockResolvedValue(
            [
                {
                    id: 42,
                    body: formatApprovalReasonComment(
                        'hold',
                        'A person should review this.',
                    ),
                },
            ],
        );

        await (cron as any).postConditionalApprovalReason(
            {
                organizationAndTeamData: {
                    organizationId: 'org-1',
                    teamId: 'team-1',
                },
                repository: { id: 'repo-1', name: 'api' },
                prNumber: 7,
            },
            PlatformType.GITHUB,
            { kind: 'hold', reason: 'A person should review this.' },
        );

        expect(
            deps.codeManagementService.createIssueComment,
        ).not.toHaveBeenCalled();
        expect(
            deps.codeManagementService.updateIssueComment,
        ).not.toHaveBeenCalled();
        expect(
            deps.pullRequestService.setApprovalReasonDeliveryFailure,
        ).toHaveBeenCalledWith('org-1', 'repo-1', 7, null, {
            notAfter: expect.any(String),
        });
    });

    it('logs a context-read failure without reading the failing getter twice', async () => {
        const { cron, deps } = makeCron();
        const contextError = new Error('context unavailable');
        const getContext = jest.fn(() => {
            throw contextError;
        });

        await (cron as any).recordApprovalReasonDelivery(
            {
                get organizationAndTeamData() {
                    return getContext();
                },
                repository: { id: 'repo-1', name: 'api' },
                prNumber: 7,
            },
            null,
        );

        expect(getContext).toHaveBeenCalledTimes(1);
        expect(
            deps.pullRequestService.setApprovalReasonDeliveryFailure,
        ).not.toHaveBeenCalled();
        expect((cron as any).logger.error).toHaveBeenCalledWith(
            expect.objectContaining({ error: contextError }),
        );
    });

    it('uses the provider numeric note ID when its primary ID is opaque', async () => {
        const { cron, deps } = makeCron();
        deps.codeManagementService.getAllCommentsInPullRequest.mockResolvedValue(
            [
                {
                    id: 'opaque-id',
                    note_id: 42,
                    body: '<!-- kodus-conditional-approval -->\n**Automatic approval held:** Old reason.',
                },
            ],
        );

        await (cron as any).postConditionalApprovalReason(
            {
                organizationAndTeamData: {
                    organizationId: 'org-1',
                    teamId: 'team-1',
                },
                repository: { id: 'repo-1', name: 'api' },
                prNumber: 7,
            },
            PlatformType.GITHUB,
            { kind: 'hold', reason: 'Sensitive path needs a person.' },
        );

        expect(
            deps.codeManagementService.updateIssueComment,
        ).toHaveBeenCalledWith(
            expect.objectContaining({ commentId: 42 }),
            PlatformType.GITHUB,
        );
        expect(
            deps.codeManagementService.createIssueComment,
        ).not.toHaveBeenCalled();
    });

    it.each([
        { existing: true, operation: 'updateIssueComment' },
        { existing: false, operation: 'createIssueComment' },
    ])(
        'logs a $operation failure returned as null',
        async ({ existing, operation }) => {
            const { cron, deps } = makeCron();
            deps.codeManagementService.getAllCommentsInPullRequest.mockResolvedValue(
                existing
                    ? [
                          {
                              id: 42,
                              body: '<!-- kodus-conditional-approval -->\n**Automatic approval held:** Old reason.',
                          },
                      ]
                    : [],
            );
            deps.codeManagementService[operation].mockResolvedValue(null);

            await (cron as any).postConditionalApprovalReason(
                {
                    organizationAndTeamData: {
                        organizationId: 'org-1',
                        teamId: 'team-1',
                    },
                    repository: { id: 'repo-1', name: 'api' },
                    prNumber: 7,
                },
                PlatformType.GITHUB,
                { kind: 'hold', reason: 'A person should review this.' },
            );

            expect((cron as any).logger.warn).toHaveBeenCalledWith(
                expect.objectContaining({
                    message: 'Could not post conditional approval reason',
                    metadata: expect.objectContaining({ operation }),
                }),
            );
        },
    );

    it('bounds reason-comment lookup without posting after the lookup times out', async () => {
        jest.useFakeTimers();
        try {
            const { cron, deps } = makeCron();
            deps.codeManagementService.getAllCommentsInPullRequest.mockReturnValue(
                new Promise(() => {}),
            );

            const posting = (cron as any).postConditionalApprovalReason(
                {
                    organizationAndTeamData: {
                        organizationId: 'org-1',
                        teamId: 'team-1',
                    },
                    repository: { id: 'repo-1', name: 'api' },
                    prNumber: 7,
                },
                PlatformType.GITHUB,
                { kind: 'hold', reason: 'A person should review this.' },
            );
            await jest.advanceTimersByTimeAsync(10_000);
            await posting;

            expect(
                deps.codeManagementService.createIssueComment,
            ).not.toHaveBeenCalled();
            expect(
                deps.codeManagementService.updateIssueComment,
            ).not.toHaveBeenCalled();
            expect((cron as any).logger.warn).toHaveBeenCalledWith(
                expect.objectContaining({
                    metadata: expect.objectContaining({
                        repositoryId: 'repo-1',
                        prNumber: 7,
                        lookupTimeoutMs: 10_000,
                    }),
                }),
            );
        } finally {
            jest.useRealTimers();
        }
    });

    it('holds conditional approval when the provider status is unavailable', async () => {
        const { cron, deps } = makeCron();
        deps.automationExecutionService.findLatestExecutionByFilters.mockResolvedValue(
            {
                dataExecution: {
                    lastAnalyzedCommit: 'same-sha',
                    approvalDecision: { kind: 'approve' },
                },
            },
        );
        deps.codeManagementService.getPullRequest = jest
            .fn()
            .mockResolvedValue({
                head: { sha: 'same-sha' },
                labels: ['ready'],
                user: { login: 'alice' },
            });
        deps.codeManagementService.getReviewStatusByPullRequest.mockResolvedValue(
            null,
        );

        const result = await (cron as any).shouldApprovePR({
            organizationAndTeamData: {
                organizationId: 'org-1',
                teamId: 'team-1',
            },
            pr: makeOpenPr(77, 'repo-b'),
            codeReviewConfig: {
                pullRequestApprovalActive: true,
                approvalLabels: ['ready'],
            },
            teamAutomationId: 'team-automation-1',
        });

        expect(result).toBe(false);
        expect(
            deps.codeManagementService.checkIfPullRequestShouldBeApproved,
        ).not.toHaveBeenCalled();
    });

    it.each([
        ['head changes', { head: { sha: 'new-sha' }, labels: ['ready'] }],
        ['scope label is removed', { head: { sha: 'same-sha' }, labels: [] }],
    ])(
        'holds approval if the %s before the provider call',
        async (_, latest) => {
            const { cron, deps } = makeCron();
            deps.codeManagementService.getReviewStatusByPullRequest.mockResolvedValue(
                PullRequestReviewState.PENDING,
            );
            deps.automationExecutionService.findLatestExecutionByFilters.mockResolvedValue(
                {
                    dataExecution: {
                        lastAnalyzedCommit: 'same-sha',
                        approvalDecision: { kind: 'approve' },
                    },
                },
            );
            deps.codeManagementService.getPullRequest = jest
                .fn()
                .mockResolvedValueOnce({
                    head: { sha: 'same-sha' },
                    labels: ['ready'],
                    user: { login: 'alice' },
                })
                .mockResolvedValueOnce({
                    ...latest,
                    user: { login: 'alice' },
                });

            const result = await (cron as any).shouldApprovePR({
                organizationAndTeamData: {
                    organizationId: 'org-1',
                    teamId: 'team-1',
                },
                pr: makeOpenPr(77, 'repo-b'),
                codeReviewConfig: {
                    pullRequestApprovalActive: true,
                    approvalLabels: ['ready'],
                },
                teamAutomationId: 'team-automation-1',
            });

            expect(result).toBe(false);
            expect(
                deps.codeManagementService.getPullRequest,
            ).toHaveBeenCalledTimes(2);
            expect(
                deps.codeManagementService.getReviewStatusByPullRequest.mock
                    .invocationCallOrder[0],
            ).toBeLessThan(
                deps.codeManagementService.getPullRequest.mock
                    .invocationCallOrder[1],
            );
            expect(
                deps.codeManagementService.checkIfPullRequestShouldBeApproved,
            ).not.toHaveBeenCalled();
            expect(
                deps.codeManagementService.getAllCommentsInPullRequest,
            ).not.toHaveBeenCalled();
        },
    );

    it('holds approval if the base changes after directory policy resolution', async () => {
        const { cron, deps } = makeCron();
        deps.codeManagementService.getReviewStatusByPullRequest.mockResolvedValue(
            PullRequestReviewState.PENDING,
        );
        deps.automationExecutionService.findLatestExecutionByFilters.mockResolvedValue(
            {
                dataExecution: {
                    lastAnalyzedCommit: 'same-sha',
                    approvalDecision: { kind: 'approve' },
                },
            },
        );
        deps.codeManagementService.getPullRequest.mockResolvedValue({
            head: { sha: 'same-sha' },
            base: { sha: 'new-base' },
            labels: ['ready'],
            user: { login: 'alice' },
        });

        const result = await (cron as any).shouldApprovePR({
            organizationAndTeamData: {
                organizationId: 'org-1',
                teamId: 'team-1',
            },
            pr: makeOpenPr(77, 'repo-b'),
            codeReviewConfig: {
                pullRequestApprovalActive: true,
                approvalLabels: ['ready'],
            },
            teamAutomationId: 'team-automation-1',
            currentPullRequest: {
                head: { sha: 'same-sha' },
                base: { sha: 'old-base' },
                labels: ['ready'],
                user: { login: 'alice' },
            },
            directoryChangedPaths: ['src/auth/login.ts'],
        });

        expect(result).toBe(false);
        expect(deps.codeManagementService.getPullRequest).toHaveBeenCalledTimes(
            1,
        );
        expect(
            deps.codeManagementService.checkIfPullRequestShouldBeApproved,
        ).not.toHaveBeenCalled();
        expect(
            deps.codeManagementService.createIssueComment,
        ).toHaveBeenCalled();
    });

    it.each(['initial', 'final'])(
        'holds directory approval when the %s target commit is unavailable',
        async (missingAt) => {
            const { cron, deps } = makeCron();
            deps.automationExecutionService.findLatestExecutionByFilters.mockResolvedValue(
                {
                    dataExecution: {
                        lastAnalyzedCommit: 'same-sha',
                        approvalDecision: { kind: 'approve' },
                    },
                },
            );
            deps.codeManagementService.getReviewStatusByPullRequest.mockResolvedValue(
                PullRequestReviewState.PENDING,
            );
            deps.codeManagementService.getPullRequest.mockResolvedValue({
                head: { sha: 'same-sha' },
                base: missingAt === 'final' ? {} : { sha: 'base-1' },
                labels: ['ready'],
                user: { login: 'alice' },
            });

            const result = await (cron as any).shouldApprovePR({
                organizationAndTeamData: {
                    organizationId: 'org-1',
                    teamId: 'team-1',
                },
                pr: makeOpenPr(77, 'repo-b'),
                codeReviewConfig: {
                    pullRequestApprovalActive: true,
                    approvalLabels: ['ready'],
                },
                teamAutomationId: 'team-automation-1',
                currentPullRequest: {
                    head: { sha: 'same-sha' },
                    base: missingAt === 'initial' ? {} : { sha: 'base-1' },
                    labels: ['ready'],
                    user: { login: 'alice' },
                },
            });

            expect(result).toBe(false);
            expect(
                deps.codeManagementService.checkIfPullRequestShouldBeApproved,
            ).not.toHaveBeenCalled();
            expect(
                deps.codeManagementService.createIssueComment,
            ).toHaveBeenCalled();
        },
    );

    it('does not approve a zero-comment PR whose review was held', async () => {
        const { cron, deps } = makeCron();
        deps.codeManagementService.getPullRequest = jest.fn();
        deps.automationExecutionService.findLatestExecutionByFilters.mockResolvedValue(
            {
                dataExecution: {
                    lastAnalyzedCommit: 'same-sha',
                    approvalDecision: {
                        kind: 'hold',
                        reason: 'The review is not clean.',
                    },
                },
            },
        );

        const result = await (cron as any).shouldApprovePR({
            organizationAndTeamData: {
                organizationId: 'org-1',
                teamId: 'team-1',
            },
            pr: makeOpenPr(77, 'repo-b'),
            codeReviewConfig: {
                pullRequestApprovalActive: true,
                approvalLabels: ['ready'],
            },
            teamAutomationId: 'team-automation-1',
        });

        expect(result).toBe(false);
        expect(
            deps.codeManagementService.getPullRequest,
        ).not.toHaveBeenCalled();
    });

    it.each(['same-sha', 'new-sha'])(
        'uses the failed rerun instead of an older low judgment (head=%s)',
        async (head) => {
            const { cron, deps } = makeCron();
            const executions = [
                {
                    status: AutomationStatus.PARTIAL_ERROR,
                    dataExecution: {
                        lastAnalyzedCommit: head,
                        approvalRisk: {
                            level: 'unknown',
                            reviewedHeadSha: head,
                            reason: 'Kody could not assess risk for this PR.',
                        },
                        approvalDecision: {
                            kind: 'hold',
                            reason: 'Kody could not assess risk for the current PR head.',
                        },
                    },
                },
                {
                    status: AutomationStatus.SUCCESS,
                    dataExecution: {
                        lastAnalyzedCommit: 'same-sha',
                        approvalRisk: {
                            level: 'low',
                            reviewedHeadSha: 'same-sha',
                            reason: 'Looks safe.',
                        },
                        approvalDecision: {
                            kind: 'hold',
                            reason: 'The review is not clean.',
                        },
                    },
                },
            ];
            deps.codeManagementService.getReviewStatusByPullRequest
                .mockResolvedValueOnce(PullRequestReviewState.NONE)
                .mockResolvedValueOnce(PullRequestReviewState.APPROVED);
            // Emulate the repository's newest matching row, not a constant mock.
            deps.automationExecutionService.findLatestExecutionByFilters.mockImplementation(
                async ({ status }) =>
                    executions.find((execution) =>
                        [status].flat().includes(execution.status),
                    ),
            );
            deps.codeManagementService.getPullRequest.mockResolvedValue({
                head: { sha: head },
                user: { login: 'alice' },
            });
            deps.codeManagementService.getPullRequestReviewComments.mockResolvedValue(
                [{ id: 1, isResolved: true }],
            );
            const result = await (cron as any).shouldApprovePR({
                organizationAndTeamData: {
                    organizationId: 'org-1',
                    teamId: 'team-1',
                },
                pr: {
                    ...makeOpenPr(77, 'repo-b'),
                    suggestions: [{ comment: { id: 1 } }],
                },
                codeReviewConfig: {
                    pullRequestApprovalActive: true,
                    approvalRiskActive: true,
                },
                teamAutomationId: 'team-automation-1',
            });
            expect(result).toBe(false);
            expect(
                deps.codeManagementService.checkIfPullRequestShouldBeApproved,
            ).not.toHaveBeenCalled();
            expect(
                deps.codeManagementService.createIssueComment,
            ).toHaveBeenCalledWith(
                expect.objectContaining({
                    body: formatApprovalReasonComment(
                        'hold',
                        'Kody could not assess risk for the current PR head.',
                    ),
                }),
                PlatformType.GITLAB,
            );
        },
    );

    it.each([false, true])(
        'never makes partial reviews approvable when risk is enabled=%s',
        async (assessRisk) => {
            const { cron, deps } = makeCron();
            deps.automationExecutionService.findLatestExecutionByFilters.mockResolvedValue(
                {
                    status: AutomationStatus.PARTIAL_ERROR,
                    dataExecution: {
                        lastAnalyzedCommit: 'same-sha',
                        approvalRisk: {
                            level: 'low',
                            reviewedHeadSha: 'same-sha',
                            reason: 'Looks safe.',
                        },
                    },
                },
            );
            deps.codeManagementService.getPullRequest.mockResolvedValue({
                head: { sha: 'same-sha' },
                user: { login: 'alice' },
            });
            deps.codeManagementService.getPullRequestReviewComments.mockResolvedValue(
                [{ id: 1, isResolved: true }],
            );
            expect(
                await (cron as any).shouldApprovePR({
                    organizationAndTeamData: {
                        organizationId: 'org-1',
                        teamId: 'team-1',
                    },
                    pr: {
                        ...makeOpenPr(77, 'repo-b'),
                        suggestions: [{ comment: { id: 1 } }],
                    },
                    codeReviewConfig: {
                        pullRequestApprovalActive: true,
                        approvalRiskActive: assessRisk,
                    },
                    teamAutomationId: 'team-automation-1',
                }),
            ).toBe(false);
            expect(
                deps.codeManagementService.checkIfPullRequestShouldBeApproved,
            ).not.toHaveBeenCalled();
        },
    );

    it('holds cron approval when the saved risk assessment is stale', async () => {
        const { cron, deps } = makeCron();
        deps.automationExecutionService.findLatestExecutionByFilters.mockResolvedValue(
            {
                dataExecution: {
                    lastAnalyzedCommit: 'same-sha',
                    approvalRisk: {
                        level: 'low',
                        reason: 'Looks safe.',
                        reviewedHeadSha: 'old-sha',
                    },
                },
            },
        );
        deps.codeManagementService.getPullRequest = jest
            .fn()
            .mockResolvedValue({
                head: { sha: 'same-sha' },
                user: { login: 'alice' },
            });

        const result = await (cron as any).shouldApprovePR({
            organizationAndTeamData: {
                organizationId: 'org-1',
                teamId: 'team-1',
            },
            pr: makeOpenPr(77, 'repo-b'),
            codeReviewConfig: {
                pullRequestApprovalActive: true,
                approvalRiskActive: true,
            },
            teamAutomationId: 'team-automation-1',
        });

        expect(result).toBe(false);
        expect(
            deps.codeManagementService.checkIfPullRequestShouldBeApproved,
        ).not.toHaveBeenCalled();
    });

    it('ignores a stale risk assessment when risk approval is disabled', async () => {
        const { cron, deps } = makeCron();
        deps.automationExecutionService.findLatestExecutionByFilters.mockResolvedValue(
            {
                dataExecution: {
                    lastAnalyzedCommit: 'same-sha',
                    approvalRisk: {
                        level: 'low',
                        reason: 'Looks safe.',
                        reviewedHeadSha: 'old-sha',
                    },
                },
            },
        );
        deps.codeManagementService.getPullRequest = jest
            .fn()
            .mockResolvedValue({
                head: { sha: 'same-sha' },
                user: { login: 'alice' },
            });
        deps.codeManagementService.getPullRequestReviewComments.mockResolvedValue(
            [{ id: 1, isResolved: true }],
        );

        const result = await (cron as any).shouldApprovePR({
            organizationAndTeamData: {
                organizationId: 'org-1',
                teamId: 'team-1',
            },
            pr: {
                ...makeOpenPr(77, 'repo-b'),
                suggestions: [{ comment: { id: 1 } }],
            },
            codeReviewConfig: {
                pullRequestApprovalActive: true,
                approvalRiskActive: false,
            },
            teamAutomationId: 'team-automation-1',
        });

        expect(result).toBe(true);
        expect(
            deps.codeManagementService.checkIfPullRequestShouldBeApproved,
        ).toHaveBeenCalledTimes(1);
    });

    it('rechecks sensitive paths against live files before cron approval', async () => {
        const { cron, deps } = makeCron();
        deps.automationExecutionService.findLatestExecutionByFilters.mockResolvedValue(
            {
                dataExecution: { lastAnalyzedCommit: 'same-sha' },
            },
        );
        deps.codeManagementService.getPullRequest = jest
            .fn()
            .mockResolvedValue({
                head: { sha: 'same-sha' },
                base: { sha: 'base-1' },
                user: { login: 'alice' },
            });
        deps.codeManagementService.getFilesByPullRequestId = jest
            .fn()
            .mockResolvedValue([{ filename: 'src/auth/login.ts' }]);

        const result = await (cron as any).shouldApprovePR({
            organizationAndTeamData: {
                organizationId: 'org-1',
                teamId: 'team-1',
            },
            pr: {
                ...makeOpenPr(77, 'repo-b'),
                suggestions: [{ comment: { id: 1 } }],
            },
            codeReviewConfig: {
                pullRequestApprovalActive: true,
                approvalSensitivePaths: ['src/auth/**'],
            },
            teamAutomationId: 'team-automation-1',
        });

        expect(result).toBe(false);
        expect(
            deps.codeManagementService.getFilesByPullRequestId,
        ).toHaveBeenCalledWith(
            expect.objectContaining({
                headSha: 'same-sha',
                baseSha: 'base-1',
            }),
            expect.anything(),
        );
        expect(
            deps.codeManagementService.checkIfPullRequestShouldBeApproved,
        ).not.toHaveBeenCalled();
    });

    it.each([
        ['missing', null],
        ['empty', []],
        ['pathless', [{ filename: undefined }]],
    ])(
        'holds and explains an %s sensitive-path file list',
        async (_label, files) => {
            const { cron, deps } = makeCron();
            deps.automationExecutionService.findLatestExecutionByFilters.mockResolvedValue(
                { dataExecution: { lastAnalyzedCommit: 'same-sha' } },
            );
            deps.codeManagementService.getPullRequest.mockResolvedValue({
                head: { sha: 'same-sha' },
                user: { login: 'alice' },
            });
            deps.codeManagementService.getFilesByPullRequestId.mockResolvedValue(
                files,
            );

            const result = await (cron as any).shouldApprovePR({
                organizationAndTeamData: {
                    organizationId: 'org-1',
                    teamId: 'team-1',
                },
                pr: {
                    ...makeOpenPr(77, 'repo-b'),
                    suggestions: [{ comment: { id: 1 } }],
                },
                codeReviewConfig: {
                    pullRequestApprovalActive: true,
                    approvalSensitivePaths: ['src/auth/**'],
                },
                teamAutomationId: 'team-automation-1',
            });

            expect(result).toBe(false);
            expect(
                deps.codeManagementService.checkIfPullRequestShouldBeApproved,
            ).not.toHaveBeenCalled();
            expect(
                deps.codeManagementService.createIssueComment,
            ).toHaveBeenCalledWith(
                expect.objectContaining({
                    body: expect.stringContaining(
                        'incomplete changed-file list',
                    ),
                }),
                PlatformType.GITLAB,
            );
        },
    );

    it('holds and explains a sensitive-path file lookup failure', async () => {
        const { cron, deps } = makeCron();
        deps.automationExecutionService.findLatestExecutionByFilters.mockResolvedValue(
            { dataExecution: { lastAnalyzedCommit: 'same-sha' } },
        );
        deps.codeManagementService.getPullRequest.mockResolvedValue({
            head: { sha: 'same-sha' },
            user: { login: 'alice' },
        });
        deps.codeManagementService.getFilesByPullRequestId.mockRejectedValue(
            new Error('provider unavailable'),
        );

        const result = await (cron as any).shouldApprovePR({
            organizationAndTeamData: {
                organizationId: 'org-1',
                teamId: 'team-1',
            },
            pr: {
                ...makeOpenPr(77, 'repo-b'),
                suggestions: [{ comment: { id: 1 } }],
            },
            codeReviewConfig: {
                pullRequestApprovalActive: true,
                approvalSensitivePaths: ['src/auth/**'],
            },
            teamAutomationId: 'team-automation-1',
        });

        expect(result).toBe(false);
        expect(
            deps.codeManagementService.checkIfPullRequestShouldBeApproved,
        ).not.toHaveBeenCalled();
        expect(
            deps.codeManagementService.createIssueComment,
        ).toHaveBeenCalledWith(
            expect.objectContaining({
                body: expect.stringContaining('could not be verified'),
            }),
            PlatformType.GITLAB,
        );
    });

    it('reuses the verified directory file list for sensitive-path approval', async () => {
        const { cron, deps } = makeCron();
        deps.automationExecutionService.findLatestExecutionByFilters.mockResolvedValue(
            { dataExecution: { lastAnalyzedCommit: 'same-sha' } },
        );
        const currentPullRequest = {
            head: { sha: 'same-sha' },
            base: { sha: 'base-sha' },
            user: { login: 'alice' },
        };
        deps.codeManagementService.getPullRequest.mockResolvedValue(
            currentPullRequest,
        );

        const result = await (cron as any).shouldApprovePR({
            organizationAndTeamData: {
                organizationId: 'org-1',
                teamId: 'team-1',
            },
            pr: {
                ...makeOpenPr(77, 'repo-b'),
                suggestions: [{ comment: { id: 1 } }],
            },
            codeReviewConfig: {
                pullRequestApprovalActive: true,
                approvalSensitivePaths: ['src/auth/**'],
            },
            teamAutomationId: 'team-automation-1',
            currentPullRequest,
            directoryChangedPaths: ['src/auth/login.ts'],
        });

        expect(result).toBe(false);
        expect(
            deps.codeManagementService.getFilesByPullRequestId,
        ).not.toHaveBeenCalled();
        expect(
            deps.codeManagementService.checkIfPullRequestShouldBeApproved,
        ).not.toHaveBeenCalled();
        expect(
            deps.codeManagementService.createIssueComment,
        ).toHaveBeenCalledWith(
            expect.objectContaining({
                body: expect.stringContaining('src/auth/login.ts'),
            }),
            PlatformType.GITLAB,
        );
    });

    it('does not process a PR when the same repository+PR has in-progress execution', async () => {
        const { cron, deps } = makeCron();

        deps.automationExecutionService.findEligiblePullRequestRefsForApprovalByPeriodAndTeamAutomationId.mockResolvedValue(
            [],
        );

        const shouldApproveSpy = jest
            .spyOn(cron as any, 'shouldApprovePR')
            .mockResolvedValue(false);

        await cron.runAll();

        expect(
            deps.pullRequestService.findPullRequestsWithDeliveredSuggestions,
        ).not.toHaveBeenCalled();
        expect(shouldApproveSpy).not.toHaveBeenCalled();
        expect(deps.lock.release).toHaveBeenCalledTimes(1);
    });

    it('does not suppress successful execution when PR number matches but repository differs', async () => {
        const { cron, deps } = makeCron();

        deps.automationExecutionService.findEligiblePullRequestRefsForApprovalByPeriodAndTeamAutomationId.mockResolvedValue(
            [{ repositoryId: 'repo-b', pullRequestNumber: 123 }],
        );

        deps.pullRequestService.findPullRequestsWithDeliveredSuggestions.mockResolvedValue(
            [makeOpenPr(123, 'repo-b')],
        );

        const shouldApproveSpy = jest
            .spyOn(cron as any, 'shouldApprovePR')
            .mockResolvedValue(false);

        await cron.runAll();

        expect(
            deps.pullRequestService.findPullRequestsWithDeliveredSuggestions,
        ).toHaveBeenCalledWith('org-1', [123], expect.anything(), [
            { repositoryId: 'repo-b', number: 123 },
        ]);
        expect(shouldApproveSpy).toHaveBeenCalledTimes(1);
        expect(shouldApproveSpy).toHaveBeenCalledWith(
            expect.objectContaining({
                pr: expect.objectContaining({
                    number: 123,
                    repository: expect.objectContaining({ id: 'repo-b' }),
                }),
            }),
        );
    });

    it('final check blocks approval when an in-progress execution exists for the same team/repo/PR', async () => {
        const { cron, deps } = makeCron();

        deps.codeManagementService.getPullRequestReviewComments.mockResolvedValue(
            [{ id: 'c-1', body: 'Looks good', isResolved: true }],
        );

        deps.automationExecutionService.find.mockResolvedValue([
            { uuid: 'exec-1' },
        ]);

        const result = await (cron as any).shouldApprovePR({
            organizationAndTeamData: {
                organizationId: 'org-1',
                teamId: 'team-1',
            },
            pr: {
                ...makeOpenPr(77, 'repo-b'),
                suggestions: [{ comment: { id: 'c-1' } }],
            },
            codeReviewConfig: {
                configLevel: 'repository',
            },
            teamAutomationId: 'team-automation-1',
        });

        expect(result).toBe(false);
        expect(deps.automationExecutionService.find).toHaveBeenCalledWith({
            teamAutomation: { uuid: 'team-automation-1' },
            pullRequestNumber: 77,
            repositoryId: 'repo-b',
            status: AutomationStatus.IN_PROGRESS,
        });
        expect(
            deps.codeManagementService.checkIfPullRequestShouldBeApproved,
        ).not.toHaveBeenCalled();
    });
    // getConfig depends only on the repository here, yet ran once per open PR —
    // every 2 minutes, each call re-reading kodus-config.yml from the provider
    // (10k Bitbucket 404s + 429s/day from one org with 3 repos).
    it('resolves the repository config once per repository, not once per PR', async () => {
        const { cron, deps } = makeCron();

        deps.automationExecutionService.findEligiblePullRequestRefsForApprovalByPeriodAndTeamAutomationId.mockResolvedValue(
            [
                { repositoryId: 'repo-a', pullRequestNumber: 1 },
                { repositoryId: 'repo-a', pullRequestNumber: 2 },
                { repositoryId: 'repo-a', pullRequestNumber: 3 },
                { repositoryId: 'repo-b', pullRequestNumber: 4 },
            ],
        );
        deps.pullRequestService.findPullRequestsWithDeliveredSuggestions.mockResolvedValue(
            [
                makeOpenPr(1, 'repo-a'),
                makeOpenPr(2, 'repo-a'),
                makeOpenPr(3, 'repo-a'),
                makeOpenPr(4, 'repo-b'),
            ],
        );
        const shouldApproveSpy = jest
            .spyOn(cron as any, 'shouldApprovePR')
            .mockResolvedValue(false);

        await cron.runAll();

        expect(deps.codeBaseConfigService.getConfig).toHaveBeenCalledTimes(2);
        expect(shouldApproveSpy).toHaveBeenCalledTimes(4);
        for (const [args] of shouldApproveSpy.mock.calls as any[]) {
            expect(args.codeReviewConfig).toEqual({
                pullRequestApprovalActive: true,
            });
        }
    });

    it('reads each repository through the Git connection listing it', async () => {
        const { cron, deps } = makeCron();
        const connections: Record<string, string> = {
            'repo-a': 'conn-a',
            'repo-b': 'conn-b',
        };
        deps.codeManagementService.connectionIdFor.mockImplementation(
            async (_workspace, repository) => connections[repository.id],
        );
        deps.automationExecutionService.findEligiblePullRequestRefsForApprovalByPeriodAndTeamAutomationId.mockResolvedValue(
            [
                { repositoryId: 'repo-a', pullRequestNumber: 1 },
                { repositoryId: 'repo-a', pullRequestNumber: 2 },
                { repositoryId: 'repo-b', pullRequestNumber: 3 },
            ],
        );
        deps.pullRequestService.findPullRequestsWithDeliveredSuggestions.mockResolvedValue(
            [
                makeOpenPr(1, 'repo-a'),
                makeOpenPr(2, 'repo-a'),
                makeOpenPr(3, 'repo-b'),
            ],
        );
        const shouldApproveSpy = jest
            .spyOn(cron as any, 'shouldApprovePR')
            .mockResolvedValue(false);

        await cron.runAll();

        expect(deps.codeBaseConfigService.getConfig).toHaveBeenCalledWith(
            {
                organizationId: 'org-1',
                teamId: 'team-1',
                integrationId: 'conn-a',
            },
            { id: 'repo-a', name: 'Repo A' },
            [],
        );
        expect(deps.codeBaseConfigService.getConfig).toHaveBeenCalledWith(
            {
                organizationId: 'org-1',
                teamId: 'team-1',
                integrationId: 'conn-b',
            },
            { id: 'repo-b', name: 'Repo B' },
            [],
        );
        const scopes = (shouldApproveSpy.mock.calls as any[]).map(
            ([args]) =>
                `${args.pr.number}:${args.organizationAndTeamData.integrationId}`,
        );
        expect(scopes.sort()).toEqual(['1:conn-a', '2:conn-a', '3:conn-b']);
        expect(
            deps.codeManagementService.connectionIdFor,
        ).toHaveBeenCalledTimes(2);
    });

    it('discovers zero-suggestion PRs when approval labels come from kodus-config.yml', async () => {
        const { cron, deps } = makeCron();
        deps.automationExecutionService.findEligiblePullRequestRefsForApprovalByPeriodAndTeamAutomationId.mockResolvedValue(
            [
                {
                    repositoryId: 'repo-a',
                    pullRequestNumber: 7,
                    mayAllowNoComments: true,
                },
                {
                    repositoryId: 'repo-b',
                    pullRequestNumber: 8,
                    mayAllowNoComments: false,
                },
            ],
        );
        deps.pullRequestService.findPullRequestsWithoutDeliveredSuggestionsForApproval.mockResolvedValue(
            [makeOpenPr(7, 'repo-a')],
        );
        deps.codeBaseConfigService.getConfig.mockResolvedValue({
            pullRequestApprovalActive: true,
            approvalLabels: ['ready'],
        });
        const shouldApproveSpy = jest
            .spyOn(cron as any, 'shouldApprovePR')
            .mockResolvedValue(false);

        await cron.runAll();

        expect(
            deps.pullRequestService
                .findPullRequestsWithoutDeliveredSuggestionsForApproval,
        ).toHaveBeenCalledWith(
            'org-1',
            [
                expect.objectContaining({
                    repositoryId: 'repo-a',
                    pullRequestNumber: 7,
                }),
            ],
            PullRequestState.OPENED,
        );
        expect(shouldApproveSpy).toHaveBeenCalledWith(
            expect.objectContaining({
                codeReviewConfig: expect.objectContaining({
                    approvalLabels: ['ready'],
                }),
            }),
        );
    });

    it('resolves directory policy from each PR complete file list', async () => {
        const { cron, deps } = makeCron();
        deps.parametersService.findOne.mockResolvedValue({
            team: { uuid: 'team-1' },
            configValue: {
                repositories: [
                    {
                        id: 'repo-a',
                        name: 'Repo A',
                        directories: [{ path: 'src/auth', configs: {} }],
                    },
                ],
            },
        });
        deps.automationExecutionService.findEligiblePullRequestRefsForApprovalByPeriodAndTeamAutomationId.mockResolvedValue(
            [
                { repositoryId: 'repo-a', pullRequestNumber: 1 },
                { repositoryId: 'repo-a', pullRequestNumber: 2 },
            ],
        );
        deps.pullRequestService.findPullRequestsWithDeliveredSuggestions.mockResolvedValue(
            [makeOpenPr(1, 'repo-a'), makeOpenPr(2, 'repo-a')],
        );
        deps.codeManagementService.getFilesByPullRequestId.mockImplementation(
            async ({ prNumber }) => [
                { filename: `src/auth/file-${prNumber}.ts` },
            ],
        );
        const shouldApprove = jest
            .spyOn(cron as any, 'shouldApprovePR')
            .mockResolvedValue(false);

        await cron.runAll();

        expect(
            deps.automationExecutionService.findLatestExecutionByFilters,
        ).toHaveBeenCalledWith(
            expect.objectContaining({
                status: [
                    AutomationStatus.SUCCESS,
                    AutomationStatus.PARTIAL_ERROR,
                ],
            }),
        );
        expect(deps.codeBaseConfigService.getConfig).toHaveBeenCalledTimes(2);
        expect(deps.codeBaseConfigService.getConfig).toHaveBeenCalledWith(
            expect.anything(),
            expect.objectContaining({ id: 'repo-a' }),
            [{ filename: 'src/auth/file-1.ts' }],
        );
        expect(deps.codeBaseConfigService.getConfig).toHaveBeenCalledWith(
            expect.anything(),
            expect.objectContaining({ id: 'repo-a' }),
            [{ filename: 'src/auth/file-2.ts' }],
        );
        expect(shouldApprove).toHaveBeenCalledWith(
            expect.objectContaining({
                directoryChangedPaths: ['src/auth/file-1.ts'],
            }),
        );
        expect(shouldApprove).toHaveBeenCalledWith(
            expect.objectContaining({
                directoryChangedPaths: ['src/auth/file-2.ts'],
            }),
        );
    });

    it('reuses directory file paths until the reviewed head changes', async () => {
        const { cron, deps } = makeCron();
        deps.codeManagementService.getPullRequest
            .mockResolvedValueOnce({ head: { sha: 'head-1' } })
            .mockResolvedValueOnce({ head: { sha: 'head-1' } })
            .mockResolvedValueOnce({ head: { sha: 'head-2' } });
        deps.parametersService.findOne.mockResolvedValue({
            team: { uuid: 'team-1' },
            configValue: {
                repositories: [
                    {
                        id: 'repo-a',
                        name: 'Repo A',
                        directories: [{ path: 'src/auth', configs: {} }],
                    },
                ],
            },
        });
        deps.automationExecutionService.findEligiblePullRequestRefsForApprovalByPeriodAndTeamAutomationId.mockResolvedValue(
            [{ repositoryId: 'repo-a', pullRequestNumber: 1 }],
        );
        deps.pullRequestService.findPullRequestsWithDeliveredSuggestions.mockResolvedValue(
            [makeOpenPr(1, 'repo-a')],
        );
        deps.automationExecutionService.findLatestExecutionByFilters
            .mockResolvedValueOnce({
                dataExecution: { lastAnalyzedCommit: 'head-1' },
            })
            .mockResolvedValueOnce({
                dataExecution: { lastAnalyzedCommit: 'head-1' },
            })
            .mockResolvedValueOnce({
                dataExecution: { lastAnalyzedCommit: 'head-2' },
            });
        deps.codeManagementService.getFilesByPullRequestId.mockResolvedValue([
            { filename: 'src/auth/session.ts' },
        ]);
        jest.spyOn(cron as any, 'shouldApprovePR').mockResolvedValue(false);

        await cron.runAll();
        await cron.runAll();
        expect(
            deps.codeManagementService.getFilesByPullRequestId,
        ).toHaveBeenCalledTimes(1);

        await cron.runAll();
        expect(
            deps.codeManagementService.getFilesByPullRequestId,
        ).toHaveBeenCalledTimes(2);
    });

    it('does not resolve directory policy from files when the live PR has no head', async () => {
        const { cron, deps } = makeCron();
        deps.parametersService.findOne.mockResolvedValue({
            team: { uuid: 'team-1' },
            configValue: {
                repositories: [
                    {
                        id: 'repo-a',
                        name: 'Repo A',
                        directories: [{ path: 'src/auth', configs: {} }],
                    },
                ],
            },
        });
        deps.automationExecutionService.findEligiblePullRequestRefsForApprovalByPeriodAndTeamAutomationId.mockResolvedValue(
            [{ repositoryId: 'repo-a', pullRequestNumber: 1 }],
        );
        deps.pullRequestService.findPullRequestsWithDeliveredSuggestions.mockResolvedValue(
            [makeOpenPr(1, 'repo-a')],
        );
        deps.automationExecutionService.findLatestExecutionByFilters.mockResolvedValue(
            { dataExecution: { lastAnalyzedCommit: 'head-1' } },
        );
        deps.codeManagementService.getPullRequest.mockResolvedValue(undefined);

        await cron.runAll();

        expect(
            deps.codeManagementService.getFilesByPullRequestId,
        ).not.toHaveBeenCalled();
        expect(deps.codeBaseConfigService.getConfig).not.toHaveBeenCalled();
        expect(
            deps.codeManagementService.createIssueComment,
        ).toHaveBeenCalledWith(
            expect.objectContaining({
                body: expect.stringContaining(
                    'source commit could not be verified',
                ),
            }),
            PlatformType.GITLAB,
        );
    });

    it('reuses directory files across TTL only while both head and base are unchanged', async () => {
        const now = jest.spyOn(Date, 'now').mockReturnValue(0);
        try {
            const { cron, deps } = makeCron();
            deps.parametersService.findOne.mockResolvedValue({
                team: { uuid: 'team-1' },
                configValue: {
                    repositories: [
                        {
                            id: 'repo-a',
                            name: 'Repo A',
                            directories: [{ path: 'src/auth', configs: {} }],
                        },
                    ],
                },
            });
            deps.automationExecutionService.findEligiblePullRequestRefsForApprovalByPeriodAndTeamAutomationId.mockResolvedValue(
                [{ repositoryId: 'repo-a', pullRequestNumber: 1 }],
            );
            deps.pullRequestService.findPullRequestsWithDeliveredSuggestions.mockResolvedValue(
                [makeOpenPr(1, 'repo-a')],
            );
            deps.automationExecutionService.findLatestExecutionByFilters.mockResolvedValue(
                { dataExecution: { lastAnalyzedCommit: 'head-1' } },
            );
            deps.codeManagementService.getPullRequest
                .mockResolvedValueOnce({
                    head: { sha: 'head-1' },
                    base: { sha: 'base-1' },
                })
                .mockResolvedValueOnce({
                    head: { sha: 'head-1' },
                    base: { sha: 'base-1' },
                })
                .mockResolvedValueOnce({
                    head: { sha: 'head-1' },
                    base: { sha: 'base-2' },
                })
                .mockResolvedValueOnce({
                    head: { sha: 'head-2' },
                    base: { sha: 'base-2' },
                });
            deps.codeManagementService.getFilesByPullRequestId.mockResolvedValue(
                [{ filename: 'src/auth/session.ts' }],
            );
            const shouldApprove = jest
                .spyOn(cron as any, 'shouldApprovePR')
                .mockResolvedValue(false);

            await cron.runAll();
            now.mockReturnValue(11 * 60 * 1000);
            await cron.runAll();
            expect(
                deps.codeManagementService.getFilesByPullRequestId,
            ).toHaveBeenCalledTimes(1);

            await cron.runAll();
            expect(
                deps.codeManagementService.getFilesByPullRequestId,
            ).toHaveBeenCalledTimes(2);
            expect(
                deps.codeManagementService.getFilesByPullRequestId,
            ).toHaveBeenNthCalledWith(
                2,
                expect.objectContaining({
                    headSha: 'head-1',
                    baseSha: 'base-2',
                }),
                expect.anything(),
            );
            expect(
                deps.codeManagementService.getPullRequest,
            ).toHaveBeenCalledTimes(3);
            expect(shouldApprove).toHaveBeenLastCalledWith(
                expect.objectContaining({
                    currentPullRequest: expect.objectContaining({
                        base: { sha: 'base-2' },
                    }),
                }),
            );

            await cron.runAll();
            expect(
                deps.codeManagementService.getFilesByPullRequestId,
            ).toHaveBeenCalledTimes(2);
            expect(shouldApprove).toHaveBeenCalledTimes(3);
        } finally {
            now.mockRestore();
        }
    });

    it('stops approval when the directory file lookup stalls', async () => {
        jest.useFakeTimers();
        try {
            const { cron, deps } = makeCron();
            deps.parametersService.findOne.mockResolvedValue({
                team: { uuid: 'team-1' },
                configValue: {
                    repositories: [
                        {
                            id: 'repo-a',
                            name: 'Repo A',
                            directories: [{ path: 'src/auth', configs: {} }],
                        },
                    ],
                },
            });
            deps.automationExecutionService.findEligiblePullRequestRefsForApprovalByPeriodAndTeamAutomationId.mockResolvedValue(
                [{ repositoryId: 'repo-a', pullRequestNumber: 1 }],
            );
            deps.pullRequestService.findPullRequestsWithDeliveredSuggestions.mockResolvedValue(
                [makeOpenPr(1, 'repo-a')],
            );
            deps.codeManagementService.getFilesByPullRequestId.mockReturnValue(
                new Promise(() => {}),
            );
            const shouldApprove = jest.spyOn(cron as any, 'shouldApprovePR');

            const run = cron.runAll();
            await jest.advanceTimersByTimeAsync(10_000);
            await run;

            expect(shouldApprove).not.toHaveBeenCalled();
            expect(deps.distributedLockService.acquire).toHaveBeenCalled();
            expect(
                deps.codeManagementService.createIssueComment,
            ).toHaveBeenCalledWith(
                expect.objectContaining({
                    body: expect.stringContaining(
                        'timed out while loading changed files',
                    ),
                }),
                PlatformType.GITLAB,
            );
        } finally {
            jest.useRealTimers();
        }
    });

    it.each([
        ['empty', [], 'returned no changed files'],
        ['missing', null, 'returned no changed files'],
        ['pathless', [{ filename: undefined }], 'did not return a path'],
    ])(
        'explains why approval is held when the provider returns %s files',
        async (_label, files, reason) => {
            const { cron, deps } = makeCron();
            deps.parametersService.findOne.mockResolvedValue({
                team: { uuid: 'team-1' },
                configValue: {
                    repositories: [
                        {
                            id: 'repo-a',
                            name: 'Repo A',
                            directories: [{ path: 'src/auth', configs: {} }],
                        },
                    ],
                },
            });
            deps.automationExecutionService.findEligiblePullRequestRefsForApprovalByPeriodAndTeamAutomationId.mockResolvedValue(
                [{ repositoryId: 'repo-a', pullRequestNumber: 1 }],
            );
            deps.pullRequestService.findPullRequestsWithDeliveredSuggestions.mockResolvedValue(
                [makeOpenPr(1, 'repo-a')],
            );
            deps.codeManagementService.getFilesByPullRequestId.mockResolvedValue(
                files,
            );
            const shouldApprove = jest.spyOn(cron as any, 'shouldApprovePR');

            await cron.runAll();

            expect(shouldApprove).not.toHaveBeenCalled();
            expect(deps.codeBaseConfigService.getConfig).not.toHaveBeenCalled();
            expect(
                deps.codeManagementService.createIssueComment,
            ).toHaveBeenCalledWith(
                expect.objectContaining({
                    body: expect.stringContaining(reason),
                }),
                PlatformType.GITLAB,
            );
        },
    );

    it("approves none of a repository's PRs when its config turns approval off", async () => {
        const { cron, deps } = makeCron();

        deps.codeBaseConfigService.getConfig.mockResolvedValue({
            pullRequestApprovalActive: false,
        });
        deps.automationExecutionService.findEligiblePullRequestRefsForApprovalByPeriodAndTeamAutomationId.mockResolvedValue(
            [
                { repositoryId: 'repo-a', pullRequestNumber: 1 },
                { repositoryId: 'repo-a', pullRequestNumber: 2 },
            ],
        );
        deps.pullRequestService.findPullRequestsWithDeliveredSuggestions.mockResolvedValue(
            [makeOpenPr(1, 'repo-a'), makeOpenPr(2, 'repo-a')],
        );
        const shouldApproveSpy = jest
            .spyOn(cron as any, 'shouldApprovePR')
            .mockResolvedValue(false);

        await cron.runAll();

        expect(deps.codeBaseConfigService.getConfig).toHaveBeenCalledTimes(1);
        expect(shouldApproveSpy).not.toHaveBeenCalled();
        expect(
            deps.codeManagementService.checkIfPullRequestShouldBeApproved,
        ).not.toHaveBeenCalled();
    });
    function useRealConfig(
        deps: ReturnType<typeof makeCron>['deps'],
        configs: object,
        directories: any[] = [],
    ) {
        const stored = {
            configs,
            repositories: [
                {
                    id: 'repo-a',
                    name: 'Repo A',
                    configs: { kodusConfigFileOverridesWebPreferences: false },
                    directories,
                },
            ],
        };
        deps.parametersService.findOne.mockResolvedValue({
            team: { uuid: 'team-1' },
            configValue: stored,
        });
        Object.assign(deps.codeManagementService, {
            verifyConnection: async () => ({
                hasConnection: true,
                isSetupComplete: true,
            }),
            getDefaultBranch: async () => 'main',
        });
        deps.parametersService.findByKey = jest.fn(async () => null);
        const base = new CodeBaseConfigService(
            {} as any,
            {} as any,
            {} as any,
            deps.parametersService,
            {
                findByOrganizationId: async () => null,
                findLiveRulesByOrganizationId: async () => null,
                syncRulesWithPlanLimit: async () => null,
            } as any,
            {} as any,
            deps.codeManagementService,
            {
                filterKodyRules: () => ({ standardRules: [], memoryRules: [] }),
            } as any,
            { shouldLimitResources: async () => false } as any,
            {} as any,
        );
        deps.codeBaseConfigService.getConfig.mockImplementation(
            base.getConfig.bind(base),
        );
        return base;
    }

    it('continues a pre-deploy legacy execution after delivered threads are resolved using real migrated config', async () => {
        const { cron, deps } = makeCron();
        const base = useRealConfig(deps, { pullRequestApprovalActive: true });
        const config = await base.getConfig(
            { organizationId: 'org-1', teamId: 'team-1' },
            { id: 'repo-a', name: 'Repo A' },
            [],
        );
        expect(config.approvalPolicies).toHaveLength(1);
        deps.automationExecutionService.findLatestExecutionByFilters.mockResolvedValue(
            {
                status: AutomationStatus.SUCCESS,
                dataExecution: { lastAnalyzedCommit: { sha: 'head' } },
            },
        );
        deps.codeManagementService.getPullRequest.mockResolvedValue({
            head: { sha: 'head' },
        });
        deps.codeManagementService.getPullRequestReviewComments.mockResolvedValue(
            [{ id: 'c1', isResolved: true }],
        );
        expect(
            await (cron as any).shouldApprovePR({
                organizationAndTeamData: {
                    organizationId: 'org-1',
                    teamId: 'team-1',
                },
                pr: {
                    ...makeOpenPr(1, 'repo-a'),
                    suggestions: [{ comment: { id: 'c1' } }],
                },
                codeReviewConfig: config,
                teamAutomationId: 'team-automation-1',
            }),
        ).toBe(true);
        expect(deps.approvalPolicies.evaluate).not.toHaveBeenCalled();
    });

    async function legacyRiskCase(level: string, independent: boolean) {
        const { cron, deps } = makeCron();
        const base = useRealConfig(deps, {
            pullRequestApprovalActive: true,
            approvalRiskActive: true,
            ...(independent ? { riskAssessmentActive: true } : {}),
        });
        const config = await base.getConfig(
            { organizationId: 'org-1', teamId: 'team-1' },
            { id: 'repo-a', name: 'Repo A' },
            [],
        );
        deps.automationExecutionService.findLatestExecutionByFilters.mockResolvedValue(
            {
                status: AutomationStatus.SUCCESS,
                dataExecution: {
                    lastAnalyzedCommit: { sha: 'head' },
                    approvalRisk: {
                        level,
                        reviewedHeadSha: 'head',
                        reason: 'Old risk judgment.',
                    },
                },
            },
        );
        deps.codeManagementService.getPullRequest.mockResolvedValue({
            head: { sha: 'head' },
            base: { sha: 'base' },
        });
        deps.codeManagementService.getPullRequestReviewComments.mockResolvedValue(
            [{ id: 'c1', isResolved: true }],
        );
        deps.codeManagementService.getReviewStatusByPullRequest
            .mockResolvedValueOnce(PullRequestReviewState.PENDING)
            .mockResolvedValue(PullRequestReviewState.APPROVED);
        const input = {
            organizationAndTeamData: {
                organizationId: 'org-1',
                teamId: 'team-1',
            },
            pr: {
                ...makeOpenPr(1, 'repo-a'),
                suggestions: [{ comment: { id: 'c1' } }],
            },
            codeReviewConfig: config,
            teamAutomationId: 'team-automation-1',
        };
        return {
            cron,
            deps,
            input,
            run: () => (cron as any).shouldApprovePR(input),
        };
    }

    it.each([
        ['low', false, true],
        ['high', false, false],
        ['unknown', false, false],
        ['low', true, false],
    ])(
        'preserves old risk judgments only for unchanged legacy activation (%s, independent=%s)',
        async (level, independent, expected) => {
            const { run } = await legacyRiskCase(
                level as string,
                independent as boolean,
            );
            expect(await run()).toBe(expected);
        },
    );

    it('rejects a target-branch change during the final legacy approval check', async () => {
        const { deps, run } = await legacyRiskCase('low', false);
        const execution =
            await deps.automationExecutionService.findLatestExecutionByFilters();
        execution.dataExecution.approvalDecision = {
            kind: 'approve',
            reviewedHeadSha: 'head',
            reviewedBaseSha: 'base',
        };
        deps.codeManagementService.getPullRequest
            .mockResolvedValueOnce({
                head: { sha: 'head' },
                base: { sha: 'base' },
            })
            .mockResolvedValue({
                head: { sha: 'head' },
                base: { sha: 'moved-base' },
            });
        expect(await run()).toBe(false);
        expect(
            deps.codeManagementService.checkIfPullRequestShouldBeApproved,
        ).not.toHaveBeenCalled();
    });

    it('records a legacy approval notice failure against the confirmed snapshot and pre-I/O attempt time', async () => {
        const startedAt = '2026-11-10T19:00:00.000Z';
        jest.useFakeTimers({ now: new Date(startedAt) });
        try {
            const { deps, run } = await legacyRiskCase('low', false);
            deps.codeManagementService.checkIfPullRequestShouldBeApproved.mockImplementation(
                async () => {
                    jest.setSystemTime(new Date('2026-11-10T19:00:10.000Z'));
                },
            );
            deps.codeManagementService.createIssueComment.mockRejectedValue(
                new Error('Notice failed'),
            );
            await run();
            expect(
                deps.codeManagementService.checkIfPullRequestShouldBeApproved,
            ).toHaveBeenCalledTimes(1);
            expect(
                deps.pullRequestService.setApprovalReasonDeliveryFailure,
            ).toHaveBeenCalledWith(
                expect.anything(),
                'repo-a',
                1,
                expect.objectContaining({
                    decision: 'approve',
                    occurredAt: startedAt,
                    reviewedHeadSha: 'head',
                    reviewedBaseSha: 'base',
                }),
                { notAfter: startedAt },
            );
        } finally {
            jest.useRealTimers();
        }
    });

    it('uses a shared risk veto even if an older compatibility projection says low risk', async () => {
        const { deps, run } = await legacyRiskCase('low', false);
        const execution =
            await deps.automationExecutionService.findLatestExecutionByFilters();
        execution.dataExecution.riskAssessment = {
            status: 'assessed',
            riskIdentified: true,
            reason: 'Shared risk found.',
            snapshot: {
                organizationId: 'org-1',
                repositoryId: 'repo-a',
                prNumber: 1,
                headSha: 'head',
                baseSha: 'base',
                assessmentKey: 'key',
                configurationKey: prRiskConfigurationKey({}),
                descriptionKey: prRiskDescriptionKey({}),
            },
        };
        expect(await run()).toBe(false);
        expect(
            deps.codeManagementService.checkIfPullRequestShouldBeApproved,
        ).not.toHaveBeenCalled();
        expect(
            deps.codeManagementService.createIssueComment,
        ).toHaveBeenCalledWith(
            expect.objectContaining({
                body: expect.stringContaining('Risk was identified'),
            }),
            PlatformType.GITLAB,
        );
    });

    it.each(['title', 'body'])(
        'invalidates shared risk after a PR %s edit before cron approval',
        async (field) => {
            const { deps, run, input, execution, live } = namedPolicyCase();
            input.codeReviewConfig.riskAssessmentActive = true;
            (execution.dataExecution as any).riskAssessment = {
                status: 'assessed',
                riskIdentified: false,
                reason: 'No risk.',
                snapshot: {
                    organizationId: 'org-1',
                    repositoryId: 'repo-a',
                    prNumber: 1,
                    headSha: 'head',
                    baseSha: 'base',
                    assessmentKey: 'key',
                    configurationKey: prRiskConfigurationKey({}),
                    descriptionKey: prRiskDescriptionKey(live),
                },
            };
            live[field] = 'Changed context after assessment';
            expect(await run()).toBe(false);
            expect(
                onlyFixedConditionPasses(deps.approvalPolicies.evaluate),
            ).toBe(true);
            expect(
                deps.codeManagementService.approvePullRequest,
            ).not.toHaveBeenCalled();
        },
    );

    it('checks live description even when the legacy host-approval exception skips snapshot revalidation', async () => {
        const { deps, run } = await legacyRiskCase('low', false);
        const execution =
            await deps.automationExecutionService.findLatestExecutionByFilters();
        delete execution.dataExecution.approvalRisk;
        execution.dataExecution.approvalDecision = { kind: 'approve' };
        execution.dataExecution.riskAssessment = {
            status: 'assessed',
            riskIdentified: false,
            reason: 'No risk.',
            snapshot: {
                organizationId: 'org-1',
                repositoryId: 'repo-a',
                prNumber: 1,
                headSha: 'head',
                baseSha: 'base',
                assessmentKey: 'key',
                configurationKey: prRiskConfigurationKey({}),
                descriptionKey: prRiskDescriptionKey({
                    title: 'Previous title',
                }),
            },
        };
        deps.codeManagementService.getReviewStatusByPullRequest
            .mockReset()
            .mockResolvedValue(PullRequestReviewState.APPROVED);
        expect(await run()).toBe(false);
        expect(
            deps.codeManagementService.checkIfPullRequestShouldBeApproved,
        ).not.toHaveBeenCalled();
        expect(
            deps.codeManagementService.createIssueComment,
        ).toHaveBeenCalledWith(
            expect.objectContaining({
                body: expect.stringContaining(
                    'PR title or description changed',
                ),
            }),
            PlatformType.GITLAB,
        );
    });

    it('does not publish a private parser error through cron approval comments', async () => {
        const { deps, input, run } = await legacyRiskCase('low', false);
        input.codeReviewConfig.reviewSettingsError =
            'PRIVATE-INSTRUCTIONS in malformed configuration';
        expect(await run()).toBe(false);
        expect(
            deps.codeManagementService.createIssueComment,
        ).toHaveBeenCalledWith(
            expect.objectContaining({
                body: expect.stringContaining(
                    'Risk or approval settings are invalid. Check your configuration.',
                ),
            }),
            PlatformType.GITLAB,
        );
        expect(
            JSON.stringify(
                deps.codeManagementService.createIssueComment.mock.calls,
            ),
        ).not.toContain('PRIVATE-INSTRUCTIONS');
    });

    it('never approves a saved risk hold after a rename leaves its risk-enabled directory', async () => {
        const { cron, deps } = makeCron();
        useRealConfig(
            deps,
            {
                pullRequestApprovalActive: true,
                riskAssessmentActive: false,
                approvalPolicies: [
                    { id: 'clean', name: 'Clean', enabled: true },
                ],
            },
            [
                {
                    id: 'payments',
                    path: 'services/payments',
                    configs: { riskAssessmentActive: true },
                },
            ],
        );
        const live = {
            number: 1,
            head: { sha: 'head' },
            base: { sha: 'base' },
            title: 'Move payment code',
            labels: [],
            user: { login: 'dev' },
        };
        const reviewed = {
            kind: 'hold',
            reason: 'Risk was identified in this PR.',
            reviewedHeadSha: 'head',
            reviewedBaseSha: 'base',
        };
        deps.automationExecutionService.findLatestExecutionByFilters.mockResolvedValue(
            {
                uuid: 'review',
                status: AutomationStatus.SUCCESS,
                dataExecution: {
                    lastAnalyzedCommit: { sha: 'head' },
                    approvalDecision: reviewed,
                    approvalReviewSummary: {
                        complete: true,
                        lineFindings: 0,
                        prFindings: 0,
                    },
                    riskAssessment: {
                        status: 'assessed',
                        riskIdentified: true,
                        reason: 'Payment code changed.',
                        snapshot: {
                            organizationId: 'org-1',
                            repositoryId: 'repo-a',
                            prNumber: 1,
                            headSha: 'head',
                            baseSha: 'base',
                            assessmentKey: 'key',
                            configurationKey: prRiskConfigurationKey({}),
                            descriptionKey: prRiskDescriptionKey(live),
                        },
                    },
                },
            },
        );
        deps.automationExecutionService.findEligiblePullRequestRefsForApprovalByPeriodAndTeamAutomationId.mockResolvedValue(
            [{ repositoryId: 'repo-a', pullRequestNumber: 1 }],
        );
        deps.pullRequestService.findPullRequestsWithDeliveredSuggestions.mockResolvedValue(
            [makeOpenPr(1, 'repo-a')],
        );
        deps.codeManagementService.getPullRequest.mockResolvedValue(live);
        deps.codeManagementService.getReviewStatusByPullRequest.mockResolvedValue(
            PullRequestReviewState.PENDING,
        );
        deps.codeManagementService.getFilesByPullRequestId.mockResolvedValue([
            {
                filename: 'lib/payment.ts',
                previous_filename: 'services/payments/payment.ts',
            },
        ]);
        (cron as any).approvalPolicies = new ApprovalPoliciesService(
            deps.codeManagementService,
            deps.organizationParameters as any,
            deps.conditionalApprovalAccess,
            { gateKodusCreditsForSlot: async () => null } as any,
        );
        const shouldApprove = jest.spyOn(cron as any, 'shouldApprovePR');
        await cron.runAll();
        expect(shouldApprove).toHaveBeenCalledWith(
            expect.objectContaining({
                codeReviewConfig: expect.objectContaining({
                    riskAssessmentActive: true,
                }),
            }),
        );
        expect(
            deps.codeManagementService.approvePullRequest,
        ).not.toHaveBeenCalled();
        expect(
            deps.codeManagementService.checkIfPullRequestShouldBeApproved,
        ).not.toHaveBeenCalled();
        expect(
            deps.codeManagementService.createIssueComment,
        ).toHaveBeenCalledWith(
            expect.objectContaining({
                body: expect.stringContaining('Risk was identified'),
            }),
            PlatformType.GITLAB,
        );
    });

    // Kody's "changes requested" leaves through an approval, or, on a PR this
    // pass does not approve, once the findings behind it are resolved.
    describe("Kody's own change request", () => {
        const REQUESTED_AT = '2026-11-11T17:23:13.000Z';
        const marked = (over: Record<string, unknown> = {}) => ({
            number: 1,
            provider: PlatformType.FORGEJO,
            repository: { id: 'repo-a', name: 'Repo A' },
            kodyChangeRequest: {
                requestedAt: REQUESTED_AT,
                commentIds: ['c1'],
            },
            ...over,
        });

        /**
         * One PR carrying Kody's change request, with the host keeping the
         * state of Kody's review. Nothing is eligible for approval unless a
         * test says so: the PR was last reviewed outside the approval window.
         */
        const setUp = (resolved: string[], pullRequests = [marked()]) => {
            const { cron, deps } = makeCron();
            const host = {
                kodyReview: PullRequestReviewState.CHANGES_REQUESTED,
            };
            const service = deps.codeManagementService;
            service.getReviewStatusByPullRequest.mockImplementation(
                async () => host.kodyReview,
            );
            service.dismissOwnPullRequestChangeRequests.mockImplementation(
                async () => {
                    host.kodyReview = PullRequestReviewState.DISMISSED;
                    return 1;
                },
            );
            service.getPullRequestReviewComments.mockResolvedValue(
                ['c1', 'c2'].map((id) => ({
                    id,
                    isResolved: resolved.includes(id),
                })),
            );
            deps.pullRequestService.findOpenPullRequestsWithKodyChangeRequest.mockResolvedValue(
                pullRequests,
            );
            return { cron, deps, host, service };
        };

        it('takes it back once its findings are resolved, on a PR no approval pass looks at', async () => {
            const { cron, deps, host, service } = setUp(['c1']);

            await cron.runAll();

            expect(host.kodyReview).toBe(PullRequestReviewState.DISMISSED);
            expect(
                service.dismissOwnPullRequestChangeRequests,
            ).toHaveBeenCalledWith(
                expect.objectContaining({
                    prNumber: 1,
                    repository: { id: 'repo-a', name: 'Repo A' },
                    reason: expect.stringContaining('resolved'),
                }),
                PlatformType.FORGEJO,
            );
            expect(
                deps.pullRequestService.clearKodyChangeRequest,
            ).toHaveBeenCalledWith('org-1', 'repo-a', 1, REQUESTED_AT);
            expect(service.approvePullRequest).not.toHaveBeenCalled();
        });

        it('keeps it while a finding behind it is open', async () => {
            const { cron, deps, host, service } = setUp(['c2']);

            await cron.runAll();

            expect(host.kodyReview).toBe(
                PullRequestReviewState.CHANGES_REQUESTED,
            );
            expect(
                service.dismissOwnPullRequestChangeRequests,
            ).not.toHaveBeenCalled();
            expect(
                deps.pullRequestService.clearKodyChangeRequest,
            ).not.toHaveBeenCalled();
        });

        it('keeps it while a review of the PR is running', async () => {
            const { cron, host } = setUp(['c1']);
            jest.spyOn(
                cron as any,
                'hasInProgressReviewExecution',
            ).mockResolvedValue(true);

            await cron.runAll();

            expect(host.kodyReview).toBe(
                PullRequestReviewState.CHANGES_REQUESTED,
            );
        });

        // The approval of this same pass already cleared it on the host:
        // nothing to dismiss, only the record to drop.
        it('dismisses nothing on a PR this pass approved', async () => {
            const { cron, deps, host, service } = setUp(['c1']);
            host.kodyReview = PullRequestReviewState.APPROVED;

            await cron.runAll();

            expect(
                service.dismissOwnPullRequestChangeRequests,
            ).not.toHaveBeenCalled();
            expect(
                deps.pullRequestService.clearKodyChangeRequest,
            ).toHaveBeenCalledTimes(1);
        });

        it('leaves a PR of a repository the team does not review', async () => {
            const { cron, service } = setUp(
                ['c1'],
                [marked({ repository: { id: 'repo-x', name: 'Elsewhere' } })],
            );

            await cron.runAll();

            expect(service.getReviewStatusByPullRequest).not.toHaveBeenCalled();
        });

        it('asks whether a review of that PR, for that team, is running', async () => {
            const { cron } = setUp(['c1']);
            const running = jest
                .spyOn(cron as any, 'hasInProgressReviewExecution')
                .mockResolvedValue(false);

            await cron.runAll();

            expect(running).toHaveBeenCalledWith({
                teamAutomationId: 'team-automation-1',
                pullRequestNumber: 1,
                repositoryId: 'repo-a',
            });
        });

        it.each([
            [
                'no review automation',
                (deps: any) =>
                    deps.teamAutomationService.find.mockResolvedValue([]),
            ],
            [
                'no repository configured',
                (deps: any) =>
                    deps.parametersService.findOne.mockResolvedValue({
                        team: { uuid: 'team-1' },
                        configValue: {},
                    }),
            ],
            [
                'no organization',
                (deps: any) =>
                    deps.teamService.findTeamsWithIntegrations.mockResolvedValue(
                        [{ uuid: 'team-1' }],
                    ),
            ],
        ])('reads no list for a team with %s', async (_name, arrange) => {
            const { cron, deps } = setUp(['c1']);
            arrange(deps);

            await cron.runAll();

            expect(
                deps.pullRequestService
                    .findOpenPullRequestsWithKodyChangeRequest,
            ).not.toHaveBeenCalled();
        });

        // The wait after a refusal is kept per PR, and ends with a success.
        it('keeps trying the other PRs while one is refused, and forgets a refusal once it succeeds', async () => {
            const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
            try {
                const second = marked({ number: 2 });
                const { cron, service } = setUp(['c1'], [marked(), second]);
                const refusedFor = (prNumber: number) =>
                    service.dismissOwnPullRequestChangeRequests.mockImplementation(
                        async (params: any) => {
                            if (params.prNumber === prNumber) {
                                throw new Error('403');
                            }
                            return 1;
                        },
                    );
                const attempts = (prNumber: number) =>
                    service.dismissOwnPullRequestChangeRequests.mock.calls.filter(
                        ([params]: [any]) => params.prNumber === prNumber,
                    ).length;

                refusedFor(1);
                await cron.runAll();
                expect([attempts(1), attempts(2)]).toEqual([1, 1]);

                // Inside PR 1's wait: PR 2 is still tried.
                now.mockReturnValue(1_000_000 + 2 * 60_000);
                await cron.runAll();
                expect([attempts(1), attempts(2)]).toEqual([1, 2]);

                // PR 1 succeeds at the end of its wait...
                refusedFor(0);
                now.mockReturnValue(1_000_000 + 15 * 60_000);
                await cron.runAll();
                expect(attempts(1)).toBe(2);

                // ...so a later refusal starts from the short wait again.
                refusedFor(1);
                now.mockReturnValue(1_000_000 + 16 * 60_000);
                await cron.runAll();
                expect(attempts(1)).toBe(3);
                now.mockReturnValue(1_000_000 + (16 + 14) * 60_000);
                await cron.runAll();
                expect(attempts(1)).toBe(3);
                now.mockReturnValue(1_000_000 + (16 + 15) * 60_000);
                await cron.runAll();
                expect(attempts(1)).toBe(4);
            } finally {
                now.mockRestore();
            }
        });

        /** Two teams of one organization that review the same repositories. */
        const shareRepositories = (
            deps: ReturnType<typeof makeCron>['deps'],
        ) => {
            deps.teamService.findTeamsWithIntegrations.mockResolvedValue([
                { uuid: 'team-1', organization: { uuid: 'org-1' } },
                { uuid: 'team-2', organization: { uuid: 'org-1' } },
            ]);
            deps.parametersService.findOne.mockImplementation(
                async (filter: any) => ({
                    team: { uuid: filter?.team?.uuid },
                    configValue: makeParameter().configValue,
                }),
            );
            deps.teamAutomationService.find.mockImplementation(
                async (filter: any) => [
                    {
                        uuid: `ta-${filter?.team?.uuid}`,
                        team: { uuid: filter?.team?.uuid },
                    },
                ],
            );
        };

        it('judges a PR once when two teams of its organization review the repository', async () => {
            // An open finding: the pass stops before re-reading the request.
            const { cron, deps, service } = setUp(['c2']);
            shareRepositories(deps);

            await cron.runAll();

            expect(
                deps.pullRequestService
                    .findOpenPullRequestsWithKodyChangeRequest,
            ).toHaveBeenCalledTimes(1);
            expect(service.getPullRequestReviewComments).toHaveBeenCalledTimes(
                1,
            );
        });

        it('keeps it while a review of the PR is running for the other team', async () => {
            const { cron, deps, host } = setUp(['c1']);
            shareRepositories(deps);
            const running = jest
                .spyOn(cron as any, 'hasInProgressReviewExecution')
                .mockImplementation(
                    async ({ teamAutomationId }: any) =>
                        teamAutomationId === 'ta-team-2',
                );

            await cron.runAll();

            expect(running).toHaveBeenCalledWith(
                expect.objectContaining({ teamAutomationId: 'ta-team-1' }),
            );
            expect(host.kodyReview).toBe(
                PullRequestReviewState.CHANGES_REQUESTED,
            );
        });

        it('forgets a refusal once the PR leaves the list, and asks again at once if it comes back', async () => {
            const { cron, deps, service } = setUp(['c1']);
            service.dismissOwnPullRequestChangeRequests.mockRejectedValue(
                new Error('403'),
            );
            const list =
                deps.pullRequestService
                    .findOpenPullRequestsWithKodyChangeRequest;

            await cron.runAll();
            list.mockResolvedValue([]);
            await cron.runAll();
            expect((cron as any).changeRequestRefusals.size).toBe(0);

            list.mockResolvedValue([marked()]);
            await cron.runAll();
            expect(
                service.dismissOwnPullRequestChangeRequests,
            ).toHaveBeenCalledTimes(2);
        });

        it('keeps the wait of a refusal through a pass that could not list the PRs', async () => {
            const { cron, deps, service } = setUp(['c1']);
            service.dismissOwnPullRequestChangeRequests.mockRejectedValue(
                new Error('403'),
            );
            const list =
                deps.pullRequestService
                    .findOpenPullRequestsWithKodyChangeRequest;

            await cron.runAll();
            list.mockRejectedValueOnce(new Error('connection lost'));
            await expect(cron.runAll()).resolves.toBeUndefined();
            await cron.runAll();

            expect(
                service.dismissOwnPullRequestChangeRequests,
            ).toHaveBeenCalledTimes(1);
        });

        it('finishes the pass when the host refuses, and waits longer each time before asking again', async () => {
            const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
            try {
                const { cron, deps, service } = setUp(['c1']);
                service.dismissOwnPullRequestChangeRequests.mockRejectedValue(
                    new Error('403'),
                );

                await expect(cron.runAll()).resolves.toBeUndefined();
                expect(deps.lock.release).toHaveBeenCalled();
                expect(
                    service.dismissOwnPullRequestChangeRequests,
                ).toHaveBeenCalledTimes(1);
                expect(
                    deps.pullRequestService.clearKodyChangeRequest,
                ).not.toHaveBeenCalled();

                // Two minutes later: still inside the wait.
                now.mockReturnValue(1_000_000 + 2 * 60_000);
                await cron.runAll();
                expect(
                    service.dismissOwnPullRequestChangeRequests,
                ).toHaveBeenCalledTimes(1);

                now.mockReturnValue(1_000_000 + 15 * 60_000);
                await cron.runAll();
                expect(
                    service.dismissOwnPullRequestChangeRequests,
                ).toHaveBeenCalledTimes(2);

                // Refused again: the next wait is four times the first.
                now.mockReturnValue(1_000_000 + (15 + 59) * 60_000);
                await cron.runAll();
                expect(
                    service.dismissOwnPullRequestChangeRequests,
                ).toHaveBeenCalledTimes(2);

                now.mockReturnValue(1_000_000 + (15 + 60) * 60_000);
                await cron.runAll();
                expect(
                    service.dismissOwnPullRequestChangeRequests,
                ).toHaveBeenCalledTimes(3);
            } finally {
                now.mockRestore();
            }
        });
    });
});
