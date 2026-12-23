import { buildOperationCatalog } from '../../infrastructure/services/agents/operations/operation-catalog';
import { CALL_OPERATION_TOOL } from '../../infrastructure/services/agents/operations/operation-tools';
import { documentFixture } from '../../infrastructure/services/agents/operations/operations.fixture';
import { ChatWithMemberUseCase } from './chat-with-member.use-case';

describe('ChatWithMemberUseCase', () => {
    it('returns a proposed change once, as the server wrote it, owned by the member', async () => {
        const create = jest.fn(async (_owner: unknown, a: object) => ({
            id: 'a1',
            expiresAt: new Date(0),
            ...a,
        }));
        const change = {
            operation: 'KodyRulesController_update',
            path: { ruleId: 'r1' },
            body: { title: 'x' },
        };
        const agent = {
            execute: jest.fn(async ({ memberOperations }: any) => {
                const tool = memberOperations.tools[CALL_OPERATION_TOOL];
                await tool.execute(change, {});
                await tool.execute(change, {});
                return 'I will rename it.';
            }),
        };
        const useCase = new ChatWithMemberUseCase(
            agent as any,
            { list: () => buildOperationCatalog(documentFixture) } as any,
            { create } as any,
        );

        const result = await useCase.execute({
            message: 'rename the rule',
            userId: 'user-1',
            organizationAndTeamData: {
                organizationId: 'org-1',
                teamId: 'team-1',
            },
            threadId: 'th',
            channel: 'web',
            session: { authorization: 'Bearer member' },
        });

        expect(create).toHaveBeenCalledTimes(1);
        expect(create.mock.calls[0][0]).toEqual({
            organizationId: 'org-1',
            userId: 'user-1',
        });
        expect(result).toEqual({
            reply: 'I will rename it.',
            actions: [
                {
                    id: 'a1',
                    title: 'Update a rule',
                    detail: 'PUT /kody-rules/r1\n{\n  "title": "x"\n}',
                    expiresAt: new Date(0),
                },
            ],
        });
    });
});
