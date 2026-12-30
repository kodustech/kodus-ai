jest.mock('./implicit-reply', () => ({
    ...jest.requireActual('./implicit-reply'),
    classifyReplyAddressedToKody: jest.fn(async () => true),
}));

import { repositoryDismissalJudge } from '@libs/code-review/domain/dismissal/finding-dismissal';
import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';
import { LLM_TASK } from '@libs/llm/byok-config';

import { classifyReplyAddressedToKody } from './implicit-reply';
import {
    buildReplyThread,
    classifyImplicitReply,
    CONVERSATION_LICENSE_UNAVAILABLE_MESSAGE,
    getOriginalKodyComment,
    getOthersReplies,
    isKodyComment,
    KODY_ACKNOWLEDGMENT_MESSAGE,
    replierFindingDismissal,
    replyThreadOpener,
} from './reply-thread';

const github = (id: number, login: string, body: string, extra: object = {}) => ({
    id,
    body,
    user: { login, type: login.endsWith('[bot]') ? 'Bot' : 'User' },
    created_at: `2026-10-16T10:0${id}:00Z`,
    ...extra,
});

describe('reply-thread', () => {
    it("rebuilds a GitHub reply's thread oldest first, up to the reply", () => {
        const root = github(1, 'kody-ai[bot]', 'Possible null dereference.\n<!-- kody-codereview -->');
        const other = github(2, 'alice', 'unrelated thread', { in_reply_to_id: 9 });
        const human = github(3, 'bob', 'Why would it be null?', { in_reply_to_id: 1 });
        const later = github(4, 'carol', 'after the reply', { in_reply_to_id: 1 });
        expect(buildReplyThread(human, [later, other, human, root], PlatformType.GITHUB)).toEqual([
            { id: 1, author: 'kody-ai[bot]', isKody: true, isBot: true, body: root.body },
            { id: 3, author: 'bob', isKody: false, isBot: false, body: human.body },
        ]);
    });

    it('has no thread for a comment that replies to nothing', () => {
        expect(buildReplyThread(github(1, 'bob', 'hi'), [], PlatformType.GITHUB)).toBeUndefined();
    });

    it("reads Kody's comments by login, marker or the fixed acknowledgment", () => {
        expect(isKodyComment(github(1, 'kody-ai[bot]', 'x'), PlatformType.GITHUB)).toBe(true);
        expect(isKodyComment(github(1, 'bob', 'y <!-- kody-codereview -->'), PlatformType.GITHUB)).toBe(true);
        expect(isKodyComment(github(1, 'bob', KODY_ACKNOWLEDGMENT_MESSAGE), PlatformType.GITHUB)).toBe(true);
        // Posted through the customer's own account on Bitbucket, unmarked.
        expect(isKodyComment(github(1, 'bob', CONVERSATION_LICENSE_UNAVAILABLE_MESSAGE), PlatformType.BITBUCKET)).toBe(true);
        expect(isKodyComment(github(1, 'bob', 'a human reply'), PlatformType.GITHUB)).toBe(false);
    });

    it("classifies on the model the org routes the conversation task to", async () => {
        const slot = { provider: 'openai', model: 'm', apiKey: 'k' };
        const resolveTaskSlot = jest.fn(async () => slot);
        const org = { organizationId: 'o', teamId: 't' };
        const thread = [{ id: 1, author: 'kody', isKody: true, isBot: true, body: 'a' }];
        await expect(
            classifyImplicitReply({ thread, permissionValidationService: { resolveTaskSlot } as any, organizationAndTeamData: org, prNumber: 7, platformType: PlatformType.GITHUB }),
        ).resolves.toBe(true);
        expect(resolveTaskSlot).toHaveBeenCalledWith(org, LLM_TASK.conversation);
        expect((classifyReplyAddressedToKody as jest.Mock).mock.calls[0][0]).toMatchObject({ thread, byokConfig: slot, prNumber: 7 });
    });
});

