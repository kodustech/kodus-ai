import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';

import { GitLabMergeRequestHandler } from './gitlabPullRequest.handler';

/** Every method of a dependency this path does not care about resolves to nothing. */
const stub = (): any =>
    new Proxy({}, { get: () => jest.fn().mockResolvedValue(undefined) });

const ctx = {
    organizationAndTeamData: { organizationId: 'org-1', teamId: 'team-1' },
    teamAutomationId: 'ta-1',
};

function make() {
    const save = { execute: jest.fn().mockResolvedValue(null) };
    const enqueue = { execute: jest.fn().mockResolvedValue('job-1') };
    const handler = new GitLabMergeRequestHandler(
        save as any,
        { getContext: jest.fn().mockResolvedValue(ctx) } as any,
        stub(),
        stub(),
        { emit: jest.fn() } as any,
        stub(),
        enqueue as any,
        stub(),
        stub(),
    );
    (handler as any).logger = {
        log: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
        debug: jest.fn(),
    };
    return { handler, save, enqueue };
}

const mrHook = (attributes: Record<string, unknown>) => ({
    platformType: PlatformType.GITLAB,
    event: 'Merge Request Hook',
    correlationId: 'corr-1',
    payload: {
        project: {
            id: 4711,
            path_with_namespace: 'acme/api',
            web_url: 'https://gitlab.example.test/acme/api',
        },
        user: { id: 7, username: 'alice' },
        object_attributes: { iid: 12, ...attributes },
    },
});

describe('GitLabMergeRequestHandler: stored MR state', () => {
    it('saves a reopened MR without starting a review', async () => {
        const t = make();

        await t.handler.execute(mrHook({ action: 'reopen', state: 'opened' }));

        expect(t.save.execute).toHaveBeenCalledTimes(1);
        expect(t.save.execute.mock.calls[0][0]).toMatchObject({
            organizationAndTeamData: ctx.organizationAndTeamData,
            payload: { object_attributes: { action: 'reopen' } },
        });
        expect(t.enqueue.execute).not.toHaveBeenCalled();
    });

    it('still saves a merged MR once', async () => {
        const t = make();

        await t.handler.execute(mrHook({ action: 'merge', state: 'merged' }));

        expect(t.save.execute).toHaveBeenCalledTimes(1);
        expect(t.save.execute.mock.calls[0][0]).toMatchObject({
            payload: { object_attributes: { action: 'merge' } },
        });
    });

    it('saves a reopen that brings new commits once, through the review path', async () => {
        const t = make();

        await t.handler.execute(
            mrHook({
                action: 'reopen',
                state: 'opened',
                oldrev: 'aaaaaaa',
                last_commit: { id: 'bbbbbbb' },
            }),
        );

        expect(t.save.execute).toHaveBeenCalledTimes(1);
        expect(t.enqueue.execute).toHaveBeenCalledTimes(1);
    });
});
