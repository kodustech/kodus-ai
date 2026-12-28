jest.mock(
    '@libs/issues/application/use-cases/generate-issues-from-pr-closed.use-case',
    () => ({
        GenerateIssuesFromPrClosedUseCase: class GenerateIssuesFromPrClosedUseCase {},
    }),
);
jest.mock(
    '@libs/platform/application/use-cases/codeManagement/chatWithKodyFromGit.use-case',
    () => ({
        ChatWithKodyFromGitUseCase: class ChatWithKodyFromGitUseCase {},
    }),
);

import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';
import { ForgejoPullRequestHandler } from './forgejoPullRequest.handler';

const HEAD = 'b'.repeat(40);
const orgTeam = { organizationId: 'org-1', teamId: 'team-1' };
const repository = {
    id: 42,
    name: 'ledger',
    full_name: 'acme/ledger',
    html_url: 'https://git.example.test/acme/ledger',
    default_branch: 'main',
    fork: false,
};

/** The Runtime observation inside an outbox row, wherever the envelope puts it. */
function observed(row: unknown): Record<string, any> | undefined {
    if (!row || typeof row !== 'object') return undefined;
    const o = row as Record<string, any>;
    if ('observedAt' in o && 'repository' in o) return o;
    for (const v of Object.values(o)) {
        const found = observed(v);
        if (found) return found;
    }
    return undefined;
}

function setup(withGate = true) {
    const outbox = { create: jest.fn().mockResolvedValue(undefined) };
    const gate = { shouldRecord: jest.fn().mockResolvedValue(true) };
    const context = {
        getContext: jest.fn().mockResolvedValue({
            organizationAndTeamData: orgTeam,
            teamAutomationId: 'ta-1',
        }),
    };
    const save = { execute: jest.fn().mockResolvedValue(undefined) };
    const chat = { execute: jest.fn() };
    const review = { execute: jest.fn().mockResolvedValue('job-1') };
    const implementation = { execute: jest.fn().mockResolvedValue(undefined) };
    const codeManagement = {
        getPullRequests: jest.fn().mockResolvedValue([]),
        getPullRequest: jest.fn().mockResolvedValue(null),
    };
    const handler = new ForgejoPullRequestHandler(
        save as never,
        context as never,
        chat as never,
        codeManagement as never,
        { execute: jest.fn() } as never,
        { emit: jest.fn() } as never,
        review as never,
        implementation as never,
        outbox as never,
        undefined,
        withGate ? (gate as never) : undefined,
    );
    const runtimeRows = () =>
        outbox.create.mock.calls
            .map(([row]) => observed(row))
            .filter((r): r is Record<string, any> => !!r);
    return { handler, outbox, gate, chat, review, save, runtimeRows };
}

const params = (event: string, payload: unknown) => ({
    platformType: PlatformType.FORGEJO,
    event,
    payload,
    correlationId: 'corr-1',
});

const pullRequestPayload = (action: string, extra: object = {}) => ({
    action,
    number: 7,
    pull_request: {
        number: 7,
        html_url: 'https://git.example.test/acme/ledger/pulls/7',
        head: { sha: HEAD, ref: 'feature' },
        base: { ref: 'main' },
        draft: false,
        labels: [{ name: 'runtime' }],
        user: { id: 3, login: 'dev' },
        merged: false,
    },
    repository,
    sender: { id: 3, login: 'dev' },
    ...extra,
});

const commentPayload = (body: string, extra: object = {}) => ({
    action: 'created',
    is_pull: true,
    issue: {
        number: 7,
        pull_request: { merged: false },
        labels: [],
        user: { id: 3, login: 'dev' },
    },
    comment: { id: 555, body, user: { id: 9, login: 'reviewer' } },
    repository,
    sender: { id: 9, login: 'reviewer' },
    ...extra,
});

