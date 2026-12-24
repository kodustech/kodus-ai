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
            body: { title: 'x', severity: 'high' },
        };
        const reordered = { ...change, body: { severity: 'high', title: 'x' } };
        const agent = {
            execute: jest.fn(async ({ memberOperations }: any) => {
                const tool = memberOperations.tools[CALL_OPERATION_TOOL];
                await Promise.all([
                    tool.execute(change, {}),
                    tool.execute(change, {}),
                ]);
                await tool.execute(reordered, {});
                return 'I will rename it.';
            }),
        };
        const useCase = new ChatWithMemberUseCase(
            agent as any,
            { list: () => buildOperationCatalog(documentFixture) } as any,
            { create, listPending: async () => [] } as any,
        );

        const result = await useCase.execute({
            message:
                'rename the rule, ask ana@acme.com, key sk-test-4f9a0c1e2b',
            userId: 'user-1',
            organizationAndTeamData: {
                organizationId: 'org-1',
                teamId: 'team-1',
            },
            threadId: 'th',
            channel: 'web',
            session: { authorization: 'Bearer member' },
        });

        expect(agent.execute.mock.calls[0][0].prompt).toBe(
            'rename the rule, ask ana@acme.com, key [redacted]',
        );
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
                    detail: 'PUT /kody-rules/r1\n{\n  "title": "x",\n  "severity": "high"\n}',
                    fields: [
                        { name: 'ruleId', value: 'r1' },
                        { name: 'title', value: 'x' },
                        { name: 'severity', value: 'high' },
                    ],
                    expiresAt: new Date(0),
                },
            ],
        });
    });

    it('proposes again a change that could not be kept', async () => {
        const create = jest
            .fn()
            .mockRejectedValueOnce(new Error('mongo'))
            .mockImplementation(async (_owner: unknown, a: object) => ({
                id: 'a1',
                expiresAt: new Date(0),
                ...a,
            }));
        const agent = {
            execute: jest.fn(async ({ memberOperations }: any) => {
                const { execute } = memberOperations.tools[CALL_OPERATION_TOOL];
                const change = {
                    operation: 'KodyRulesController_update',
                    path: { ruleId: 'r1' },
                    body: { title: 'x' },
                };
                await expect(execute(change, {})).rejects.toThrow('mongo');
                await execute(change, {});
                return 'ok';
            }),
        };
        const { actions } = await new ChatWithMemberUseCase(
            agent as any,
            { list: () => buildOperationCatalog(documentFixture) } as any,
            { create, listPending: async () => [] } as any,
        ).execute({
            message: 'rename the rule',
            userId: 'user-1',
            organizationAndTeamData: { organizationId: 'org-1' },
            threadId: 'th',
            channel: 'web',
            session: { authorization: 'Bearer member' },
        });
        expect(actions.map((a) => a.id)).toEqual(['a1']);
    });

    it('replaces a change still waiting when the same one is asked for again', async () => {
        const request = {
            operationId: 'KodyRulesController_update',
            method: 'PUT',
            url: '/kody-rules/r1',
            body: { title: 'x' },
        };
        const claim = jest.fn(async () => ({}));
        const listPending = jest.fn(async () => [
            { id: 'old', title: 'Update a rule', request },
            { id: 'other', title: 'Update a rule', request: { url: '/y' } },
        ]);
        const agent = {
            execute: jest.fn(async ({ memberOperations }: any) => {
                await memberOperations.tools[CALL_OPERATION_TOOL].execute(
                    {
                        operation: request.operationId,
                        path: { ruleId: 'r1' },
                        body: request.body,
                    },
                    {},
                );
                return 'ok';
            }),
        };
        const owner = { organizationId: 'org-1', userId: 'user-1' };
        const { actions } = await new ChatWithMemberUseCase(
            agent as any,
            { list: () => buildOperationCatalog(documentFixture) } as any,
            {
                create: async (_: unknown, a: object) => ({ id: 'new', ...a }),
                listPending,
                claim,
            } as any,
        ).execute({
            message: 'rename the rule',
            userId: 'user-1',
            organizationAndTeamData: { organizationId: 'org-1' },
            threadId: 'th',
            channel: 'web',
            session: { authorization: 'Bearer member' },
        });
        expect(listPending).toHaveBeenCalledWith(owner, 'th');
        expect(claim.mock.calls).toEqual([[owner, 'old', 'cancelled']]);
        expect(actions.map((a) => a.id)).toEqual(['new']);
    });
});
