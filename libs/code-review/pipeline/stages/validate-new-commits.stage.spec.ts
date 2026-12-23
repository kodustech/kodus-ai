import { Test, TestingModule } from '@nestjs/testing';
import { PlatformType } from '@libs/core/domain/enums';
import { ValidateNewCommitsStage } from './validate-new-commits.stage';
import { AUTOMATION_EXECUTION_SERVICE_TOKEN } from '@libs/automation/domain/automationExecution/contracts/automation-execution.service';
import { PULL_REQUEST_MANAGER_SERVICE_TOKEN } from '@libs/code-review/domain/contracts/PullRequestManagerService.contract';
import { CodeReviewPipelineContext } from '../context/code-review-pipeline.context';
import { AutomationStatus } from '@libs/automation/domain/automation/enum/automation-status';
import { PipelineReasons } from '@libs/core/infrastructure/pipeline/constants/pipeline-reasons.const';
import { StageMessageHelper } from '@libs/core/infrastructure/pipeline/utils/stage-message.helper';
import {
    AGENT_REVIEW_STAGE_NAME,
    agentReviewRowName,
} from './primary-review-agents';
import { CodeHostCredentialAlertService } from '@libs/code-review/infrastructure/adapters/services/code-host-credential-alert.service';

describe('ValidateNewCommitsStage', () => {
    let stage: ValidateNewCommitsStage;
    let mockAutomationExecutionService: any;
    let mockPullRequestManagerService: any;
    let mockCredentialAlert: { report: jest.Mock };
    let context: CodeReviewPipelineContext;

    beforeEach(async () => {
        mockAutomationExecutionService = {
            findLatestExecutionByFilters: jest.fn(),
            hasStageWithStatus: jest.fn(),
        };

        mockPullRequestManagerService = {
            getNewCommitsSinceLastExecution: jest.fn(),
            // null: the PR diff at the earlier head could not be read.
            getRebaseInterdiff: jest.fn().mockResolvedValue(null),
        };

        mockCredentialAlert = {
            report: jest.fn().mockResolvedValue(undefined),
        };

        const module: TestingModule = await Test.createTestingModule({
            providers: [
                ValidateNewCommitsStage,
                {
                    provide: CodeHostCredentialAlertService,
                    useValue: mockCredentialAlert,
                },
                {
                    provide: AUTOMATION_EXECUTION_SERVICE_TOKEN,
                    useValue: mockAutomationExecutionService,
                },
                {
                    provide: PULL_REQUEST_MANAGER_SERVICE_TOKEN,
                    useValue: mockPullRequestManagerService,
                },
            ],
        }).compile();

        stage = module.get<ValidateNewCommitsStage>(ValidateNewCommitsStage);

        context = {
            pullRequest: { number: 1, head: { sha: 'head-sha' } } as any,
            repository: { id: 'repo-1', name: 'repo' } as any,
            organizationAndTeamData: {} as any,
            teamAutomationId: 'team-automation-id',
        } as CodeReviewPipelineContext;
    });

    it('should skip if PR has 0 commits (using PipelineReasons)', async () => {
        // Mock no last execution
        mockAutomationExecutionService.findLatestExecutionByFilters.mockResolvedValue(
            null,
        );
        // Mock 0 commits found
        mockPullRequestManagerService.getNewCommitsSinceLastExecution.mockResolvedValue(
            [],
        );

        const result = await stage.execute(context);

        expect(result.statusInfo.status).toBe(AutomationStatus.SKIPPED);

        const expectedMessage = StageMessageHelper.skippedWithReason(
            PipelineReasons.COMMITS.NO_NEW,
            'PR has 0 commits',
        );

        expect(result.statusInfo.message).toBe(expectedMessage);
        expect(result.pipelineMetadata?.forceFullRerun).toBe(false);
    });

    it('should skip with an explicit rate-limit reason (not "0 commits") when the commit fetch throws HTTP 429', async () => {
        mockAutomationExecutionService.findLatestExecutionByFilters.mockResolvedValue(
            null,
        );
        // Provider throttled the commit fetch — the error propagates instead
        // of collapsing to an empty list (issue #1165).
        const rateLimitError: any = new Error('Too Many Requests');
        rateLimitError.status = 429;
        mockPullRequestManagerService.getNewCommitsSinceLastExecution.mockRejectedValue(
            rateLimitError,
        );

        const result = await stage.execute(context);

        expect(result.statusInfo.status).toBe(AutomationStatus.SKIPPED);

        const expectedMessage = StageMessageHelper.skippedWithReason(
            PipelineReasons.COMMITS.PROVIDER_RATE_LIMITED,
            'Provider rate-limited the commit fetch (HTTP 429)',
        );
        expect(result.statusInfo.message).toBe(expectedMessage);
        // Must NOT be masked as an empty PR.
        expect(result.statusInfo.message).not.toContain('0 commits');
    });

    it('should rethrow non-429 errors from the commit fetch (preserve existing behaviour)', async () => {
        mockAutomationExecutionService.findLatestExecutionByFilters.mockResolvedValue(
            null,
        );
        const genericError = new Error('boom');
        mockPullRequestManagerService.getNewCommitsSinceLastExecution.mockRejectedValue(
            genericError,
        );

        await expect(stage.execute(context)).rejects.toThrow('boom');
    });

    describe('when the git host refuses the credential (#2202)', () => {
        const refusal = (status: number) =>
            Object.assign(new Error('Unauthorized'), {
                name: 'HTTPError',
                status,
                request: {},
            });

        beforeEach(() => {
            mockAutomationExecutionService.findLatestExecutionByFilters.mockResolvedValue(
                null,
            );
            context = {
                ...context,
                platformType: PlatformType.BITBUCKET,
                organizationAndTeamData: {
                    organizationId: 'org-1',
                    teamId: 'team-1',
                },
                pullRequest: {
                    number: 1,
                    head: { sha: 'head-sha' },
                    url: 'https://bitbucket.org/acme/repo/pull-requests/1',
                },
                repository: {
                    id: 'repo-1',
                    name: 'repo',
                    fullName: 'acme/repo',
                    // Not the alert's to see.
                    http_url: 'https://bitbucket.org/acme/repo.git',
                    description: 'free-form text',
                },
            } as any;
        });

        it.each([401, 403])(
            'skips with its own reason on a %s, never as "0 commits", and alerts the owners',
            async (status) => {
                mockPullRequestManagerService.getNewCommitsSinceLastExecution.mockRejectedValue(
                    refusal(status),
                );

                const result = await stage.execute(context);

                expect(result.statusInfo.status).toBe(AutomationStatus.SKIPPED);
                expect(result.statusInfo.message).toBe(
                    StageMessageHelper.skippedWithReason(
                        PipelineReasons.CODE_HOST.CREDENTIAL_REJECTED,
                        `Bitbucket answered HTTP ${status} to the commit list`,
                    ),
                );
                expect(result.statusInfo.message).not.toContain('0 commits');
                expect(mockCredentialAlert.report).toHaveBeenCalledTimes(1);
                expect(mockCredentialAlert.report).toHaveBeenCalledWith({
                    organizationAndTeamData: {
                        organizationId: 'org-1',
                        teamId: 'team-1',
                    },
                    platformType: PlatformType.BITBUCKET,
                    status,
                    repository: {
                        id: 'repo-1',
                        name: 'repo',
                        fullName: 'acme/repo',
                    },
                    prNumber: 1,
                    prUrl: 'https://bitbucket.org/acme/repo/pull-requests/1',
                    stage: 'ValidateNewCommitsStage',
                });
            },
        );

        it('keeps rethrowing a rate-limited 403 (not a refusal), without alerting', async () => {
            mockPullRequestManagerService.getNewCommitsSinceLastExecution.mockRejectedValue(
                Object.assign(new Error('API rate limit exceeded'), {
                    status: 403,
                    request: {},
                    response: {
                        status: 403,
                        headers: { 'x-ratelimit-remaining': '0' },
                    },
                }),
            );

            await expect(stage.execute(context)).rejects.toThrow(
                'API rate limit exceeded',
            );
            expect(mockCredentialAlert.report).not.toHaveBeenCalled();
        });

        it('skips with the reason when the earlier diff of a rebase is refused', async () => {
            mockAutomationExecutionService.findLatestExecutionByFilters.mockResolvedValue(
                {
                    uuid: 'exec-prev',
                    dataExecution: { lastAnalyzedCommit: 'OLD_ORPHAN_SHA' },
                },
            );
            mockPullRequestManagerService.getNewCommitsSinceLastExecution.mockResolvedValue(
                [{ sha: 'NEW_HEAD_SHA', parents: [{ sha: 'BASE_SHA' }] }],
            );
            mockPullRequestManagerService.getRebaseInterdiff.mockRejectedValue(
                refusal(401),
            );

            const result = await stage.execute(context);

            expect(result.statusInfo.status).toBe(AutomationStatus.SKIPPED);
            expect(result.statusInfo.message).toBe(
                StageMessageHelper.skippedWithReason(
                    PipelineReasons.CODE_HOST.CREDENTIAL_REJECTED,
                    'Bitbucket answered HTTP 401 to the diff',
                ),
            );
            expect(mockCredentialAlert.report).toHaveBeenCalledWith({
                organizationAndTeamData: {
                    organizationId: 'org-1',
                    teamId: 'team-1',
                },
                platformType: PlatformType.BITBUCKET,
                status: 401,
                repository: {
                    id: 'repo-1',
                    name: 'repo',
                    fullName: 'acme/repo',
                },
                prNumber: 1,
                prUrl: 'https://bitbucket.org/acme/repo/pull-requests/1',
                stage: 'ValidateNewCommitsStage',
            });
        });
    });

    it('carries the base branch of the last review in lastExecution', async () => {
        mockAutomationExecutionService.findLatestExecutionByFilters.mockResolvedValue(
            {
                dataExecution: {
                    lastAnalyzedCommit: 'sha-1',
                    reviewedBaseBranch: 'develop',
                },
            },
        );
        mockPullRequestManagerService.getNewCommitsSinceLastExecution.mockResolvedValue(
            [{ sha: 'sha-1' }, { sha: 'sha-2', parents: [{ sha: 'sha-1' }] }],
        );

        const result = await stage.execute(context);

        expect(result.lastExecution?.reviewedBaseBranch).toBe('develop');
    });

    it.each(['head-sha', 'different-head'])(
        'marks a no-new-commit skip as reusable only for the same reviewed SHA (%s)',
        async (lastSha) => {
            mockAutomationExecutionService.findLatestExecutionByFilters.mockResolvedValue(
                { dataExecution: { lastAnalyzedCommit: lastSha } },
            );
            mockPullRequestManagerService.getNewCommitsSinceLastExecution.mockResolvedValue(
                [{ sha: lastSha }],
            );
            const result = await stage.execute(context);
            expect(result.statusInfo.status).toBe(AutomationStatus.SKIPPED);
            expect(result.unchangedReviewedHead).toBe(lastSha === 'head-sha');
        },
    );
    it('carries the base commit of the last review in lastExecution (#2872)', async () => {
        mockAutomationExecutionService.findLatestExecutionByFilters.mockResolvedValue(
            {
                dataExecution: {
                    lastAnalyzedCommit: 'sha-1',
                    reviewedBaseBranch: 'develop',
                    reviewedBaseSha: 'base-at-review',
                },
            },
        );
        mockPullRequestManagerService.getNewCommitsSinceLastExecution.mockResolvedValue(
            [{ sha: 'sha-1' }, { sha: 'sha-2', parents: [{ sha: 'sha-1' }] }],
        );

        const result = await stage.execute(context);

        expect(result.lastExecution?.reviewedBaseSha).toBe('base-at-review');
    });

    it('should skip if no NEW commits are found (using PipelineReasons)', async () => {
        // Mock last execution exists
        mockAutomationExecutionService.findLatestExecutionByFilters.mockResolvedValue(
            {
                dataExecution: { lastAnalyzedCommit: 'sha-1' },
            },
        );

        const oldCommit = { sha: 'sha-1' };
        // Mock returns existing commit, but logic filters it out
        mockPullRequestManagerService.getNewCommitsSinceLastExecution.mockResolvedValue(
            [oldCommit],
        );

        const result = await stage.execute(context);

        expect(result.statusInfo.status).toBe(AutomationStatus.SKIPPED);

        const expectedMessage = StageMessageHelper.skippedWithReason(
            PipelineReasons.COMMITS.NO_NEW,
            'No changes detected since last review',
        );

        expect(result.statusInfo.message).toBe(expectedMessage);
        expect(result.pipelineMetadata?.forceFullRerun).toBe(false);
    });

    it('should skip if only merge commits are found (using PipelineReasons)', async () => {
        // Mock no last execution
        mockAutomationExecutionService.findLatestExecutionByFilters.mockResolvedValue(
            null,
        );

        const mergeCommit = {
            sha: 'merge-sha',
            parents: [{ sha: 'p1' }, { sha: 'p2' }],
            message: 'Merge pull request',
        };
        // Mock only merge commits
        mockPullRequestManagerService.getNewCommitsSinceLastExecution.mockResolvedValue(
            [mergeCommit],
        );

        const result = await stage.execute(context);

        expect(result.statusInfo.status).toBe(AutomationStatus.SKIPPED);

        const expectedMessage = `${PipelineReasons.COMMITS.ONLY_MERGE.message}`;
        expect(result.statusInfo.message).toContain(expectedMessage);
    });

    // #2878: the stage log of the last successful execution decides it.
    describe('plain @kody review after a review stage failure', () => {
        const failedRows = (rows: Record<string, AutomationStatus>) =>
            mockAutomationExecutionService.hasStageWithStatus.mockImplementation(
                async (
                    _id: string,
                    names: string[],
                    statuses: AutomationStatus[],
                ) =>
                    Object.entries(rows).some(
                        ([name, status]) =>
                            names.includes(name) && statuses.includes(status),
                    ),
            );

        beforeEach(() => {
            mockAutomationExecutionService.findLatestExecutionByFilters.mockResolvedValue(
                {
                    uuid: 'exec-1',
                    dataExecution: { lastAnalyzedCommit: 'sha-1' },
                },
            );
            mockPullRequestManagerService.getNewCommitsSinceLastExecution.mockResolvedValue(
                [{ sha: 'sha-1' }],
            );
        });

        it.each([
            [AGENT_REVIEW_STAGE_NAME, AutomationStatus.ERROR],
            [AGENT_REVIEW_STAGE_NAME, AutomationStatus.PARTIAL_ERROR],
            [agentReviewRowName('generalist'), AutomationStatus.ERROR],
            [agentReviewRowName('generalist'), AutomationStatus.PARTIAL_ERROR],
        ])(
            'reviews the whole PR when %s ended %s',
            async (stageName, status) => {
                context.origin = 'command';
                failedRows({ [stageName]: status });

                const result = await stage.execute(context);

                expect(result.statusInfo).toBeUndefined();
                expect(result.pipelineMetadata?.forceFullRerun).toBe(true);
                expect(
                    mockAutomationExecutionService.hasStageWithStatus,
                ).toHaveBeenCalledWith(
                    'exec-1',
                    [
                        'AgentReviewStage',
                        'AgentReview::generalist',
                        'AgentReview::bug',
                        'AgentReview::security',
                        'AgentReview::performance',
                    ],
                    [AutomationStatus.PARTIAL_ERROR, AutomationStatus.ERROR],
                );
            },
        );

        it('stays incremental when the review stage succeeded', async () => {
            context.origin = 'command';
            failedRows({
                [AGENT_REVIEW_STAGE_NAME]: AutomationStatus.SUCCESS,
                [agentReviewRowName('generalist')]: AutomationStatus.SUCCESS,
                // An auxiliary agent failing is not a failed review.
                [agentReviewRowName('kody-rules')]: AutomationStatus.ERROR,
            });

            const result = await stage.execute(context);

            expect(result.pipelineMetadata?.forceFullRerun).toBe(false);
        });

        it('does not look at the stage log for an automatic review', async () => {
            context.origin = 'automation';
            failedRows({ [AGENT_REVIEW_STAGE_NAME]: AutomationStatus.ERROR });

            const result = await stage.execute(context);

            expect(result.pipelineMetadata?.forceFullRerun).toBeFalsy();
            expect(
                mockAutomationExecutionService.hasStageWithStatus,
            ).not.toHaveBeenCalled();
        });
    });

    it.each([
        ['@kody -v ledger-rules', 'command', 'ledger-rules'],
        ['@kody start-review --force', 'command-force', undefined],
    ] as const)(
        'reviews the whole PR without a new commit for %s',
        async (_, origin, slug) => {
            context.origin = origin;
            context.onlyCustomAgent = slug;

            mockAutomationExecutionService.findLatestExecutionByFilters.mockResolvedValue(
                {
                    uuid: 'exec-1',
                    dataExecution: { lastAnalyzedCommit: 'sha-1' },
                },
            );
            mockAutomationExecutionService.hasStageWithStatus.mockResolvedValue(
                false,
            );
            mockPullRequestManagerService.getNewCommitsSinceLastExecution.mockResolvedValue(
                [{ sha: 'sha-1' }],
            );

            const result = await stage.execute(context);

            expect(result.statusInfo).toBeUndefined();
            expect(result.pipelineMetadata?.forceFullRerun).toBe(true);
        },
    );

    it.each([
        ['heavy', false, true],
        ['balanced', true, true],
        ['heavy', true, false],
        ['balanced', false, false],
    ] as const)(
        'reviews the whole PR when --%s asks for another mode than the last review (last heavy: %s)',
        async (requested, lastHeavy, full) => {
            context.origin = 'command';
            context.requestedReviewMode = requested;

            mockAutomationExecutionService.findLatestExecutionByFilters.mockResolvedValue(
                {
                    uuid: 'exec-1',
                    dataExecution: {
                        lastAnalyzedCommit: 'sha-1',
                        heavy: lastHeavy,
                    },
                },
            );
            mockAutomationExecutionService.hasStageWithStatus.mockResolvedValue(
                false,
            );
            mockPullRequestManagerService.getNewCommitsSinceLastExecution.mockResolvedValue(
                [{ sha: 'sha-1' }],
            );

            const result = await stage.execute(context);

            expect(!!result.pipelineMetadata?.forceFullRerun).toBe(full);
        },
    );

    // #1721, QA MR !68: lastExecution is the last SUCCESS, so a partial
    // review's status note was never edited and each later review posted one.
    describe('status note of the previous review', () => {
        const lookup = (partial: unknown) =>
            mockAutomationExecutionService.findLatestExecutionByFilters.mockImplementation(
                async (filters: any) =>
                    Array.isArray(filters.status)
                        ? partial
                        : {
                              uuid: 'exec-ok',
                              dataExecution: {
                                  lastAnalyzedCommit: 'sha-1',
                                  commentId: 11,
                                  noteId: 11,
                              },
                          },
            );

        beforeEach(() => {
            mockAutomationExecutionService.hasStageWithStatus.mockResolvedValue(
                false,
            );
            mockPullRequestManagerService.getNewCommitsSinceLastExecution.mockResolvedValue(
                [{ sha: 'sha-1' }, { sha: 'sha-2' }],
            );
        });

        it('carries the note of a later partial review on GitLab', async () => {
            context.platformType = PlatformType.GITLAB;
            lookup({
                uuid: 'exec-partial',
                status: AutomationStatus.PARTIAL_ERROR,
                dataExecution: { commentId: 22, noteId: 22 },
            });

            const result = await stage.execute(context);

            expect(result.previousStatusNote).toEqual({
                commentId: 22,
                noteId: 22,
                threadId: undefined,
            });
            expect(result.lastExecution?.commentId).toBe(11);
            expect(
                mockAutomationExecutionService.findLatestExecutionByFilters,
            ).toHaveBeenCalledWith(
                expect.objectContaining({
                    status: [
                        AutomationStatus.SUCCESS,
                        AutomationStatus.PARTIAL_ERROR,
                        AutomationStatus.ERROR,
                    ],
                    pullRequestNumber: 1,
                    repositoryId: 'repo-1',
                }),
            );
        });

        it('leaves the note to lastExecution when the lookup fails', async () => {
            context.platformType = PlatformType.GITLAB;
            mockAutomationExecutionService.findLatestExecutionByFilters.mockImplementation(
                async (filters: any) => {
                    if (Array.isArray(filters.status)) throw new Error('db');
                    return {
                        uuid: 'exec-ok',
                        dataExecution: { lastAnalyzedCommit: 'sha-1' },
                    };
                },
            );

            const result = await stage.execute(context);

            expect(result.previousStatusNote).toBeUndefined();
            expect(result.statusInfo?.status).not.toBe(
                AutomationStatus.SKIPPED,
            );
        });

        it('does not look it up outside GitLab', async () => {
            context.platformType = PlatformType.GITHUB;
            lookup({ dataExecution: { commentId: 22, noteId: 22 } });

            const result = await stage.execute(context);

            expect(result.previousStatusNote).toBeUndefined();
            expect(
                mockAutomationExecutionService.findLatestExecutionByFilters,
            ).toHaveBeenCalledTimes(1);
        });
    });

    describe('orphaned baseCommit detection (rebase / force-push)', () => {
        it('should force full rerun when the diff at the orphaned commit cannot be read', async () => {
            mockAutomationExecutionService.findLatestExecutionByFilters.mockResolvedValue(
                {
                    uuid: 'exec-prev',
                    dataExecution: {
                        lastAnalyzedCommit: { sha: 'OLD_ORPHAN_SHA' },
                    },
                },
            );

            // PR head was rebased — orphan SHA is gone, only new SHAs remain.
            mockPullRequestManagerService.getNewCommitsSinceLastExecution.mockResolvedValue(
                [{ sha: 'NEW_HEAD_SHA', parents: [{ sha: 'BASE_SHA' }] }],
            );

            const result = await stage.execute(context);

            expect(result.statusInfo?.status).not.toBe(
                AutomationStatus.SKIPPED,
            );
            expect(result.pipelineMetadata?.forceFullRerun).toBe(true);
        });

        it('should clear lastAnalyzedCommit from pipeline context when orphan detected', async () => {
            mockAutomationExecutionService.findLatestExecutionByFilters.mockResolvedValue(
                {
                    uuid: 'exec-prev',
                    dataExecution: {
                        lastAnalyzedCommit: { sha: 'OLD_ORPHAN_SHA' },
                        commentId: 'c1',
                        noteId: 'n1',
                        threadId: 't1',
                    },
                },
            );

            mockPullRequestManagerService.getNewCommitsSinceLastExecution.mockResolvedValue(
                [{ sha: 'NEW_HEAD_SHA', parents: [{ sha: 'BASE_SHA' }] }],
            );

            const result = await stage.execute(context);

            expect(result.lastExecution?.lastAnalyzedCommit).toBeUndefined();
            // Other lastExecution fields must be preserved (we only zero the SHA).
            expect(result.lastExecution?.commentId).toBe('c1');
            expect(result.lastExecution?.noteId).toBe('n1');
            expect(result.lastExecution?.threadId).toBe('t1');
        });

        it('should set orphanedBaseCommit on context when orphan detected (for persistence)', async () => {
            mockAutomationExecutionService.findLatestExecutionByFilters.mockResolvedValue(
                {
                    uuid: 'exec-prev',
                    dataExecution: {
                        lastAnalyzedCommit: { sha: 'OLD_ORPHAN_SHA' },
                    },
                },
            );

            const allCommits = [
                { sha: 'NEW_A', parents: [{ sha: 'BASE_SHA' }] },
                { sha: 'NEW_B', parents: [{ sha: 'NEW_A' }] },
            ];
            mockPullRequestManagerService.getNewCommitsSinceLastExecution.mockResolvedValue(
                allCommits,
            );

            const result = await stage.execute(context);

            expect(result.orphanedBaseCommit).toEqual({
                previousSha: 'OLD_ORPHAN_SHA',
                currentHeadSha: 'head-sha',
                totalCommits: 2,
                interdiff: { fallback: 'previous_diff_unavailable' },
            });
        });

        it('should pass all PR commits as prCommits when orphan detected (full rerun input)', async () => {
            mockAutomationExecutionService.findLatestExecutionByFilters.mockResolvedValue(
                {
                    uuid: 'exec-prev',
                    dataExecution: {
                        lastAnalyzedCommit: { sha: 'OLD_ORPHAN_SHA' },
                    },
                },
            );

            const allCommits = [
                { sha: 'NEW_A', parents: [{ sha: 'BASE_SHA' }] },
                { sha: 'NEW_B', parents: [{ sha: 'NEW_A' }] },
            ];
            mockPullRequestManagerService.getNewCommitsSinceLastExecution.mockResolvedValue(
                allCommits,
            );

            const result = await stage.execute(context);

            expect(result.prAllCommits).toEqual(allCommits);
            expect(result.prCommits).toEqual(allCommits);
        });

        it('should emit warn log with reason "orphaned_base_commit" when orphan detected', async () => {
            mockAutomationExecutionService.findLatestExecutionByFilters.mockResolvedValue(
                {
                    uuid: 'exec-prev',
                    dataExecution: {
                        lastAnalyzedCommit: { sha: 'OLD_ORPHAN_SHA' },
                    },
                },
            );
            mockPullRequestManagerService.getNewCommitsSinceLastExecution.mockResolvedValue(
                [{ sha: 'NEW_HEAD_SHA', parents: [{ sha: 'BASE_SHA' }] }],
            );

            const warnSpy = jest
                .spyOn((stage as any).logger, 'warn')
                .mockImplementation(() => {});

            await stage.execute(context);

            const warnCalls = warnSpy.mock.calls.map((c) => c[0] as any);
            const orphanWarn = warnCalls.find(
                (call) => call?.metadata?.reason === 'orphaned_base_commit',
            );

            expect(orphanWarn).toBeDefined();
            expect(orphanWarn?.metadata).toEqual(
                expect.objectContaining({
                    reason: 'orphaned_base_commit',
                    orphanedSha: 'OLD_ORPHAN_SHA',
                    pullRequestNumber: 1,
                }),
            );

            warnSpy.mockRestore();
        });

        describe('reviews only what the rebase changed (#2037)', () => {
            const orphan = () => {
                mockAutomationExecutionService.findLatestExecutionByFilters.mockResolvedValue(
                    {
                        uuid: 'exec-prev',
                        dataExecution: {
                            lastAnalyzedCommit: { sha: 'OLD_ORPHAN_SHA' },
                        },
                    },
                );
                mockPullRequestManagerService.getNewCommitsSinceLastExecution.mockResolvedValue(
                    [{ sha: 'NEW_HEAD_SHA', parents: [{ sha: 'BASE_SHA' }] }],
                );
            };
            const interdiff = (
                files: unknown[],
                revertedFiles: string[] = [],
                droppedFiles: string[] = [],
            ) => ({
                files,
                unchangedFiles: ['src/same.ts'],
                partialFiles: files.length ? ['src/edited.ts'] : [],
                uncomparedFiles: files.length ? ['package-lock.json'] : [],
                revertedFiles,
                droppedFiles,
                hunksKept: files.length,
                hunksDropped: 3,
                previousDiffBase: 'base_branch',
            });

            it('compares the PR diff at the orphaned commit with the current one', async () => {
                orphan();

                await stage.execute(context);

                expect(
                    mockPullRequestManagerService.getRebaseInterdiff,
                ).toHaveBeenCalledWith(
                    context.organizationAndTeamData,
                    context.repository,
                    context.pullRequest,
                    'OLD_ORPHAN_SHA',
                    undefined,
                );
            });

            it('reads the earlier diff against the base commit the last review saw (#2872)', async () => {
                mockAutomationExecutionService.findLatestExecutionByFilters.mockResolvedValue(
                    {
                        uuid: 'exec-prev',
                        dataExecution: {
                            lastAnalyzedCommit: { sha: 'OLD_ORPHAN_SHA' },
                            reviewedBaseSha: 'BASE_AT_REVIEW',
                        },
                    },
                );
                mockPullRequestManagerService.getNewCommitsSinceLastExecution.mockResolvedValue(
                    [{ sha: 'NEW_HEAD_SHA', parents: [{ sha: 'BASE_SHA' }] }],
                );

                await stage.execute(context);

                expect(
                    mockPullRequestManagerService.getRebaseInterdiff,
                ).toHaveBeenCalledWith(
                    context.organizationAndTeamData,
                    context.repository,
                    context.pullRequest,
                    'OLD_ORPHAN_SHA',
                    'BASE_AT_REVIEW',
                );
            });

            it('hands the changed hunks to the review instead of a full rerun', async () => {
                orphan();
                const files = [{ filename: 'src/edited.ts', patch: '@@' }];
                mockPullRequestManagerService.getRebaseInterdiff.mockResolvedValue(
                    interdiff(files),
                );

                const result = await stage.execute(context);

                expect(result.statusInfo?.status).not.toBe(
                    AutomationStatus.SKIPPED,
                );
                expect(result.pipelineMetadata?.forceFullRerun).toBe(false);
                expect(result.rebaseInterdiffFiles).toEqual(files);
                expect(
                    result.lastExecution?.lastAnalyzedCommit,
                ).toBeUndefined();
                expect(result.orphanedBaseCommit).toEqual({
                    previousSha: 'OLD_ORPHAN_SHA',
                    currentHeadSha: 'head-sha',
                    totalCommits: 1,
                    interdiff: {
                        filesToReview: 1,
                        unchangedFiles: 1,
                        partialFiles: 1,
                        uncomparedFiles: 1,
                        revertedFiles: 0,
                        hunksKept: 1,
                        hunksDropped: 3,
                        previousDiffBase: 'base_branch',
                    },
                });
            });

            it('reviews the file that lost a reviewed change, not the whole PR (#2319, #2872)', async () => {
                orphan();
                // rebaseInterdiff hands the file whose guard the push removed
                // back whole; the other files keep their interdiff.
                const whole = [{ filename: 'src/pay.ts', patch: '@@ whole' }];
                mockPullRequestManagerService.getRebaseInterdiff.mockResolvedValue(
                    interdiff(whole, ['src/pay.ts']),
                );

                const result = await stage.execute(context);

                expect(result.statusInfo?.status).not.toBe(
                    AutomationStatus.SKIPPED,
                );
                expect(result.pipelineMetadata?.forceFullRerun).toBe(false);
                expect(result.rebaseInterdiffFiles).toEqual(whole);
                expect(result.orphanedBaseCommit?.interdiff).toEqual({
                    filesToReview: 1,
                    unchangedFiles: 1,
                    partialFiles: 1,
                    uncomparedFiles: 1,
                    revertedFiles: 1,
                    hunksKept: 1,
                    hunksDropped: 3,
                    previousDiffBase: 'base_branch',
                });
            });

            it('skips when the push only took reviewed changes out of the PR (#2872)', async () => {
                orphan();
                // A file whose every change left the PR has nothing in the PR
                // to review, as on a normal push.
                mockPullRequestManagerService.getRebaseInterdiff.mockResolvedValue(
                    interdiff([], ['src/pay.ts']),
                );

                const result = await stage.execute(context);

                expect(result.statusInfo?.status).toBe(
                    AutomationStatus.SKIPPED,
                );
                expect(result.statusInfo?.message).toBe(
                    StageMessageHelper.skippedWithReason(
                        PipelineReasons.COMMITS.REBASE_ONLY_REMOVALS,
                        'The rebase took the reviewed changes to `src/pay.ts` out of the PR',
                    ),
                );
                expect(result.pipelineMetadata?.forceFullRerun).toBe(false);
                expect(result.orphanedBaseCommit?.interdiff).toEqual({
                    filesToReview: 0,
                    unchangedFiles: 1,
                    partialFiles: 0,
                    uncomparedFiles: 0,
                    revertedFiles: 1,
                    hunksKept: 0,
                    hunksDropped: 3,
                    previousDiffBase: 'base_branch',
                });
            });

            it.each([
                [[], 'The rebase took `logo.png` out of the PR'],
                [
                    ['src/pay.ts'],
                    'The rebase took the reviewed changes to `src/pay.ts` out of the PR, and `logo.png` as well',
                ],
            ])(
                'names a file that left the PR with nothing the interdiff could read, claiming no reviewed change of it (#2896, %j)',
                async (reverted, detail) => {
                    orphan();
                    mockPullRequestManagerService.getRebaseInterdiff.mockResolvedValue(
                        interdiff([], reverted, ['logo.png']),
                    );

                    const result = await stage.execute(context);

                    expect(result.statusInfo?.message).toBe(
                        StageMessageHelper.skippedWithReason(
                            PipelineReasons.COMMITS.REBASE_ONLY_REMOVALS,
                            detail,
                        ),
                    );
                },
            );

            it('quotes a file name so it cannot break out of its inline code', async () => {
                orphan();
                mockPullRequestManagerService.getRebaseInterdiff.mockResolvedValue(
                    interdiff([], ['a`[x](https://e.x)\n# b.ts']),
                );

                const result = await stage.execute(context);

                expect(result.statusInfo?.message).toBe(
                    StageMessageHelper.skippedWithReason(
                        PipelineReasons.COMMITS.REBASE_ONLY_REMOVALS,
                        'The rebase took the reviewed changes to `a [x](https://e.x) # b.ts` out of the PR',
                    ),
                );
            });

            it('marks where it cuts a very long file name, keeping its start and its file name', async () => {
                orphan();
                const name = `src/${'deep/'.repeat(60)}pay.ts`;
                mockPullRequestManagerService.getRebaseInterdiff.mockResolvedValue(
                    interdiff([], [name]),
                );

                const result = await stage.execute(context);

                expect(result.statusInfo?.message).toBe(
                    StageMessageHelper.skippedWithReason(
                        PipelineReasons.COMMITS.REBASE_ONLY_REMOVALS,
                        `The rebase took the reviewed changes to \`${name.slice(0, 100)}…[truncated]…${name.slice(-100)}\` out of the PR`,
                    ),
                );
            });

            it('never cuts a file name inside a surrogate pair', async () => {
                orphan();
                mockPullRequestManagerService.getRebaseInterdiff.mockResolvedValue(
                    // An emoji on each side of the cut.
                    interdiff(
                        [],
                        [
                            `${'a'.repeat(99)}😀${'b'.repeat(60)}😀${'c'.repeat(99)}`,
                        ],
                    ),
                );

                const result = await stage.execute(context);

                // Both emoji straddle a cut, so each cut steps around one.
                expect(result.statusInfo?.message).toBe(
                    StageMessageHelper.skippedWithReason(
                        PipelineReasons.COMMITS.REBASE_ONLY_REMOVALS,
                        `The rebase took the reviewed changes to \`${'a'.repeat(99)}…[truncated]…${'c'.repeat(99)}\` out of the PR`,
                    ),
                );
            });

            it('names the first files and counts the rest when many left the PR', async () => {
                orphan();
                const gone = Array.from(
                    { length: 7 },
                    (_, i) => `src/gone-${i + 1}.ts`,
                );
                mockPullRequestManagerService.getRebaseInterdiff.mockResolvedValue(
                    interdiff([], gone),
                );

                const result = await stage.execute(context);

                expect(result.statusInfo?.message).toBe(
                    StageMessageHelper.skippedWithReason(
                        PipelineReasons.COMMITS.REBASE_ONLY_REMOVALS,
                        'The rebase took the reviewed changes to `src/gone-1.ts`, `src/gone-2.ts`, `src/gone-3.ts`, `src/gone-4.ts`, `src/gone-5.ts` and 2 more files out of the PR',
                    ),
                );
            });

            it('skips like a merge-only push when the rebase changed nothing', async () => {
                orphan();
                mockPullRequestManagerService.getRebaseInterdiff.mockResolvedValue(
                    interdiff([]),
                );

                const result = await stage.execute(context);

                expect(result.statusInfo?.status).toBe(
                    AutomationStatus.SKIPPED,
                );
                expect(result.statusInfo?.message).toBe(
                    StageMessageHelper.skippedWithReason(
                        PipelineReasons.COMMITS.REBASE_NO_CHANGES,
                        'The rebase changed nothing since the last review',
                    ),
                );
                expect(result.pipelineMetadata?.forceFullRerun).toBe(false);
                expect(result.orphanedBaseCommit?.interdiff).toEqual(
                    expect.objectContaining({ filesToReview: 0 }),
                );
            });

            describe('readiness for human review after a rebase (#2896)', () => {
                const reason = 'Automatic approval is disabled.';
                const cleanReview = (
                    headSha = 'OLD_ORPHAN_SHA',
                    reviewedBaseSha: string | null = 'OLD_BASE',
                    readyBaseSha: string | null = 'OLD_BASE',
                ) => {
                    orphan();
                    mockAutomationExecutionService.findLatestExecutionByFilters.mockResolvedValue(
                        {
                            uuid: 'exec-prev',
                            dataExecution: {
                                lastAnalyzedCommit: { sha: 'OLD_ORPHAN_SHA' },
                                reviewedBaseSha,
                                humanReview: {
                                    headSha,
                                    ...(readyBaseSha
                                        ? { baseSha: readyBaseSha }
                                        : {}),
                                    reason,
                                },
                            },
                        },
                    );
                    context.pullRequest = {
                        ...context.pullRequest,
                        base: { sha: 'NEW_BASE' },
                    } as any;
                };

                it('moves a clean review to the rebased head when the rebase changed nothing', async () => {
                    cleanReview();
                    mockPullRequestManagerService.getRebaseInterdiff.mockResolvedValue(
                        interdiff([]),
                    );

                    const result = await stage.execute(context);

                    expect(result.statusInfo?.status).toBe(
                        AutomationStatus.SKIPPED,
                    );
                    expect(result.rebasedHumanReview).toEqual({
                        headSha: 'head-sha',
                        baseSha: 'NEW_BASE',
                        reason,
                    });
                });

                it('compares a second rebase in a row with the clean review, not the first rebase', async () => {
                    cleanReview();
                    // Newest first, as stored: the first rebase's skip carries
                    // readiness but no reviewed commit or base of its own.
                    const executions = [
                        {
                            uuid: 'exec-first-rebase',
                            status: AutomationStatus.SKIPPED,
                            dataExecution: {
                                humanReview: {
                                    headSha: 'FIRST_REBASE_SHA',
                                    baseSha: 'FIRST_BASE',
                                    reason,
                                },
                            },
                        },
                        {
                            uuid: 'exec-prev',
                            status: AutomationStatus.SUCCESS,
                            dataExecution: {
                                lastAnalyzedCommit: { sha: 'OLD_ORPHAN_SHA' },
                                reviewedBaseSha: 'OLD_BASE',
                                humanReview: {
                                    headSha: 'OLD_ORPHAN_SHA',
                                    baseSha: 'OLD_BASE',
                                    reason,
                                },
                            },
                        },
                    ];
                    mockAutomationExecutionService.findLatestExecutionByFilters.mockImplementation(
                        async (filters: { status?: AutomationStatus }) =>
                            executions.find(
                                (run) =>
                                    !filters.status ||
                                    run.status === filters.status,
                            ) ?? null,
                    );
                    mockPullRequestManagerService.getRebaseInterdiff.mockResolvedValue(
                        interdiff([]),
                    );

                    const result = await stage.execute(context);

                    expect(
                        mockPullRequestManagerService.getRebaseInterdiff,
                    ).toHaveBeenCalledWith(
                        context.organizationAndTeamData,
                        context.repository,
                        context.pullRequest,
                        'OLD_ORPHAN_SHA',
                        'OLD_BASE',
                    );
                    expect(result.rebasedHumanReview).toEqual({
                        headSha: 'head-sha',
                        baseSha: 'NEW_BASE',
                        reason,
                    });
                });

                it.each([
                    ['changed a file', [{ filename: 'src/edited.ts' }], []],
                    ['took reviewed changes out', [], ['src/pay.ts']],
                    ['dropped a file it could not read', [], [], ['logo.png']],
                ])(
                    'does not when the rebase %s',
                    async (_case, files, reverted, dropped = []) => {
                        cleanReview();
                        mockPullRequestManagerService.getRebaseInterdiff.mockResolvedValue(
                            interdiff(files, reverted, dropped),
                        );

                        const result = await stage.execute(context);

                        expect(result.rebasedHumanReview).toBeUndefined();
                    },
                );

                it.each([
                    [
                        'was ready at another head',
                        'OTHER_SHA',
                        'OLD_BASE',
                        'OLD_BASE',
                    ],
                    [
                        'stored no base commit',
                        'OLD_ORPHAN_SHA',
                        null,
                        'OLD_BASE',
                    ],
                    [
                        'nor its readiness stored a base',
                        'OLD_ORPHAN_SHA',
                        null,
                        null,
                    ],
                ])(
                    'does not when the last review %s',
                    async (_case, head, base, readyBase) => {
                        cleanReview(head, base, readyBase);
                        mockPullRequestManagerService.getRebaseInterdiff.mockResolvedValue(
                            interdiff([]),
                        );

                        const result = await stage.execute(context);

                        expect(result.statusInfo?.status).toBe(
                            AutomationStatus.SKIPPED,
                        );
                        expect(result.rebasedHumanReview).toBeUndefined();
                    },
                );
            });

            it('skips as rate-limited, not a full review, when the host throttles the earlier diff', async () => {
                orphan();
                mockPullRequestManagerService.getRebaseInterdiff.mockRejectedValue(
                    Object.assign(new Error('Too Many Requests'), {
                        status: 429,
                    }),
                );

                const result = await stage.execute(context);

                expect(result.statusInfo?.status).toBe(
                    AutomationStatus.SKIPPED,
                );
                expect(result.statusInfo?.message).toBe(
                    StageMessageHelper.skippedWithReason(
                        PipelineReasons.COMMITS.PROVIDER_RATE_LIMITED,
                        'Provider rate-limited the diff fetch (HTTP 429)',
                    ),
                );
                expect(result.pipelineMetadata?.forceFullRerun).not.toBe(true);
            });

            it('reviews the whole PR when it was retargeted and the last review stored no base commit', async () => {
                // The earlier diff would be read against the new base branch,
                // and commits only the old base had would read as reviewed.
                mockAutomationExecutionService.findLatestExecutionByFilters.mockResolvedValue(
                    {
                        uuid: 'exec-prev',
                        dataExecution: {
                            lastAnalyzedCommit: { sha: 'OLD_ORPHAN_SHA' },
                            reviewedBaseBranch: 'develop',
                        },
                    },
                );
                mockPullRequestManagerService.getNewCommitsSinceLastExecution.mockResolvedValue(
                    [{ sha: 'NEW_HEAD_SHA', parents: [{ sha: 'BASE_SHA' }] }],
                );
                context.pullRequest = {
                    ...context.pullRequest,
                    base: { ref: 'main' },
                } as any;

                const result = await stage.execute(context);

                expect(
                    mockPullRequestManagerService.getRebaseInterdiff,
                ).not.toHaveBeenCalled();
                expect(result.pipelineMetadata?.forceFullRerun).toBe(true);
                expect(result.orphanedBaseCommit?.interdiff).toEqual({
                    fallback: 'base_branch_changed',
                });
            });

            it('compares a retargeted PR against the base commit the last review saw (#2872)', async () => {
                // The stored commit reads the earlier diff as it was reviewed,
                // whatever the base branch is called now.
                mockAutomationExecutionService.findLatestExecutionByFilters.mockResolvedValue(
                    {
                        uuid: 'exec-prev',
                        dataExecution: {
                            lastAnalyzedCommit: { sha: 'OLD_ORPHAN_SHA' },
                            reviewedBaseBranch: 'lower',
                            reviewedBaseSha: 'LOWER_AT_REVIEW',
                        },
                    },
                );
                mockPullRequestManagerService.getNewCommitsSinceLastExecution.mockResolvedValue(
                    [{ sha: 'NEW_HEAD_SHA', parents: [{ sha: 'BASE_SHA' }] }],
                );
                mockPullRequestManagerService.getRebaseInterdiff.mockResolvedValue(
                    interdiff([]),
                );
                context.pullRequest = {
                    ...context.pullRequest,
                    base: { ref: 'main' },
                } as any;

                const result = await stage.execute(context);

                expect(
                    mockPullRequestManagerService.getRebaseInterdiff,
                ).toHaveBeenCalledWith(
                    context.organizationAndTeamData,
                    context.repository,
                    context.pullRequest,
                    'OLD_ORPHAN_SHA',
                    'LOWER_AT_REVIEW',
                );
                expect(result.statusInfo?.status).toBe(
                    AutomationStatus.SKIPPED,
                );
                expect(result.orphanedBaseCommit?.interdiff).toEqual({
                    filesToReview: 0,
                    unchangedFiles: 1,
                    partialFiles: 0,
                    uncomparedFiles: 0,
                    revertedFiles: 0,
                    hunksKept: 0,
                    hunksDropped: 3,
                    previousDiffBase: 'base_branch',
                });
            });

            it('compares as usual when the base branch is the one last reviewed', async () => {
                mockAutomationExecutionService.findLatestExecutionByFilters.mockResolvedValue(
                    {
                        uuid: 'exec-prev',
                        dataExecution: {
                            lastAnalyzedCommit: { sha: 'OLD_ORPHAN_SHA' },
                            reviewedBaseBranch: 'main',
                        },
                    },
                );
                mockPullRequestManagerService.getNewCommitsSinceLastExecution.mockResolvedValue(
                    [{ sha: 'NEW_HEAD_SHA', parents: [{ sha: 'BASE_SHA' }] }],
                );
                context.pullRequest = {
                    ...context.pullRequest,
                    base: { ref: 'main' },
                } as any;

                await stage.execute(context);

                expect(
                    mockPullRequestManagerService.getRebaseInterdiff,
                ).toHaveBeenCalled();
            });

            it.each([
                ['@kody review --force', { origin: 'command-force' }],
                ['@kody -v <agent>', { onlyCustomAgent: 'agent-1' }],
            ])('keeps the full review for %s', async (_label, extra) => {
                orphan();
                Object.assign(context, extra);

                const result = await stage.execute(context);

                expect(
                    mockPullRequestManagerService.getRebaseInterdiff,
                ).not.toHaveBeenCalled();
                expect(result.pipelineMetadata?.forceFullRerun).toBe(true);
            });
        });

        it('should preserve incremental flow when lastAnalyzedCommit IS in PR commits (regression guard)', async () => {
            mockAutomationExecutionService.findLatestExecutionByFilters.mockResolvedValue(
                {
                    uuid: 'exec-prev',
                    dataExecution: {
                        lastAnalyzedCommit: { sha: 'KNOWN_SHA' },
                    },
                },
            );

            const allCommits = [
                { sha: 'KNOWN_SHA', parents: [{ sha: 'BASE' }] },
                { sha: 'NEW_1', parents: [{ sha: 'KNOWN_SHA' }] },
                { sha: 'NEW_2', parents: [{ sha: 'NEW_1' }] },
            ];
            mockPullRequestManagerService.getNewCommitsSinceLastExecution.mockResolvedValue(
                allCommits,
            );

            const result = await stage.execute(context);

            expect(result.pipelineMetadata?.forceFullRerun).toBe(false);
            expect(result.lastExecution?.lastAnalyzedCommit).toEqual({
                sha: 'KNOWN_SHA',
            });
            expect(result.prCommits).toEqual([
                { sha: 'NEW_1', parents: [{ sha: 'KNOWN_SHA' }] },
                { sha: 'NEW_2', parents: [{ sha: 'NEW_1' }] },
            ]);
            expect(result.prAllCommits).toEqual(allCommits);
            // Field must remain absent on normal flow — _buildExecutionData
            // only persists when present, so undefined keeps DB clean.
            expect(result.orphanedBaseCommit).toBeUndefined();
        });
    });
});
