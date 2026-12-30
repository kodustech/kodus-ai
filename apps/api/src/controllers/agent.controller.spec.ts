import { AgentController } from './agent.controller';

/**
 * Regression coverage for a prod TypeError (BetterStack, 2026-09-16):
 * `teamId` was spliced unconditionally into the thread identifiers while
 * `OrganizationAndTeamDataDto.teamId` is declared `@IsOptional()` — an
 * org-only conversation (or a request omitting `organizationAndTeamData`
 * altogether) crashed with "Cannot read properties of undefined (reading
 * 'teamId')" / a raw `Identificador "teamId" não pode ser... undefined`
 * error, instead of falling back to org(+user) granularity the way `userId`
 * and `conversationId` already do a few lines below.
 */
describe('AgentController.conversation — teamId is optional', () => {
    const makeController = () => {
        const conversationAgentUseCase = {
            execute: jest.fn().mockResolvedValue('ok'),
        };
        const controller = new AgentController(
            conversationAgentUseCase as any,
            {} as any,
            {} as any,
            {
                user: {
                    organization: { uuid: 'org-1' },
                    uuid: 'user-1',
                },
            } as any,
        );
        return { controller, conversationAgentUseCase };
    };

    it('does not crash when organizationAndTeamData is missing entirely', async () => {
        const { controller } = makeController();

        await expect(
            controller.conversation({ prompt: 'hi' } as any),
        ).resolves.toBe('ok');
    });

    it('does not crash when organizationAndTeamData.teamId is missing (org-only conversation)', async () => {
        const { controller } = makeController();

        await expect(
            controller.conversation({
                prompt: 'hi',
                organizationAndTeamData: {} as any,
            } as any),
        ).resolves.toBe('ok');
    });

    it('produces a different thread id with vs. without teamId (still affects granularity)', async () => {
        const {
            controller: withoutTeam,
            conversationAgentUseCase: execWithout,
        } = makeController();
        const { controller: withTeam, conversationAgentUseCase: execWith } =
            makeController();

        await withoutTeam.conversation({ prompt: 'hi' } as any);
        await withTeam.conversation({
            prompt: 'hi',
            organizationAndTeamData: { teamId: 'team-1' } as any,
        } as any);

        const threadWithout = execWithout.execute.mock.calls[0][0].thread;
        const threadWith = execWith.execute.mock.calls[0][0].thread;
        expect(threadWith.id).not.toBe(threadWithout.id);
    });
});

describe('AgentController.conversation — what travels on to the agent', () => {
    it('sends the prompt, the session organization and the team, and nothing else of the request', async () => {
        const execute = jest.fn().mockResolvedValue('ok');
        const controller = new AgentController(
            { execute } as any,
            {} as any,
            {} as any,
            {
                user: { organization: { uuid: 'org-1' }, uuid: 'user-1' },
            } as any,
        );

        await controller.conversation({
            prompt: 'hi',
            organizationAndTeamData: {
                organizationId: 'another-org',
                teamId: 'team-1',
            },
            prepareContext: {
                repository: { id: 'r', name: 'r' },
                gitUser: { username: 'someone-else' },
            },
            openSandbox: 'x',
        } as any);

        const sent = execute.mock.calls[0][0];
        expect(Object.keys(sent).sort()).toEqual([
            'organizationAccess',
            'organizationAndTeamData',
            'prompt',
            'thread',
        ]);
        expect(sent.prompt).toBe('hi');
        expect(sent.organizationAndTeamData).toEqual({
            organizationId: 'org-1',
            teamId: 'team-1',
        });
        expect(sent.organizationAccess).toEqual({});
    });
});

describe('AgentController.chat — whose conversation it is', () => {
    const request = {
        user: { organization: { uuid: 'org-1' }, uuid: 'user-1' },
        headers: { authorization: 'Bearer member' },
        ip: '10.0.0.9',
    };
    const make = (user = request.user) => {
        const chat = { execute: jest.fn().mockResolvedValue({}) };
        const answer = { execute: jest.fn().mockResolvedValue({}) };
        const controller = new AgentController(
            {} as any,
            chat as any,
            answer as any,
            { ...request, user } as any,
        );
        return { controller, chat, answer };
    };
    const body = { message: 'hi', teamId: 'team-1', conversationId: 'c1' };

    it('talks as the session, with its own token and address', async () => {
        const { controller, chat } = make();
        await controller.chat(body);
        expect(chat.execute).toHaveBeenCalledWith(
            expect.objectContaining({
                userId: 'user-1',
                organizationAndTeamData: {
                    organizationId: 'org-1',
                    teamId: 'team-1',
                },
                session: { authorization: 'Bearer member', ip: '10.0.0.9' },
            }),
        );
    });

    it('never shares a thread between two people using the same id', async () => {
        const one = make();
        const other = make({ ...request.user, uuid: 'user-2' });
        await one.controller.chat(body);
        await other.controller.chat(body);
        expect(one.chat.execute.mock.calls[0][0].threadId).not.toBe(
            other.chat.execute.mock.calls[0][0].threadId,
        );
    });

    it('answers an action as the session, whatever its id', async () => {
        const { controller, answer } = make();
        await controller.answerAction('a1', { answer: 'confirm' });
        expect(answer.execute).toHaveBeenCalledWith({
            id: 'a1',
            answer: 'confirm',
            owner: { organizationId: 'org-1', userId: 'user-1' },
            session: { authorization: 'Bearer member', ip: '10.0.0.9' },
        });
    });
});
