import { AutomationStatus } from '@libs/automation/domain/automation/enum/automation-status';
import { approvalPrMetadataKey } from '@libs/code-review/domain/approval/approval-pr-metadata';
import { APPROVAL_RESTORED_REASON } from '@libs/code-review/domain/approval/restore-approval';
import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';
import { PullRequestReviewState } from '@libs/platform/domain/platformIntegrations/types/codeManagement/pullRequests.type';
import { PullRequestApprovalCheckService } from '../pull-request-approval-check.service';

jest.mock('@libs/core/log/logger', () => ({
    createLogger: jest.fn().mockReturnValue({
        log: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
    }),
}));

/**
 * #3101: the host took Kody's approval away when the branch moved, and the PR
 * still holds the code Kody reviewed. The approval check gives it back; never
 * when a person removed it, the code changed, or something the review judged
 * changed since.
 */
const ORG = { organizationId: 'org-1', teamId: 'team-1' };
const REVIEWED = { head: 'head-reviewed', base: 'base-reviewed' };
const LIVE = { head: 'head-rebased', base: 'base-moved' };

/** The exact request the restore sends to approve the PR. */
const approvalRequest = (headSha: string) => ({
    organizationAndTeamData: ORG,
    teamAutomationId: 'automation-1',
    repository: { id: 'repo-1', name: 'api' },
    prNumber: 7,
    headSha,
});

const livePr = (overrides: Record<string, any> = {}) => ({
    number: 7,
    title: 'Add the thing',
    body: 'Does the thing.',
    head: { sha: LIVE.head, ref: 'feat' },
    base: { sha: LIVE.base, ref: 'main' },
    user: { login: 'ana' },
    labels: [],
    ...overrides,
});

const reviewedRun = (data: Record<string, any> = {}) => ({
    uuid: 'run-1',
    status: AutomationStatus.SUCCESS,
    dataExecution: {
        lastAnalyzedCommit: { sha: REVIEWED.head },
        reviewedBaseSha: REVIEWED.base,
        kodyApproved: { headSha: REVIEWED.head, baseSha: REVIEWED.base },
        ...data,
    },
});

const sameCode = {
    files: [],
    unchangedFiles: ['a.ts'],
    partialFiles: [],
    uncomparedFiles: [],
    revertedFiles: [],
    droppedFiles: [],
    renamedFiles: [],
    statusChangedFiles: [],
    incompleteFiles: [],
    reshapedFiles: [],
    hunksKept: 0,
    hunksDropped: 1,
    currentFiles: [{ filename: 'a.ts', patch: '@@ -1 +1 @@\n-a\n+b' }],
    previousDiffBase: 'reviewed_sha',
};

function build(
    options: {
        /** The newest run that was not skipped; the reviewed one by default. */
        runs?: { reviewed?: any; newestNotSkipped?: any };
        state?: string | null;
        interdiff?: any;
        live?: any[];
        status?: string[];
        threads?: any[];
        approvalPolicies?: { evaluate: jest.Mock };
        conditionalEnabled?: boolean;
    } = {},
) {
    const reviewed = options.runs?.reviewed ?? reviewedRun();
    const newestNotSkipped = options.runs?.newestNotSkipped ?? reviewed;
    const executions = {
        // The reviewed run is read with the two review statuses, the newest
        // run that was not skipped with every other status.
        findLatestExecutionByFilters: jest.fn(async (filter: any) =>
            filter.status?.includes(AutomationStatus.ERROR)
                ? newestNotSkipped
                : reviewed,
        ),
        find: jest.fn().mockResolvedValue([]),
        update: jest.fn().mockResolvedValue(undefined),
    };
    const lives = options.live ?? [livePr(), livePr()];
    const getPullRequest = jest.fn();
    for (const live of lives) getPullRequest.mockResolvedValueOnce(live);
    getPullRequest.mockResolvedValue(lives.at(-1));
    const statuses = options.status ?? [PullRequestReviewState.APPROVED];
    const getReviewStatusByPullRequest = jest.fn();
    for (const status of statuses)
        getReviewStatusByPullRequest.mockResolvedValueOnce(status);
    const codeManagement = {
        getPullRequest,
        getOwnApprovalState: jest
            .fn()
            .mockResolvedValue(
                options.state === undefined ? 'removed-on-push' : options.state,
            ),
        getPullRequestReviewThreads: jest
            .fn()
            .mockResolvedValue(options.threads ?? []),
        getPullRequestReviewComments: jest.fn().mockResolvedValue([]),
        approvePullRequest: jest.fn().mockResolvedValue({}),
        dismissOwnPullRequestApprovals: jest.fn().mockResolvedValue(1),
        getReviewStatusByPullRequest,
        createIssueComment: jest.fn().mockResolvedValue({ id: 1 }),
        getAllCommentsInPullRequest: jest.fn().mockResolvedValue([]),
    };
    const pullRequestManager = {
        getRebaseInterdiff: jest
            .fn()
            .mockResolvedValue(
                options.interdiff === undefined ? sameCode : options.interdiff,
            ),
    };
    const provider = new PullRequestApprovalCheckService(
        {} as any, // teamService
        {} as any, // parametersService
        {} as any, // pullRequestService
        {} as any, // codeBaseConfigService
        codeManagement as any,
        executions as any,
        {} as any, // automationService
        {} as any, // teamAutomationService
        { findOne: jest.fn().mockResolvedValue(null) } as any,
        {} as any, // distributedLockService
        {
            isEnabled: jest
                .fn()
                .mockResolvedValue(options.conditionalEnabled ?? true),
        } as any,
        undefined, // organizationParameters
        options.approvalPolicies as any,
        undefined, // ownChangeRequest
        undefined, // prRiskAssessment
        pullRequestManager as any,
    );
    jest.spyOn(
        provider as any,
        'postConditionalApprovalReason',
    ).mockResolvedValue(undefined);
    return { provider, codeManagement, executions, pullRequestManager };
}

const restore = (
    provider: PullRequestApprovalCheckService,
    config: Record<string, any> = { pullRequestApprovalActive: true },
    pr: Record<string, any> = {},
    afterEvent = false,
) =>
    (provider as any).restoreApprovalRemovedOnPush({
        afterEvent,
        organizationAndTeamData: ORG,
        teamAutomationId: 'automation-1',
        pr: {
            number: 7,
            provider: PlatformType.GITHUB,
            repository: { id: 'repo-1', name: 'api' },
            suggestions: [],
            ...pr,
        },
        configFor: jest.fn().mockResolvedValue(config),
    });

