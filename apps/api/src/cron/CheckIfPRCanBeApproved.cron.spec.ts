import { NO_RATIONALE_FROM_MODEL } from '@libs/code-review/domain/approval/assess-policy-eligibility';
import { AutomationStatus } from '@libs/automation/domain/automation/enum/automation-status';
import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';
import { approvalPrMetadataKey } from '@libs/code-review/domain/approval/approval-pr-metadata';
import { CheckIfPRCanBeApprovedCronProvider } from './CheckIfPRCanBeApproved.cron';

jest.mock('@libs/core/log/logger', () => ({
    createLogger: jest.fn().mockReturnValue({
        log: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
    }),
}));

type Deps = {
    automationExecutionService: {
        findLatestExecutionByFilters: jest.Mock;
        find: jest.Mock;
        update: jest.Mock;
    };
    codeManagementService: {
        getPullRequest: jest.Mock;
        getPullRequestReviewThreads: jest.Mock;
        getPullRequestReviewComments: jest.Mock;
        checkIfPullRequestShouldBeApproved: jest.Mock;
        getReviewStatusByPullRequest: jest.Mock;
        approvePullRequest: jest.Mock;
        getAllCommentsInPullRequest: jest.Mock;
        getApprovalTeamMembership: jest.Mock;
    };
    pullRequestMessagesService: {
        findOne: jest.Mock;
    };
};

function buildDeps(): Deps {
    return {
        automationExecutionService: {
            findLatestExecutionByFilters: jest.fn().mockResolvedValue(null),
            find: jest.fn().mockResolvedValue([]),
            update: jest.fn().mockResolvedValue(undefined),
        },
        codeManagementService: {
            getPullRequest: jest.fn().mockResolvedValue(undefined),
            getPullRequestReviewThreads: jest.fn().mockResolvedValue([]),
            getPullRequestReviewComments: jest.fn().mockResolvedValue([]),
            checkIfPullRequestShouldBeApproved: jest
                .fn()
                .mockResolvedValue(undefined),
            getReviewStatusByPullRequest: jest.fn().mockResolvedValue('NONE'),
            approvePullRequest: jest.fn().mockResolvedValue(undefined),
            getAllCommentsInPullRequest: jest.fn().mockResolvedValue([]),
            getApprovalTeamMembership: jest
                .fn()
                .mockResolvedValue('not-member'),
        },
        pullRequestMessagesService: {
            findOne: jest.fn().mockResolvedValue(null),
        },
    };
}

function buildProvider(
    deps: Deps,
    conditionalApprovalEnabled = true,
    approvalPolicies?: { evaluate: jest.Mock },
): CheckIfPRCanBeApprovedCronProvider {
    return new CheckIfPRCanBeApprovedCronProvider(
        {} as any, // teamService
        {} as any, // parametersService
        {} as any, // pullRequestService
        {} as any, // codeBaseConfigService
        deps.codeManagementService as any,
        deps.automationExecutionService as any,
        {} as any, // automationService
        {} as any, // teamAutomationService
        deps.pullRequestMessagesService as any,
        {} as any, // distributedLockService
        {
            isEnabled: jest.fn().mockResolvedValue(conditionalApprovalEnabled),
        } as any,
        undefined, // organizationParameters
        approvalPolicies as any,
    );
}

const ORG_DATA = { organizationId: 'org-1', teamId: 'team-1' } as any;

it('does not approve a Bitbucket PR when labels cannot be verified', async () => {
    const deps = buildDeps();
    const provider = buildProvider(deps);
    const result = await (provider as any).shouldApprovePR({
        organizationAndTeamData: ORG_DATA,
        pr: basePr({ provider: PlatformType.BITBUCKET }),
        codeReviewConfig: {
            pullRequestApprovalActive: true,
            approvalLabels: ['ready'],
        },
        teamAutomationId: 'automation-1',
    });
    expect(result).toBe(false);
    expect(deps.codeManagementService.getPullRequest).not.toHaveBeenCalled();
});

function basePr(overrides: Record<string, any> = {}) {
    return {
        number: 7,
        provider: PlatformType.GITHUB,
        repository: { id: 'repo-1', name: 'repo-name' },
        ...overrides,
    };
}

