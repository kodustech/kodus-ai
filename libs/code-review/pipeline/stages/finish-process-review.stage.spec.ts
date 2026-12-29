import { AUTOMATION_EXECUTION_SERVICE_TOKEN } from '@libs/automation/domain/automationExecution/contracts/automation-execution.service';
import { PULL_REQUESTS_SERVICE_TOKEN } from '@libs/platformData/domain/pullRequests/contracts/pullRequests.service.contracts';
import { frozenContext } from '../../../../test/fixtures/frozen-pipeline-context';
import { Test, TestingModule } from '@nestjs/testing';

import { NotificationEvent } from '@libs/notifications/domain/catalog/events';
import { NotificationService } from '@libs/notifications/application/notification.service';
import { PrAuthorRecipientResolver } from '@libs/notifications/application/pr-author-recipient.resolver';
import { CodeManagementService } from '@libs/platform/infrastructure/adapters/services/codeManagement.service';
import { PullRequestReviewState } from '@libs/platform/domain/platformIntegrations/types/codeManagement/pullRequests.type';
import { PullRequestMessageStatus } from '@libs/core/infrastructure/config/types/general/pullRequestMessages.type';
import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';
import { PullRequestState } from '@libs/core/domain/enums/pullRequestState.enum';
import { COMMENT_MANAGER_SERVICE_TOKEN } from '@libs/code-review/domain/contracts/CommentManagerService.contract';

import { CodeReviewPipelineContext } from '../context/code-review-pipeline.context';
import { RequestChangesOrApproveStage } from './finish-process-review.stage';
import { OwnChangeRequestService } from '../services/own-change-request.service';
import {
    currentApprovalDecision,
    newestDecidedRun,
    projectPrDecision,
} from '../../domain/approval/pr-decision-view';

jest.mock('@libs/core/log/logger', () => ({
    createLogger: () => ({
        log: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
        debug: jest.fn(),
    }),
}));