describe('replyThreadOpener', () => {
    const KODY = 'Possible null dereference.\n<!-- kody-codereview -->';

    it('is Kody for a GitHub reply under a Kody finding, someone else under theirs', () => {
        const reply = github(3, 'bob', 'nope', { in_reply_to_id: 1 });
        expect(replyThreadOpener(reply, [github(1, 'kody-ai[bot]', KODY), reply], PlatformType.GITHUB)).toBe('kody');
        expect(replyThreadOpener(reply, [github(1, 'alice', 'why?'), reply], PlatformType.GITHUB)).toBe('other');
    });

    it('is unknown for a reply whose thread root did not load', () => {
        const reply = github(3, 'bob', 'nope', { in_reply_to_id: 1 });
        expect(replyThreadOpener(reply, [reply], PlatformType.GITHUB)).toBe('unknown');
    });

    it('is nobody else for a comment that replies to nothing', () => {
        expect(replyThreadOpener(github(1, 'bob', '@kody hi'), [], PlatformType.GITHUB)).toBe('other');
    });

    // Bitbucket escapes HTML, so its Kody comments open with a visible chip.
    const KODY_BITBUCKET = '![kody|code-review](https://example.test/chip.svg) Possible null dereference.';

    it('walks a nested Bitbucket reply up to the root', () => {
        const bitbucket = (id: number, name: string, body: string, parent?: number) => ({
            id,
            body,
            author: { name },
            ...(parent ? { parent: { id: parent } } : {}),
        });
        const root = bitbucket(1, 'acme-bot', KODY_BITBUCKET);
        const human = bitbucket(2, 'alice', 'agreed', 1);
        const nested = bitbucket(3, 'bob', 'nope', 2);
        expect(replyThreadOpener(nested, [root, human, nested], PlatformType.BITBUCKET)).toBe('kody');
        expect(
            replyThreadOpener(nested, [bitbucket(1, 'carol', 'question'), human, nested], PlatformType.BITBUCKET),
        ).toBe('other');
        expect(replyThreadOpener(nested, [human, nested], PlatformType.BITBUCKET)).toBe('unknown');
    });

    it('reads a Data Center reply by the parent its webhook names, the comments linking none', () => {
        const dc = (id: number, name: string, body: string) => ({ id, body, author: { name } });
        const reply = dc(3, 'bob', 'nope');
        expect(replyThreadOpener(reply, [dc(1, 'acme-bot', KODY_BITBUCKET), reply], PlatformType.BITBUCKET, { parentId: 1 })).toBe(
            'kody',
        );
        // That parent may itself be a reply in a Kody thread: no link says.
        expect(replyThreadOpener(reply, [dc(2, 'alice', 'agreed'), reply], PlatformType.BITBUCKET, { parentId: 2 })).toBe(
            'unknown',
        );
    });

    it('reads the thread root GitLab and Azure attach to the comment', () => {
        expect(
            replyThreadOpener({ id: 3, body: 'nope', originalCommit: { id: 1, body: KODY } }, [], PlatformType.GITLAB),
        ).toBe('kody');
        expect(
            replyThreadOpener({ id: 3, body: 'nope', originalCommit: { id: 1, body: 'question' } }, [], PlatformType.GITLAB),
        ).toBe('other');
        expect(
            replyThreadOpener({ id: 1, body: '@kody hi', originalCommit: { id: 1, body: '@kody hi' } }, [], PlatformType.GITLAB),
        ).toBe('other');
        expect(
            replyThreadOpener(
                { id: 2, threadId: 9, body: 'nope', thread: { id: 1, body: KODY } } as any,
                [],
                PlatformType.AZURE_REPOS,
            ),
        ).toBe('kody');
        expect(replyThreadOpener({ id: 2, threadId: 9, body: 'nope' } as any, [], PlatformType.AZURE_REPOS)).toBe(
            'unknown',
        );
    });

    // Azure numbers comments within their thread, so a reply's number can
    // equal its thread's id.
    it('reads an Azure reply numbered like its thread as a reply', () => {
        expect(
            replyThreadOpener(
                { id: 2, threadId: 2, body: 'nope', thread: { id: 1, threadId: 2, body: KODY } } as any,
                [],
                PlatformType.AZURE_REPOS,
            ),
        ).toBe('kody');
        expect(
            replyThreadOpener(
                { id: 1, threadId: 7, body: '@kody hi', thread: { id: 1, threadId: 7, body: '@kody hi' } } as any,
                [],
                PlatformType.AZURE_REPOS,
            ),
        ).toBe('other');
    });
});