describe('CheckIfPRCanBeApprovedCronProvider (deterministic logic)', () => {
    afterEach(() => {
        jest.clearAllMocks();
    });

    describe('getLastAnalyzedCommitSha', () => {
        let provider: CheckIfPRCanBeApprovedCronProvider;

        beforeEach(() => {
            provider = buildProvider(buildDeps());
        });

        const call = (input?: any): string | null =>
            (provider as any).getLastAnalyzedCommitSha(input);

        it('returns null for undefined', () => {
            expect(call(undefined)).toBeNull();
        });

        it('returns null for the empty string (falsy guard)', () => {
            expect(call('')).toBeNull();
        });

        it('returns the string as-is when given a non-empty string', () => {
            expect(call('abc123')).toBe('abc123');
        });

        it('returns null for a number (neither string nor object branch)', () => {
            expect(call(123)).toBeNull();
        });

        it('returns null for an object with no known sha field', () => {
            expect(call({ foo: 'bar' })).toBeNull();
        });

        it('reads .commit.sha when .sha and .commitSha are absent', () => {
            expect(call({ commit: { sha: 'sha-c' } })).toBe('sha-c');
        });

        it('prefers .sha over .commitSha and .commit.sha', () => {
            expect(
                call({
                    sha: 'sha-a',
                    commitSha: 'sha-b',
                    commit: { sha: 'sha-c' },
                }),
            ).toBe('sha-a');
        });

        it('prefers .commitSha over .commit.sha when .sha is absent', () => {
            expect(call({ commitSha: 'sha-b', commit: { sha: 'sha-c' } })).toBe(
                'sha-b',
            );
        });
    });

    describe('hasInProgressReviewExecution', () => {
        const call = (deps: Deps, args: any): Promise<boolean> =>
            (buildProvider(deps) as any).hasInProgressReviewExecution(args);

        it('returns false and does not query when teamAutomationId is empty', async () => {
            const deps = buildDeps();
            const result = await call(deps, {
                teamAutomationId: '',
                pullRequestNumber: 7,
                repositoryId: 'repo-1',
            });
            expect(result).toBe(false);
            expect(deps.automationExecutionService.find).not.toHaveBeenCalled();
        });

        it('returns false and does not query when pullRequestNumber is not a number', async () => {
            const deps = buildDeps();
            const result = await call(deps, {
                teamAutomationId: 'ta-1',
                pullRequestNumber: '7' as any,
                repositoryId: 'repo-1',
            });
            expect(result).toBe(false);
            expect(deps.automationExecutionService.find).not.toHaveBeenCalled();
        });

        it('treats pullRequestNumber 0 as a valid number and queries', async () => {
            const deps = buildDeps();
            deps.automationExecutionService.find.mockResolvedValue([]);
            const result = await call(deps, {
                teamAutomationId: 'ta-1',
                pullRequestNumber: 0,
                repositoryId: 'repo-1',
            });
            expect(result).toBe(false);
            expect(deps.automationExecutionService.find).toHaveBeenCalledTimes(
                1,
            );
        });

        it('returns false for an empty result array (length 0 boundary)', async () => {
            const deps = buildDeps();
            deps.automationExecutionService.find.mockResolvedValue([]);
            const result = await call(deps, {
                teamAutomationId: 'ta-1',
                pullRequestNumber: 7,
            });
            expect(result).toBe(false);
        });

        it('returns true for exactly one in-progress execution (length 1 boundary)', async () => {
            const deps = buildDeps();
            deps.automationExecutionService.find.mockResolvedValue([{ id: 1 }]);
            const result = await call(deps, {
                teamAutomationId: 'ta-1',
                pullRequestNumber: 7,
            });
            expect(result).toBe(true);
        });

        it('returns false when the service returns a non-array', async () => {
            const deps = buildDeps();
            deps.automationExecutionService.find.mockResolvedValue(null);
            const result = await call(deps, {
                teamAutomationId: 'ta-1',
                pullRequestNumber: 7,
            });
            expect(result).toBe(false);
        });

        it('includes repositoryId in the filter and pins the IN_PROGRESS status', async () => {
            const deps = buildDeps();
            deps.automationExecutionService.find.mockResolvedValue([]);
            await call(deps, {
                teamAutomationId: 'ta-1',
                pullRequestNumber: 7,
                repositoryId: 'repo-1',
            });
            expect(deps.automationExecutionService.find).toHaveBeenCalledWith({
                teamAutomation: { uuid: 'ta-1' },
                pullRequestNumber: 7,
                repositoryId: 'repo-1',
                status: AutomationStatus.IN_PROGRESS,
            });
        });

        it('omits repositoryId from the filter when it is not provided', async () => {
            const deps = buildDeps();
            deps.automationExecutionService.find.mockResolvedValue([]);
            await call(deps, {
                teamAutomationId: 'ta-1',
                pullRequestNumber: 7,
            });
            expect(deps.automationExecutionService.find).toHaveBeenCalledWith({
                teamAutomation: { uuid: 'ta-1' },
                pullRequestNumber: 7,
                status: AutomationStatus.IN_PROGRESS,
            });
            const filter =
                deps.automationExecutionService.find.mock.calls[0][0];
            expect('repositoryId' in filter).toBe(false);
        });
    });

    describe('shouldApprovePR', () => {
        const call = (deps: Deps, args: any): Promise<boolean> =>
            (buildProvider(deps) as any).shouldApprovePR(args);

        it('queries the latest successful or partial execution with the exact filter', async () => {
            const deps = buildDeps();
            await call(deps, {
                organizationAndTeamData: ORG_DATA,
                pr: basePr(),
                teamAutomationId: 'ta-1',
            });
            expect(
                deps.automationExecutionService.findLatestExecutionByFilters,
            ).toHaveBeenCalledWith({
                status: [
                    AutomationStatus.SUCCESS,
                    AutomationStatus.PARTIAL_ERROR,
                ],
                teamAutomation: { uuid: 'ta-1' },
                pullRequestNumber: 7,
                repositoryId: 'repo-1',
            });
        });

        it('returns false and skips review lookup when a new commit exists since last review', async () => {
            const deps = buildDeps();
            deps.automationExecutionService.findLatestExecutionByFilters.mockResolvedValue(
                { dataExecution: { lastAnalyzedCommit: 'sha-old' } },
            );
            deps.codeManagementService.getPullRequest.mockResolvedValue({
                head: { sha: 'sha-new' },
            });

            const result = await call(deps, {
                organizationAndTeamData: ORG_DATA,
                pr: basePr(),
                teamAutomationId: 'ta-1',
            });

            expect(result).toBe(false);
            expect(
                deps.codeManagementService.getPullRequestReviewThreads,
            ).not.toHaveBeenCalled();
        });

        it('proceeds past the commit check when the head sha matches the last analyzed sha', async () => {
            const deps = buildDeps();
            deps.automationExecutionService.findLatestExecutionByFilters.mockResolvedValue(
                { dataExecution: { lastAnalyzedCommit: 'sha-1' } },
            );
            deps.codeManagementService.getPullRequest.mockResolvedValue({
                head: { sha: 'sha-1' },
            });

            const result = await call(deps, {
                organizationAndTeamData: ORG_DATA,
                pr: basePr(),
                teamAutomationId: 'ta-1',
            });

            // empty review threads -> false, but the review lookup DID run
            expect(result).toBe(false);
            expect(
                deps.codeManagementService.getPullRequestReviewThreads,
            ).toHaveBeenCalledTimes(1);
        });

        it('reads the head sha from the headSha fallback field', async () => {
            const deps = buildDeps();
            deps.automationExecutionService.findLatestExecutionByFilters.mockResolvedValue(
                { dataExecution: { lastAnalyzedCommit: 'sha-old' } },
            );
            deps.codeManagementService.getPullRequest.mockResolvedValue({
                headSha: 'sha-new',
            });

            const result = await call(deps, {
                organizationAndTeamData: ORG_DATA,
                pr: basePr(),
                teamAutomationId: 'ta-1',
            });

            expect(result).toBe(false);
            expect(
                deps.codeManagementService.getPullRequestReviewThreads,
            ).not.toHaveBeenCalled();
        });

        it('reads the head sha from the head.commit.sha fallback field', async () => {
            const deps = buildDeps();
            deps.automationExecutionService.findLatestExecutionByFilters.mockResolvedValue(
                { dataExecution: { lastAnalyzedCommit: 'sha-old' } },
            );
            deps.codeManagementService.getPullRequest.mockResolvedValue({
                head: { commit: { sha: 'sha-new' } },
            });

            const result = await call(deps, {
                organizationAndTeamData: ORG_DATA,
                pr: basePr(),
                teamAutomationId: 'ta-1',
            });

            expect(result).toBe(false);
        });

        it('does not fetch the current PR when there is no last analyzed commit', async () => {
            const deps = buildDeps();
            deps.automationExecutionService.findLatestExecutionByFilters.mockResolvedValue(
                null,
            );

            await call(deps, {
                organizationAndTeamData: ORG_DATA,
                pr: basePr(),
                teamAutomationId: 'ta-1',
            });

            expect(
                deps.codeManagementService.getPullRequest,
            ).not.toHaveBeenCalled();
        });

        it('proceeds when the current head sha is not resolvable (falsy head)', async () => {
            const deps = buildDeps();
            deps.automationExecutionService.findLatestExecutionByFilters.mockResolvedValue(
                { dataExecution: { lastAnalyzedCommit: 'sha-old' } },
            );
            deps.codeManagementService.getPullRequest.mockResolvedValue({});

            const result = await call(deps, {
                organizationAndTeamData: ORG_DATA,
                pr: basePr(),
                teamAutomationId: 'ta-1',
            });

            expect(result).toBe(false);
            expect(
                deps.codeManagementService.getPullRequestReviewThreads,
            ).toHaveBeenCalledTimes(1);
        });

        it('uses review THREADS for GitHub and not review comments', async () => {
            const deps = buildDeps();
            await call(deps, {
                organizationAndTeamData: ORG_DATA,
                pr: basePr({ provider: PlatformType.GITHUB }),
                teamAutomationId: 'ta-1',
            });
            expect(
                deps.codeManagementService.getPullRequestReviewThreads,
            ).toHaveBeenCalledTimes(1);
            expect(
                deps.codeManagementService.getPullRequestReviewComments,
            ).not.toHaveBeenCalled();
        });

        it('uses review COMMENTS for non-GitHub providers', async () => {
            const deps = buildDeps();
            await call(deps, {
                organizationAndTeamData: ORG_DATA,
                pr: basePr({ provider: PlatformType.GITLAB }),
                teamAutomationId: 'ta-1',
            });
            expect(
                deps.codeManagementService.getPullRequestReviewComments,
            ).toHaveBeenCalledTimes(1);
            expect(
                deps.codeManagementService.getPullRequestReviewThreads,
            ).not.toHaveBeenCalled();
        });

        it('returns false when there are no review comments', async () => {
            const deps = buildDeps();
            deps.codeManagementService.getPullRequestReviewThreads.mockResolvedValue(
                [],
            );
            const result = await call(deps, {
                organizationAndTeamData: ORG_DATA,
                pr: basePr(),
                teamAutomationId: 'ta-1',
            });
            expect(result).toBe(false);
        });

        it('records a legacy approval on the run, so the app stops showing the review hold', async () => {
            const deps = buildDeps();
            const execution = {
                uuid: 'exec-9',
                dataExecution: {
                    lastAnalyzedCommit: 'sha-1',
                    approvalDecision: {
                        kind: 'hold',
                        reason: 'The review is not clean or did not complete.',
                    },
                },
            };
            deps.automationExecutionService.findLatestExecutionByFilters.mockResolvedValue(
                execution,
            );
            deps.codeManagementService.getPullRequest.mockResolvedValue({
                head: { sha: 'sha-1' },
            });
            deps.codeManagementService.getPullRequestReviewThreads.mockResolvedValue(
                [{ fullDatabaseId: 1, isResolved: true }],
            );
            deps.automationExecutionService.find.mockResolvedValue([]);

            deps.codeManagementService.getReviewStatusByPullRequest.mockResolvedValue(
                'APPROVED',
            );

            const result = await call(deps, {
                organizationAndTeamData: ORG_DATA,
                pr: basePr(),
                teamAutomationId: 'ta-1',
            });

            expect(result).toBe(true);
            const [filter, written] =
                deps.automationExecutionService.update.mock.calls.at(-1);
            expect(filter).toEqual({ uuid: 'exec-9' });
            expect(written.dataExecution.approvalRecheck).toMatchObject({
                kind: 'approve',
            });
            expect(written.dataExecution.approvalDecision.kind).toBe('hold');
        });

        it('looks up the provider status once, not on every pass over an approved PR', async () => {
            const deps = buildDeps();
            deps.automationExecutionService.findLatestExecutionByFilters.mockResolvedValue(
                {
                    uuid: 'exec-9',
                    dataExecution: {
                        lastAnalyzedCommit: 'sha-1',
                        approvalDecision: { kind: 'hold', reason: 'x' },
                    },
                },
            );
            deps.codeManagementService.getPullRequest.mockResolvedValue({
                head: { sha: 'sha-1' },
            });
            deps.codeManagementService.getPullRequestReviewThreads.mockResolvedValue(
                [{ fullDatabaseId: 1, isResolved: true }],
            );
            deps.automationExecutionService.find.mockResolvedValue([]);
            deps.codeManagementService.getReviewStatusByPullRequest.mockResolvedValue(
                'APPROVED',
            );
            const pass = () =>
                call(deps, {
                    organizationAndTeamData: ORG_DATA,
                    pr: basePr(),
                    teamAutomationId: 'ta-1',
                });

            await pass();
            const lookups =
                deps.codeManagementService.getReviewStatusByPullRequest.mock
                    .calls.length;
            await pass();
            await pass();

            expect(lookups).toBe(1);
            expect(
                deps.codeManagementService.getReviewStatusByPullRequest,
            ).toHaveBeenCalledTimes(1);
            expect(
                deps.automationExecutionService.update,
            ).toHaveBeenCalledTimes(1);
        });

        it('does not record an approval the provider did not confirm', async () => {
            const deps = buildDeps();
            deps.automationExecutionService.findLatestExecutionByFilters.mockResolvedValue(
                {
                    uuid: 'exec-9',
                    dataExecution: {
                        lastAnalyzedCommit: 'sha-1',
                        approvalDecision: { kind: 'hold', reason: 'x' },
                    },
                },
            );
            deps.codeManagementService.getPullRequest.mockResolvedValue({
                head: { sha: 'sha-1' },
            });
            deps.codeManagementService.getPullRequestReviewThreads.mockResolvedValue(
                [{ fullDatabaseId: 1, isResolved: true }],
            );
            deps.automationExecutionService.find.mockResolvedValue([]);
            // The default status stays NONE: a refused approval returned nothing.

            await call(deps, {
                organizationAndTeamData: ORG_DATA,
                pr: basePr(),
                teamAutomationId: 'ta-1',
            });

            expect(
                deps.automationExecutionService.update,
            ).not.toHaveBeenCalled();
        });

        it('approves when every review comment is resolved and no review is in progress', async () => {
            const deps = buildDeps();
            deps.codeManagementService.getPullRequestReviewThreads.mockResolvedValue(
                [{ fullDatabaseId: 1, isResolved: true }],
            );
            deps.automationExecutionService.find.mockResolvedValue([]);

            const result = await call(deps, {
                organizationAndTeamData: ORG_DATA,
                pr: basePr(),
                teamAutomationId: 'ta-1',
            });

            expect(result).toBe(true);
            expect(
                deps.codeManagementService.checkIfPullRequestShouldBeApproved,
            ).toHaveBeenCalledTimes(1);
        });

        describe('with a list of who can dismiss findings', () => {
            const listedConfig = { findingDismissal: { users: ['42'] } };

            it('does not approve when someone not listed resolved a finding', async () => {
                const deps = buildDeps();
                deps.codeManagementService.getPullRequestReviewThreads.mockResolvedValue(
                    [
                        {
                            fullDatabaseId: 1,
                            isResolved: true,
                            resolvedBy: { id: 7, handle: 'sam' },
                        },
                    ],
                );
                deps.automationExecutionService.find.mockResolvedValue([]);

                const result = await call(deps, {
                    organizationAndTeamData: ORG_DATA,
                    pr: basePr({ suggestions: [{ comment: { id: 1 } }] }),
                    codeReviewConfig: listedConfig,
                    teamAutomationId: 'ta-1',
                });

                expect(result).toBe(false);
                expect(
                    deps.codeManagementService
                        .checkIfPullRequestShouldBeApproved,
                ).not.toHaveBeenCalled();
            });

            it('approves when a listed person resolved it', async () => {
                const deps = buildDeps();
                deps.codeManagementService.getPullRequestReviewThreads.mockResolvedValue(
                    [
                        {
                            fullDatabaseId: 1,
                            isResolved: true,
                            resolvedBy: { id: 42, handle: 'lee' },
                        },
                    ],
                );
                deps.automationExecutionService.find.mockResolvedValue([]);

                const result = await call(deps, {
                    organizationAndTeamData: ORG_DATA,
                    pr: basePr({ suggestions: [{ comment: { id: 1 } }] }),
                    codeReviewConfig: listedConfig,
                    teamAutomationId: 'ta-1',
                });

                expect(result).toBe(true);
            });

            it('judges only Kody findings, not other threads', async () => {
                const deps = buildDeps();
                deps.codeManagementService.getPullRequestReviewThreads.mockResolvedValue(
                    [
                        {
                            fullDatabaseId: 1,
                            isResolved: true,
                            resolvedBy: { id: 7, handle: 'sam' },
                        },
                    ],
                );
                deps.automationExecutionService.find.mockResolvedValue([]);

                const result = await call(deps, {
                    organizationAndTeamData: ORG_DATA,
                    pr: basePr(),
                    codeReviewConfig: listedConfig,
                    teamAutomationId: 'ta-1',
                });

                expect(result).toBe(true);
            });

            it.each([
                ['a listed person replied', 'guid-42', true],
                ['only someone not listed replied', 'guid-7', false],
            ])(
                'on Azure, approves a resolved thread only when %s',
                async (_label, replier, approves) => {
                    const deps = buildDeps();
                    deps.codeManagementService.getPullRequestReviewComments.mockResolvedValue(
                        [
                            {
                                id: 1,
                                threadId: 100,
                                commentType: 'codeChange',
                                isResolved: true,
                                replyAuthors: [{ id: replier }],
                            },
                        ],
                    );
                    deps.automationExecutionService.find.mockResolvedValue([]);

                    const result = await call(deps, {
                        organizationAndTeamData: ORG_DATA,
                        pr: basePr({
                            provider: PlatformType.AZURE_REPOS,
                            suggestions: [{ comment: { id: 100 } }],
                        }),
                        codeReviewConfig: {
                            findingDismissal: { users: ['GUID-42'] },
                        },
                        teamAutomationId: 'ta-1',
                    });

                    expect(result).toBe(approves);
                },
            );
        });

        it('returns undefined (no approval) when not every review comment is resolved', async () => {
            const deps = buildDeps();
            deps.codeManagementService.getPullRequestReviewThreads.mockResolvedValue(
                [
                    { fullDatabaseId: 1, isResolved: true },
                    { fullDatabaseId: 2, isResolved: false },
                ],
            );

            const result = await call(deps, {
                organizationAndTeamData: ORG_DATA,
                pr: basePr(),
                teamAutomationId: 'ta-1',
            });

            expect(result).toBeUndefined();
            expect(
                deps.codeManagementService.checkIfPullRequestShouldBeApproved,
            ).not.toHaveBeenCalled();
        });

        it('returns false without approving when a review is in progress despite all comments resolved', async () => {
            const deps = buildDeps();
            deps.codeManagementService.getPullRequestReviewThreads.mockResolvedValue(
                [{ fullDatabaseId: 1, isResolved: true }],
            );
            deps.automationExecutionService.find.mockResolvedValue([
                { id: 'exec-1' },
            ]);

            const result = await call(deps, {
                organizationAndTeamData: ORG_DATA,
                pr: basePr(),
                teamAutomationId: 'ta-1',
            });

            expect(result).toBe(false);
            expect(
                deps.codeManagementService.checkIfPullRequestShouldBeApproved,
            ).not.toHaveBeenCalled();
        });

        it('returns false when the review lookup throws (fail-safe catch)', async () => {
            const deps = buildDeps();
            deps.codeManagementService.getPullRequestReviewThreads.mockRejectedValue(
                new Error('provider down'),
            );

            const result = await call(deps, {
                organizationAndTeamData: ORG_DATA,
                pr: basePr(),
                teamAutomationId: 'ta-1',
            });

            expect(result).toBe(false);
        });

        it('keeps only CODE-type comments for Azure Repos', async () => {
            const deps = buildDeps();
            // Azure uses getPullRequestReviewComments; the text comment is
            // unresolved and must be filtered out so approval can still happen.
            deps.codeManagementService.getPullRequestReviewComments.mockResolvedValue(
                [
                    { commentType: 'codeChange', isResolved: true },
                    { commentType: 'text', isResolved: false },
                ],
            );
            deps.automationExecutionService.find.mockResolvedValue([]);

            const result = await call(deps, {
                organizationAndTeamData: ORG_DATA,
                pr: basePr({ provider: PlatformType.AZURE_REPOS }),
                teamAutomationId: 'ta-1',
            });

            expect(result).toBe(true);
        });

        it('filters review comments to those matching delivered suggestions (GitHub id + fullDatabaseId)', async () => {
            const deps = buildDeps();
            deps.codeManagementService.getPullRequestReviewThreads.mockResolvedValue(
                [
                    { fullDatabaseId: 100, isResolved: true },
                    { id: 'c2', isResolved: true },
                    // unmatched + unresolved: must be filtered out, else approval fails
                    { fullDatabaseId: 999, isResolved: false },
                    // no id at all: must be filtered out
                    { isResolved: false },
                ],
            );
            deps.automationExecutionService.find.mockResolvedValue([]);

            const result = await call(deps, {
                organizationAndTeamData: ORG_DATA,
                pr: basePr({
                    suggestions: [
                        { comment: { id: 100 } },
                        { comment: { id: 'c2' } },
                    ],
                }),
                teamAutomationId: 'ta-1',
            });

            expect(result).toBe(true);
        });

        it('counts a finding the implementation check marked implemented as closed, even with its thread open', async () => {
            const deps = buildDeps();
            deps.codeManagementService.getPullRequestReviewThreads.mockResolvedValue(
                [
                    { fullDatabaseId: 100, isResolved: false },
                    { fullDatabaseId: 101, isResolved: true },
                ],
            );
            deps.automationExecutionService.find.mockResolvedValue([]);

            const result = await call(deps, {
                organizationAndTeamData: ORG_DATA,
                pr: basePr({
                    suggestions: [
                        {
                            comment: { id: 100 },
                            implementationStatus: 'implemented',
                        },
                        { comment: { id: 101 } },
                    ],
                }),
                teamAutomationId: 'ta-1',
            });

            expect(result).toBe(true);
            expect(
                deps.codeManagementService.checkIfPullRequestShouldBeApproved,
            ).toHaveBeenCalledTimes(1);
        });

        it('approves when every delivered finding was implemented, threads still open', async () => {
            const deps = buildDeps();
            deps.codeManagementService.getPullRequestReviewComments.mockResolvedValue(
                [{ id: 'c1', isResolved: false }],
            );
            deps.automationExecutionService.find.mockResolvedValue([]);

            const result = await call(deps, {
                organizationAndTeamData: ORG_DATA,
                pr: basePr({
                    provider: PlatformType.GITLAB,
                    suggestions: [
                        {
                            comment: { id: 'c1' },
                            implementationStatus: 'implemented',
                        },
                    ],
                }),
                teamAutomationId: 'ta-1',
            });

            expect(result).toBe(true);
            expect(
                deps.codeManagementService.checkIfPullRequestShouldBeApproved,
            ).toHaveBeenCalledTimes(1);
        });

        it('holds while an open finding is missing from the host, even with an implemented one beside it', async () => {
            const deps = buildDeps();
            deps.codeManagementService.getPullRequestReviewThreads.mockResolvedValue(
                [
                    { fullDatabaseId: 100, isResolved: false },
                    { fullDatabaseId: 101, isResolved: true },
                ],
            );
            deps.automationExecutionService.find.mockResolvedValue([]);

            const result = await call(deps, {
                organizationAndTeamData: ORG_DATA,
                pr: basePr({
                    suggestions: [
                        {
                            comment: { id: 100 },
                            implementationStatus: 'implemented',
                        },
                        { comment: { id: 101 } },
                        { comment: { id: 102 } },
                    ],
                }),
                teamAutomationId: 'ta-1',
            });

            expect(result).toBe(false);
            expect(
                deps.codeManagementService.checkIfPullRequestShouldBeApproved,
            ).not.toHaveBeenCalled();
        });

        it('approves when every delivered finding was implemented and the host lists no comments', async () => {
            const deps = buildDeps();
            deps.codeManagementService.getPullRequestReviewComments.mockResolvedValue(
                [],
            );
            deps.automationExecutionService.find.mockResolvedValue([]);

            const result = await call(deps, {
                organizationAndTeamData: ORG_DATA,
                pr: basePr({
                    provider: PlatformType.GITLAB,
                    suggestions: [
                        {
                            comment: { id: 'c1' },
                            implementationStatus: 'implemented',
                        },
                    ],
                }),
                teamAutomationId: 'ta-1',
            });

            expect(result).toBe(true);
            expect(
                deps.codeManagementService.checkIfPullRequestShouldBeApproved,
            ).toHaveBeenCalledTimes(1);
        });

        it('keeps a partially implemented finding with an open thread from approving', async () => {
            const deps = buildDeps();
            deps.codeManagementService.getPullRequestReviewThreads.mockResolvedValue(
                [{ fullDatabaseId: 100, isResolved: false }],
            );
            deps.automationExecutionService.find.mockResolvedValue([]);

            const result = await call(deps, {
                organizationAndTeamData: ORG_DATA,
                pr: basePr({
                    suggestions: [
                        {
                            comment: { id: 100 },
                            implementationStatus: 'partially_implemented',
                        },
                    ],
                }),
                teamAutomationId: 'ta-1',
            });

            expect(result).toBeUndefined();
            expect(
                deps.codeManagementService.checkIfPullRequestShouldBeApproved,
            ).not.toHaveBeenCalled();
        });

        it('returns false when no review comment matches any delivered suggestion', async () => {
            const deps = buildDeps();
            deps.codeManagementService.getPullRequestReviewThreads.mockResolvedValue(
                [{ fullDatabaseId: 'y', isResolved: true }],
            );

            const result = await call(deps, {
                organizationAndTeamData: ORG_DATA,
                pr: basePr({ suggestions: [{ comment: { id: 'x' } }] }),
                teamAutomationId: 'ta-1',
            });

            expect(result).toBe(false);
            expect(
                deps.codeManagementService.checkIfPullRequestShouldBeApproved,
            ).not.toHaveBeenCalled();
        });

        it('strips start/end review message comments before evaluating resolution', async () => {
            const deps = buildDeps();
            deps.pullRequestMessagesService.findOne.mockResolvedValue({
                startReviewMessage: { content: 'START' },
                endReviewMessage: { content: 'END' },
            });
            deps.codeManagementService.getPullRequestReviewThreads.mockResolvedValue(
                [
                    // unresolved bot messages that must be stripped
                    { body: 'START', isResolved: false },
                    { body: 'END', isResolved: false },
                    // real, resolved comment that remains
                    { body: 'real feedback', isResolved: true },
                ],
            );
            deps.automationExecutionService.find.mockResolvedValue([]);

            const result = await call(deps, {
                organizationAndTeamData: ORG_DATA,
                pr: basePr(),
                teamAutomationId: 'ta-1',
            });

            expect(result).toBe(true);
        });
    });

    describe('approveByNamedPolicy', () => {
        const finalPr = {
            number: 7,
            title: 'A change',
            body: '',
            user: { login: 'ana' },
            labels: [],
            head: { sha: 'sha-1' },
            base: { sha: 'base-1' },
        };
        const decision = {
            kind: 'approve',
            reviewedHeadSha: 'sha-1',
            reviewedBaseSha: 'base-1',
            reviewedMetadataKey: approvalPrMetadataKey(finalPr),
        };
        const execution = (status: AutomationStatus, blocked?: boolean) => ({
            uuid: 'exec-1',
            status,
            dataExecution: {
                ...(blocked === undefined
                    ? {}
                    : { reviewApprovalBlocked: blocked }),
                lastAnalyzedCommit: 'sha-1',
                approvalReviewSummary: {
                    complete: true,
                    lineFindings: 0,
                    prFindings: 0,
                },
                approvalDecision: decision,
            },
        });
        const run = async (deps: Deps, latest: unknown, final: unknown) => {
            deps.automationExecutionService.findLatestExecutionByFilters
                .mockResolvedValueOnce(latest)
                .mockResolvedValueOnce(final);
            deps.codeManagementService.getPullRequest.mockResolvedValue(
                finalPr,
            );
            const provider = buildProvider(deps, true, {
                evaluate: jest
                    .fn()
                    .mockResolvedValue({ decision, eligibility: {} }),
            });
            return (provider as any).approveByNamedPolicy({
                organizationAndTeamData: ORG_DATA,
                pr: { ...basePr(), suggestions: [] },
                codeReviewConfig: { pullRequestApprovalActive: true },
                teamAutomationId: 'ta-1',
            });
        };

        it.each([
            ['a blocked marker', true],
            ['no marker at all', undefined],
        ])(
            'holds, and does not approve, when the final execution carries %s',
            async (_label, blocked) => {
                const deps = buildDeps();
                const approved = await run(
                    deps,
                    execution(AutomationStatus.PARTIAL_ERROR, false),
                    execution(AutomationStatus.PARTIAL_ERROR, blocked as any),
                );

                expect(approved).toBe(false);
                expect(
                    deps.codeManagementService.approvePullRequest,
                ).not.toHaveBeenCalled();
            },
        );

        it.each([
            [
                'no analyzed commit',
                undefined,
                'sha-1',
                'Run a complete PR review before automatic approval.',
            ],
            [
                'no analyzed commit and a real push',
                undefined,
                'sha-2',
                'The PR changed after it was reviewed.',
            ],
            [
                'another analyzed commit',
                'sha-0',
                'sha-1',
                'The PR changed after it was reviewed.',
            ],
        ])(
            'holds with the right reason: %s',
            async (_label, analyzed, liveHead, reason) => {
                const deps = buildDeps();
                const latest = execution(AutomationStatus.SUCCESS, false);
                (latest.dataExecution as any).lastAnalyzedCommit = analyzed;
                deps.automationExecutionService.findLatestExecutionByFilters.mockResolvedValue(
                    latest,
                );
                deps.codeManagementService.getPullRequest.mockResolvedValue({
                    ...finalPr,
                    head: { sha: liveHead },
                });
                const provider = buildProvider(deps, true, {
                    evaluate: jest
                        .fn()
                        .mockResolvedValue({ decision, eligibility: {} }),
                });

                const approved = await (provider as any).approveByNamedPolicy({
                    organizationAndTeamData: ORG_DATA,
                    pr: { ...basePr(), suggestions: [] },
                    codeReviewConfig: { pullRequestApprovalActive: true },
                    teamAutomationId: 'ta-1',
                });

                expect(approved).toBe(false);
                const written =
                    deps.automationExecutionService.update.mock.calls.at(-1)[1];
                expect(written.dataExecution.approvalRecheck).toMatchObject({
                    kind: 'hold',
                    reason,
                });
            },
        );

        it.each([
            ['someone not listed', 7, true],
            ['a listed person', 42, false],
        ])(
            'with a list of who can dismiss findings, judges a finding resolved by %s',
            async (_label, resolver, holds) => {
                const deps = buildDeps();
                deps.automationExecutionService.findLatestExecutionByFilters.mockResolvedValue(
                    execution(AutomationStatus.SUCCESS, false),
                );
                deps.codeManagementService.getPullRequest.mockResolvedValue(
                    finalPr,
                );
                deps.codeManagementService.getPullRequestReviewThreads.mockResolvedValue(
                    [
                        {
                            fullDatabaseId: '100',
                            isResolved: true,
                            resolvedBy: { id: resolver, handle: 'sam' },
                        },
                    ],
                );
                const evaluate = jest.fn().mockResolvedValue({
                    decision: { kind: 'hold', reason: 'Policy.' },
                    eligibility: {},
                });
                const provider = buildProvider(deps, true, { evaluate });

                const approved = await (provider as any).approveByNamedPolicy({
                    organizationAndTeamData: ORG_DATA,
                    pr: {
                        ...basePr(),
                        suggestions: [{ comment: { id: 100 } }],
                    },
                    codeReviewConfig: {
                        pullRequestApprovalActive: true,
                        findingDismissal: { users: ['42'] },
                    },
                    teamAutomationId: 'ta-1',
                });

                expect(approved).toBe(false);
                const written =
                    deps.automationExecutionService.update.mock.calls.at(-1)[1];
                expect(written.dataExecution.approvalRecheck.reason).toBe(
                    holds
                        ? "A review finding was resolved by someone who can't dismiss Kody's findings."
                        : 'Policy.',
                );
            },
        );

        it('approves when the final execution is a summary-only PARTIAL_ERROR', async () => {
            const deps = buildDeps();
            const finalPr = {
                number: 7,
                title: 'A change',
                body: '',
                user: { login: 'ana' },
                labels: [],
                head: { sha: 'sha-1' },
                base: { sha: 'base-1' },
            };
            const execution = {
                uuid: 'exec-1',
                status: AutomationStatus.PARTIAL_ERROR,
                dataExecution: {
                    reviewApprovalBlocked: false,
                    lastAnalyzedCommit: 'sha-1',
                    approvalReviewSummary: {
                        complete: true,
                        lineFindings: 0,
                        prFindings: 0,
                    },
                    approvalDecision: {
                        reviewedHeadSha: 'sha-1',
                        reviewedBaseSha: 'base-1',
                        reviewedMetadataKey: approvalPrMetadataKey(finalPr),
                    },
                },
            };
            deps.automationExecutionService.findLatestExecutionByFilters
                // The same execution backs the first gate and the final check.
                .mockResolvedValue(execution);
            deps.codeManagementService.getPullRequest.mockResolvedValue(
                finalPr,
            );
            deps.codeManagementService.getReviewStatusByPullRequest
                .mockResolvedValueOnce('PENDING')
                .mockResolvedValueOnce('APPROVED');

            const approvalPolicies = {
                evaluate: jest.fn().mockResolvedValue({
                    decision: {
                        kind: 'approve',
                        reviewedHeadSha: 'sha-1',
                        reviewedBaseSha: 'base-1',
                        reviewedMetadataKey: approvalPrMetadataKey(finalPr),
                    },
                    eligibility: {},
                }),
            };
            const provider = buildProvider(deps, true, approvalPolicies);

            const approved = await (provider as any).approveByNamedPolicy({
                organizationAndTeamData: ORG_DATA,
                pr: { ...basePr(), suggestions: [] },
                codeReviewConfig: { pullRequestApprovalActive: true },
                teamAutomationId: 'ta-1',
            });

            expect(approved).toBe(true);
            expect(
                deps.codeManagementService.approvePullRequest,
            ).toHaveBeenCalledWith(
                expect.objectContaining({ headSha: 'sha-1' }),
                PlatformType.GITHUB,
            );
            // The app sees the approval; the review's own decision is untouched.
            const [filter, written] =
                deps.automationExecutionService.update.mock.calls.at(-1);
            expect(filter).toEqual({ uuid: 'exec-1' });
            expect(written.dataExecution.approvalRecheck).toMatchObject({
                kind: 'approve',
            });
            expect(written.dataExecution.approvalDecision).toEqual(
                execution.dataExecution.approvalDecision,
            );
        });

        it('records that the provider refused the approval, not a verification failure', async () => {
            const deps = buildDeps();
            const finalPr = {
                number: 7,
                title: 'A change',
                body: '',
                user: { login: 'ana' },
                labels: [],
                head: { sha: 'sha-1' },
                base: { sha: 'base-1' },
            };
            const execution = {
                uuid: 'exec-1',
                status: AutomationStatus.PARTIAL_ERROR,
                dataExecution: {
                    reviewApprovalBlocked: false,
                    lastAnalyzedCommit: 'sha-1',
                    approvalReviewSummary: {
                        complete: true,
                        lineFindings: 0,
                        prFindings: 0,
                    },
                    approvalDecision: {
                        reviewedHeadSha: 'sha-1',
                        reviewedBaseSha: 'base-1',
                        reviewedMetadataKey: approvalPrMetadataKey(finalPr),
                    },
                },
            };
            deps.automationExecutionService.findLatestExecutionByFilters.mockResolvedValue(
                execution,
            );
            deps.codeManagementService.getPullRequest.mockResolvedValue(
                finalPr,
            );
            deps.codeManagementService.getReviewStatusByPullRequest.mockResolvedValue(
                'PENDING',
            );
            deps.codeManagementService.approvePullRequest.mockRejectedValue(
                new Error('Can not approve your own pull request'),
            );
            const approvalPolicies = {
                evaluate: jest.fn().mockResolvedValue({
                    decision: {
                        kind: 'approve',
                        reviewedHeadSha: 'sha-1',
                        reviewedBaseSha: 'base-1',
                        reviewedMetadataKey: approvalPrMetadataKey(finalPr),
                    },
                    eligibility: {},
                }),
            };
            const provider = buildProvider(deps, true, approvalPolicies);

            const approved = await (provider as any).approveByNamedPolicy({
                organizationAndTeamData: ORG_DATA,
                pr: { ...basePr(), suggestions: [] },
                codeReviewConfig: { pullRequestApprovalActive: true },
                teamAutomationId: 'ta-1',
            });

            expect(approved).toBe(false);
            const [, written] =
                deps.automationExecutionService.update.mock.calls.at(-1);
            expect(written.dataExecution.approvalRecheck).toMatchObject({
                kind: 'hold',
                reason: 'The Git provider did not accept the approval. Kody will try again at the next check.',
            });
        });

        it('does not say the PR changed when the final read returns nothing', async () => {
            const deps = buildDeps();
            const finalPr = {
                number: 7,
                title: 'A change',
                body: '',
                user: { login: 'ana' },
                labels: [],
                head: { sha: 'sha-1' },
                base: { sha: 'base-1' },
            };
            const execution = {
                uuid: 'exec-1',
                status: AutomationStatus.PARTIAL_ERROR,
                dataExecution: {
                    reviewApprovalBlocked: false,
                    lastAnalyzedCommit: 'sha-1',
                    approvalReviewSummary: {
                        complete: true,
                        lineFindings: 0,
                        prFindings: 0,
                    },
                    approvalDecision: {
                        reviewedHeadSha: 'sha-1',
                        reviewedBaseSha: 'base-1',
                        reviewedMetadataKey: approvalPrMetadataKey(finalPr),
                    },
                },
            };
            deps.automationExecutionService.findLatestExecutionByFilters.mockResolvedValue(
                execution,
            );
            deps.codeManagementService.getPullRequest
                .mockResolvedValueOnce(finalPr)
                .mockResolvedValue(null);
            deps.codeManagementService.getReviewStatusByPullRequest.mockResolvedValue(
                'PENDING',
            );
            const approvalPolicies = {
                evaluate: jest.fn().mockResolvedValue({
                    decision: {
                        kind: 'approve',
                        reviewedHeadSha: 'sha-1',
                        reviewedBaseSha: 'base-1',
                        reviewedMetadataKey: approvalPrMetadataKey(finalPr),
                    },
                    eligibility: {},
                }),
            };
            const provider = buildProvider(deps, true, approvalPolicies);

            const approved = await (provider as any).approveByNamedPolicy({
                organizationAndTeamData: ORG_DATA,
                pr: { ...basePr(), suggestions: [] },
                codeReviewConfig: { pullRequestApprovalActive: true },
                teamAutomationId: 'ta-1',
            });

            expect(approved).toBe(false);
            const [, written] =
                deps.automationExecutionService.update.mock.calls.at(-1);
            expect(written.dataExecution.approvalRecheck).toMatchObject({
                kind: 'hold',
                reason: 'Kody could not read the current PR from the Git provider.',
            });
            expect(
                deps.codeManagementService.approvePullRequest,
            ).not.toHaveBeenCalled();
        });

        it('does not say the PR changed when the first read returns nothing', async () => {
            const deps = buildDeps();
            const finalPr = {
                number: 7,
                title: 'A change',
                body: '',
                user: { login: 'ana' },
                labels: [],
                head: { sha: 'sha-1' },
                base: { sha: 'base-1' },
            };
            const execution = {
                uuid: 'exec-1',
                status: AutomationStatus.PARTIAL_ERROR,
                dataExecution: {
                    reviewApprovalBlocked: false,
                    lastAnalyzedCommit: 'sha-1',
                    approvalReviewSummary: {
                        complete: true,
                        lineFindings: 0,
                        prFindings: 0,
                    },
                    approvalDecision: {
                        reviewedHeadSha: 'sha-1',
                        reviewedBaseSha: 'base-1',
                        reviewedMetadataKey: approvalPrMetadataKey(finalPr),
                    },
                },
            };
            deps.automationExecutionService.findLatestExecutionByFilters.mockResolvedValue(
                execution,
            );
            deps.codeManagementService.getPullRequest.mockResolvedValue(null);
            deps.codeManagementService.getReviewStatusByPullRequest.mockResolvedValue(
                'PENDING',
            );
            const approvalPolicies = {
                evaluate: jest.fn().mockResolvedValue({
                    decision: {
                        kind: 'approve',
                        reviewedHeadSha: 'sha-1',
                        reviewedBaseSha: 'base-1',
                        reviewedMetadataKey: approvalPrMetadataKey(finalPr),
                    },
                    eligibility: {},
                }),
            };
            const provider = buildProvider(deps, true, approvalPolicies);

            const approved = await (provider as any).approveByNamedPolicy({
                organizationAndTeamData: ORG_DATA,
                pr: { ...basePr(), suggestions: [] },
                codeReviewConfig: { pullRequestApprovalActive: true },
                teamAutomationId: 'ta-1',
            });

            expect(approved).toBe(false);
            const [, written] =
                deps.automationExecutionService.update.mock.calls.at(-1);
            expect(written.dataExecution.approvalRecheck).toMatchObject({
                kind: 'hold',
                reason: 'Kody could not read the current PR from the Git provider.',
            });
            expect(
                deps.codeManagementService.approvePullRequest,
            ).not.toHaveBeenCalled();
        });

        it('keeps a clean approval when the confirming read keeps failing', async () => {
            const deps = buildDeps();
            const finalPr = {
                number: 7,
                title: 'A change',
                body: '',
                user: { login: 'ana' },
                labels: [],
                head: { sha: 'sha-1' },
                base: { sha: 'base-1' },
            };
            const execution = {
                uuid: 'exec-1',
                status: AutomationStatus.PARTIAL_ERROR,
                dataExecution: {
                    reviewApprovalBlocked: false,
                    lastAnalyzedCommit: 'sha-1',
                    approvalReviewSummary: {
                        complete: true,
                        lineFindings: 0,
                        prFindings: 0,
                    },
                    approvalDecision: {
                        reviewedHeadSha: 'sha-1',
                        reviewedBaseSha: 'base-1',
                        reviewedMetadataKey: approvalPrMetadataKey(finalPr),
                    },
                },
            };
            deps.automationExecutionService.findLatestExecutionByFilters.mockResolvedValue(
                execution,
            );
            deps.codeManagementService.getPullRequest.mockResolvedValue(
                finalPr,
            );
            deps.codeManagementService.getReviewStatusByPullRequest
                .mockResolvedValueOnce('PENDING')
                .mockRejectedValue(new Error('503'));
            deps.codeManagementService.approvePullRequest.mockResolvedValue(
                undefined,
            );
            const approvalPolicies = {
                evaluate: jest.fn().mockResolvedValue({
                    decision: {
                        kind: 'approve',
                        reviewedHeadSha: 'sha-1',
                        reviewedBaseSha: 'base-1',
                        reviewedMetadataKey: approvalPrMetadataKey(finalPr),
                    },
                    eligibility: {},
                }),
            };
            const provider = buildProvider(deps, true, approvalPolicies);

            const approved = await (provider as any).approveByNamedPolicy({
                organizationAndTeamData: ORG_DATA,
                pr: { ...basePr(), suggestions: [] },
                codeReviewConfig: { pullRequestApprovalActive: true },
                teamAutomationId: 'ta-1',
            });

            expect(approved).toBe(true);
        });

        it('does not keep a swallowed null approval when the confirming read fails', async () => {
            const deps = buildDeps();
            const finalPr = {
                number: 7,
                title: 'A change',
                body: '',
                user: { login: 'ana' },
                labels: [],
                head: { sha: 'sha-1' },
                base: { sha: 'base-1' },
            };
            const execution = {
                uuid: 'exec-1',
                status: AutomationStatus.PARTIAL_ERROR,
                dataExecution: {
                    reviewApprovalBlocked: false,
                    lastAnalyzedCommit: 'sha-1',
                    approvalReviewSummary: {
                        complete: true,
                        lineFindings: 0,
                        prFindings: 0,
                    },
                    approvalDecision: {
                        reviewedHeadSha: 'sha-1',
                        reviewedBaseSha: 'base-1',
                        reviewedMetadataKey: approvalPrMetadataKey(finalPr),
                    },
                },
            };
            deps.automationExecutionService.findLatestExecutionByFilters.mockResolvedValue(
                execution,
            );
            deps.codeManagementService.getPullRequest.mockResolvedValue(
                finalPr,
            );
            deps.codeManagementService.getReviewStatusByPullRequest
                .mockResolvedValueOnce('PENDING')
                .mockRejectedValue(new Error('503'));
            deps.codeManagementService.approvePullRequest.mockResolvedValue(
                null,
            );
            const approvalPolicies = {
                evaluate: jest.fn().mockResolvedValue({
                    decision: {
                        kind: 'approve',
                        reviewedHeadSha: 'sha-1',
                        reviewedBaseSha: 'base-1',
                        reviewedMetadataKey: approvalPrMetadataKey(finalPr),
                    },
                    eligibility: {},
                }),
            };
            const provider = buildProvider(deps, true, approvalPolicies);

            const approved = await (provider as any).approveByNamedPolicy({
                organizationAndTeamData: ORG_DATA,
                pr: { ...basePr(), suggestions: [] },
                codeReviewConfig: { pullRequestApprovalActive: true },
                teamAutomationId: 'ta-1',
            });

            expect(approved).toBe(false);
            const [, written] =
                deps.automationExecutionService.update.mock.calls.at(-1);
            expect(written.dataExecution.approvalRecheck).toMatchObject({
                kind: 'hold',
                reason: 'The provider did not confirm automatic approval.',
            });
        });

        it('records the same refusal text when an adapter swallows the refusal and returns null', async () => {
            const deps = buildDeps();
            const finalPr = {
                number: 7,
                title: 'A change',
                body: '',
                user: { login: 'ana' },
                labels: [],
                head: { sha: 'sha-1' },
                base: { sha: 'base-1' },
            };
            const execution = {
                uuid: 'exec-1',
                status: AutomationStatus.PARTIAL_ERROR,
                dataExecution: {
                    reviewApprovalBlocked: false,
                    lastAnalyzedCommit: 'sha-1',
                    approvalReviewSummary: {
                        complete: true,
                        lineFindings: 0,
                        prFindings: 0,
                    },
                    approvalDecision: {
                        reviewedHeadSha: 'sha-1',
                        reviewedBaseSha: 'base-1',
                        reviewedMetadataKey: approvalPrMetadataKey(finalPr),
                    },
                },
            };
            deps.automationExecutionService.findLatestExecutionByFilters.mockResolvedValue(
                execution,
            );
            deps.codeManagementService.getPullRequest.mockResolvedValue(
                finalPr,
            );
            deps.codeManagementService.getReviewStatusByPullRequest.mockResolvedValue(
                'PENDING',
            );
            deps.codeManagementService.approvePullRequest.mockResolvedValue(
                null,
            );
            const approvalPolicies = {
                evaluate: jest.fn().mockResolvedValue({
                    decision: {
                        kind: 'approve',
                        reviewedHeadSha: 'sha-1',
                        reviewedBaseSha: 'base-1',
                        reviewedMetadataKey: approvalPrMetadataKey(finalPr),
                    },
                    eligibility: {},
                }),
            };
            const provider = buildProvider(deps, true, approvalPolicies);

            const approved = await (provider as any).approveByNamedPolicy({
                organizationAndTeamData: ORG_DATA,
                pr: { ...basePr(), suggestions: [] },
                codeReviewConfig: { pullRequestApprovalActive: true },
                teamAutomationId: 'ta-1',
            });

            expect(approved).toBe(false);
            const [, written] =
                deps.automationExecutionService.update.mock.calls.at(-1);
            expect(written.dataExecution.approvalRecheck).toMatchObject({
                kind: 'hold',
                reason: 'The Git provider did not accept the approval. Kody will try again at the next check.',
            });
        });

        it('keeps the approval it saw after a throw, even if later reads would fail', async () => {
            const deps = buildDeps();
            const finalPr = {
                number: 7,
                title: 'A change',
                body: '',
                user: { login: 'ana' },
                labels: [],
                head: { sha: 'sha-1' },
                base: { sha: 'base-1' },
            };
            const execution = {
                uuid: 'exec-1',
                status: AutomationStatus.PARTIAL_ERROR,
                dataExecution: {
                    reviewApprovalBlocked: false,
                    lastAnalyzedCommit: 'sha-1',
                    approvalReviewSummary: {
                        complete: true,
                        lineFindings: 0,
                        prFindings: 0,
                    },
                    approvalDecision: {
                        reviewedHeadSha: 'sha-1',
                        reviewedBaseSha: 'base-1',
                        reviewedMetadataKey: approvalPrMetadataKey(finalPr),
                    },
                },
            };
            deps.automationExecutionService.findLatestExecutionByFilters.mockResolvedValue(
                execution,
            );
            deps.codeManagementService.getPullRequest.mockResolvedValue(
                finalPr,
            );
            deps.codeManagementService.getReviewStatusByPullRequest
                .mockResolvedValueOnce('PENDING')
                .mockResolvedValueOnce('APPROVED')
                .mockRejectedValue(new Error('429'));
            deps.codeManagementService.approvePullRequest.mockRejectedValue(
                new Error('socket hang up'),
            );
            const approvalPolicies = {
                evaluate: jest.fn().mockResolvedValue({
                    decision: {
                        kind: 'approve',
                        reviewedHeadSha: 'sha-1',
                        reviewedBaseSha: 'base-1',
                        reviewedMetadataKey: approvalPrMetadataKey(finalPr),
                    },
                    eligibility: {},
                }),
            };
            const provider = buildProvider(deps, true, approvalPolicies);

            const approved = await (provider as any).approveByNamedPolicy({
                organizationAndTeamData: ORG_DATA,
                pr: { ...basePr(), suggestions: [] },
                codeReviewConfig: { pullRequestApprovalActive: true },
                teamAutomationId: 'ta-1',
            });

            expect(approved).toBe(true);
            const [, written] =
                deps.automationExecutionService.update.mock.calls.at(-1);
            expect(written.dataExecution.approvalRecheck).toMatchObject({
                kind: 'approve',
            });
        });

        it('retries a failed read once after a throw and keeps the approval it then sees', async () => {
            const deps = buildDeps();
            const finalPr = {
                number: 7,
                title: 'A change',
                body: '',
                user: { login: 'ana' },
                labels: [],
                head: { sha: 'sha-1' },
                base: { sha: 'base-1' },
            };
            const execution = {
                uuid: 'exec-1',
                status: AutomationStatus.PARTIAL_ERROR,
                dataExecution: {
                    reviewApprovalBlocked: false,
                    lastAnalyzedCommit: 'sha-1',
                    approvalReviewSummary: {
                        complete: true,
                        lineFindings: 0,
                        prFindings: 0,
                    },
                    approvalDecision: {
                        reviewedHeadSha: 'sha-1',
                        reviewedBaseSha: 'base-1',
                        reviewedMetadataKey: approvalPrMetadataKey(finalPr),
                    },
                },
            };
            deps.automationExecutionService.findLatestExecutionByFilters.mockResolvedValue(
                execution,
            );
            deps.codeManagementService.getPullRequest.mockResolvedValue(
                finalPr,
            );
            deps.codeManagementService.getReviewStatusByPullRequest
                .mockResolvedValueOnce('PENDING')
                .mockRejectedValueOnce(new Error('429'))
                .mockResolvedValue('APPROVED');
            deps.codeManagementService.approvePullRequest.mockRejectedValue(
                new Error('socket hang up'),
            );
            const approvalPolicies = {
                evaluate: jest.fn().mockResolvedValue({
                    decision: {
                        kind: 'approve',
                        reviewedHeadSha: 'sha-1',
                        reviewedBaseSha: 'base-1',
                        reviewedMetadataKey: approvalPrMetadataKey(finalPr),
                    },
                    eligibility: {},
                }),
            };
            const provider = buildProvider(deps, true, approvalPolicies);

            const approved = await (provider as any).approveByNamedPolicy({
                organizationAndTeamData: ORG_DATA,
                pr: { ...basePr(), suggestions: [] },
                codeReviewConfig: { pullRequestApprovalActive: true },
                teamAutomationId: 'ta-1',
            });

            expect(approved).toBe(true);
            const [, written] =
                deps.automationExecutionService.update.mock.calls.at(-1);
            expect(written.dataExecution.approvalRecheck).toMatchObject({
                kind: 'approve',
            });
        });

        it('records the approval when the call threw but the provider shows it approved', async () => {
            const deps = buildDeps();
            const finalPr = {
                number: 7,
                title: 'A change',
                body: '',
                user: { login: 'ana' },
                labels: [],
                head: { sha: 'sha-1' },
                base: { sha: 'base-1' },
            };
            const execution = {
                uuid: 'exec-1',
                status: AutomationStatus.PARTIAL_ERROR,
                dataExecution: {
                    reviewApprovalBlocked: false,
                    lastAnalyzedCommit: 'sha-1',
                    approvalReviewSummary: {
                        complete: true,
                        lineFindings: 0,
                        prFindings: 0,
                    },
                    approvalDecision: {
                        reviewedHeadSha: 'sha-1',
                        reviewedBaseSha: 'base-1',
                        reviewedMetadataKey: approvalPrMetadataKey(finalPr),
                    },
                },
            };
            deps.automationExecutionService.findLatestExecutionByFilters.mockResolvedValue(
                execution,
            );
            deps.codeManagementService.getPullRequest.mockResolvedValue(
                finalPr,
            );
            deps.codeManagementService.getReviewStatusByPullRequest
                .mockResolvedValueOnce('PENDING')
                .mockResolvedValue('APPROVED');
            deps.codeManagementService.approvePullRequest.mockRejectedValue(
                new Error('Can not approve your own pull request'),
            );
            const approvalPolicies = {
                evaluate: jest.fn().mockResolvedValue({
                    decision: {
                        kind: 'approve',
                        reviewedHeadSha: 'sha-1',
                        reviewedBaseSha: 'base-1',
                        reviewedMetadataKey: approvalPrMetadataKey(finalPr),
                    },
                    eligibility: {},
                }),
            };
            const provider = buildProvider(deps, true, approvalPolicies);

            const approved = await (provider as any).approveByNamedPolicy({
                organizationAndTeamData: ORG_DATA,
                pr: { ...basePr(), suggestions: [] },
                codeReviewConfig: { pullRequestApprovalActive: true },
                teamAutomationId: 'ta-1',
            });

            expect(approved).toBe(true);
            const [, written] =
                deps.automationExecutionService.update.mock.calls.at(-1);
            expect(written.dataExecution.approvalRecheck).toMatchObject({
                kind: 'approve',
            });
        });

        it('does not rewrite the run when a later pass reaches the same hold', async () => {
            const deps = buildDeps();
            const latest = execution(AutomationStatus.SUCCESS, false);
            deps.automationExecutionService.findLatestExecutionByFilters.mockResolvedValue(
                latest,
            );
            deps.codeManagementService.getPullRequest.mockResolvedValue(
                finalPr,
            );
            const held = {
                kind: 'out-of-scope',
                reason: 'No approval policy matched.',
                policies: [],
            };
            const provider = buildProvider(deps, true, {
                evaluate: jest
                    .fn()
                    .mockResolvedValue({ decision: held, eligibility: {} }),
            });
            const pass = () =>
                (provider as any).approveByNamedPolicy({
                    organizationAndTeamData: ORG_DATA,
                    pr: { ...basePr(), suggestions: [] },
                    codeReviewConfig: { pullRequestApprovalActive: true },
                    teamAutomationId: 'ta-1',
                });

            await pass();
            const writes =
                deps.automationExecutionService.update.mock.calls.length;
            await pass();

            expect(writes).toBe(1);
            expect(
                deps.automationExecutionService.update,
            ).toHaveBeenCalledTimes(1);
        });

        it('records a hold the check decides later, keeping the review decision', async () => {
            const deps = buildDeps();
            const latest = execution(AutomationStatus.SUCCESS, false);
            deps.automationExecutionService.findLatestExecutionByFilters.mockResolvedValue(
                latest,
            );
            deps.codeManagementService.getPullRequest.mockResolvedValue(
                finalPr,
            );
            const held = {
                kind: 'out-of-scope',
                reason: 'No approval policy matched.',
                policies: [],
            };
            const provider = buildProvider(deps, true, {
                evaluate: jest
                    .fn()
                    .mockResolvedValue({ decision: held, eligibility: {} }),
            });

            const approved = await (provider as any).approveByNamedPolicy({
                organizationAndTeamData: ORG_DATA,
                pr: { ...basePr(), suggestions: [] },
                codeReviewConfig: { pullRequestApprovalActive: true },
                teamAutomationId: 'ta-1',
            });

            expect(approved).toBe(false);
            const written =
                deps.automationExecutionService.update.mock.calls.at(-1)[1];
            expect(written.dataExecution.approvalRecheck).toMatchObject({
                kind: 'out-of-scope',
                reason: 'No approval policy matched.',
            });
            expect(written.dataExecution.approvalDecision).toEqual(decision);
        });
    });
});

