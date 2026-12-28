import { GoneException } from '@nestjs/common';

import { ChatConversationService } from './chat-conversation.service';

const from = {
    platform: 'discord' as const,
    workspaceId: 'server-1',
    userId: 'chat-ana',
    userName: 'Ana',
};

const reviewOf12 = {
    actionId: 'a1',
    title: 'Start a review',
    text: 'Repository: acme/api · PR number: 12',
};

function setup({
    connected = true,
    member = 'user-1' as string | null,
    session = 'jwt' as string | null,
    app = { name: 'Discord', workspaceNoun: 'server', signIn: {} } as any,
    withEmail = [] as { uuid: string }[],
} = {}) {
    const chat = jest.fn(async (_input: any) => ({
        reply: 'I can start it.',
        actions: [
            {
                id: 'a1',
                title: 'Start a review',
                detail: 'POST /pull-requests/review',
                fields: [
                    { name: 'teamId', value: 'team-1' },
                    { name: 'repositoryId', value: '7' },
                    { name: 'prNumber', value: 12 },
                ],
                expiresAt: new Date(0),
            },
        ],
    }));
    const answer = jest.fn();
    const findByEmail = jest.fn(async (..._: any[]) => withEmail);
    const service = new ChatConversationService(
        {
            findConnection: async () =>
                connected
                    ? { organizationId: 'org-1', teamId: 'team-1' }
                    : null,
            findMember: async () => member,
        } as any,
        {
            webUrl: (path: string) => `https://kodus.test${path}`,
            get: () => app,
        } as any,
        { execute: chat } as any,
        { execute: answer } as any,
        {
            findIntegrationConfigFormatted: async () => [
                { id: '7', name: 'api', full_name: 'acme/api' },
            ],
        } as any,
        { createMemberSession: async () => session } as any,
        { findInOrganizationByEmailsIgnoringCase: findByEmail } as any,
    );
    const say = (text: string, who = from, more = {}) =>
        service.reply({
            from: who,
            threadId: 'th',
            channelId: 'channel-1',
            text,
            ...more,
        });
    return { service, chat, answer, say, findByEmail };
}

describe('ChatConversationService', () => {
    it('answers a linked person as the member they are, and shows the change to confirm', async () => {
        const { chat, say } = setup();

        expect(await say('review PR 12')).toEqual([
            { kind: 'text', text: 'I can start it.' },
            {
                kind: 'proposal',
                changes: [reviewOf12],
            },
        ]);
        expect(chat).toHaveBeenCalledWith(
            expect.objectContaining({
                message: 'review PR 12',
                userId: 'user-1',
                channel: 'discord',
                chatChannelId: 'channel-1',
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
        [
            'the settings when the server is not connected',
            { connected: false },
            '/settings/plugins?tab=chat',
        ],
        [
            'their account when they are not connected',
            { member: null },
            '/chat/connect?platform=discord&workspace=server-1',
        ],
        [
            'their account when it no longer has access',
            { session: null },
            '/chat/connect?platform=discord&workspace=server-1',
        ],
    ])('only shows the way to %s', async (_, state, path) => {
        const { chat, say } = setup(state);

        expect(await say('review PR 12')).toEqual([
            expect.objectContaining({
                kind: 'link',
                url: `https://kodus.test${path}`,
            }),
        ]);
        expect(chat).not.toHaveBeenCalled();
    });

    it('says which notice they are answering, unless it was for another organization', async () => {
        const { chat, say } = setup();
        const notice = {
            organizationId: 'org-1',
            title: 'Review failed',
            body: 'No credits.',
            url: 'https://x',
        };
        await say('why?', from, { notice });
        await say('why?', from, {
            notice: { ...notice, organizationId: 'org-2' },
        });

        const [ours, theirs] = chat.mock.calls.map(([input]) => input.notice);
        expect(ours).toMatchObject({
            title: 'Review failed',
            body: 'No credits.',
        });
        expect(theirs).toBeUndefined();
    });

    describe('in Slack, where people are known by their email', () => {
        const app = {
            name: 'Slack',
            workspaceNoun: 'workspace',
            emailOf: async () => 'Ana@acme.test',
        };
        const inSlack = { ...from, platform: 'slack' as const };

        it('answers whoever has the email of a member', async () => {
            const { chat, say, findByEmail } = setup({
                member: null,
                app,
                withEmail: [{ uuid: 'user-9' }],
            });
            await say('hi', inSlack as any);

            expect(findByEmail).toHaveBeenCalledWith(
                ['Ana@acme.test'],
                'org-1',
            );
            expect(chat).toHaveBeenCalledWith(
                expect.objectContaining({ userId: 'user-9', channel: 'slack' }),
            );
        });

        it.each([
            ['nobody has it', app, []],
            ['two accounts have it', app, [{ uuid: 'a' }, { uuid: 'b' }]],
            [
                'Slack does not vouch for it',
                { ...app, emailOf: async () => undefined },
                [{ uuid: 'user-9' }],
            ],
        ])('gives nothing away when %s', async (_, slack, withEmail) => {
            const { chat, say } = setup({
                member: null,
                app: slack,
                withEmail,
            });
            expect(await say('hi', inSlack as any)).toEqual([
                {
                    kind: 'text',
                    text: expect.stringContaining('by their Slack email'),
                },
            ]);
            expect(chat).not.toHaveBeenCalled();
        });
    });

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

    it('confirms them all as the member who clicked and reports how each ended', async () => {
        const { service, answer } = setup();
        const second = { ...reviewOf12, actionId: 'a2' };
        const third = { ...reviewOf12, actionId: 'a3' };
        answer
            .mockResolvedValueOnce({ status: 'done' })
            .mockResolvedValueOnce({
                status: 'failed',
                result: { message: 'Pull request not found' },
            })
            .mockRejectedValueOnce(new GoneException());

        expect(
            await service.answer({
                from,
                changes: [reviewOf12, second, third],
                answer: 'confirm',
            }),
        ).toEqual({
            settled: true,
            by: 'Ana',
            changes: [
                { ...reviewOf12, outcome: '✅ Done.' },
                { ...second, outcome: '❌ Failed. Pull request not found' },
                {
                    ...third,
                    outcome: '⚠️ Already answered, replaced or expired.',
                },
            ],
        });
        expect(answer).toHaveBeenCalledWith({
            id: 'a1',
            answer: 'confirm',
            owner: { organizationId: 'org-1', userId: 'user-1' },
            session: expect.objectContaining({ authorization: 'Bearer jwt' }),
        });
    });

    it('says it is their role when Kodus refuses the change', async () => {
        const { service, answer } = setup();
        answer.mockResolvedValue({
            status: 'failed',
            result: { statusCode: 403, message: 'Forbidden resource' },
        });
        expect(
            await service.answer({
                from,
                changes: [reviewOf12],
                answer: 'confirm',
            }),
        ).toMatchObject({
            changes: [
                {
                    outcome:
                        '❌ Failed. Your role in Kodus does not allow this.',
                },
            ],
        });
    });

    it.each([
        ['someone else clicks', [reviewOf12]],
        ['the card is too old to be known', []],
    ])('leaves the buttons when %s', async (_, changes) => {
        const { service, answer } = setup();
        answer.mockRejectedValue(new GoneException());

        expect(
            await service.answer({ from, changes, answer: 'confirm' }),
        ).toMatchObject({ settled: false });
    });
});
