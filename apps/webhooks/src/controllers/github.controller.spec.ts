import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';

import { GithubController } from './github.controller';

jest.mock('@libs/core/log/logger', () => ({
    createLogger: () => ({
        log: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
        debug: jest.fn(),
    }),
}));

describe('GithubController push filtering', () => {
    const queueRef =
        'refs/heads/gh-readonly-queue/main/pr-1-b849a34be3d6e2b91399a6ddca1a4d3ea153839d';

    let enqueue: jest.Mock;
    let controller: GithubController;

    const makeRes = () => {
        const res: any = {};
        res.status = jest.fn().mockReturnValue(res);
        res.send = jest.fn().mockReturnValue(res);
        return res;
    };

    const send = async (payload: Record<string, unknown>) => {
        const res = makeRes();
        controller.handleWebhook(
            { headers: { 'x-github-event': 'push' }, body: payload } as any,
            res,
        );
        await new Promise((resolve) => setImmediate(resolve));
        return res;
    };

    beforeEach(() => {
        enqueue = jest.fn().mockResolvedValue(undefined);
        controller = new GithubController({ execute: enqueue } as any);
    });

    it('enqueues only submitted approvals matching the PR head', async () => {
        const sha = 'a'.repeat(40);
        for (const [action, state, commit_id] of [
            ['submitted', 'approved', sha],
            ['dismissed', 'approved', sha],
            ['submitted', 'changes_requested', sha],
            ['submitted', 'approved', 'b'.repeat(40)],
        ]) {
            controller.handleWebhook({
                headers: { 'x-github-event': 'pull_request_review' },
                body: {
                    action,
                    repository: { id: 42 },
                    pull_request: { head: { sha } },
                    review: { state, commit_id },
                },
            } as any, makeRes());
        }
        await new Promise((resolve) => setImmediate(resolve));
        expect(enqueue).toHaveBeenCalledTimes(1);
        expect(enqueue).toHaveBeenCalledWith(expect.objectContaining({ event: 'pull_request_review' }));
    });

    it('enqueues resolved review threads and label changes, nothing else of theirs', async () => {
        for (const [event, action] of [
            ['pull_request_review_thread', 'resolved'],
            ['pull_request_review_thread', 'unresolved'],
            ['pull_request', 'labeled'],
            ['pull_request', 'unlabeled'],
            ['pull_request', 'edited'],
        ]) {
            controller.handleWebhook(
                {
                    headers: { 'x-github-event': event },
                    body: {
                        action,
                        repository: { id: 42 },
                        pull_request: { number: 7 },
                    },
                } as any,
                makeRes(),
            );
        }
        await new Promise((resolve) => setImmediate(resolve));
        expect(
            enqueue.mock.calls.map(([call]) => [
                call.event,
                call.payload.action,
            ]),
        ).toEqual([
            ['pull_request_review_thread', 'resolved'],
            ['pull_request', 'labeled'],
            ['pull_request', 'unlabeled'],
        ]);
    });

    it('only enqueues named branches selected by an environment', async () => {
        const query = jest
            .fn()
            .mockResolvedValueOnce([])
            .mockResolvedValueOnce([{ found: 1 }]);
        controller = new GithubController({ execute: enqueue } as any, {
            query,
        });
        const payload = {
            ref: 'refs/heads/bench/workspace-config',
            after: 'a'.repeat(40),
            repository: {
                id: 123,
                full_name: 'org/infra',
                default_branch: 'main',
            },
        };
        await send(payload);
        expect(query).toHaveBeenCalledWith(expect.any(String), [
            '123',
            'org/infra',
            'bench/workspace-config',
        ]);
        expect(enqueue).not.toHaveBeenCalled();
        await send(payload);
        expect(enqueue).toHaveBeenCalledTimes(1);
        await send({ ...payload, deleted: true });
        expect(query).toHaveBeenCalledTimes(2);
    });

    it('enqueues a push that creates a merge queue branch', async () => {
        const payload = { ref: queueRef, created: true, deleted: false };

        const res = await send(payload);

        expect(res.send).toHaveBeenCalledWith('Webhook received');
        expect(enqueue).toHaveBeenCalledWith({
            platformType: PlatformType.GITHUB,
            signature: null,
            event: 'push',
            payload,
        });
    });

    it('enqueues a push to the default branch, for the Runtime', async () => {
        const payload = {
            ref: 'refs/heads/main',
            after: 'a'.repeat(40),
            repository: { id: 1, default_branch: 'main', fork: false },
        };

        const res = await send(payload);

        expect(res.send).toHaveBeenCalledWith('Webhook received');
        expect(enqueue).toHaveBeenCalledWith({
            platformType: PlatformType.GITHUB,
            signature: null,
            event: 'push',
            payload,
        });
    });

    it.each([
        ['an ordinary branch push', { ref: 'refs/heads/main' }],
        [
            'a push to another branch',
            {
                ref: 'refs/heads/feature',
                after: 'a'.repeat(40),
                repository: { default_branch: 'main' },
            },
        ],
        ['a merge queue branch deletion', { ref: queueRef, deleted: true }],
    ])('does not enqueue %s', async (_label, payload) => {
        const res = await send(payload);

        expect(res.send).toHaveBeenCalledWith(
            'Webhook ignored (event not supported)',
        );
        expect(enqueue).not.toHaveBeenCalled();
    });
});

