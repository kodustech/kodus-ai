import { GoneException } from '@nestjs/common';

import { ChatConversationService } from './chat-conversation.service';

const from = {
    platform: 'discord' as const,
    workspaceId: 'server-1',
    userId: 'chat-ana',
    userName: 'Ana',
};

function setup({
    connected = true,
    member = 'user-1' as string | null,
    session = 'jwt' as string | null,
} = {}) {
    const chat = jest.fn(async (_input: any) => ({
        reply: 'I can start it.',
        actions: [
            {
                id: 'a1',
                title: 'Start a review',
                detail: 'POST /pull-requests/review',
                expiresAt: new Date(0),
            },
        ],
    }));
    const answer = jest.fn();
    const redeem = jest.fn(async (): Promise<string | null> => null);
    const service = new ChatConversationService(
        {
            findConnection: async () =>
                connected
                    ? { organizationId: 'org-1', teamId: 'team-1' }
                    : null,
            findMember: async () => member,
        } as any,
        { redeem, invite: async () => 'https://kodus.test/chat/link' } as any,
        { execute: chat } as any,
        { execute: answer } as any,
        { createMemberSession: async () => session } as any,
    );
    const say = (text: string, who = from, threadId = 'th') =>
        service.reply({
            from: who,
            threadId,
            text,
            workspace: async () => ({ name: 'Acme', managedByUser: true }),
        });
    return { service, chat, answer, redeem, say };
}

describe('ChatConversationService', () => {
    it('answers a linked person as the member they are, and shows the change to confirm', async () => {
        const { chat, say } = setup();

        expect(await say('review PR 12')).toEqual([
            { kind: 'text', text: 'I can start it.' },
            {
                kind: 'proposal',
                actionId: 'a1',
                title: 'Start a review',
                detail: 'POST /pull-requests/review',
            },
        ]);
        expect(chat).toHaveBeenCalledWith(
            expect.objectContaining({
                message: 'review PR 12',
                userId: 'user-1',
                channel: 'discord',
                organizationAndTeamData: {
                    organizationId: 'org-1',
                    teamId: 'team-1',
                },
                session: {
                    authorization: 'Bearer jwt',
                    ip: expect.stringMatching(/^fd00(:[0-9a-f]{4}){7}$/),
                },
            }),
        );
    });

    it.each([
        ['the server is not connected', { connected: false }],
        ['the person is not linked', { member: null }],
        ['the account no longer has access', { session: null }],
    ])('only offers to sign in when %s', async (_, state) => {
        const { chat, say } = setup(state);

        expect(await say('review PR 12')).toEqual([
            expect.objectContaining({
                kind: 'link',
                url: 'https://kodus.test/chat/link',
            }),
        ]);
        expect(chat).not.toHaveBeenCalled();
    });

    it.each(['linked', 'refused'])(
        'never sends a code to the model (%s)',
        async (result) => {
            const { chat, redeem, say } = setup();
            redeem.mockResolvedValue(result);

            expect(await say('KODY-AAAAAAAA')).toHaveLength(1);
            expect(chat).not.toHaveBeenCalled();
        },
    );

    it('keeps the conversation of each person in a thread apart', async () => {
        const first = setup();
        const second = setup({ member: 'user-2' });
        await first.say('hi');
        await first.say('again');
        await second.say('hi');

        const [a, b] = first.chat.mock.calls.map(([i]) => i.threadId);
        expect(a).toBe(b);
        expect(second.chat.mock.calls[0][0].threadId).not.toBe(a);
    });

    it('confirms as the member who clicked and reports how it ended', async () => {
        const { service, answer } = setup();
        answer.mockResolvedValue({
            title: 'Start a review',
            status: 'failed',
            result: { message: 'Pull request not found' },
        });

        expect(
            await service.answer({ from, actionId: 'a1', answer: 'confirm' }),
        ).toEqual({
            settled: true,
            title: 'Start a review',
            text: '❌ It failed. Pull request not found',
        });
        expect(answer).toHaveBeenCalledWith({
            id: 'a1',
            answer: 'confirm',
            owner: { organizationId: 'org-1', userId: 'user-1' },
            session: expect.objectContaining({ authorization: 'Bearer jwt' }),
        });
    });

    it('leaves the buttons for the person who asked when someone else clicks', async () => {
        const { service, answer } = setup();
        answer.mockRejectedValue(new GoneException());

        expect(
            await service.answer({ from, actionId: 'a1', answer: 'confirm' }),
        ).toMatchObject({ settled: false });
    });
});