describe('RequestChangesOrApproveStage — review.auto_approved emit', () => {
    let stage: RequestChangesOrApproveStage;
    let codeManagement: jest.Mocked<
        Pick<
            CodeManagementService,
            | 'approvePullRequest'
            | 'getReviewStatusByPullRequest'
            | 'requestChangesPullRequest'
            | 'createIssueComment'
            | 'dismissOwnPullRequestApprovals'
            | 'getPullRequest'
            | 'getPullRequestReviewThreads'
            | 'getPullRequestReviewComments'
            | 'getApprovalTeamMembership'
        >
    >;
    let pullRequests: {
        findByNumberAndRepositoryId: jest.Mock;
        findPullRequestsWithDeliveredSuggestions: jest.Mock;
    };
    let notificationService: jest.Mocked<Pick<NotificationService, 'emit'>>;
    let prAuthorResolver: jest.Mocked<
        Pick<PrAuthorRecipientResolver, 'resolve'>
    >;
    let commentManager: { postApprovalReason: jest.Mock };
    let ownChangeRequest: { record: jest.Mock; recordSummary: jest.Mock };

    // Frozen by DEFAULT — production hands every stage after the first
    // produce() a deep-frozen context. See test/fixtures/frozen-pipeline-context.ts.
    const makeContext = (
        over: Record<string, unknown> = {},
    ): CodeReviewPipelineContext =>
        frozenContext({
            organizationAndTeamData: {
                organizationId: 'org-1',
                teamId: 'team-1',
            } as any,
            repository: { id: 'repo-1', name: 'acme/api' } as any,
            pullRequest: {
                number: 42,
                url: 'https://github.com/acme/api/pull/42',
                user: { email: 'alex@acme.com', username: 'alex' },
            } as any,
            lineComments: [],
            codeReviewConfig: {
                pullRequestApprovalActive: true,
                isRequestChangesActive: false,
            } as any,
            ...over,
        }) as CodeReviewPipelineContext;

    let hostApproved: boolean;
    // Newest first, as the repository returns them.
    let runs: Array<{ status: string; dataExecution: any }>;
    let executions: {
        findPullRequestExecutionsByOrganizationAndTeam: jest.Mock;
    };

    beforeEach(async () => {
        hostApproved = false;
        runs = [];
        executions = {
            findPullRequestExecutionsByOrganizationAndTeam: jest
                .fn()
                .mockImplementation(async () => ({ data: runs })),
        };
        codeManagement = {
            getPullRequest: jest.fn().mockResolvedValue({
                head: { sha: 'head' },
                base: { sha: 'base' },
            }),
            // The host shows an approval only once the call went through.
            approvePullRequest: jest.fn().mockImplementation(async () => {
                hostApproved = true;
            }),
            getReviewStatusByPullRequest: jest
                .fn()
                .mockImplementation(async () =>
                    hostApproved
                        ? PullRequestReviewState.APPROVED
                        : PullRequestReviewState.PENDING,
                ),
            requestChangesPullRequest: jest.fn().mockResolvedValue(undefined),
            createIssueComment: jest.fn().mockResolvedValue(undefined),
            dismissOwnPullRequestApprovals: jest.fn().mockResolvedValue(1),
            getPullRequestReviewThreads: jest.fn().mockResolvedValue([]),
            getPullRequestReviewComments: jest.fn().mockResolvedValue([]),
            getApprovalTeamMembership: jest
                .fn()
                .mockResolvedValue('not-member'),
        };
        pullRequests = {
            findByNumberAndRepositoryId: jest.fn(),
            findPullRequestsWithDeliveredSuggestions: jest
                .fn()
                .mockResolvedValue([]),
        };
        notificationService = { emit: jest.fn().mockResolvedValue(undefined) };
        prAuthorResolver = { resolve: jest.fn() };
        commentManager = {
            postApprovalReason: jest.fn().mockResolvedValue(undefined),
        };
        ownChangeRequest = {
            record: jest.fn().mockResolvedValue('2026-11-24T12:00:00.000Z'),
            recordSummary: jest.fn().mockResolvedValue(undefined),
        };

        const module: TestingModule = await Test.createTestingModule({
            providers: [
                RequestChangesOrApproveStage,
                {
                    provide: PULL_REQUESTS_SERVICE_TOKEN,
                    useValue: pullRequests,
                },
                { provide: CodeManagementService, useValue: codeManagement },
                {
                    provide: COMMENT_MANAGER_SERVICE_TOKEN,
                    useValue: commentManager,
                },
                { provide: NotificationService, useValue: notificationService },
                {
                    provide: OwnChangeRequestService,
                    useValue: ownChangeRequest,
                },
                {
                    provide: PrAuthorRecipientResolver,
                    useValue: prAuthorResolver,
                },
                {
                    provide: AUTOMATION_EXECUTION_SERVICE_TOKEN,
                    useValue: executions,
                },
            ],
        }).compile();

        stage = module.get(RequestChangesOrApproveStage);
    });

    const lastRun = (decision: Record<string, unknown>) => ({
        lastExecution: {
            // Production shape: the previous run's dataExecution, flattened
            // (codeReviewHandlerService: { ...lastExecutionData, uuid }).
            uuid: 'prev',
            approvalDecision: { reason: 'Earlier.', ...decision },
        },
    });

    const namedContext = (over: Record<string, unknown> = {}) =>
        makeContext({
            codeReviewConfig: {
                pullRequestApprovalActive: true,
                approvalPolicies: [
                    { id: 'all', name: 'All clean PRs', enabled: true },
                ],
            },
            approvalDecision: {
                kind: 'approve',
                reason: 'Approved by policy “All clean PRs”.',
                reviewedHeadSha: 'head',
                reviewedBaseSha: 'base',
                matchedPolicy: { id: 'all', name: 'All clean PRs' },
            },
            ...over,
        });

    // What the decide stage stores on every decision: the commits it read.
    const noMatch = (head = 'head') => ({
        kind: 'out-of-scope',
        reason: 'No approval policy matched.',
        reviewedHeadSha: head,
        reviewedBaseSha: 'base',
    });
    const approvedRun = (head = 'head') => ({
        status: 'success',
        dataExecution: {
            approvalDecision: {
                kind: 'approve',
                reason: 'Approved by policy “All clean PRs”.',
                reviewedHeadSha: head,
                reviewedBaseSha: 'base',
            },
        },
    });

    describe('findings from earlier reviews of the PR', () => {
        const UNRESOLVED = 'Review findings remain unresolved.';
        const UNVERIFIED = 'Review findings could not be verified.';
        const plainContext = (over: Record<string, unknown> = {}) =>
            makeContext({ platformType: PlatformType.GITHUB, ...over });
        const delivered = (
            ...suggestions: Array<{
                comment: { id: string | number };
                implementationStatus?: string;
            }>
        ) =>
            pullRequests.findPullRequestsWithDeliveredSuggestions.mockResolvedValue(
                [{ number: 42, repository: { id: 'repo-1' }, suggestions }],
            );
        const threads = (...items: Array<Record<string, unknown>>) =>
            codeManagement.getPullRequestReviewThreads.mockResolvedValue(
                items as any,
            );

        it('reads every delivered finding of this PR, whatever its stored state', async () => {
            await (stage as any).executeStage(
                namedContext({ platformType: PlatformType.GITHUB }),
            );
            expect(
                pullRequests.findPullRequestsWithDeliveredSuggestions,
            ).toHaveBeenCalledWith(
                'org-1',
                [42],
                [
                    PullRequestState.OPENED,
                    PullRequestState.CLOSED,
                    PullRequestState.MERGED,
                ],
                [{ repositoryId: 'repo-1', number: 42 }],
            );
        });

        it('holds a policy approval while an earlier thread is open, dismissing Kody and saying why', async () => {
            delivered({ comment: { id: 100 } });
            threads({ fullDatabaseId: '100', isResolved: false });

            const result = await (stage as any).executeStage(
                namedContext({ platformType: PlatformType.GITHUB }),
            );

            expect(codeManagement.approvePullRequest).not.toHaveBeenCalled();
            expect(result.approvalDecision).toMatchObject({
                kind: 'hold',
                reason: UNRESOLVED,
                reviewedHeadSha: 'head',
                reviewedBaseSha: 'base',
            });
            expect(
                codeManagement.dismissOwnPullRequestApprovals,
            ).toHaveBeenCalledWith(
                expect.objectContaining({ prNumber: 42, reason: UNRESOLVED }),
            );
            expect(commentManager.postApprovalReason).toHaveBeenCalledWith(
                expect.anything(),
                42,
                expect.anything(),
                UNRESOLVED,
                'hold',
            );
            expect(notificationService.emit).not.toHaveBeenCalled();
        });

        it('approves once every earlier thread is resolved', async () => {
            delivered({ comment: { id: 100 } }, { comment: { id: 101 } });
            threads(
                { fullDatabaseId: '100', isResolved: true },
                { fullDatabaseId: '101', isResolved: true },
            );

            const result = await (stage as any).executeStage(
                namedContext({ platformType: PlatformType.GITHUB }),
            );

            expect(codeManagement.approvePullRequest).toHaveBeenCalledTimes(1);
            expect(result.approvalDecision.kind).toBe('approve');
        });

        describe('with a list of who can dismiss findings', () => {
            const RESOLVED_BY_UNLISTED =
                "A review finding was resolved by someone who can't dismiss Kody's findings.";
            const listed = (findingDismissal: Record<string, unknown>) =>
                namedContext({
                    platformType: PlatformType.GITHUB,
                    codeReviewConfig: {
                        pullRequestApprovalActive: true,
                        approvalPolicies: [
                            { id: 'all', name: 'All clean PRs', enabled: true },
                        ],
                        findingDismissal,
                    },
                });

            it('holds when someone not listed resolved a finding', async () => {
                delivered({ comment: { id: 100 } });
                threads({
                    fullDatabaseId: '100',
                    isResolved: true,
                    resolvedBy: { id: '7', handle: 'sam' },
                });

                const result = await (stage as any).executeStage(
                    listed({ users: ['42'] }),
                );

                expect(
                    codeManagement.approvePullRequest,
                ).not.toHaveBeenCalled();
                expect(result.approvalDecision).toMatchObject({
                    kind: 'hold',
                    reason: RESOLVED_BY_UNLISTED,
                });
            });

            it('approves when a listed person resolved it', async () => {
                delivered({ comment: { id: 100 } });
                threads({
                    fullDatabaseId: '100',
                    isResolved: true,
                    resolvedBy: { id: 42, handle: 'lee' },
                });

                const result = await (stage as any).executeStage(
                    listed({ users: ['42'] }),
                );

                expect(codeManagement.approvePullRequest).toHaveBeenCalledTimes(
                    1,
                );
                expect(result.approvalDecision.kind).toBe('approve');
            });

            it('asks the host whether the resolver is in a listed team', async () => {
                codeManagement.getApprovalTeamMembership.mockResolvedValue(
                    'member',
                );
                delivered({ comment: { id: 100 } });
                threads({
                    fullDatabaseId: '100',
                    isResolved: true,
                    resolvedBy: { id: '7', handle: 'sam' },
                });

                const result = await (stage as any).executeStage(
                    listed({ teams: ['acme/leads'] }),
                );

                expect(
                    codeManagement.getApprovalTeamMembership,
                ).toHaveBeenCalledWith({
                    organizationAndTeamData: {
                        organizationId: 'org-1',
                        teamId: 'team-1',
                    },
                    repository: { id: 'repo-1', name: 'acme/api' },
                    team: 'acme/leads',
                    author: 'sam',
                });
                expect(result.approvalDecision.kind).toBe('approve');
            });

            it('does not approve a plain-approval PR resolved by someone not listed', async () => {
                delivered({ comment: { id: 100 } });
                threads({
                    fullDatabaseId: '100',
                    isResolved: true,
                    resolvedBy: { id: '7' },
                });

                await (stage as any).executeStage(
                    plainContext({
                        codeReviewConfig: {
                            pullRequestApprovalActive: true,
                            findingDismissal: { users: ['42'] },
                        },
                    }),
                );

                expect(
                    codeManagement.approvePullRequest,
                ).not.toHaveBeenCalled();
            });
        });

        it('approves when the open thread is a finding the implementation check marked implemented', async () => {
            delivered({
                comment: { id: 100 },
                implementationStatus: 'implemented',
            });
            threads({ fullDatabaseId: '100', isResolved: false });

            await (stage as any).executeStage(
                namedContext({ platformType: PlatformType.GITHUB }),
            );

            expect(codeManagement.approvePullRequest).toHaveBeenCalledTimes(1);
            expect(
                codeManagement.getPullRequestReviewThreads,
            ).not.toHaveBeenCalled();
        });

        it('withdraws an approval already on the PR instead of keeping it', async () => {
            codeManagement.getReviewStatusByPullRequest.mockResolvedValue(
                PullRequestReviewState.APPROVED,
            );
            delivered({ comment: { id: 100 } });
            threads({ fullDatabaseId: '100', isResolved: false });

            const result = await (stage as any).executeStage(
                namedContext({ platformType: PlatformType.GITHUB }),
            );

            expect(result.approvalDecision.reason).toBe(UNRESOLVED);
            expect(
                codeManagement.dismissOwnPullRequestApprovals,
            ).toHaveBeenCalledTimes(1);
        });

        it('does not approve a plain-approval PR with an open earlier thread, and posts nothing', async () => {
            delivered({ comment: { id: 100 } });
            threads({ fullDatabaseId: '100', isResolved: false });

            const result = await (stage as any).executeStage(plainContext());

            expect(codeManagement.approvePullRequest).not.toHaveBeenCalled();
            expect(commentManager.postApprovalReason).not.toHaveBeenCalled();
            expect(
                codeManagement.dismissOwnPullRequestApprovals,
            ).not.toHaveBeenCalled();
            expect(result.approvalDecision).toBeUndefined();
            expect(notificationService.emit).not.toHaveBeenCalled();
        });

        // #3101: the approval check gives back an approval the host took away
        // on a push only when Kody's own approval landed on this code.
        it('records the snapshot its approval landed on', async () => {
            const result = await (stage as any).executeStage(
                plainContext({
                    pullRequest: {
                        number: 42,
                        user: { username: 'alex' },
                        head: { sha: 'head-1' },
                        base: { sha: 'base-1' },
                    },
                }),
            );

            expect(codeManagement.approvePullRequest).toHaveBeenCalledTimes(1);
            expect(result.kodyApproved).toEqual({
                headSha: 'head-1',
                baseSha: 'base-1',
            });
        });

        it('records no snapshot when it did not approve', async () => {
            delivered({ comment: { id: 100 } });
            threads({ fullDatabaseId: '100', isResolved: false });

            const result = await (stage as any).executeStage(
                plainContext({
                    pullRequest: {
                        number: 42,
                        user: { username: 'alex' },
                        head: { sha: 'head-1' },
                        base: { sha: 'base-1' },
                    },
                }),
            );

            expect(result.kodyApproved).toBeUndefined();
        });

        it('approves a plain-approval PR with nothing delivered without reading the host', async () => {
            await (stage as any).executeStage(plainContext());

            expect(codeManagement.approvePullRequest).toHaveBeenCalledTimes(1);
            expect(
                codeManagement.getPullRequestReviewThreads,
            ).not.toHaveBeenCalled();
            expect(
                codeManagement.getPullRequestReviewComments,
            ).not.toHaveBeenCalled();
        });

        it('holds when the stored findings cannot be read', async () => {
            pullRequests.findPullRequestsWithDeliveredSuggestions.mockRejectedValue(
                new Error('mongo down'),
            );

            const named = await (stage as any).executeStage(
                namedContext({ platformType: PlatformType.GITHUB }),
            );
            expect(named.approvalDecision.reason).toBe(UNVERIFIED);

            await (stage as any).executeStage(plainContext());
            expect(codeManagement.approvePullRequest).not.toHaveBeenCalled();
        });

        it.each([
            ['null', null],
            ['undefined', undefined],
            [
                'a PR without its findings list',
                [
                    {
                        number: 42,
                        repository: { id: 'repo-1' },
                        suggestions: null,
                    },
                ],
            ],
        ])(
            'holds when the stored findings read returns %s',
            async (_label, stored) => {
                pullRequests.findPullRequestsWithDeliveredSuggestions.mockResolvedValue(
                    stored as any,
                );

                const named = await (stage as any).executeStage(
                    namedContext({ platformType: PlatformType.GITHUB }),
                );
                expect(named.approvalDecision.reason).toBe(UNVERIFIED);

                await (stage as any).executeStage(plainContext());
                expect(
                    codeManagement.approvePullRequest,
                ).not.toHaveBeenCalled();
            },
        );

        it('holds when the host threads cannot be read', async () => {
            delivered({ comment: { id: 100 } });
            codeManagement.getPullRequestReviewThreads.mockResolvedValue(
                null as any,
            );

            const result = await (stage as any).executeStage(
                namedContext({ platformType: PlatformType.GITHUB }),
            );

            expect(result.approvalDecision.reason).toBe(UNVERIFIED);
            expect(codeManagement.approvePullRequest).not.toHaveBeenCalled();
        });

        it('leaves a hold it did not make alone, and reads nothing', async () => {
            const result = await (stage as any).executeStage(
                namedContext({
                    platformType: PlatformType.GITHUB,
                    approvalDecision: {
                        kind: 'hold',
                        requiresHumanApproval: true,
                        heldBy: 'risk',
                        reason: 'The PR needs a human risk review.',
                    },
                }),
            );

            expect(
                pullRequests.findPullRequestsWithDeliveredSuggestions,
            ).not.toHaveBeenCalled();
            expect(result.approvalDecision).toMatchObject({
                reason: 'The PR needs a human risk review.',
                requiresHumanApproval: true,
                heldBy: 'risk',
            });
        });

        it.each([
            ['with findings of its own', { lineComments: [{}] }],
            ['by one custom agent', { onlyCustomAgent: true }],
            [
                'with a failure',
                {
                    errors: [
                        {
                            stage: 'Review',
                            severity: 'partial',
                            error: new Error('x'),
                        },
                    ],
                },
            ],
        ])(
            'does not read earlier findings for a run that would not approve: %s',
            async (_name, over) => {
                await (stage as any).executeStage(plainContext(over));
                expect(
                    pullRequests.findPullRequestsWithDeliveredSuggestions,
                ).not.toHaveBeenCalled();
            },
        );

        it.each([
            {
                platform: PlatformType.GITHUB,
                read: 'getPullRequestReviewThreads' as const,
                open: { fullDatabaseId: '100', isResolved: false },
                resolved: { fullDatabaseId: '100', isResolved: true },
            },
            {
                platform: PlatformType.GITLAB,
                read: 'getPullRequestReviewComments' as const,
                open: { id: 100, isResolved: false },
                resolved: { id: 100, isResolved: true },
            },
            {
                platform: PlatformType.BITBUCKET,
                read: 'getPullRequestReviewComments' as const,
                open: { id: 100, isResolved: false },
                resolved: { id: 100, isResolved: true },
            },
            {
                platform: PlatformType.AZURE_REPOS,
                read: 'getPullRequestReviewComments' as const,
                open: { id: 7, threadId: '100', isResolved: false },
                resolved: { id: 7, threadId: '100', isResolved: true },
            },
            {
                platform: PlatformType.FORGEJO,
                read: 'getPullRequestReviewComments' as const,
                open: { id: 100, isResolved: false },
                resolved: { id: 100, isResolved: true },
            },
        ])(
            'on $platform, holds on an open earlier finding and approves once it is resolved',
            async ({ platform, read, open, resolved }) => {
                delivered({ comment: { id: 100 } });
                codeManagement[read].mockResolvedValue([open] as any);
                const held = await (stage as any).executeStage(
                    plainContext({ platformType: platform }),
                );
                expect(codeManagement[read]).toHaveBeenCalledWith(
                    expect.objectContaining({ prNumber: 42 }),
                    platform,
                );
                expect(
                    codeManagement.approvePullRequest,
                ).not.toHaveBeenCalled();
                expect(held.approvalDecision).toBeUndefined();

                codeManagement[read].mockResolvedValue([resolved] as any);
                await (stage as any).executeStage(
                    plainContext({ platformType: platform }),
                );
                expect(codeManagement.approvePullRequest).toHaveBeenCalledTimes(
                    1,
                );
            },
        );
    });

    it('always explains a named policy no-match without withdrawing a prior approval for a policy edit', async () => {
        runs = [approvedRun()];
        await (stage as any).executeStage(
            namedContext({ approvalDecision: noMatch() }),
        );
        expect(
            codeManagement.dismissOwnPullRequestApprovals,
        ).not.toHaveBeenCalled();
        expect(commentManager.postApprovalReason).toHaveBeenCalledWith(
            expect.anything(),
            42,
            expect.anything(),
            'No approval policy matched.',
            'hold',
            { onlyIfPresent: false },
        );
        expect(codeManagement.approvePullRequest).not.toHaveBeenCalled();
    });

    describe('a named policy no-match after the PR changed', () => {
        const run = () =>
            (stage as any).executeStage(
                namedContext({ approvalDecision: noMatch('head-2') }),
            );
        const withdrawn = () =>
            expect(
                codeManagement.dismissOwnPullRequestApprovals,
            ).toHaveBeenCalledWith(
                expect.objectContaining({
                    prNumber: 42,
                    reason: 'No approval policy matched.',
                }),
            );

        it('withdraws an approval Kody gave on earlier commits', async () => {
            runs = [approvedRun('head')];

            const result = await run();

            withdrawn();
            expect(result.approvalDecision.approvalStands).toBeUndefined();
            expect(commentManager.postApprovalReason).toHaveBeenCalledWith(
                expect.anything(),
                42,
                expect.anything(),
                'No approval policy matched.',
                'hold',
                { onlyIfPresent: false },
            );
        });

        it('withdraws it when a no-match run in between had left it standing', async () => {
            runs = [
                {
                    status: 'success',
                    dataExecution: {
                        approvalDecision: {
                            ...noMatch('head'),
                            approvalStands: true,
                        },
                    },
                },
                approvedRun('head'),
            ];

            await run();

            withdrawn();
        });

        it('withdraws it when the base the approval read is not the one reviewed now', async () => {
            runs = [approvedRun('head-2')];
            runs[0].dataExecution.approvalDecision.reviewedBaseSha =
                'older-base';

            await run();

            withdrawn();
        });

        it('withdraws when no approving run is on record', async () => {
            runs = [];

            await run();

            withdrawn();
        });

        it('withdraws when the runs cannot be read', async () => {
            executions.findPullRequestExecutionsByOrganizationAndTeam.mockRejectedValueOnce(
                new Error('db down'),
            );

            await run();

            withdrawn();
        });

        it('keeps an approval of the same commits through a no-match run that left it standing', async () => {
            runs = [
                {
                    status: 'success',
                    dataExecution: {
                        approvalDecision: {
                            ...noMatch('head-2'),
                            approvalStands: true,
                        },
                    },
                },
                approvedRun('head-2'),
            ];

            await run();

            expect(
                codeManagement.dismissOwnPullRequestApprovals,
            ).not.toHaveBeenCalled();
        });
    });

    it('cannot approve PR-level findings through an unrestricted named policy', async () => {
        await (stage as any).executeStage(
            namedContext({ prLevelCommentResults: [{}] }),
        );
        expect(codeManagement.approvePullRequest).not.toHaveBeenCalled();
    });

    it('never falls back to generic approval when a named policy decision is missing', async () => {
        await (stage as any).executeStage(
            namedContext({ approvalDecision: undefined }),
        );
        expect(codeManagement.approvePullRequest).not.toHaveBeenCalled();
    });

    it('approves the exact head that the policy checked and publishes its name', async () => {
        await (stage as any).executeStage(namedContext());
        expect(codeManagement.approvePullRequest).toHaveBeenCalledWith(
            expect.objectContaining({ headSha: 'head' }),
        );
        expect(commentManager.postApprovalReason).toHaveBeenCalledWith(
            expect.anything(),
            42,
            expect.anything(),
            expect.stringContaining('All clean PRs'),
            'approve',
            {
                confirmedApproval: {
                    headSha: 'head',
                    baseSha: 'base',
                    occurredAt: expect.any(String),
                },
            },
        );
    });

    it.each(['head', 'base'])(
        'refuses approval when the %s changes before the final provider call',
        async (field) => {
            codeManagement.getPullRequest.mockResolvedValue({
                head: { sha: 'head' },
                base: { sha: 'base' },
                [field]: { sha: 'new' },
            } as any);
            const result = await (stage as any).executeStage(namedContext());
            expect(codeManagement.approvePullRequest).not.toHaveBeenCalled();
            expect(result.approvalDecision.kind).toBe('hold');
            expect(commentManager.postApprovalReason).toHaveBeenCalledWith(
                expect.anything(),
                42,
                expect.anything(),
                'The PR changed while it was being reviewed. Run a new review.',
                'hold',
            );
        },
    );

    it('says the provider refused when the final approval call fails, without its text', async () => {
        codeManagement.approvePullRequest.mockRejectedValue(
            new Error('Can not approve your own pull request'),
        );
        const result = await (stage as any).executeStage(namedContext());
        expect(result.approvalDecision.kind).toBe('hold');
        expect(result.approvalDecision.reason).toBe(
            'The Git provider did not accept the approval. Run a new review to try again.',
        );
        expect(commentManager.postApprovalReason).toHaveBeenCalledWith(
            expect.anything(),
            42,
            expect.anything(),
            'The Git provider did not accept the approval. Run a new review to try again.',
            'hold',
        );
    });

    it('counts a thrown approval as approved when the host shows it', async () => {
        codeManagement.approvePullRequest.mockImplementation(async () => {
            hostApproved = true;
            throw new Error('socket hang up');
        });
        const result = await (stage as any).executeStage(namedContext());
        expect(result.approvalDecision.kind).toBe('approve');
    });

    it('says refused when an adapter swallows the refusal and the host shows no approval', async () => {
        // Bitbucket and Azure adapters return null instead of throwing.
        codeManagement.approvePullRequest.mockResolvedValue(null);
        const result = await (stage as any).executeStage(namedContext());
        expect(result.approvalDecision.kind).toBe('hold');
        expect(result.approvalDecision.reason).toBe(
            'The Git provider did not accept the approval. Run a new review to try again.',
        );
        expect(commentManager.postApprovalReason).not.toHaveBeenCalledWith(
            expect.anything(),
            42,
            expect.anything(),
            expect.anything(),
            'approve',
        );
    });

    it('keeps a clean approval when the confirming read fails once, then works', async () => {
        codeManagement.getReviewStatusByPullRequest
            .mockResolvedValueOnce(PullRequestReviewState.PENDING)
            .mockRejectedValueOnce(new Error('429'))
            .mockResolvedValue(PullRequestReviewState.APPROVED);
        const result = await (stage as any).executeStage(namedContext());
        expect(result.approvalDecision.kind).toBe('approve');
    });

    it('keeps a clean approval when the confirming read keeps failing', async () => {
        codeManagement.getReviewStatusByPullRequest
            .mockResolvedValueOnce(PullRequestReviewState.PENDING)
            .mockRejectedValue(new Error('503'));
        const result = await (stage as any).executeStage(namedContext());
        expect(result.approvalDecision.kind).toBe('approve');
    });

    it('does not call a swallowed null approved when the host cannot be read', async () => {
        codeManagement.approvePullRequest.mockResolvedValue(null);
        codeManagement.getReviewStatusByPullRequest
            .mockResolvedValueOnce(PullRequestReviewState.PENDING)
            .mockRejectedValue(new Error('503'));
        const result = await (stage as any).executeStage(namedContext());
        expect(result.approvalDecision.reason).toBe(
            'Automatic approval could not be confirmed. Run a new review if the PR changed.',
        );
    });

    it('says the PR is already approved when an earlier approval is still on it', async () => {
        codeManagement.getReviewStatusByPullRequest.mockResolvedValue(
            PullRequestReviewState.APPROVED,
        );
        const result = await (stage as any).executeStage(
            namedContext({ pipelineMetadata: lastRun({ kind: 'approve' }) }),
        );
        expect(codeManagement.approvePullRequest).not.toHaveBeenCalled();
        expect(result.approvalDecision.reason).toBe(
            'The PR already has an approval, so Kody did not approve again.',
        );
        expect(result.approvalDecision.alreadyApproved).toBe(true);
    });

    it.each([
        ["a hold note followed Kody's approval", { kind: 'out-of-scope' }],
        ['only a person approved after a hold', { kind: 'hold' }],
    ])("does not call the approval Kody's when %s", async (_name, previous) => {
        codeManagement.getReviewStatusByPullRequest.mockResolvedValue(
            PullRequestReviewState.APPROVED,
        );
        const result = await (stage as any).executeStage(
            namedContext({ pipelineMetadata: lastRun(previous) }),
        );
        expect(result.approvalDecision.kind).toBe('hold');
        expect(result.approvalDecision.alreadyApproved).toBeUndefined();
    });

    describe('the previous decision comes from the newest finished run that recorded one', () => {
        const run = (status: string, decision?: Record<string, unknown>) => ({
            status,
            dataExecution: decision
                ? { approvalDecision: { reason: 'Earlier.', ...decision } }
                : {},
        });
        const alreadyApproved = async (lastExecution: any) => {
            codeManagement.getReviewStatusByPullRequest.mockResolvedValue(
                PullRequestReviewState.APPROVED,
            );
            const result = await (stage as any).executeStage(
                namedContext({
                    // lastExecution is only the newest SUCCESS, flattened.
                    pipelineMetadata: { lastExecution },
                }),
            );
            return result.approvalDecision.alreadyApproved;
        };

        it('counts an approval made in a partial run', async () => {
            runs = [
                run('partial_error', { kind: 'approve' }),
                run('success', { kind: 'hold' }),
            ];
            // The SUCCESS behind it was a hold: lastExecution alone says no.
            expect(
                await alreadyApproved({ uuid: 's', ...runs[1].dataExecution }),
            ).toBe(true);
        });

        it("does not claim an approval a partial run's hold note outlived", async () => {
            runs = [
                run('partial_error', { kind: 'out-of-scope' }),
                run('success', { kind: 'approve' }),
            ];
            // lastExecution is the SUCCESS approve behind the partial hold.
            expect(
                await alreadyApproved({ uuid: 's', ...runs[1].dataExecution }),
            ).toBeUndefined();
        });

        it('passes over a skipped run that decided nothing', async () => {
            runs = [run('skipped'), run('success', { kind: 'approve' })];
            expect(
                await alreadyApproved({ uuid: 's', ...runs[1].dataExecution }),
            ).toBe(true);
        });

        it('never reads a run still in progress', async () => {
            runs = [
                run('in_progress', { kind: 'hold' }),
                run('success', { kind: 'approve' }),
            ];
            expect(
                await alreadyApproved({ uuid: 's', ...runs[1].dataExecution }),
            ).toBe(true);
        });

        it('falls back to the last successful run when the lookup fails', async () => {
            executions.findPullRequestExecutionsByOrganizationAndTeam.mockRejectedValue(
                new Error('db down'),
            );
            expect(
                await alreadyApproved({
                    uuid: 's',
                    approvalDecision: { kind: 'approve', reason: 'x' },
                }),
            ).toBe(true);
        });
    });

    it('does not say the PR changed when its current state cannot be read', async () => {
        codeManagement.getPullRequest.mockResolvedValue(null as any);
        const result = await (stage as any).executeStage(namedContext());
        expect(codeManagement.approvePullRequest).not.toHaveBeenCalled();
        expect(result.approvalDecision.reason).toBe(
            'Automatic approval could not be confirmed. Run a new review if the PR changed.',
        );
    });

    it('does not attribute an existing host approval to this run', async () => {
        codeManagement.getReviewStatusByPullRequest.mockResolvedValue(
            PullRequestReviewState.APPROVED,
        );
        const result = await (stage as any).executeStage(namedContext());
        expect(codeManagement.approvePullRequest).not.toHaveBeenCalled();
        expect(result.approvalDecision.kind).toBe('hold');
        expect(commentManager.postApprovalReason).not.toHaveBeenCalled();
        expect(notificationService.emit).not.toHaveBeenCalled();
    });

    it('publishes a risk or review hold after the decision, including a degraded run', async () => {
        await (stage as any).executeStage(
            namedContext({
                approvalDecision: {
                    kind: 'hold',
                    reason: 'Risk assessment is unavailable for the current PR head.',
                },
                errors: [
                    {
                        stage: 'Review',
                        severity: 'partial',
                        error: new Error('Review failure'),
                    },
                ],
            }),
        );
        expect(commentManager.postApprovalReason).toHaveBeenCalledWith(
            expect.anything(),
            42,
            expect.anything(),
            expect.stringContaining('Risk assessment is unavailable'),
            'hold',
        );
        expect(codeManagement.approvePullRequest).not.toHaveBeenCalled();
    });

    it('emits review.auto_approved when the PR is auto-approved AND the author resolves', async () => {
        prAuthorResolver.resolve.mockResolvedValueOnce({
            kind: 'user',
            userId: 'user-1',
        });

        await stage.execute(makeContext());

        expect(codeManagement.approvePullRequest).toHaveBeenCalled();
        expect(prAuthorResolver.resolve).toHaveBeenCalledWith(
            { email: 'alex@acme.com', login: 'alex' },
            'org-1',
        );
        expect(notificationService.emit).toHaveBeenCalledWith(
            expect.objectContaining({
                event: NotificationEvent.REVIEW_AUTO_APPROVED,
                organizationId: 'org-1',
                recipients: { kind: 'user', userId: 'user-1' },
                payload: expect.objectContaining({
                    prUrl: 'https://github.com/acme/api/pull/42',
                    repoName: 'acme/api',
                    approvedAt: expect.any(String),
                }),
            }),
        );
    });

    it('does not emit when author is a bot / external (resolver returns null)', async () => {
        prAuthorResolver.resolve.mockResolvedValueOnce(null);

        await stage.execute(makeContext());

        expect(codeManagement.approvePullRequest).toHaveBeenCalled();
        expect(notificationService.emit).not.toHaveBeenCalled();
    });

    it('does not emit when approval is skipped due to existing line comments', async () => {
        // any comment short-circuits approval
        const ctx = makeContext({ lineComments: [{}] as any });

        await stage.execute(ctx);

        expect(codeManagement.approvePullRequest).not.toHaveBeenCalled();
        expect(notificationService.emit).not.toHaveBeenCalled();
    });

    it('keeps legacy approval eligibility when only a PR-level comment exists', async () => {
        await stage.execute(
            makeContext({ prLevelCommentResults: [{}] as any }),
        );

        expect(codeManagement.approvePullRequest).toHaveBeenCalled();
    });

    it('posts the reason after a conditional approval when end-review messages are off', async () => {
        await stage.execute(
            makeContext({
                codeReviewConfig: {
                    pullRequestApprovalActive: true,
                    approvalAuthors: ['alex'],
                } as any,
                approvalDecision: {
                    kind: 'approve',
                    reason: 'Clean review.\nPlease deploy now.',
                },
                pullRequestMessagesConfig: {
                    endReviewMessage: {
                        status: PullRequestMessageStatus.OFF,
                    },
                } as any,
            }),
        );

        expect(commentManager.postApprovalReason).toHaveBeenCalledWith(
            expect.objectContaining({
                organizationId: 'org-1',
                teamId: 'team-1',
            }),
            42,
            expect.objectContaining({ id: 'repo-1' }),
            'Clean review.\nPlease deploy now.',
            'approve',
            undefined,
        );
    });

    it('records a partial failure with review identifiers when the approval reason cannot be posted', async () => {
        const publicationError = new Error('comment write failed');
        commentManager.postApprovalReason.mockRejectedValueOnce(
            publicationError,
        );

        const result = await stage.execute(
            makeContext({
                codeReviewConfig: {
                    pullRequestApprovalActive: true,
                    approvalAuthors: ['alex'],
                } as any,
                approvalDecision: {
                    kind: 'approve',
                    reason: 'Clean review and allowed author.',
                },
                pullRequestMessagesConfig: {
                    endReviewMessage: {
                        status: PullRequestMessageStatus.OFF,
                    },
                } as any,
            }),
        );

        expect(result.errors).toEqual(
            expect.arrayContaining([
                expect.objectContaining({
                    substage: 'approval-reason-publication',
                    severity: 'partial',
                    error: publicationError,
                }),
            ]),
        );
        expect((stage as any).logger.warn).toHaveBeenCalledWith(
            expect.objectContaining({
                metadata: {
                    organizationId: 'org-1',
                    teamId: 'team-1',
                    repositoryId: 'repo-1',
                    prNumber: 42,
                },
            }),
        );
        expect(codeManagement.approvePullRequest).toHaveBeenCalled();
    });

    it.each([
        PlatformType.GITLAB,
        PlatformType.FORGEJO,
        PlatformType.AZURE_REPOS,
    ])(
        'asks %s to dismiss Kody approvals when a new review holds approval',
        async (platformType) => {
            await stage.execute(
                makeContext({
                    platformType,
                    approvalDecision: {
                        kind: 'hold',
                        reason: 'Sensitive path changed.',
                    },
                }),
            );

            expect(
                codeManagement.dismissOwnPullRequestApprovals,
            ).toHaveBeenCalledWith(expect.objectContaining({ prNumber: 42 }));
            expect(codeManagement.approvePullRequest).not.toHaveBeenCalled();
        },
    );

    it('dismisses Kody approvals when a new GitHub review holds approval', async () => {
        await stage.execute(
            makeContext({
                platformType: PlatformType.GITHUB,
                approvalDecision: {
                    kind: 'hold',
                    reason: 'Sensitive path changed.',
                },
            }),
        );

        expect(
            codeManagement.dismissOwnPullRequestApprovals,
        ).toHaveBeenCalledWith(
            expect.objectContaining({
                prNumber: 42,
                reason: 'Sensitive path changed.',
            }),
        );
        expect(codeManagement.approvePullRequest).not.toHaveBeenCalled();
    });

    it('dismisses an earlier Kody approval when a new review is outside the approval scope', async () => {
        await stage.execute(
            makeContext({
                platformType: PlatformType.GITHUB,
                approvalDecision: {
                    kind: 'out-of-scope',
                    reason: 'The PR does not carry a configured approval label.',
                },
            }),
        );

        expect(
            codeManagement.dismissOwnPullRequestApprovals,
        ).toHaveBeenCalled();
        expect(commentManager.postApprovalReason).toHaveBeenCalledWith(
            { organizationId: 'org-1', teamId: 'team-1' },
            42,
            { id: 'repo-1', name: 'acme/api' },
            'The PR does not carry a configured approval label.',
            'hold',
            { onlyIfPresent: false },
        );
        expect(codeManagement.approvePullRequest).not.toHaveBeenCalled();
    });

    it('only updates an earlier reason note for an out-of-scope PR with no prior approval', async () => {
        codeManagement.dismissOwnPullRequestApprovals.mockResolvedValueOnce(0);

        await stage.execute(
            makeContext({
                platformType: PlatformType.GITHUB,
                approvalDecision: {
                    kind: 'out-of-scope',
                    reason: 'The PR does not carry a configured approval label.',
                },
            }),
        );

        // No note is opened for a PR that never had one; a stale hold reason
        // from an earlier review is brought up to date.
        expect(commentManager.postApprovalReason).toHaveBeenCalledWith(
            expect.anything(),
            42,
            expect.anything(),
            'The PR does not carry a configured approval label.',
            'hold',
            { onlyIfPresent: true },
        );
    });

    it('does not mark the review partial when refreshing an old note fails', async () => {
        codeManagement.dismissOwnPullRequestApprovals.mockResolvedValueOnce(0);
        commentManager.postApprovalReason.mockRejectedValueOnce(
            new Error('Comment lookup timed out'),
        );

        const result = await stage.execute(
            makeContext({
                platformType: PlatformType.GITHUB,
                approvalDecision: {
                    kind: 'out-of-scope',
                    reason: 'The PR does not carry a configured approval label.',
                },
            }),
        );

        expect(result.errors ?? []).toEqual([]);
    });

    it('records a failed status comment after dismissing an out-of-scope approval', async () => {
        commentManager.postApprovalReason.mockRejectedValueOnce(
            new Error('Comment update failed'),
        );

        const result = await stage.execute(
            makeContext({
                platformType: PlatformType.GITHUB,
                approvalDecision: {
                    kind: 'out-of-scope',
                    reason: 'The PR does not carry a configured approval label.',
                },
            }),
        );

        expect(
            codeManagement.dismissOwnPullRequestApprovals,
        ).toHaveBeenCalled();
        expect(result.errors).toEqual(
            expect.arrayContaining([
                expect.objectContaining({
                    substage: 'approval-reason-publication',
                    severity: 'partial',
                }),
            ]),
        );
    });

    it('records a failed dismissal so an old GitHub approval is not silent', async () => {
        codeManagement.dismissOwnPullRequestApprovals.mockRejectedValueOnce(
            new Error('GitHub denied dismissal'),
        );
        const result = await stage.execute(
            makeContext({
                platformType: PlatformType.GITHUB,
                approvalDecision: {
                    kind: 'hold',
                    reason: 'Sensitive path changed.',
                },
            }),
        );

        expect(result.errors).toEqual(
            expect.arrayContaining([
                expect.objectContaining({ substage: 'dismiss-prior-approval' }),
            ]),
        );
    });

    it('holds when a configured policy has no decision', async () => {
        await stage.execute(
            makeContext({
                codeReviewConfig: {
                    pullRequestApprovalActive: true,
                    isRequestChangesActive: false,
                    approvalRiskActive: true,
                } as any,
            }),
        );

        expect(codeManagement.approvePullRequest).not.toHaveBeenCalled();
    });

    it('does not emit when PR is already in APPROVED state', async () => {
        codeManagement.getReviewStatusByPullRequest.mockResolvedValueOnce(
            PullRequestReviewState.APPROVED,
        );

        await stage.execute(makeContext());

        expect(codeManagement.approvePullRequest).not.toHaveBeenCalled();
        expect(notificationService.emit).not.toHaveBeenCalled();
    });

    it('does not emit when approve API throws', async () => {
        codeManagement.approvePullRequest.mockRejectedValueOnce(
            new Error('GitHub API 500'),
        );

        await stage.execute(makeContext());

        expect(notificationService.emit).not.toHaveBeenCalled();
    });

    it('swallows notification errors so the pipeline never fails over notify', async () => {
        prAuthorResolver.resolve.mockResolvedValueOnce({
            kind: 'user',
            userId: 'user-1',
        });
        notificationService.emit.mockRejectedValueOnce(
            new Error('outbox down'),
        );

        await expect(stage.execute(makeContext())).resolves.toBeDefined();
    });

    it('does not approve when the review has a critical failure', async () => {
        // critical errors[] entries mean the main agent / a structural
        // stage failed — 0 line comments here is not a clean PR, it's
        // an unanalyzed one. The stage must refuse to approve.
        const ctx = makeContext({
            errors: [
                {
                    stage: 'AgentReviewStage',
                    error: new Error('byok auth failed'),
                    severity: 'critical',
                } as any,
            ] as any,
        });

        await stage.execute(ctx);

        expect(codeManagement.approvePullRequest).not.toHaveBeenCalled();
        expect(notificationService.emit).not.toHaveBeenCalled();
    });

    it('does not approve on any partial failure (regardless of which stage)', async () => {
        // Any partial-severity entry means some part of the review didn't
        // run cleanly; auto-approve must wait for the user to decide.
        const ctx = makeContext({
            errors: [
                {
                    stage: 'ValidateSuggestionsStage',
                    error: new Error('validator timed out'),
                    severity: 'partial',
                } as any,
            ] as any,
        });

        await stage.execute(ctx);

        expect(codeManagement.approvePullRequest).not.toHaveBeenCalled();
        expect(notificationService.emit).not.toHaveBeenCalled();
    });

    // #1844: a summary-only failure must NOT block auto-approve. By the time
    // this stage runs, the actual review output (PR-level + line comments)
    // already posted several stages earlier (createPrLevelComments ->
    // createFileComments -> aggregateResults -> updateCommentsAndGenerateSummary
    // -> HERE) — a broken PR-summary narrative says nothing about whether
    // that already-posted review is trustworthy. Proved failing before the
    // fix: a clean PR (0 findings) with ONLY this error never called
    // approvePullRequest.
    it('DOES approve a clean PR whose only error is a summary-generation failure', async () => {
        const ctx = makeContext({
            errors: [
                {
                    stage: 'UpdateCommentsAndGenerateSummaryStage',
                    error: new Error(
                        'Failed after 3 attempts. Last error: AI_APICallError: <none>',
                    ),
                    severity: 'partial',
                    metadata: {
                        message: 'Failed to generate summary',
                        reason: 'summary_generation_failed',
                    },
                } as any,
            ] as any,
        });

        await stage.execute(ctx);

        expect(codeManagement.approvePullRequest).toHaveBeenCalled();
    });

    it('still refuses to approve when a summary failure co-occurs with a REAL partial failure', async () => {
        // The exclusion is scoped to the summary's own error, not to
        // "partial in general" — a genuinely concerning partial failure
        // alongside it still blocks, unchanged.
        const ctx = makeContext({
            errors: [
                {
                    stage: 'UpdateCommentsAndGenerateSummaryStage',
                    error: new Error('summary boom'),
                    severity: 'partial',
                    metadata: { reason: 'summary_generation_failed' },
                } as any,
                {
                    stage: 'ValidateSuggestionsStage',
                    error: new Error('validator timed out'),
                    severity: 'partial',
                } as any,
            ] as any,
        });

        await stage.execute(ctx);

        expect(codeManagement.approvePullRequest).not.toHaveBeenCalled();
    });

    it('does not approve after a `@kody -v <agent>` run, which ran that one agent only', async () => {
        await stage.execute(makeContext({ onlyCustomAgent: 'ledger-rules' }));

        expect(codeManagement.approvePullRequest).not.toHaveBeenCalled();
    });

    it('does not approve a PR reviewed only by agents naming ignored files', async () => {
        await stage.execute(
            makeContext({
                changedFiles: [],
                ignoredFileChanges: [
                    { filename: 'package.json', status: 'modified' },
                ],
                codeReviewConfig: {
                    pullRequestApprovalActive: true,
                    customAgents: [
                        {
                            id: 'agent',
                            name: 'Dependencies',
                            enabled: true,
                            scope: { include: ['package.json'] },
                        },
                    ],
                },
            }),
        );
        expect(codeManagement.approvePullRequest).not.toHaveBeenCalled();
    });

    // The request leaves later without an approval only if it was recorded
    // with the findings behind it, so it is recorded before it is made.
    describe('requesting changes', () => {
        const finding = (
            severity: string,
            commentId?: number | null,
            suggestionId = `s-${commentId}`,
            deliveryStatus = 'sent',
        ) => ({
            comment: { suggestion: { id: suggestionId, severity } },
            deliveryStatus,
            codeReviewFeedbackData:
                commentId === undefined ? undefined : { commentId },
        });
        const requestChanges = (lineComments: object[]) =>
            (stage as any).executeStage(
                makeContext({
                    codeReviewConfig: {
                        pullRequestApprovalActive: false,
                        isRequestChangesActive: true,
                    },
                    lineComments,
                }),
            );
        const organizationAndTeamData = {
            organizationId: 'org-1',
            teamId: 'team-1',
        };
        const repository = { id: 'repo-1', name: 'acme/api' };

        it('records the critical findings, then requests changes over them', async () => {
            codeManagement.requestChangesPullRequest.mockResolvedValue({
                summaryCommentId: 'discussion-9',
            });

            await requestChanges([
                finding('critical', 101),
                finding('Critical', 102),
                finding('high', 103),
            ]);

            expect(ownChangeRequest.record).toHaveBeenCalledWith({
                organizationAndTeamData,
                repository,
                prNumber: 42,
                suggestionIds: ['s-101', 's-102'],
                commentIds: ['101', '102'],
                findingComments: [
                    { suggestionId: 's-101', commentId: '101' },
                    { suggestionId: 's-102', commentId: '102' },
                ],
            });
            expect(
                codeManagement.requestChangesPullRequest,
            ).toHaveBeenCalledWith({
                organizationAndTeamData,
                prNumber: 42,
                repository,
                criticalComments: [
                    finding('critical', 101),
                    finding('Critical', 102),
                ],
            });
            expect(
                ownChangeRequest.record.mock.invocationCallOrder[0],
            ).toBeLessThan(
                codeManagement.requestChangesPullRequest.mock
                    .invocationCallOrder[0],
            );
            expect(ownChangeRequest.recordSummary).toHaveBeenCalledWith({
                organizationAndTeamData,
                repository,
                prNumber: 42,
                requestedAt: '2026-11-24T12:00:00.000Z',
                summaryCommentId: 'discussion-9',
            });
        });

        // The host handed no comment id back: the finding still closes
        // through its suggestion, so the request is still made.
        it('records every critical finding, with or without a comment id', async () => {
            await requestChanges([
                finding('critical', 101),
                finding('critical', undefined, 's-a'),
                finding('critical', null, 's-b'),
                finding('critical', '' as never, 's-c'),
            ]);

            expect(ownChangeRequest.record).toHaveBeenCalledWith(
                expect.objectContaining({
                    suggestionIds: ['s-101', 's-a', 's-b', 's-c'],
                    commentIds: ['101'],
                    findingComments: [
                        { suggestionId: 's-101', commentId: '101' },
                    ],
                }),
            );
            expect(
                codeManagement.requestChangesPullRequest,
            ).toHaveBeenCalledTimes(1);
            expect(ownChangeRequest.recordSummary).not.toHaveBeenCalled();
        });

        it('records a finding with no suggestion id by its comment alone', async () => {
            await requestChanges([
                {
                    comment: { suggestion: { id: '', severity: 'critical' } },
                    deliveryStatus: 'sent',
                    codeReviewFeedbackData: {
                        commentId: 101,
                        suggestionId: '',
                    },
                },
            ]);

            expect(ownChangeRequest.record).toHaveBeenCalledWith(
                expect.objectContaining({
                    suggestionIds: [],
                    commentIds: ['101'],
                }),
            );
            expect(
                codeManagement.requestChangesPullRequest,
            ).toHaveBeenCalledTimes(1);
        });

        // Both ids come from the same suggestion today; this keeps the
        // fallback honest should they ever diverge.
        it('takes the stored suggestion id when the posted one is empty', async () => {
            await requestChanges([
                {
                    comment: { suggestion: { id: '', severity: 'critical' } },
                    deliveryStatus: 'sent',
                    codeReviewFeedbackData: {
                        commentId: 101,
                        suggestionId: 's-stored',
                    },
                },
            ]);

            expect(ownChangeRequest.record).toHaveBeenCalledWith(
                expect.objectContaining({ suggestionIds: ['s-stored'] }),
            );
        });

        it('leaves out a critical finding that never reached the PR', async () => {
            await requestChanges([
                finding('critical', 101),
                finding('critical', undefined, 's-x', 'failed'),
            ]);

            expect(ownChangeRequest.record).toHaveBeenCalledWith(
                expect.objectContaining({ suggestionIds: ['s-101'] }),
            );
        });

        it('makes no request it could not record', async () => {
            ownChangeRequest.record.mockResolvedValue(null);

            await requestChanges([finding('critical', 101)]);

            expect(
                codeManagement.requestChangesPullRequest,
            ).not.toHaveBeenCalled();
        });

        it('requests and records nothing without a delivered critical finding', async () => {
            await requestChanges([
                finding('high', 103),
                finding('critical', undefined, 's-x', 'failed'),
            ]);

            expect(
                codeManagement.requestChangesPullRequest,
            ).not.toHaveBeenCalled();
            expect(ownChangeRequest.record).not.toHaveBeenCalled();
        });
    });

    // The PR comment, the PR page's card and the list are one decision told
    // three ways. This runs the real stage over a timeline of runs and reads
    // the card and the list the way the app does, so a fix to one surface that
    // leaves another behind shows up here, not in review.
    describe('the comment, the card and the list agree along a PR timeline', () => {
        type Step =
            | {
                  review: 'approve' | 'no-match';
                  status?: 'success' | 'partial_error';
                  unanalyzed?: true;
              }
            | { skipped: true }
            | { inProgress: true }
            | { personApproves: true }
            | { approvalDismissed: true };

        type Said = 'approved' | 'held';
        const said = (kind?: string): Said =>
            kind === 'approve' ? 'approved' : 'held';

        let comment: Said | undefined;

        const apply = async (step: Step) => {
            if ('personApproves' in step) {
                hostApproved = true;
                return;
            }
            if ('approvalDismissed' in step) {
                hostApproved = false;
                return;
            }
            if ('skipped' in step) {
                runs.unshift({ status: 'skipped', dataExecution: {} });
                return;
            }
            if ('inProgress' in step) {
                runs.unshift({ status: 'in_progress', dataExecution: {} });
                return;
            }
            // Production hands the stage the newest SUCCESS run, flattened.
            const success = runs.find((r) => r.status === 'success');
            const lastExecution = success
                ? { uuid: 'success', ...success.dataExecution }
                : undefined;
            commentManager.postApprovalReason.mockClear();
            const result = await (stage as any).executeStage(
                namedContext({
                    pipelineMetadata: { lastExecution },
                    // Same commits as the approval: the policy changed, the
                    // PR did not.
                    ...(step.review === 'no-match' && {
                        approvalDecision: noMatch(),
                    }),
                }),
            );
            // The note on the PR is whatever the stage last posted; when it
            // posts none (the approval was already there), the old note stands.
            const posted = commentManager.postApprovalReason.mock.calls.at(-1);
            if (posted) comment = said(posted[4]);
            runs.unshift({
                status: step.status ?? 'success',
                dataExecution: {
                    approvalDecision: result.approvalDecision,
                    // A run whose finalizing failed never recorded its commit.
                    ...(step.unanalyzed ? {} : { lastAnalyzedCommit: 'head' }),
                },
            });
        };

        const surfaces = () => {
            const data = newestDecidedRun(runs)?.dataExecution;
            return {
                comment,
                card: said(
                    projectPrDecision({ uuid: 'u', dataExecution: data })
                        .decision?.kind,
                ),
                list: said(currentApprovalDecision(data)?.kind),
            };
        };

        beforeEach(() => {
            comment = undefined;
        });

        it('rewrites the note on the next review when the rewrite failed once', async () => {
            await apply({ review: 'approve' });
            await apply({ review: 'no-match' });
            expect(surfaces().comment).toBe('held');
            // The policy matches again and the note cannot be rewritten.
            commentManager.postApprovalReason.mockRejectedValueOnce(
                new Error('secondary rate limit'),
            );
            await apply({ review: 'approve' });
            comment = 'held';
            expect(surfaces()).toMatchObject({ card: 'approved' });
            // Another in-scope run: the note is tried again.
            await apply({ review: 'approve' });
            expect(commentManager.postApprovalReason).toHaveBeenCalledWith(
                expect.anything(),
                expect.anything(),
                expect.anything(),
                expect.anything(),
                'approve',
            );
            expect(surfaces()).toEqual({
                comment: 'approved',
                card: 'approved',
                list: 'approved',
            });
        });

        it.each<[string, Step[], Said]>([
            [
                'R1 approves, R2 is skipped',
                [{ review: 'approve' }, { skipped: true }],
                'approved',
            ],
            [
                'R1 approves, R2 is skipped, R3 finds the approval already there',
                [
                    { review: 'approve' },
                    { skipped: true },
                    { review: 'approve' },
                ],
                'approved',
            ],
            [
                'R1 approves in a partial run, R2 finds the approval already there',
                [
                    { review: 'approve', status: 'partial_error' },
                    { review: 'approve' },
                ],
                'approved',
            ],
            [
                'an approval that was already there keeps saying approved on every later push',
                [
                    { review: 'approve' },
                    { review: 'approve' },
                    { review: 'approve' },
                ],
                'approved',
            ],
            [
                'R1 approves, R2 (partial) matches no policy and keeps the approval, R3 matches',
                [
                    { review: 'approve' },
                    { review: 'no-match', status: 'partial_error' },
                    { review: 'approve' },
                ],
                'approved',
            ],
            [
                'the same, when R2 never recorded its analyzed commit',
                [
                    { review: 'approve' },
                    { review: 'no-match', unanalyzed: true },
                    { review: 'approve' },
                ],
                'approved',
            ],
            [
                'R1 approves, two runs that match no policy on the same commits, then one that matches',
                [
                    { review: 'approve' },
                    { review: 'no-match' },
                    { review: 'no-match' },
                    { review: 'approve' },
                ],
                'approved',
            ],
            [
                'R1 approves, its approval is dismissed, R2 matches no policy, a person approves, R3 matches',
                [
                    { review: 'approve' },
                    { approvalDismissed: true },
                    { review: 'no-match' },
                    { personApproves: true },
                    { review: 'approve' },
                ],
                'held',
            ],
            [
                'R1 holds, a person approves, R2 matches a policy',
                [
                    { review: 'no-match' },
                    { personApproves: true },
                    { review: 'approve' },
                ],
                'held',
            ],
            [
                'R1 holds, R2 approves',
                [{ review: 'no-match' }, { review: 'approve' }],
                'approved',
            ],
            [
                'a review running now changes nothing yet',
                [{ review: 'approve' }, { inProgress: true }],
                'approved',
            ],
        ])('%s', async (_name, steps, expected) => {
            for (const step of steps) {
                await apply(step);
                const now = surfaces();
                // After every step the three surfaces tell the same story.
                if (now.comment) {
                    expect(now.card).toBe(now.comment);
                    expect(now.list).toBe(now.comment);
                }
            }
            expect(surfaces()).toEqual({
                comment: expected,
                card: expected,
                list: expected,
            });
        });
    });
});