describe('a newest run that did not complete (#2950)', () => {
    const run = async (status: AutomationStatus, dataExecution: any) => {
        const deps = buildDeps();
        deps.automationExecutionService.findLatestExecutionByFilters.mockResolvedValue(
            { uuid: 'exec-skipped', status, dataExecution },
        );
        deps.codeManagementService.getReviewStatusByPullRequest.mockResolvedValue(
            'PENDING',
        );
        const provider = buildProvider(deps, true, { evaluate: jest.fn() });
        const approved = await (provider as any).approveByNamedPolicy({
            organizationAndTeamData: ORG_DATA,
            pr: { ...basePr(), suggestions: [] },
            codeReviewConfig: { pullRequestApprovalActive: true },
            teamAutomationId: 'ta-1',
        });
        return { approved, deps };
    };

    it('records the hold the comment carries, even on a run that stored no data', async () => {
        const { approved, deps } = await run(AutomationStatus.SKIPPED, null);
        expect(approved).toBe(false);
        const [filter, written] =
            deps.automationExecutionService.update.mock.calls.at(-1);
        expect(filter).toEqual({ uuid: 'exec-skipped' });
        expect(written.dataExecution.approvalRecheck).toEqual({
            kind: 'hold',
            reason: 'The latest review did not complete.',
            decidedAt: expect.any(String),
        });
    });

    it('never writes onto a run that is still in progress', async () => {
        const { approved, deps } = await run(AutomationStatus.IN_PROGRESS, {});
        expect(approved).toBe(false);
        expect(deps.automationExecutionService.update).not.toHaveBeenCalled();
    });
});