describe('Restoring an approval the host removed when the branch moved', () => {
    it('approves again the rebased head of a PR that holds the reviewed code', async () => {
        const { provider, codeManagement, executions, pullRequestManager } =
            build();

        await expect(restore(provider)).resolves.toBe(true);

        expect(pullRequestManager.getRebaseInterdiff).toHaveBeenCalledWith(
            ORG,
            { id: 'repo-1', name: 'api' },
            expect.objectContaining({ number: 7 }),
            REVIEWED.head,
            REVIEWED.base,
        );
        expect(codeManagement.approvePullRequest).toHaveBeenCalledWith(
            approvalRequest(LIVE.head),
            PlatformType.GITHUB,
        );
        expect(executions.update).toHaveBeenCalledWith(
            { uuid: 'run-1' },
            {
                dataExecution: expect.objectContaining({
                    approvalRecheck: expect.objectContaining({
                        kind: 'approve',
                        reason: APPROVAL_RESTORED_REASON,
                        reviewedHeadSha: LIVE.head,
                        reviewedBaseSha: LIVE.base,
                    }),
                }),
            },
        );
        // A plain approval writes no approval comment.
        expect(
            (provider as any).postConditionalApprovalReason,
        ).not.toHaveBeenCalled();
    });

    it.each([
        ['a person removed it', 'removed'],
        ['it still stands', 'approved'],
        ['Kody never approved', 'none'],
        ['the history could not be read', null],
    ])('leaves the PR alone when %s', async (_label, state) => {
        const { provider, codeManagement, pullRequestManager } = build({
            state,
        });

        await expect(restore(provider)).resolves.toBe(false);

        expect(pullRequestManager.getRebaseInterdiff).not.toHaveBeenCalled();
        expect(codeManagement.approvePullRequest).not.toHaveBeenCalled();
    });

    it.each([
        [
            'the push brought new changes',
            { ...sameCode, files: [{ filename: 'a.ts' }] },
        ],
        [
            'a reviewed change left the PR',
            { ...sameCode, revertedFiles: ['a.ts'] },
        ],
        [
            'a reviewed file left the PR',
            { ...sameCode, droppedFiles: ['logo.png'] },
        ],
        [
            'a reviewed file was renamed since',
            { ...sameCode, renamedFiles: ['b.ts'] },
        ],
        ['the diff could not be read', null],
    ])('does not approve when %s', async (_label, interdiff) => {
        const { provider, codeManagement } = build({ interdiff });

        await expect(restore(provider)).resolves.toBe(false);

        expect(codeManagement.approvePullRequest).not.toHaveBeenCalled();
    });

    it('does not read the host when nothing moved since the review', async () => {
        const { provider, codeManagement } = build({
            live: [
                livePr({
                    head: { sha: REVIEWED.head, ref: 'feat' },
                    base: { sha: REVIEWED.base, ref: 'main' },
                }),
            ],
        });

        await expect(restore(provider)).resolves.toBe(false);

        expect(codeManagement.getOwnApprovalState).not.toHaveBeenCalled();
    });

    it('does not read the same commits again while the approval stands', async () => {
        const { provider, codeManagement } = build({ state: 'approved' });

        await restore(provider);
        await restore(provider);

        expect(codeManagement.getOwnApprovalState).toHaveBeenCalledTimes(1);
    });

    it('needs evidence that Kody approved the code it reviewed', async () => {
        const { provider, codeManagement } = build({
            runs: { reviewed: reviewedRun({ kodyApproved: undefined }) },
        });

        await expect(restore(provider)).resolves.toBe(false);

        expect(codeManagement.getPullRequest).not.toHaveBeenCalled();
    });

    it('does not approve when the review after the approval held it', async () => {
        const { provider, codeManagement } = build({
            runs: {
                reviewed: reviewedRun({
                    approvalDecision: {
                        kind: 'hold',
                        reason: 'The PR changes a team-marked sensitive path.',
                    },
                }),
            },
        });

        await expect(restore(provider)).resolves.toBe(false);

        expect(codeManagement.approvePullRequest).not.toHaveBeenCalled();
    });

    it('waits for a newer review that failed, even with skipped runs after it, but not for a skipped rebase', async () => {
        // Failed last, or failed and then skipped: the newest run that was
        // not skipped is the failed one.
        const failed = build({
            runs: {
                newestNotSkipped: {
                    uuid: 'run-2',
                    status: AutomationStatus.ERROR,
                },
            },
        });
        await expect(restore(failed.provider)).resolves.toBe(false);
        expect(failed.codeManagement.approvePullRequest).not.toHaveBeenCalled();
        expect(
            failed.executions.findLatestExecutionByFilters,
        ).toHaveBeenCalledWith(
            expect.objectContaining({
                status: [
                    AutomationStatus.PENDING,
                    AutomationStatus.IN_PROGRESS,
                    AutomationStatus.SUCCESS,
                    AutomationStatus.ERROR,
                    AutomationStatus.PARTIAL_ERROR,
                ],
            }),
        );

        // Only skipped runs since the review: it is still the newest one.
        const skipped = build();
        await expect(restore(skipped.provider)).resolves.toBe(true);
    });

    it('holds while only the lower stacked branch moved, and approves once the PR is restacked', async () => {
        const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
        try {
            const lowerOnly = { head: { sha: REVIEWED.head, ref: 'feat' } };
            const { provider, codeManagement, pullRequestManager } = build({
                live: [livePr(lowerOnly), livePr(), livePr()],
            });
            // The base moved under the reviewed head: the PR now also carries
            // the lower branch's rewritten commit.
            pullRequestManager.getRebaseInterdiff.mockResolvedValueOnce({
                ...sameCode,
                files: [{ filename: 'version.ts' }],
            });

            await expect(restore(provider)).resolves.toBe(false);
            expect(codeManagement.approvePullRequest).not.toHaveBeenCalled();

            // Restacked, read on a pass after the cooldown: a new head, the
            // reviewed code again.
            now.mockReturnValue(1_000_000 + 13 * 60 * 1000);
            await expect(restore(provider)).resolves.toBe(true);
            expect(codeManagement.approvePullRequest).toHaveBeenCalledWith(
                approvalRequest(LIVE.head),
                PlatformType.GITHUB,
            );
        } finally {
            now.mockRestore();
        }
    });

    it('reads the PR on the host once per run and cooldown, whatever the outcome', async () => {
        const unread = build({ state: null });
        await restore(unread.provider);
        await restore(unread.provider);
        expect(unread.codeManagement.getPullRequest).toHaveBeenCalledTimes(1);

        const nothingMoved = build({
            live: [
                livePr({
                    head: { sha: REVIEWED.head, ref: 'feat' },
                    base: { sha: REVIEWED.base, ref: 'main' },
                }),
            ],
        });
        await restore(nothingMoved.provider);
        await restore(nothingMoved.provider);
        expect(
            nothingMoved.codeManagement.getPullRequest,
        ).toHaveBeenCalledTimes(1);

        const failed = build();
        failed.codeManagement.getPullRequest
            .mockReset()
            .mockRejectedValue(
                Object.assign(new Error('rate limited'), { status: 429 }),
            );
        await restore(failed.provider);
        await restore(failed.provider);
        expect(failed.codeManagement.getPullRequest).toHaveBeenCalledTimes(1);
    });

    it('reads an unreadable reviewed diff again later, each time a while longer', async () => {
        const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
        const minutes = (n: number) => 1_000_000 + n * 60 * 1000;
        try {
            const { provider, pullRequestManager } = build({ interdiff: null });
            const reads = () =>
                pullRequestManager.getRebaseInterdiff.mock.calls.length;

            await restore(provider);
            expect(reads()).toBe(1);
            now.mockReturnValue(minutes(13));
            await restore(provider);
            expect(reads()).toBe(2);
            // The second failure waits 24 minutes, not 12.
            now.mockReturnValue(minutes(26));
            await restore(provider);
            expect(reads()).toBe(2);
            now.mockReturnValue(minutes(38));
            await restore(provider);
            expect(reads()).toBe(3);
        } finally {
            now.mockRestore();
        }
    });

    it('reads a removal the host has not explained yet again soon, then less often', async () => {
        const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
        const minutes = (n: number) => 1_000_000 + n * 60 * 1000;
        try {
            // GitLab drops the approval before it lists the reset note.
            const { provider, codeManagement } = build({ state: 'removed' });
            const reads = () =>
                codeManagement.getOwnApprovalState.mock.calls.length;

            await restore(provider);
            now.mockReturnValue(minutes(13));
            await restore(provider);
            expect(reads()).toBe(2);
            now.mockReturnValue(minutes(26));
            await restore(provider);
            expect(reads()).toBe(2);
            now.mockReturnValue(minutes(38));
            await restore(provider);
            expect(reads()).toBe(3);
        } finally {
            now.mockRestore();
        }
    });

    it('reads the history and both diffs once per snapshot while a thread is open', async () => {
        const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
        try {
            const { provider, codeManagement, pullRequestManager } = build({
                threads: [{ fullDatabaseId: 101, isResolved: false }],
            });
            const pr = {
                suggestions: [
                    {
                        comment: { id: 101 },
                        implementationStatus: 'not_implemented',
                    },
                ],
            };

            await expect(restore(provider, undefined, pr)).resolves.toBe(false);
            now.mockReturnValue(1_000_000 + 13 * 60 * 1000);
            await expect(restore(provider, undefined, pr)).resolves.toBe(false);

            expect(
                codeManagement.getPullRequestReviewThreads,
            ).toHaveBeenCalledTimes(2);
            expect(codeManagement.getOwnApprovalState).toHaveBeenCalledTimes(1);
            expect(pullRequestManager.getRebaseInterdiff).toHaveBeenCalledTimes(
                1,
            );
        } finally {
            now.mockRestore();
        }
    });

    it('does not make an event wait for the cooldown, nor read again what no event changes', async () => {
        const { provider, codeManagement, pullRequestManager } = build();
        codeManagement.getPullRequestReviewThreads
            .mockResolvedValueOnce([{ fullDatabaseId: 101, isResolved: false }])
            .mockResolvedValue([{ fullDatabaseId: 101, isResolved: true }]);
        const pr = {
            suggestions: [
                {
                    comment: { id: 101 },
                    implementationStatus: 'not_implemented',
                },
            ],
        };

        await expect(restore(provider, undefined, pr)).resolves.toBe(false);
        await expect(restore(provider, undefined, pr)).resolves.toBe(false);
        expect(codeManagement.approvePullRequest).not.toHaveBeenCalled();

        await expect(restore(provider, undefined, pr, true)).resolves.toBe(
            true,
        );
        expect(codeManagement.approvePullRequest.mock.calls).toEqual([
            [approvalRequest(LIVE.head), PlatformType.GITHUB],
        ]);
        expect(codeManagement.getOwnApprovalState).toHaveBeenCalledTimes(1);
        expect(pullRequestManager.getRebaseInterdiff).toHaveBeenCalledTimes(1);
    });

    it('keeps an event waiting on commits whose answer no thread or label changes', async () => {
        const { provider, codeManagement } = build({ state: 'approved' });

        await restore(provider);
        await restore(provider, undefined, {}, true);

        expect(codeManagement.getPullRequest).toHaveBeenCalledTimes(2);
        expect(codeManagement.getOwnApprovalState).toHaveBeenCalledTimes(1);
    });

    it('reads the settings, not the host, while approvals stay off, and the host again after a push', async () => {
        const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
        try {
            const { provider, codeManagement, executions } = build();
            const reviewed = reviewedRun();
            let newest = 'run-1';
            executions.findLatestExecutionByFilters.mockImplementation(
                async (filter: any) =>
                    filter.status
                        ? reviewed
                        : { uuid: newest, status: AutomationStatus.SKIPPED },
            );
            const off = { pullRequestApprovalActive: false };

            await restore(provider, off);
            now.mockReturnValue(1_000_000 + 13 * 60 * 1000);
            await restore(provider, off);
            expect(codeManagement.getPullRequest).toHaveBeenCalledTimes(1);

            newest = 'run-2';
            await restore(provider, off);
            expect(codeManagement.getPullRequest).toHaveBeenCalledTimes(2);
        } finally {
            now.mockRestore();
        }
    });

    it('restores once approvals are turned back on, without a push', async () => {
        const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
        try {
            const { provider, codeManagement } = build({
                live: [livePr(), livePr(), livePr()],
            });

            await expect(
                restore(provider, { pullRequestApprovalActive: false }),
            ).resolves.toBe(false);
            now.mockReturnValue(1_000_000 + 13 * 60 * 1000);
            await expect(restore(provider)).resolves.toBe(true);

            expect(codeManagement.approvePullRequest).toHaveBeenCalledTimes(1);
        } finally {
            now.mockRestore();
        }
    });

    it('withdraws an approval the PR moved under while it was given', async () => {
        const { provider, codeManagement, executions } = build({
            live: [
                livePr(),
                livePr(),
                livePr({ head: { sha: 'head-3', ref: 'feat' } }),
            ],
        });

        await expect(restore(provider)).resolves.toBe(false);

        expect(codeManagement.approvePullRequest).toHaveBeenCalledTimes(1);
        expect(
            codeManagement.dismissOwnPullRequestApprovals,
        ).toHaveBeenCalledWith({
            organizationAndTeamData: ORG,
            teamAutomationId: 'automation-1',
            repository: { id: 'repo-1', name: 'api' },
            prNumber: 7,
            reason: 'The PR changed while Kody restored its approval.',
        });
        expect(executions.update).not.toHaveBeenCalled();
    });

    it('withdraws the approval when the newest run cannot be read after it', async () => {
        const { provider, codeManagement, executions } = build();
        const reviewed = reviewedRun();
        let reads = 0;
        executions.findLatestExecutionByFilters.mockImplementation(
            async (filter: any) => {
                if (!filter.status?.includes(AutomationStatus.ERROR))
                    return reviewed;
                // Read before the checks, before approving, then after it.
                if (++reads === 3) throw new Error('db down');
                return reviewed;
            },
        );

        await expect(restore(provider)).resolves.toBe(false);

        expect(codeManagement.approvePullRequest).toHaveBeenCalledTimes(1);
        expect(
            codeManagement.dismissOwnPullRequestApprovals,
        ).toHaveBeenCalledTimes(1);
        expect(executions.update).not.toHaveBeenCalled();
    });

    it('spends no host call on Forgejo, which cannot read an earlier diff', async () => {
        const { provider, codeManagement } = build();

        await expect(
            restore(provider, undefined, { provider: PlatformType.FORGEJO }),
        ).resolves.toBe(false);

        expect(codeManagement.getPullRequest).not.toHaveBeenCalled();
    });

    describe('on Bitbucket Cloud, which names commits with 12 characters', () => {
        const short = (sha: string) => sha.slice(0, 12);
        const FULL = {
            head: 'a1b2c3d4e5f6a7b8c9d0a1b2c3d4e5f6a7b8c9d0',
            base: 'f0e1d2c3b4a5f6e7d8c9b0a1f2e3d4c5b6a7f8e9',
        };
        const NEW_HEAD = '0123456789abcdef0123456789abcdef01234567';
        const bitbucketRun = (data: Record<string, any> = {}) =>
            reviewedRun({
                lastAnalyzedCommit: { sha: FULL.head },
                reviewedBaseSha: short(FULL.base),
                kodyApproved: {
                    headSha: short(FULL.head),
                    baseSha: short(FULL.base),
                },
                ...data,
            });
        const bitbucket = { provider: PlatformType.BITBUCKET };

        it('reads a plain approval at the short head as the reviewed one', async () => {
            const { provider, codeManagement } = build({
                runs: { reviewed: bitbucketRun() },
                live: [
                    livePr({
                        head: { sha: short(NEW_HEAD), ref: 'feat' },
                        base: { sha: short(FULL.base), ref: 'main' },
                    }),
                ],
            });

            await expect(restore(provider, undefined, bitbucket)).resolves.toBe(
                true,
            );
            expect(codeManagement.approvePullRequest).toHaveBeenCalled();
        });

        it('reads the short live head of an unmoved PR as nothing moved', async () => {
            const { provider, codeManagement } = build({
                runs: { reviewed: bitbucketRun() },
                live: [
                    livePr({
                        head: { sha: short(FULL.head), ref: 'feat' },
                        base: { sha: short(FULL.base), ref: 'main' },
                    }),
                ],
            });

            await expect(restore(provider, undefined, bitbucket)).resolves.toBe(
                false,
            );
            expect(codeManagement.getOwnApprovalState).not.toHaveBeenCalled();
        });

        it('does not restore an approval withdrawn at its head after the base moved', async () => {
            const { provider, codeManagement } = build({
                runs: {
                    reviewed: bitbucketRun({
                        approvalRecheck: {
                            kind: 'approve',
                            reason: APPROVAL_RESTORED_REASON,
                            reviewedHeadSha: short(NEW_HEAD),
                            reviewedBaseSha: short(FULL.base),
                        },
                    }),
                },
                live: [
                    livePr({
                        head: { sha: short(NEW_HEAD), ref: 'feat' },
                        base: { sha: 'base-moved-again', ref: 'main' },
                    }),
                ],
            });

            await expect(restore(provider, undefined, bitbucket)).resolves.toBe(
                false,
            );
            expect(codeManagement.approvePullRequest).not.toHaveBeenCalled();
        });

        it('tells the host reader where Kody last approved', async () => {
            const { provider, codeManagement } = build({
                runs: {
                    reviewed: bitbucketRun({
                        approvalRecheck: {
                            kind: 'hold',
                            reason: 'The PR changed after it was reviewed.',
                            lastApproved: {
                                reviewedHeadSha: short(NEW_HEAD),
                                reviewedBaseSha: short(FULL.base),
                            },
                        },
                    }),
                },
                live: [
                    livePr({
                        head: { sha: 'feedfacefeed', ref: 'feat' },
                        base: { sha: short(FULL.base), ref: 'main' },
                    }),
                ],
            });

            await restore(provider, undefined, bitbucket);

            expect(codeManagement.getOwnApprovalState).toHaveBeenCalledWith(
                expect.objectContaining({
                    lastApprovedHeadSha: short(NEW_HEAD),
                }),
                PlatformType.BITBUCKET,
            );
        });

        it('tells the host reader where the review approved, when no check approved after it', async () => {
            const { provider, codeManagement } = build({
                runs: { reviewed: bitbucketRun() },
                live: [
                    livePr({
                        head: { sha: 'feedfacefeed', ref: 'feat' },
                        base: { sha: short(FULL.base), ref: 'main' },
                    }),
                ],
            });

            await restore(provider, undefined, bitbucket);

            expect(codeManagement.getOwnApprovalState).toHaveBeenCalledWith(
                expect.objectContaining({
                    lastApprovedHeadSha: short(FULL.head),
                }),
                PlatformType.BITBUCKET,
            );
        });
    });

    it('still restores on GitHub when only the base moved under the last approval', async () => {
        const { provider } = build({
            runs: {
                reviewed: reviewedRun({
                    approvalRecheck: {
                        kind: 'approve',
                        reason: APPROVAL_RESTORED_REASON,
                        reviewedHeadSha: LIVE.head,
                        reviewedBaseSha: 'base-before',
                    },
                }),
            },
        });

        await expect(restore(provider)).resolves.toBe(true);
    });

    it('records the restored decision on a newer skipped run too', async () => {
        const { provider, executions } = build();
        const reviewed = reviewedRun();
        const skipped = {
            uuid: 'run-3',
            status: AutomationStatus.SKIPPED,
            dataExecution: {
                approvalRecheck: {
                    kind: 'hold',
                    reason: 'The PR changed after it was reviewed.',
                },
            },
        };
        executions.findLatestExecutionByFilters.mockImplementation(
            async (filter: any) =>
                filter.status?.includes(AutomationStatus.SKIPPED)
                    ? skipped
                    : reviewed,
        );

        await expect(restore(provider)).resolves.toBe(true);

        const onSkipped = executions.update.mock.calls.find(
            ([where]) => where.uuid === 'run-3',
        );
        expect(onSkipped?.[1].dataExecution.approvalRecheck).toEqual({
            kind: 'approve',
            reason: APPROVAL_RESTORED_REASON,
            reviewedHeadSha: LIVE.head,
            reviewedBaseSha: LIVE.base,
            decidedAt: expect.any(String),
        });
    });

    it('leaves a review that finished meanwhile with its own decision', async () => {
        const { provider, executions } = build();
        const reviewed = reviewedRun();
        executions.findLatestExecutionByFilters.mockImplementation(
            async (filter: any) =>
                filter.status?.includes(AutomationStatus.SKIPPED)
                    ? { uuid: 'run-4', status: AutomationStatus.SUCCESS }
                    : reviewed,
        );

        await expect(restore(provider)).resolves.toBe(true);

        expect(
            executions.update.mock.calls.map(([where]) => where.uuid),
        ).toEqual(['run-1']);
    });

    it('ends the cooldown when a push records a new run', async () => {
        const { provider, codeManagement, executions } = build({
            state: 'approved',
        });
        const reviewed = reviewedRun();
        let newest = 'run-1';
        executions.findLatestExecutionByFilters.mockImplementation(
            async (filter: any) =>
                filter.status
                    ? reviewed
                    : { uuid: newest, status: AutomationStatus.SKIPPED },
        );

        await restore(provider);
        await restore(provider);
        expect(codeManagement.getPullRequest).toHaveBeenCalledTimes(1);

        newest = 'run-5';
        await restore(provider);
        expect(codeManagement.getPullRequest).toHaveBeenCalledTimes(2);
    });

    it.each([
        [
            'the review approved',
            {
                kodyApproved: undefined,
                approvalDecision: { kind: 'approve', reason: 'Clean.' },
                lastApproved: undefined,
            },
        ],
        [
            'the approval check approved after the review held',
            {
                kodyApproved: undefined,
                approvalDecision: { kind: 'hold', reason: 'Open findings.' },
                lastApproved: {
                    reviewedHeadSha: REVIEWED.head,
                    reviewedBaseSha: REVIEWED.base,
                },
            },
        ],
    ])(
        'approves again when %s, even after a hold written once the PR moved',
        async (_label, { lastApproved, ...data }) => {
            const { provider } = build({
                runs: {
                    reviewed: reviewedRun({
                        ...data,
                        approvalRecheck: {
                            kind: 'hold',
                            reason: 'The PR changed after it was reviewed.',
                            ...(lastApproved ? { lastApproved } : {}),
                        },
                    }),
                },
            });

            await expect(restore(provider)).resolves.toBe(true);
        },
    );

    it('does not restore an approval withdrawn at the code it approved', async () => {
        // Approved again at the rebased head, then withdrawn there: the
        // history still shows the earlier approval a push reset.
        const { provider, codeManagement } = build({
            runs: {
                reviewed: reviewedRun({
                    approvalRecheck: {
                        kind: 'approve',
                        reason: APPROVAL_RESTORED_REASON,
                        reviewedHeadSha: LIVE.head,
                        reviewedBaseSha: LIVE.base,
                    },
                }),
            },
        });

        await expect(restore(provider)).resolves.toBe(false);

        expect(codeManagement.getOwnApprovalState).not.toHaveBeenCalled();
        expect(codeManagement.approvePullRequest).not.toHaveBeenCalled();
    });

    it('does not approve when a rerun replaced the review while it was checked', async () => {
        const { provider, codeManagement, executions } = build();
        const reviewed = reviewedRun();
        let newestReads = 0;
        executions.findLatestExecutionByFilters.mockImplementation(
            async (filter: any) =>
                filter.status?.includes(AutomationStatus.ERROR)
                    ? ++newestReads === 1
                        ? reviewed
                        : { uuid: 'run-2', status: AutomationStatus.ERROR }
                    : reviewed,
        );

        await expect(restore(provider)).resolves.toBe(false);

        expect(newestReads).toBe(2);
        expect(codeManagement.approvePullRequest).not.toHaveBeenCalled();
    });

    it('keeps where Kody approved when a hold replaces the approval', async () => {
        const { provider, executions } = build();
        const run = {
            uuid: 'run-1',
            dataExecution: {
                approvalRecheck: {
                    kind: 'approve',
                    reason: APPROVAL_RESTORED_REASON,
                    reviewedHeadSha: LIVE.head,
                    reviewedBaseSha: LIVE.base,
                },
            },
        };
        const kept = {
            reviewedHeadSha: LIVE.head,
            reviewedBaseSha: LIVE.base,
        };

        // What each write stores, copied when the database gets it.
        const writes: unknown[] = [];
        executions.update.mockImplementation(
            async (where: any, { dataExecution }: any) => {
                writes.push([
                    where,
                    structuredClone(dataExecution.approvalRecheck),
                ]);
            },
        );
        const stored = () => writes;

        await (provider as any).recordRecheck(run, {
            kind: 'hold',
            reason: 'The PR changed after it was reviewed.',
        });
        await (provider as any).recordRecheck(run, {
            kind: 'hold',
            reason: 'The latest review did not complete.',
        });

        expect(stored()).toEqual([
            [
                { uuid: 'run-1' },
                {
                    lastApproved: kept,
                    kind: 'hold',
                    reason: 'The PR changed after it was reviewed.',
                    decidedAt: expect.any(String),
                },
            ],
            [
                { uuid: 'run-1' },
                {
                    lastApproved: kept,
                    kind: 'hold',
                    reason: 'The latest review did not complete.',
                    decidedAt: expect.any(String),
                },
            ],
        ]);
    });

    it('keeps where the review approved when a hold replaces it', async () => {
        const { provider, executions } = build();
        const run = {
            uuid: 'run-1',
            dataExecution: {
                approvalDecision: {
                    kind: 'approve',
                    reason: 'Clean.',
                    reviewedHeadSha: REVIEWED.head,
                    reviewedBaseSha: REVIEWED.base,
                },
            },
        };

        await (provider as any).recordRecheck(run, {
            kind: 'hold',
            reason: 'The PR changed after it was reviewed.',
        });

        expect(executions.update).toHaveBeenCalledWith(
            { uuid: 'run-1' },
            {
                dataExecution: {
                    approvalDecision: run.dataExecution.approvalDecision,
                    approvalRecheck: {
                        lastApproved: {
                            reviewedHeadSha: REVIEWED.head,
                            reviewedBaseSha: REVIEWED.base,
                        },
                        kind: 'hold',
                        reason: 'The PR changed after it was reviewed.',
                        decidedAt: expect.any(String),
                    },
                },
            },
        );
    });

    it('approves again after an amend that kept the reviewed code on the same base', async () => {
        const { provider, codeManagement } = build({
            live: [
                livePr({ base: { sha: REVIEWED.base, ref: 'main' } }),
                livePr({ base: { sha: REVIEWED.base, ref: 'main' } }),
            ],
        });

        await expect(restore(provider)).resolves.toBe(true);

        expect(codeManagement.approvePullRequest).toHaveBeenCalledWith(
            approvalRequest(LIVE.head),
            PlatformType.GITHUB,
        );
    });

    it.each([
        ['open', false, false],
        ['resolved', true, true],
    ])(
        'with a finding Kody left %s, approves: %s',
        async (_label, isResolved, approves) => {
            const { provider, codeManagement } = build({
                threads: [{ fullDatabaseId: 101, isResolved }],
            });

            await expect(
                restore(provider, undefined, {
                    suggestions: [
                        {
                            comment: { id: 101 },
                            implementationStatus: 'not_implemented',
                        },
                    ],
                }),
            ).resolves.toBe(approves);

            expect(
                codeManagement.approvePullRequest.mock.calls.length > 0,
            ).toBe(approves);
        },
    );

    it('does not approve when the PR moved while it was checked', async () => {
        const { provider, codeManagement } = build({
            live: [livePr(), livePr({ head: { sha: 'head-3', ref: 'feat' } })],
        });

        await expect(restore(provider)).resolves.toBe(false);

        expect(codeManagement.approvePullRequest).not.toHaveBeenCalled();
    });

    it('reads the host again later when it did not confirm the approval', async () => {
        const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
        try {
            const { provider, executions, codeManagement } = build({
                status: [
                    PullRequestReviewState.DISMISSED,
                    PullRequestReviewState.APPROVED,
                ],
            });

            await expect(restore(provider)).resolves.toBe(false);
            expect(executions.update).not.toHaveBeenCalled();

            // The next pass leaves the host alone for a while...
            await expect(restore(provider)).resolves.toBe(false);
            expect(codeManagement.getOwnApprovalState).toHaveBeenCalledTimes(1);

            // ...and then reads it again.
            now.mockReturnValue(1_000_000 + 13 * 60 * 1000);
            await expect(restore(provider)).resolves.toBe(true);
            expect(codeManagement.getOwnApprovalState).toHaveBeenCalledTimes(2);
        } finally {
            now.mockRestore();
        }
    });

    it('judges risk when the team turned risk on and set no other rule', async () => {
        // Risk on is itself an approval rule: with no assessment of the
        // reviewed code to carry, the approval does not come back.
        const { provider, codeManagement } = build();

        await expect(
            restore(provider, {
                pullRequestApprovalActive: true,
                riskAssessmentActive: true,
            }),
        ).resolves.toBe(false);

        expect(codeManagement.approvePullRequest).not.toHaveBeenCalled();
    });

    it('does not carry a legacy risk verdict it cannot check is still current', async () => {
        // A run from before the shared assessment: a low risk verdict with
        // nothing to tell whether the risk rules changed since.
        const { provider, codeManagement } = build({
            runs: {
                reviewed: reviewedRun({
                    approvalRisk: {
                        level: 'low',
                        reason: 'Small change.',
                        reviewedHeadSha: REVIEWED.head,
                    },
                }),
            },
        });

        await expect(
            restore(provider, {
                pullRequestApprovalActive: true,
                approvalRiskActive: true,
            }),
        ).resolves.toBe(false);

        expect(codeManagement.approvePullRequest).not.toHaveBeenCalled();
    });

    it('does nothing when approval is off', async () => {
        const { provider, codeManagement } = build();

        await expect(
            restore(provider, { pullRequestApprovalActive: false }),
        ).resolves.toBe(false);

        expect(codeManagement.approvePullRequest).not.toHaveBeenCalled();
    });

    describe('under named policies', () => {
        const config = {
            pullRequestApprovalActive: true,
            approvalPolicies: [
                { id: 'p-1', name: 'Docs', enabled: true, labels: [] },
            ],
        };
        const summary = {
            lineFindings: 0,
            lineCommentIds: [],
            prFindings: 0,
            complete: true,
        };

        it('approves what the policies approve on the PR as it is now', async () => {
            const evaluate = jest.fn().mockResolvedValue({
                decision: {
                    kind: 'approve',
                    reason: 'Matched Docs.',
                    matchedPolicy: { id: 'p-1', name: 'Docs' },
                    reviewedHeadSha: LIVE.head,
                    reviewedBaseSha: LIVE.base,
                },
                eligibility: {},
            });
            const { provider, codeManagement } = build({
                approvalPolicies: { evaluate },
                runs: {
                    reviewed: reviewedRun({
                        kodyApproved: undefined,
                        approvalDecision: {
                            kind: 'approve',
                            reason: 'Matched Docs.',
                            reviewedHeadSha: REVIEWED.head,
                            reviewedBaseSha: REVIEWED.base,
                        },
                        approvalReviewSummary: summary,
                    }),
                },
            });

            await expect(restore(provider, config)).resolves.toBe(true);

            expect(evaluate).toHaveBeenCalledWith(
                expect.objectContaining({
                    pullRequest: expect.objectContaining({
                        number: 7,
                        head: expect.objectContaining({ sha: LIVE.head }),
                    }),
                    reviewClean: true,
                    fullPrFiles: sameCode.currentFiles,
                }),
            );
            expect(codeManagement.approvePullRequest).toHaveBeenCalledWith(
                approvalRequest(LIVE.head),
                PlatformType.GITHUB,
            );
            expect(
                (provider as any).postConditionalApprovalReason,
            ).toHaveBeenCalledWith(
                expect.objectContaining({ prNumber: 7 }),
                PlatformType.GITHUB,
                expect.objectContaining({
                    kind: 'approve',
                    matchedPolicy: { id: 'p-1', name: 'Docs' },
                    reviewedHeadSha: LIVE.head,
                }),
                undefined,
                expect.any(String),
            );
        });

        it('does not approve a policy approval that asks for a person', async () => {
            const evaluate = jest.fn().mockResolvedValue({
                decision: {
                    kind: 'approve',
                    reason: 'Matched Docs.',
                    requiresHumanApproval: true,
                },
                eligibility: {},
            });
            const { provider, codeManagement } = build({
                approvalPolicies: { evaluate },
                runs: {
                    reviewed: reviewedRun({
                        approvalDecision: { kind: 'approve', reason: 'x' },
                        approvalReviewSummary: summary,
                    }),
                },
            });

            await expect(restore(provider, config)).resolves.toBe(false);

            expect(codeManagement.approvePullRequest).not.toHaveBeenCalled();
        });

        it('does not approve what the policies hold now', async () => {
            const evaluate = jest.fn().mockResolvedValue({
                decision: {
                    kind: 'out-of-scope',
                    reason: 'No policy matched.',
                },
                eligibility: {},
            });
            const { provider, codeManagement } = build({
                approvalPolicies: { evaluate },
                runs: {
                    reviewed: reviewedRun({
                        approvalDecision: { kind: 'approve', reason: 'x' },
                        approvalReviewSummary: summary,
                    }),
                },
            });

            await expect(restore(provider, config)).resolves.toBe(false);

            expect(codeManagement.approvePullRequest).not.toHaveBeenCalled();
        });

        it('does not reuse a risk assessment it cannot match to the PR now', async () => {
            const evaluate = jest.fn();
            const { provider, codeManagement } = build({
                approvalPolicies: { evaluate },
                runs: {
                    reviewed: reviewedRun({
                        approvalDecision: { kind: 'approve', reason: 'x' },
                        approvalReviewSummary: summary,
                        riskAssessment: {
                            status: 'assessed',
                            riskIdentified: false,
                            reason: 'Low risk.',
                            snapshot: {
                                headSha: REVIEWED.head,
                                baseSha: REVIEWED.base,
                                descriptionKey: 'd',
                                configurationKey: 'c',
                            },
                        },
                    }),
                },
            });

            await expect(
                restore(provider, { ...config, riskAssessmentActive: true }),
            ).resolves.toBe(false);

            expect(evaluate).not.toHaveBeenCalled();
            expect(codeManagement.approvePullRequest).not.toHaveBeenCalled();
        });
    });

    describe('under the author and label policy', () => {
        const config = {
            pullRequestApprovalActive: true,
            approvalAuthors: ['ana'],
        };
        const decided = reviewedRun({
            kodyApproved: undefined,
            approvalDecision: {
                kind: 'approve',
                reason: 'The author is in scope.',
                reviewedHeadSha: REVIEWED.head,
                reviewedBaseSha: REVIEWED.base,
            },
        });

        it('approves when the author is still in scope', async () => {
            const { provider } = build({ runs: { reviewed: decided } });

            await expect(restore(provider, config)).resolves.toBe(true);

            expect(
                (provider as any).postConditionalApprovalReason,
            ).toHaveBeenCalledWith(
                expect.anything(),
                PlatformType.GITHUB,
                expect.objectContaining({
                    kind: 'approve',
                    reviewedHeadSha: LIVE.head,
                    reviewedBaseSha: LIVE.base,
                    reviewedMetadataKey: approvalPrMetadataKey(livePr() as any),
                }),
                undefined,
                expect.any(String),
            );
        });

        it('does not approve once the author is out of scope', async () => {
            const { provider, codeManagement } = build({
                runs: { reviewed: decided },
                live: [livePr({ user: { login: 'rui' } })],
            });

            await expect(restore(provider, config)).resolves.toBe(false);

            expect(codeManagement.approvePullRequest).not.toHaveBeenCalled();
        });

        it('does not approve when conditional approval is no longer available', async () => {
            const { provider, codeManagement } = build({
                runs: { reviewed: decided },
                conditionalEnabled: false,
            });

            await expect(restore(provider, config)).resolves.toBe(false);

            expect(codeManagement.approvePullRequest).not.toHaveBeenCalled();
        });
    });
});

