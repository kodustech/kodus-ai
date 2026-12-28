import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';

import { GitLabMergeRequestHandler } from './gitlabPullRequest.handler';

/** Every method of a dependency the Runtime path does not care about resolves to nothing. */
const stub = (): any =>
    new Proxy(
        {},
        { get: () => jest.fn().mockResolvedValue(undefined) },
    );

const HEAD = 'a'.repeat(40);
const OLD = 'b'.repeat(40);
const ctx = {
    organizationAndTeamData: { organizationId: 'org-1', teamId: 'team-1' },
    botUsername: 'kody-bot',
};
const project = {
    id: 4711,
    path_with_namespace: 'acme/sub/api',
    default_branch: 'main',
    web_url: 'https://gitlab.example.test/acme/sub/api',
};

function make(opts: { gate?: boolean; inRuntime?: boolean } = {}) {
    const outbox = { create: jest.fn().mockResolvedValue(undefined) };
    const getContext = jest.fn().mockResolvedValue(ctx);
    const gate = {
        shouldRecord: jest.fn().mockResolvedValue(opts.inRuntime ?? true),
    };
    const chat = { execute: jest.fn() };
    const enqueue = { execute: jest.fn().mockResolvedValue(undefined) };
    const handler = new GitLabMergeRequestHandler(
        stub(),
        { getContext } as any,
        chat as any,
        stub(),
        { emit: jest.fn() } as any,
        stub(),
        enqueue as any,
        stub(),
        outbox as any,
        undefined,
        opts.gate === false ? undefined : (gate as any),
    );
    (handler as any).logger = {
        log: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
        debug: jest.fn(),
    };
    return { handler, outbox, gate, chat, enqueue, getContext };
}

/** The observed event inside the outbox row (the envelope wraps it). */
function written(outbox: { create: jest.Mock }): any[] {
    const find = (value: any): any => {
        if (!value || typeof value !== 'object') return undefined;
        if ('observedAt' in value) return value;
        for (const v of Object.values(value)) {
            const hit = find(v);
            if (hit) return hit;
        }
        return undefined;
    };
    return outbox.create.mock.calls.map(([row]) => find(row));
}

const mrHook = (attributes: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
    platformType: PlatformType.GITLAB,
    event: 'Merge Request Hook',
    correlationId: 'corr-1',
    payload: {
        project,
        user: { id: 7, username: 'alice' },
        labels: [{ title: 'runtime' }],
        object_attributes: {
            iid: 12,
            author_id: 7,
            draft: false,
            last_commit: { id: HEAD },
            ...attributes,
        },
        ...extra,
    },
});

const run = (h: GitLabMergeRequestHandler, params: any) =>
    h.execute(params).catch(() => undefined);

describe('GitLabMergeRequestHandler: Kody Runtime events', () => {
    it.each([
        [{ action: 'open' }, 'opened'],
        [{ action: 'reopen' }, 'reopened'],
        [{ action: 'close', state: 'closed' }, 'closed'],
        [{ action: 'merge', state: 'merged' }, 'closed'],
        [{ action: 'update', oldrev: OLD }, 'synchronize'],
    ])('maps %j to %s with the head, draft, labels and author', async (attributes, event) => {
        const t = make();
        await run(t.handler, mrHook(attributes));
        const [row] = written(t.outbox);
        expect(row).toMatchObject({
            organizationId: 'org-1',
            teamId: 'team-1',
            repository: { id: '4711', name: 'acme/sub/api', fullName: 'acme/sub/api' },
            prNumber: 12,
            event,
            headSha: HEAD,
            draft: false,
            labels: ['runtime'],
            author: { login: 'alice', isBot: false },
        });
    });

    it('maps draft to ready as ready_for_review', async () => {
        const t = make();
        await run(
            t.handler,
            mrHook({ action: 'update' }, { changes: { draft: { previous: true, current: false } } }),
        );
        expect(written(t.outbox)[0]).toMatchObject({ event: 'ready_for_review' });
    });

    it('writes nothing for an update without new commits or a draft change', async () => {
        const t = make();
        await run(t.handler, mrHook({ action: 'update', oldrev: undefined }, { changes: { title: {} } }));
        expect(t.outbox.create).not.toHaveBeenCalled();
    });

    it('leaves the author out when someone else acted', async () => {
        const t = make();
        await run(t.handler, mrHook({ action: 'open', author_id: 99 }));
        expect(written(t.outbox)[0].author).toBeUndefined();
    });

    it('marks a project access token author as a bot', async () => {
        const t = make();
        const hook = mrHook({ action: 'open', author_id: 8 });
        hook.payload.user = { id: 8, username: 'project_4711_bot_0a1b2c' };
        await run(t.handler, hook);
        expect(written(t.outbox)[0].author).toEqual({ login: 'project_4711_bot_0a1b2c', isBot: true });
    });

    it('writes nothing without the gate', async () => {
        const t = make({ gate: false });
        await run(t.handler, mrHook({ action: 'open' }));
        expect(t.outbox.create).not.toHaveBeenCalled();
    });

    it('writes nothing for a project outside a Runtime environment', async () => {
        const t = make({ inRuntime: false });
        await run(t.handler, mrHook({ action: 'open' }));
        expect(t.outbox.create).not.toHaveBeenCalled();
    });
});