describe('ForgejoPullRequestHandler — Kody Runtime', () => {
    it.each([
        ['opened', 'opened'],
        ['reopened', 'reopened'],
        ['synchronized', 'synchronize'],
        ['closed', 'closed'],
    ])('records pull_request %s as %s', async (action, event) => {
        const { handler, runtimeRows } = setup();
        await handler.execute(
            params('pull_request', pullRequestPayload(action)),
        );
        expect(runtimeRows()).toEqual([
            expect.objectContaining({
                organizationId: 'org-1',
                teamId: 'team-1',
                repository: {
                    id: '42',
                    name: 'acme/ledger',
                    fullName: 'acme/ledger',
                },
                prNumber: 7,
                event,
                headSha: HEAD,
                draft: false,
                labels: ['runtime'],
                author: { login: 'dev', isBot: false },
            }),
        ]);
    });

    it('writes nothing without the gate', async () => {
        const { handler, runtimeRows } = setup(false);
        await handler.execute(
            params('pull_request', pullRequestPayload('opened')),
        );
        expect(runtimeRows()).toEqual([]);
    });

    describe('draft turned ready (WIP prefix dropped)', () => {
        const ready = pullRequestPayload('edited', {
            changes: { title: { from: 'WIP: ledger fix' } },
        });

        it('is handled only with the gate', () => {
            expect(
                setup().handler.canHandle(
                    params('pull_request', ready) as never,
                ),
            ).toBe(true);
            expect(
                setup(false).handler.canHandle(
                    params('pull_request', ready) as never,
                ),
            ).toBe(false);
        });

        it('records ready_for_review and starts no review', async () => {
            const { handler, runtimeRows, review, save } = setup();
            await handler.execute(params('pull_request', ready));
            expect(runtimeRows()).toEqual([
                expect.objectContaining({
                    event: 'ready_for_review',
                    prNumber: 7,
                }),
            ]);
            expect(review.execute).not.toHaveBeenCalled();
            expect(save.execute).not.toHaveBeenCalled();
        });

        it('ignores an ordinary title edit', () => {
            const edit = pullRequestPayload('edited', {
                changes: { title: { from: 'ledger fix' } },
            });
            expect(
                setup().handler.canHandle(
                    params('pull_request', edit) as never,
                ),
            ).toBe(false);
        });
    });

    describe('@kody runtime', () => {
        it('records a comment event with the commenter and comment id, not a chat or review', async () => {
            const { handler, runtimeRows, chat, review } = setup();
            await handler.execute(
                params('issue_comment', commentPayload('@kody runtime')),
            );
            expect(runtimeRows()).toEqual([
                expect.objectContaining({
                    event: 'comment',
                    prNumber: 7,
                    commenter: { id: '9', login: 'reviewer' },
                    commentId: '555',
                }),
            ]);
            expect(chat.execute).not.toHaveBeenCalled();
            expect(review.execute).not.toHaveBeenCalled();
        });

        it.each([
            ['an edit', commentPayload('@kody runtime', { action: 'edited' })],
            [
                'a bot',
                commentPayload('@kody runtime', {
                    sender: { id: 1, login: 'ci[bot]' },
                }),
            ],
            [
                'an issue that is not a PR',
                commentPayload('@kody runtime', {
                    is_pull: false,
                    issue: { number: 7 },
                }),
            ],
        ])(
            'records nothing for %s and still keeps it from the chat',
            async (_why, payload) => {
                const { handler, runtimeRows, chat } = setup();
                await handler.execute(params('issue_comment', payload));
                expect(runtimeRows()).toEqual([]);
                expect(chat.execute).not.toHaveBeenCalled();
            },
        );

        it('stays a chat mention without the gate', async () => {
            const { handler, runtimeRows, chat } = setup(false);
            await handler.execute(
                params('issue_comment', commentPayload('@kody runtime')),
            );
            expect(runtimeRows()).toEqual([]);
            expect(chat.execute).toHaveBeenCalled();
        });
    });

    describe('push to the default branch', () => {
        const push = (ref: string, extra: object = {}) => ({
            ref,
            before: 'c'.repeat(40),
            after: HEAD,
            commits: [],
            repository,
            sender: { id: 3 },
            ...extra,
        });

        it('records the new head with the gate', async () => {
            const { handler, runtimeRows } = setup();
            await handler.execute(params('push', push('refs/heads/main')));
            expect(runtimeRows()).toEqual([
                expect.objectContaining({
                    repository: {
                        id: '42',
                        name: 'acme/ledger',
                        fullName: 'acme/ledger',
                    },
                    branch: 'main',
                    headSha: HEAD,
                }),
            ]);
        });

        it('records the 64-character head of a SHA-256 repository, from a push and from a pull request', async () => {
            const sha256 = 'd'.repeat(64);
            const { handler, runtimeRows } = setup();
            await handler.execute(
                params('push', push('refs/heads/main', { after: sha256 })),
            );
            const opened = pullRequestPayload('opened');
            await handler.execute(
                params('pull_request', {
                    ...opened,
                    pull_request: {
                        ...opened.pull_request,
                        head: { sha: sha256, ref: 'feature' },
                    },
                }),
            );
            expect(runtimeRows()).toEqual([
                expect.objectContaining({ branch: 'main', headSha: sha256 }),
                expect.objectContaining({ event: 'opened', headSha: sha256 }),
            ]);
        });

        it.each([
            ['another branch', push('refs/heads/feature')],
            ['a tag', push('refs/tags/main')],
            ['a deletion', push('refs/heads/main', { after: '0'.repeat(40) })],
            [
                'a deletion in a SHA-256 repository',
                push('refs/heads/main', { after: '0'.repeat(64) }),
            ],
            [
                'a fork',
                push('refs/heads/main', {
                    repository: { ...repository, fork: true },
                }),
            ],
        ])('records nothing for %s', async (_why, payload) => {
            const { handler, runtimeRows } = setup();
            await handler.execute(params('push', payload));
            expect(runtimeRows()).toEqual([]);
        });

        it('records nothing without the gate', async () => {
            const { handler, runtimeRows } = setup(false);
            await handler.execute(params('push', push('refs/heads/main')));
            expect(runtimeRows()).toEqual([]);
        });
    });
});