describe('GithubController repository events', () => {
    let enqueue: jest.Mock;
    let controller: GithubController;

    const send = async (event: string, payload: Record<string, unknown>) => {
        const res: any = {};
        res.status = jest.fn().mockReturnValue(res);
        res.send = jest.fn().mockReturnValue(res);
        controller.handleWebhook(
            { headers: { 'x-github-event': event }, body: payload } as any,
            res,
        );
        await new Promise((resolve) => setImmediate(resolve));
        return res;
    };

    beforeEach(() => {
        enqueue = jest.fn().mockResolvedValue(undefined);
        controller = new GithubController({ execute: enqueue } as any);
    });

    it.each([
        ['installation_repositories', 'added'],
        ['repository', 'created'],
    ])(
        'enqueues %s/%s, so a new repository is picked up right away',
        async (event, action) => {
            const payload = { action, installation: { id: 42 } };

            await send(event, payload);

            expect(enqueue).toHaveBeenCalledWith({
                platformType: PlatformType.GITHUB,
                signature: null,
                event,
                payload,
            });
        },
    );

    it.each([
        ['installation_repositories', 'removed'],
        ['repository', 'archived'],
        ['repository', 'edited'],
    ])('ignores %s/%s', async (event, action) => {
        await send(event, { action, installation: { id: 42 } });

        expect(enqueue).not.toHaveBeenCalled();
    });
});

describe('GithubController review requests', () => {
    let enqueue: jest.Mock;
    let controller: GithubController;

    const send = async (payload: Record<string, unknown>) => {
        const res: any = {};
        res.status = jest.fn().mockReturnValue(res);
        res.send = jest.fn().mockReturnValue(res);
        controller.handleWebhook(
            {
                headers: { 'x-github-event': 'pull_request' },
                body: payload,
            } as any,
            res,
        );
        await new Promise((resolve) => setImmediate(resolve));
        return res;
    };

    beforeEach(() => {
        enqueue = jest.fn().mockResolvedValue(undefined);
        controller = new GithubController({ execute: enqueue } as any);
    });

    it('enqueues a review request that names an account', async () => {
        const payload = {
            action: 'review_requested',
            requested_reviewer: { login: 'kody-ai[bot]', node_id: 'BOT_kody' },
        };

        const res = await send(payload);

        expect(res.send).toHaveBeenCalledWith('Webhook received');
        expect(enqueue).toHaveBeenCalledWith(
            expect.objectContaining({ event: 'pull_request', payload }),
        );
    });

    it.each([
        [
            'a review request made to a team',
            { action: 'review_requested', requested_team: { slug: 'backend' } },
        ],
        [
            'a removed review request',
            {
                action: 'review_request_removed',
                requested_reviewer: {
                    login: 'kody-ai[bot]',
                    node_id: 'BOT_kody',
                },
            },
        ],
        ['an assignment', { action: 'assigned' }],
    ])('ignores %s', async (_name, payload) => {
        const res = await send(payload);

        expect(res.send).toHaveBeenCalledWith(
            'Webhook ignored (action not supported)',
        );
        expect(enqueue).not.toHaveBeenCalled();
    });
});
