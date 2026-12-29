jest.mock(
    '@libs/platform/application/use-cases/codeManagement/chatWithKodyFromGit.use-case',
    () => ({
        ChatWithKodyFromGitUseCase: jest.fn(),
    }),
);

import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';
import {
    GitLabMergeRequestHandler,
    gitlabApprovalRecheckTriggerOf,
} from './gitlabPullRequest.handler';

const mergeRequestHook = (
    attributes: Record<string, unknown> = {},
    changes: Record<string, unknown> = {},
) => ({
    object_kind: 'merge_request',
    project: { id: 77, name: 'repo', path_with_namespace: 'group/repo' },
    object_attributes: {
        iid: 42,
        action: 'update',
        state: 'opened',
        blocking_discussions_resolved: true,
        last_commit: { id: 'head-sha' },
        ...attributes,
    },
    changes,
});

describe('gitlabApprovalRecheckTriggerOf', () => {
    // GitLab sends an `update` with no changes once every thread is resolved.
    it('reads an update with no changes, all threads resolved, as threads resolved', () => {
        expect(gitlabApprovalRecheckTriggerOf(mergeRequestHook())).toEqual({
            kind: 'threads_resolved',
        });
        expect(
            gitlabApprovalRecheckTriggerOf(
                mergeRequestHook(
                    {},
                    { updated_at: { previous: 'a', current: 'b' } },
                ),
            ),
        ).toEqual({ kind: 'threads_resolved' });
    });

    it('reads a label change as such', () => {
        expect(
            gitlabApprovalRecheckTriggerOf(
                mergeRequestHook(
                    { blocking_discussions_resolved: false },
                    {
                        labels: { previous: [], current: [{ title: 'safe' }] },
                        updated_at: { previous: 'a', current: 'b' },
                    },
                ),
            ),
        ).toEqual({ kind: 'labels_changed' });
    });

    it.each([
        ['a new commit', mergeRequestHook({ oldrev: 'old-sha' })],
        [
            'a draft turning ready',
            mergeRequestHook({}, { draft: { previous: true, current: false } }),
        ],
        [
            'a title edit',
            mergeRequestHook({}, { title: { previous: 'a', current: 'b' } }),
        ],
        [
            'an update with threads still open',
            mergeRequestHook({ blocking_discussions_resolved: false }),
        ],
        ['a merged MR', mergeRequestHook({ state: 'merged' })],
        ['an approval', mergeRequestHook({ action: 'approved' })],
        ['an opened MR', mergeRequestHook({ action: 'open' })],
    ])('reads nothing to re-check from %s', (_name, payload) => {
        expect(gitlabApprovalRecheckTriggerOf(payload)).toBeNull();
    });
});

describe('GitLabMergeRequestHandler approval re-check', () => {
    const organizationAndTeamData = {
        organizationId: 'org-1',
        teamId: 'team-1',
    };

    const make = (withRecheck = true) => {
        const getContext = jest.fn().mockResolvedValue({
            organizationAndTeamData,
            teamAutomationId: 'ta-1',
        });
        const save = { execute: jest.fn() };
        const enqueue = { execute: jest.fn().mockResolvedValue('job-1') };
        const approvalRecheck = {
            recheck: jest.fn().mockResolvedValue({ outcome: 'approved' }),
        };
        const handler = new GitLabMergeRequestHandler(
            save as any,
            { getContext } as any,
            {} as any, // chatWithKodyFromGitUseCase
            { execute: jest.fn() } as any, // generateIssuesFromPrClosedUseCase
            { emit: jest.fn() } as any,
            {} as any, // codeManagement
            enqueue as any,
            { execute: jest.fn().mockResolvedValue(undefined) } as any,
            { create: jest.fn() } as any,
            undefined, // enqueueAstGraphUpdateOnMergedUseCase
            undefined, // runtimeGate
            withRecheck ? (approvalRecheck as any) : undefined,
        );
        (handler as any).logger = {
            log: jest.fn(),
            warn: jest.fn(),
            error: jest.fn(),
            debug: jest.fn(),
        };
        return { handler, getContext, save, enqueue, approvalRecheck };
    };

    const event = (payload: unknown) => ({
        platformType: PlatformType.GITLAB,
        event: 'Merge Request Hook',
        correlationId: 'corr-1',
        payload,
    });

    it('hands the token the delivery carried to the context lookup', async () => {
        const { handler, getContext, approvalRecheck } = make();
        const signature = { kind: 'token', token: 'secret' };

        await handler.execute({
            ...event(mergeRequestHook()),
            signature,
        } as any);

        expect(getContext.mock.calls).toEqual([
            [PlatformType.GITLAB, '77', expect.objectContaining({ signature })],
        ]);
        expect(approvalRecheck.recheck).toHaveBeenCalledTimes(1);
    });

    it('re-checks the MR once its threads are all resolved, still saving it and starting no review', async () => {
        const { handler, save, enqueue, approvalRecheck } = make();

        await handler.execute(event(mergeRequestHook()) as any);

        expect(approvalRecheck.recheck).toHaveBeenCalledWith({
            platformType: PlatformType.GITLAB,
            organizationAndTeamData,
            teamAutomationId: 'ta-1',
            repository: { id: '77', name: 'repo' },
            prNumber: 42,
            trigger: { kind: 'threads_resolved' },
            correlationId: 'corr-1',
        });
        // An update is saved as before: the stored MR keeps its labels. The
        // re-check comes after, as it may wait for a check already running.
        expect(save.execute).toHaveBeenCalledTimes(1);
        expect(save.execute.mock.invocationCallOrder[0]).toBeLessThan(
            approvalRecheck.recheck.mock.invocationCallOrder[0],
        );
        expect(enqueue.execute).not.toHaveBeenCalled();
    });

    it('re-checks the MR when its labels change', async () => {
        const { handler, approvalRecheck } = make();

        await handler.execute(
            event(
                mergeRequestHook(
                    {},
                    { labels: { previous: [], current: [{ title: 'safe' }] } },
                ),
            ) as any,
        );

        expect(approvalRecheck.recheck).toHaveBeenCalledWith({
            platformType: PlatformType.GITLAB,
            organizationAndTeamData,
            teamAutomationId: 'ta-1',
            repository: { id: '77', name: 'repo' },
            prNumber: 42,
            trigger: { kind: 'labels_changed' },
            correlationId: 'corr-1',
        });
    });

    it('starts a review, not a re-check, on a new commit', async () => {
        const { handler, enqueue, approvalRecheck } = make();

        await handler.execute(
            event(mergeRequestHook({ oldrev: 'old-sha' })) as any,
        );

        expect(enqueue.execute).toHaveBeenCalledTimes(1);
        expect(approvalRecheck.recheck).not.toHaveBeenCalled();
    });

    it('does not re-check a repository Kody does not review', async () => {
        const { handler, getContext, approvalRecheck } = make();
        getContext.mockResolvedValue(null);

        await handler.execute(event(mergeRequestHook()) as any);

        expect(approvalRecheck.recheck).not.toHaveBeenCalled();
    });

    it('leaves the MR to the cron where the re-check is not provided', async () => {
        const { handler, save, enqueue } = make(false);

        await expect(
            handler.execute(event(mergeRequestHook()) as any),
        ).resolves.toBeUndefined();
        expect(save.execute).toHaveBeenCalledTimes(1);
        expect(enqueue.execute).not.toHaveBeenCalled();
    });
});