describe('Which PRs the approval check reads for a removed approval', () => {
    const ref = (number: number, flags: Record<string, boolean>) => ({
        repositoryId: 'repo-1',
        pullRequestNumber: number,
        mayAllowNoComments: false,
        kodyApproved: false,
        ...flags,
    });
    const pr = (number: number, suggestions: any[] = []) => ({
        number,
        provider: PlatformType.GITHUB,
        repository: { id: 'repo-1', name: 'api' },
        suggestions,
    });

    function run(input: {
        refs: any[];
        withSuggestions: any[];
        withoutSuggestions: any[];
        restored?: number[];
        /** PRs a re-check holds while this pass runs. */
        heldByRecheck?: number[];
    }) {
        const release = jest.fn().mockResolvedValue(undefined);
        const claim = jest.fn(async (key: string) =>
            (input.heldByRecheck ?? []).some(
                (number) => key === `APPROVAL_CHECK:org-1:repo-1:${number}`,
            )
                ? null
                : { release },
        );
        const executions = {
            findEligiblePullRequestRefsForApprovalByPeriodAndTeamAutomationId:
                jest.fn().mockResolvedValue(input.refs),
        };
        const pullRequests = {
            findPullRequestsWithDeliveredSuggestions: jest
                .fn()
                .mockResolvedValue(input.withSuggestions),
            findPullRequestsWithoutDeliveredSuggestionsForApproval: jest
                .fn()
                .mockResolvedValue(input.withoutSuggestions),
        };
        const provider = new PullRequestApprovalCheckService(
            {
                findTeamsWithIntegrations: jest
                    .fn()
                    .mockResolvedValue([
                        { uuid: 'team-1', organization: { uuid: 'org-1' } },
                    ]),
            } as any,
            {
                findOne: jest.fn().mockResolvedValue({
                    team: { uuid: 'team-1' },
                    configValue: {
                        repositories: [{ id: 'repo-1', name: 'api' }],
                    },
                }),
            } as any,
            pullRequests as any,
            {
                getConfig: jest
                    .fn()
                    .mockResolvedValue({ pullRequestApprovalActive: true }),
            } as any,
            { connectionIdFor: jest.fn().mockResolvedValue(undefined) } as any,
            executions as any,
            {
                find: jest.fn().mockResolvedValue([{ uuid: 'automation' }]),
            } as any,
            {
                find: jest
                    .fn()
                    .mockResolvedValue([
                        { uuid: 'ta-1', team: { uuid: 'team-1' } },
                    ]),
            } as any,
            {} as any,
            {
                acquire: jest.fn().mockResolvedValue({ release: jest.fn() }),
                claim,
            } as any,
            { isEnabled: jest.fn().mockResolvedValue(true) } as any,
            undefined,
            undefined,
            undefined,
            undefined,
            { getRebaseInterdiff: jest.fn() } as any,
        );
        const restore = jest
            .spyOn(provider as any, 'restoreApprovalRemovedOnPush')
            .mockImplementation(async ({ pr: candidate }: any) =>
                (input.restored ?? []).includes(candidate.number),
            );
        const shouldApprove = jest
            .spyOn(provider as any, 'shouldApprovePR')
            .mockResolvedValue(false);
        return {
            provider,
            restore,
            shouldApprove,
            pullRequests,
            claim,
            release,
        };
    }

    it('reads a PR Kody approved with no findings, without the plain approval path', async () => {
        const { provider, restore, shouldApprove, pullRequests } = run({
            refs: [ref(7, { kodyApproved: true })],
            withSuggestions: [],
            withoutSuggestions: [pr(7)],
        });

        await provider.runAll();

        expect(
            pullRequests.findPullRequestsWithoutDeliveredSuggestionsForApproval,
        ).toHaveBeenCalledWith(
            'org-1',
            [expect.objectContaining({ pullRequestNumber: 7 })],
            expect.anything(),
        );
        expect(restore).toHaveBeenCalledWith(
            expect.objectContaining({
                pr: expect.objectContaining({ number: 7 }),
            }),
        );
        expect(shouldApprove).not.toHaveBeenCalled();
    });

    it('skips the approval path for a PR it gave the approval back to', async () => {
        const { provider, restore, shouldApprove } = run({
            refs: [
                ref(7, { kodyApproved: true }),
                ref(8, { kodyApproved: true }),
                ref(9, {}),
            ],
            withSuggestions: [pr(7, [{}]), pr(8, [{}]), pr(9, [{}])],
            withoutSuggestions: [],
            restored: [7],
        });

        await provider.runAll();

        expect(restore.mock.calls.map(([args]: any) => args.pr.number)).toEqual(
            [7, 8],
        );
        expect(
            shouldApprove.mock.calls.map(([args]: any) => args.pr.number),
        ).toEqual([8, 9]);
    });

    it('leaves a PR a re-check is deciding to that re-check', async () => {
        const { provider, restore, shouldApprove, claim, release } = run({
            refs: [
                ref(7, { kodyApproved: true }),
                ref(8, { kodyApproved: true }),
            ],
            withSuggestions: [pr(7, [{}]), pr(8, [{}])],
            withoutSuggestions: [],
            heldByRecheck: [7],
        });

        await provider.runAll();

        expect(restore.mock.calls.map(([args]: any) => args.pr.number)).toEqual(
            [8],
        );
        expect(
            shouldApprove.mock.calls.map(([args]: any) => args.pr.number),
        ).toEqual([8]);
        expect(claim.mock.calls).toEqual([
            ['APPROVAL_CHECK:org-1:repo-1:7', 180_000],
            ['APPROVAL_CHECK:org-1:repo-1:8', 180_000],
            ['APPROVAL_CHECK:org-1:repo-1:7', 180_000],
            ['APPROVAL_CHECK:org-1:repo-1:8', 180_000],
        ]);
        expect(release).toHaveBeenCalledTimes(2);
    });

    it('restores a PR unclaimed when the claim cannot be read', async () => {
        const { provider, restore, claim } = run({
            refs: [ref(7, { kodyApproved: true })],
            withSuggestions: [pr(7, [{}])],
            withoutSuggestions: [],
        });
        claim.mockRejectedValue(new Error('lock store down'));

        await provider.runAll();

        expect(restore.mock.calls.map(([args]: any) => args.pr.number)).toEqual(
            [7],
        );
    });
});