/**
 * Every note the check posts has to leave the stored decision saying the same,
 * or the PR page and the list keep an older decision than the comment.
 */
describe('postConditionalApprovalReason records the note it delivered', () => {
    const request = {
        organizationAndTeamData: { organizationId: 'org-1', teamId: 'team-1' },
        repository: { id: 'repo-1', name: 'api' },
        prNumber: 7,
        teamAutomationId: 'ta-1',
    };
    const hold = {
        kind: 'hold',
        reason: 'The target branch changed after this PR was reviewed.',
    } as any;

    const setup = (latest: any) => {
        const deps = buildDeps();
        deps.codeManagementService.createIssueComment = jest
            .fn()
            .mockResolvedValue({ id: 1 });
        deps.automationExecutionService.findLatestExecutionByFilters.mockResolvedValue(
            latest,
        );
        const provider = buildProvider(deps);
        const post = (req: any = request, decision = hold) =>
            (provider as any).postConditionalApprovalReason(
                req,
                'GITHUB',
                decision,
            );
        return { deps, post };
    };

    it('records a hold on the newest finished run, which the card reads', async () => {
        const run = {
            uuid: 'run-2',
            status: 'skipped',
            dataExecution: {
                approvalDecision: { kind: 'approve', reason: 'All met.' },
            },
        };
        const { deps, post } = setup(run);
        await post();
        expect(
            deps.codeManagementService.createIssueComment,
        ).toHaveBeenCalled();
        expect(run.dataExecution).toEqual({
            approvalDecision: { kind: 'approve', reason: 'All met.' },
            approvalRecheck: expect.objectContaining({
                kind: 'hold',
                reason: hold.reason,
                decidedAt: expect.any(String),
            }),
        });
        expect(deps.automationExecutionService.update).toHaveBeenCalledTimes(1);
    });

    it('does not write again for a note it already recorded', async () => {
        const run = {
            uuid: 'run-2',
            status: 'success',
            dataExecution: { approvalDecision: { kind: 'approve' } },
        };
        const { deps, post } = setup(run);
        await post();
        await post();
        expect(deps.automationExecutionService.update).toHaveBeenCalledTimes(1);
    });

    it('does not turn a hold into the card when the PR already has an approval', async () => {
        const run = {
            uuid: 'run-2',
            status: 'success',
            dataExecution: { approvalDecision: { kind: 'approve' } },
        };
        const { deps, post } = setup(run);
        deps.codeManagementService.getReviewStatusByPullRequest.mockResolvedValue(
            'APPROVED',
        );
        await post();
        // The note is still posted; only the stored decision stays as it was.
        expect(
            deps.codeManagementService.createIssueComment,
        ).toHaveBeenCalled();
        expect(deps.automationExecutionService.update).not.toHaveBeenCalled();
        expect(run.dataExecution).toEqual({
            approvalDecision: { kind: 'approve' },
        });
    });

    it.each([null, undefined])(
        'does not record a hold when the provider cannot say whether the PR is approved (%s)',
        async (unknown) => {
            const run = {
                uuid: 'run-2',
                status: 'success',
                dataExecution: { approvalDecision: { kind: 'approve' } },
            };
            const { deps, post } = setup(run);
            deps.codeManagementService.getReviewStatusByPullRequest.mockResolvedValue(
                unknown,
            );
            await post();
            expect(
                deps.automationExecutionService.update,
            ).not.toHaveBeenCalled();
        },
    );

    it.each(['NONE', 'DISMISSED'])(
        'still records a hold when the PR status is %s',
        async (state) => {
            const run = {
                uuid: 'run-2',
                status: 'success',
                dataExecution: { approvalDecision: { kind: 'approve' } },
            };
            const { deps, post } = setup(run);
            deps.codeManagementService.getReviewStatusByPullRequest.mockResolvedValue(
                state,
            );
            await post();
            expect(
                deps.automationExecutionService.update,
            ).toHaveBeenCalledTimes(1);
        },
    );

    it('does not record a hold for a run that never decided (approval is off)', async () => {
        const run = { uuid: 'run-2', status: 'success', dataExecution: {} };
        const { deps, post } = setup(run);
        await post();
        expect(deps.automationExecutionService.update).not.toHaveBeenCalled();
    });

    it('still records an approval note on an approved PR', async () => {
        const run = {
            uuid: 'run-2',
            status: 'success',
            dataExecution: { approvalDecision: { kind: 'hold', reason: 'x' } },
        };
        const { deps, post } = setup(run);
        deps.codeManagementService.getReviewStatusByPullRequest.mockResolvedValue(
            'APPROVED',
        );
        await post(request, { kind: 'approve', reason: 'All met.' } as any);
        expect(deps.automationExecutionService.update).toHaveBeenCalledTimes(1);
    });

    it('leaves a run that is still going alone', async () => {
        const run = { uuid: 'run-3', status: 'in_progress', dataExecution: {} };
        const { deps, post } = setup(run);
        await post();
        expect(deps.automationExecutionService.update).not.toHaveBeenCalled();
    });

    it('records nothing when the note was not delivered', async () => {
        const run = { uuid: 'run-2', status: 'success', dataExecution: {} };
        const { deps, post } = setup(run);
        deps.codeManagementService.createIssueComment.mockResolvedValue(null);
        await post();
        expect(deps.automationExecutionService.update).not.toHaveBeenCalled();
    });

    it('records nothing without the automation to look the run up in', async () => {
        const run = { uuid: 'run-2', status: 'success', dataExecution: {} };
        const { deps, post } = setup(run);
        const { teamAutomationId: _drop, ...bare } = request;
        await post(bare);
        expect(
            deps.automationExecutionService.findLatestExecutionByFilters,
        ).not.toHaveBeenCalled();
        expect(deps.automationExecutionService.update).not.toHaveBeenCalled();
    });
});