const note = (overrides: Record<string, unknown> = {}, user: any = { id: 21, username: 'bob' }) => ({
    platformType: PlatformType.GITLAB,
    event: 'Note Hook',
    correlationId: 'corr-2',
    payload: {
        project,
        user,
        merge_request: {
            iid: 12,
            last_commit: { id: HEAD },
            draft: true,
            labels: [{ title: 'ui' }],
        },
        object_attributes: {
            id: 9001,
            iid: 12,
            noteable_type: 'MergeRequest',
            action: 'create',
            note: '@kody runtime',
            ...overrides,
        },
    },
});

describe('GitLabMergeRequestHandler: `@kody runtime` notes', () => {
    it('records a new note as a comment event and keeps it from the chat', async () => {
        const t = make();
        await run(t.handler, note());
        expect(written(t.outbox)[0]).toMatchObject({
            event: 'comment',
            prNumber: 12,
            headSha: HEAD,
            draft: true,
            labels: ['ui'],
            commenter: { id: '21', login: 'bob' },
            commentId: '9001',
            repository: { id: '4711', name: 'acme/sub/api' },
        });
        expect(t.chat.execute).not.toHaveBeenCalled();
        expect(t.enqueue.execute).not.toHaveBeenCalled();
    });

    it('ignores a note written by a bot, and by Kody itself', async () => {
        for (const user of [
            { id: 30, username: 'group_5_bot_ff00aa' },
            { id: 31, username: 'kody-bot' },
        ]) {
            const t = make();
            await run(t.handler, note({}, user));
            expect(t.outbox.create).not.toHaveBeenCalled();
            expect(t.chat.execute).not.toHaveBeenCalled();
        }
    });

    it('ignores an edited note', async () => {
        const t = make();
        await run(t.handler, note({ action: 'update' }));
        expect(t.outbox.create).not.toHaveBeenCalled();
    });

    it('writes nothing without the gate', async () => {
        const t = make({ gate: false });
        await run(t.handler, note());
        expect(t.outbox.create).not.toHaveBeenCalled();
    });
});

const push = (ref: string, after = HEAD) => ({
    platformType: PlatformType.GITLAB,
    event: 'Push Hook',
    correlationId: 'corr-3',
    payload: { ref, after, before: OLD, project },
});

describe('GitLabMergeRequestHandler: default branch pushes', () => {
    it('records a named branch only when selected as a configuration source', async () => {
        const t = make();
        const shouldRecordPush = jest.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
        Object.assign(t.gate, { shouldRecordPush });
        const params = push('refs/heads/releases/shop');
        expect(t.handler.canHandle(params as any)).toBe(true);
        await run(t.handler, params);
        expect(t.outbox.create).not.toHaveBeenCalled();
        await run(t.handler, params);
        expect(written(t.outbox)[0]).toMatchObject({ branch: 'releases/shop' });
    });

    it('records a push to the default branch', async () => {
        const t = make();
        const params = push('refs/heads/main');
        expect(t.handler.canHandle(params as any)).toBe(true);
        await run(t.handler, params);
        expect(written(t.outbox)[0]).toMatchObject({
            organizationId: 'org-1',
            teamId: 'team-1',
            repository: { id: '4711', name: 'acme/sub/api' },
            branch: 'main',
            headSha: HEAD,
        });
        expect(t.getContext).toHaveBeenCalledWith(
            PlatformType.GITLAB,
            '4711',
            expect.objectContaining({ host: 'gitlab.example.test' }),
        );
    });

    it('takes the 64-character ids of a SHA-256 repository, from a push and from a merge request', async () => {
        const sha256 = 'c'.repeat(64);
        const t = make();
        await run(t.handler, push('refs/heads/main', sha256));
        await run(t.handler, mrHook({ action: 'open', last_commit: { id: sha256 } }));
        expect(written(t.outbox)).toMatchObject([
            { branch: 'main', headSha: sha256 },
            { event: 'opened', headSha: sha256 },
        ]);
        expect(t.handler.canHandle(push('refs/heads/main', '0'.repeat(64)) as any)).toBe(false);
    });

    it('does not take another branch, a deleted branch, or any push without the gate', () => {
        const t = make();
        expect(t.handler.canHandle(push('refs/heads/feature') as any)).toBe(false);
        expect(t.handler.canHandle(push('refs/heads/main', '0'.repeat(40)) as any)).toBe(false);
        expect(make({ gate: false }).handler.canHandle(push('refs/heads/main') as any)).toBe(false);
    });

    it('writes nothing without the gate even when called', async () => {
        const t = make({ gate: false });
        await run(t.handler, push('refs/heads/main'));
        expect(t.outbox.create).not.toHaveBeenCalled();
    });
});