describe('reply-thread on Forgejo (#2790 review)', () => {
    // Forgejo review comments come back flat: no reply link, only file and line.
    const forgejo = (
        id: number,
        login: string,
        body: string,
        path: string,
        position: number,
    ) => ({
        id,
        body,
        author: { name: login, username: login },
        createdAt: `2026-11-28T10:0${id}:00Z`,
        path,
        position,
        originalPosition: 0,
    });
    const findingA = forgejo(
        1,
        'kody',
        'Null dereference here.\n<!-- kody-codereview -->',
        'a.ts',
        10,
    );
    const findingB = forgejo(
        2,
        'kody',
        'Unbounded loop.\n<!-- kody-codereview -->',
        'b.ts',
        4,
    );
    const alice = forgejo(3, 'alice', 'I think it is fine', 'a.ts', 10);
    const elsewhere = forgejo(4, 'carol', 'unrelated', 'b.ts', 4);
    const reply = forgejo(5, 'bob', '@kody why is this a problem?', 'a.ts', 10);
    const later = forgejo(6, 'dave', 'posted after the reply', 'a.ts', 10);
    const all = [findingA, findingB, alice, elsewhere, reply, later];

    it('finds the Kody finding the reply sits under, by file and line', () => {
        expect(
            getOriginalKodyComment(
                reply as any,
                all as any,
                PlatformType.FORGEJO,
            ),
        ).toBe(findingA);
    });

    it("returns the thread's human replies before the reply only", () => {
        expect(
            getOthersReplies(reply as any, all as any, PlatformType.FORGEJO),
        ).toEqual([alice]);
    });

    it('rebuilds the thread oldest first, up to the reply', () => {
        expect(
            buildReplyThread(reply, all, PlatformType.FORGEJO)?.map(
                (m) => m.id,
            ),
        ).toEqual([1, 3, 5]);
    });

    it('has no finding for a comment without a file', () => {
        const general = { id: 9, body: '@kody hi', author: { name: 'bob' } };
        expect(
            getOriginalKodyComment(
                general as any,
                all as any,
                PlatformType.FORGEJO,
            ),
        ).toBeUndefined();
    });
});

describe('replierFindingDismissal', () => {
    const org = { organizationId: 'org-1', teamId: 'team-1' };
    const repository = { id: 'repo-1', name: 'service' };
    const judgeOf = (
        findingDismissal: { users?: string[]; teams?: string[] },
        membership: 'member' | 'not-member' | 'unavailable' = 'not-member',
    ) =>
        repositoryDismissalJudge(
            { findingDismissal },
            { getApprovalTeamMembership: jest.fn(async () => membership) },
            org,
            repository,
        )!;
    const replier = { id: 1001, handle: 'dev' };

    it('tells the agent nothing about a replier on the list', async () => {
        await expect(
            replierFindingDismissal(judgeOf({ users: ['1001'] }), replier),
        ).resolves.toEqual({ standing: 'allowed' });
    });

    it('tells the agent a replier is not on the list, naming its teams', async () => {
        await expect(
            replierFindingDismissal(
                judgeOf({ users: ['42'], teams: ['platform-leads'] }),
                replier,
            ),
        ).resolves.toEqual({
            standing: 'not-allowed',
            findingDismissal: {
                standing: 'not-allowed',
                teams: ['platform-leads'],
            },
        });
    });

    it('names no teams when the list has only people', async () => {
        await expect(
            replierFindingDismissal(judgeOf({ users: ['42'] }), replier),
        ).resolves.toEqual({
            standing: 'not-allowed',
            findingDismissal: { standing: 'not-allowed' },
        });
    });

    it('treats a team Kody could not check as not confirming the replier', async () => {
        await expect(
            replierFindingDismissal(
                judgeOf({ teams: ['platform-leads'] }, 'unavailable'),
                replier,
            ),
        ).resolves.toEqual({
            standing: 'unavailable',
            findingDismissal: {
                standing: 'unavailable',
                teams: ['platform-leads'],
            },
        });
    });
});