describe('recordRecheck (#2948)', () => {
    const decisionWith = (
        rationale: string | undefined,
        status = 'unavailable',
        evidenceKey?: string,
    ) =>
        ({
            kind: 'hold',
            reason: 'No approval policy matched.',
            policies: [
                {
                    policyId: 'p1',
                    policyName: 'Ticket gate',
                    status,
                    reason: 'instruction-unavailable',
                    rationale,
                    evidenceKey,
                },
            ],
        }) as any;

    const run = async (first: any, second: any) => {
        const deps = buildDeps();
        const provider = buildProvider(deps);
        const execution = { uuid: 'run-1', dataExecution: {} as any };
        await (provider as any).recordRecheck(execution, first);
        const afterFirst = execution.dataExecution.approvalRecheck.decidedAt;
        deps.automationExecutionService.update.mockClear();
        await new Promise((r) => setTimeout(r, 5));
        await (provider as any).recordRecheck(execution, second);
        return {
            updates: deps.automationExecutionService.update.mock.calls.length,
            moved:
                execution.dataExecution.approvalRecheck.decidedAt !==
                afterFirst,
            stored: execution.dataExecution.approvalRecheck.policies[0],
        };
    };

    it('same verdict, same text: no rewrite (control)', async () => {
        const r = await run(decisionWith('A'), decisionWith('A'));
        expect(r.updates).toBe(0);
    });

    it('same verdict, reworded rationale: must not rewrite', async () => {
        const r = await run(decisionWith('A'), decisionWith('B'));
        expect(r.updates).toBe(0);
        expect(r.moved).toBe(false);
        expect(r.stored.rationale).toBe('A');
    });

    it('same verdict on a changed PR: refreshes the justification', async () => {
        const at = (sha: string, text: string) => ({
            ...decisionWith(text),
            reviewedHeadSha: sha,
            reviewedBaseSha: 'base-1',
            reviewedMetadataKey: 'meta-1',
        });
        const r = await run(at('sha-1', 'A'), at('sha-2', 'B'));
        expect(r.updates).toBe(1);
        expect(r.stored.rationale).toBe('B');
    });

    it('a real justification replaces the "no justification" placeholder', async () => {
        const r = await run(
            decisionWith(NO_RATIONALE_FROM_MODEL),
            decisionWith('No Jira ticket is linked.'),
        );
        expect(r.updates).toBe(1);
        expect(r.stored.rationale).toBe('No Jira ticket is linked.');
    });

    it('the placeholder replacing a real justification is written too', async () => {
        const r = await run(
            decisionWith('No Jira ticket is linked.'),
            decisionWith(NO_RATIONALE_FROM_MODEL),
        );
        expect(r.updates).toBe(1);
        expect(r.stored.rationale).toBe(NO_RATIONALE_FROM_MODEL);
    });

    it('a justification that appears after a failed call is written', async () => {
        const r = await run(
            decisionWith(undefined),
            decisionWith('No Jira ticket is linked.'),
        );
        expect(r.updates).toBe(1);
        expect(r.stored.rationale).toBe('No Jira ticket is linked.');
    });

    it('a justification that goes away while the model fails is written', async () => {
        const r = await run(
            decisionWith('No Jira ticket is linked.'),
            decisionWith(undefined),
        );
        expect(r.updates).toBe(1);
        expect(r.stored.rationale).toBeUndefined();
    });

    it('same verdict after the instruction changed: refreshes the justification', async () => {
        const r = await run(
            decisionWith(
                'No Jira ticket is linked.',
                'not-matched',
                'key-jira',
            ),
            decisionWith(
                'No Linear issue is linked.',
                'not-matched',
                'key-linear',
            ),
        );
        expect(r.updates).toBe(1);
        expect(r.stored.rationale).toBe('No Linear issue is linked.');
    });

    it('same evidence key, reworded: still no rewrite', async () => {
        const r = await run(
            decisionWith('A', 'not-matched', 'key-1'),
            decisionWith('B', 'not-matched', 'key-1'),
        );
        expect(r.updates).toBe(0);
        expect(r.stored.rationale).toBe('A');
    });

    it('different verdict: still rewrites', async () => {
        const r = await run(
            decisionWith('A'),
            decisionWith('B', 'not-matched'),
        );
        expect(r.updates).toBe(1);
    });

    it('a pass whose verdict did not change writes nothing, whatever the model said', async () => {
        const deps = buildDeps();
        const finalPr = {
            number: 7,
            title: 'A change',
            body: '',
            user: { login: 'ana' },
            labels: [],
            head: { sha: 'sha-1' },
            base: { sha: 'base-1' },
        };
        const held = (text: string) => ({
            decision: {
                kind: 'hold',
                reason: 'No approval policy matched.',
                policies: [
                    {
                        policyId: 'p1',
                        policyName: 'Ticket gate',
                        status: 'unavailable',
                        reason: 'instruction-unavailable',
                        rationale: text,
                    },
                ],
            },
            eligibility: {
                k1: { status: 'unavailable', key: 'k1', rationale: text },
            },
        });
        const evaluate = jest.fn().mockResolvedValue(held('first wording'));
        const provider = buildProvider(deps, true, { evaluate });
        const execution: any = {
            uuid: 'exec-1',
            status: AutomationStatus.PARTIAL_ERROR,
            dataExecution: {
                reviewApprovalBlocked: false,
                lastAnalyzedCommit: 'sha-1',
                approvalReviewSummary: {
                    complete: true,
                    lineFindings: 0,
                    prFindings: 0,
                },
                approvalDecision: {
                    reviewedHeadSha: 'sha-1',
                    reviewedBaseSha: 'base-1',
                    reviewedMetadataKey: approvalPrMetadataKey(finalPr),
                },
            },
        };
        deps.automationExecutionService.findLatestExecutionByFilters.mockResolvedValue(
            execution,
        );
        deps.codeManagementService.getPullRequest.mockResolvedValue(finalPr);
        deps.codeManagementService.getReviewStatusByPullRequest.mockResolvedValue(
            'PENDING',
        );
        const pass = () =>
            (provider as any).approveByNamedPolicy({
                organizationAndTeamData: ORG_DATA,
                pr: { ...basePr(), suggestions: [] },
                codeReviewConfig: { pullRequestApprovalActive: true },
                teamAutomationId: 'ta-1',
            });

        await pass();
        const firstWrites =
            deps.automationExecutionService.update.mock.calls.length;
        // The eligibility cache, then the re-check record.
        expect(firstWrites).toBe(2);

        evaluate.mockResolvedValue(held('second wording'));
        await pass();
        expect(deps.automationExecutionService.update.mock.calls.length).toBe(
            firstWrites,
        );
    });
});
