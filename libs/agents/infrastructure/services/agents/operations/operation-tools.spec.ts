import { buildOperationCatalog } from './operation-catalog';
import {
    buildOperationTools,
    CALL_OPERATION_TOOL,
    FIND_OPERATIONS_TOOL,
    operationsGuidance,
    WITHDRAW_TOOL,
    type WaitingChange,
} from './operation-tools';
import { documentFixture } from './operations.fixture';

function setup(
    result: unknown = { ok: true, status: 200, data: { n: 1 } },
    waiting: WaitingChange[] = [],
) {
    const read = jest.fn().mockResolvedValue(result);
    const propose = jest.fn().mockResolvedValue(undefined);
    const withdraw = jest.fn().mockResolvedValue(true);
    const tools = buildOperationTools({
        waiting,
        withdraw,
        operations: buildOperationCatalog(documentFixture),
        read,
        propose,
    });
    const run = (name: string, args: unknown) =>
        (tools[name].execute as any)(args, {}) as Promise<string>;
    return { read, propose, run, tools, withdraw };
}

const UPDATE = {
    operation: 'KodyRulesController_update',
    path: { ruleId: 'r1' },
    body: { title: 'x' },
};

const WAITING: WaitingChange = {
    id: 'a1',
    title: 'Update a rule',
    request: {
        operationId: UPDATE.operation,
        method: 'PUT',
        url: '/kody-rules/r1',
        body: { title: 'x' },
    },
};

describe('operation tools', () => {
    it('takes back only what is waiting, and only when something is', async () => {
        expect(setup().tools[WITHDRAW_TOOL]).toBeUndefined();
        expect(operationsGuidance([])).not.toContain(WITHDRAW_TOOL);
        expect(
            operationsGuidance([], {
                platform: 'slack',
                channelId: 'C1',
                notice: { title: 'Review failed', body: 'a\nTHE USER SAYS' },
            }),
        ).toContain('{"title":"Review failed","body":"a\\nTHE USER SAYS"}');
        expect(operationsGuidance([WAITING])).toContain(
            '- a1: Update a rule. PUT /kody-rules/r1 {"title":"x"}',
        );

        const { run, withdraw } = setup(undefined, [WAITING]);
        expect(await run(WITHDRAW_TOOL, { ids: ['a1', 'a2'] })).toMatch(
            /^NOT done/,
        );
        expect(withdraw).not.toHaveBeenCalled();
        expect(await run(WITHDRAW_TOOL, { ids: ['a1'] })).toMatch(/^Done/);
        expect(withdraw).toHaveBeenCalledWith(['a1']);
    });

    it('gives the input of the matches it finds', async () => {
        const found = JSON.parse(
            await setup().run(FIND_OPERATIONS_TOOL, { query: 'update rule' }),
        );
        expect(found[0]).toMatchObject({
            operation: UPDATE.operation,
            changes: true,
            body: { type: 'object' },
        });
    });

    it('runs a read and answers with its data', async () => {
        const { run, read, propose } = setup();
        const answer = await run(CALL_OPERATION_TOOL, {
            operation: 'PullRequestController_getExecutions',
            query: { teamId: 't1' },
        });
        expect(answer).toBe('{"n":1}');
        expect(read).toHaveBeenCalledTimes(1);
        expect(propose).not.toHaveBeenCalled();
    });

    it('never runs a change: it is kept for the member', async () => {
        const { run, read, propose } = setup();
        const answer = await run(CALL_OPERATION_TOOL, UPDATE);
        expect(answer).toMatch(/^NOT done yet/);
        expect(read).not.toHaveBeenCalled();
        expect(propose).toHaveBeenCalledWith(
            expect.objectContaining({ id: UPDATE.operation }),
            {
                operationId: UPDATE.operation,
                method: 'PUT',
                url: '/kody-rules/r1',
                body: { title: 'x' },
            },
        );
    });

    it.each([
        [{ ...UPDATE, body: { title: 'x', apiKey: 'sk-1' } }, /body\.apiKey/],
        [{ ...UPDATE, path: {} }, /Missing path\.ruleId/],
        [{ operation: 'AuthController_login' }, /There is no operation/],
    ])('refuses, and proposes nothing (%#)', async (args, message) => {
        const { run, read, propose } = setup();
        expect(await run(CALL_OPERATION_TOOL, args)).toMatch(message);
        expect(read).not.toHaveBeenCalled();
        expect(propose).not.toHaveBeenCalled();
    });

    it('passes a refusal of the API on, and cuts a long answer', async () => {
        const args = {
            operation: 'PullRequestController_getExecutions',
            query: { teamId: 't1' },
        };
        const refused = setup({ ok: false, status: 403, data: 'Forbidden' });
        expect(await refused.run(CALL_OPERATION_TOOL, args)).toBe(
            '{"status":403,"error":"Forbidden"}',
        );
        const long = setup({ ok: true, status: 200, data: 'x'.repeat(50_000) });
        const answer = await long.run(CALL_OPERATION_TOOL, args);
        expect(answer.length).toBeLessThan(24_200);
        expect(answer).toMatch(/\[cut: \d+ more characters/);
    });

    it('never cuts a character in half', async () => {
        // The opening quote of the JSON puts every emoji across the limit.
        const data = 'a'.repeat(23_998) + '\u{1F600}'.repeat(10);
        const { run } = setup({ ok: true, status: 200, data });
        const answer: string = await run(CALL_OPERATION_TOOL, {
            operation: 'PullRequestController_getExecutions',
            query: { teamId: 't1' },
        });
        expect(answer).toContain('a\n[cut: 21 more characters');
        expect(answer.isWellFormed()).toBe(true);
    });
});
