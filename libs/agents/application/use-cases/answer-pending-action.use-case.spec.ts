import { GoneException } from '@nestjs/common';

import { callAsMember } from '../../infrastructure/services/agents/operations/member-api.client';
import { AnswerPendingActionUseCase } from './answer-pending-action.use-case';

jest.mock(
    '../../infrastructure/services/agents/operations/member-api.client',
    () => ({ callAsMember: jest.fn() }),
);
const call = callAsMember as jest.Mock;

const owner = { organizationId: 'org-1', userId: 'user-1' };
const session = { authorization: 'Bearer member' };
const action = {
    id: 'a1',
    title: 'Update a rule',
    request: { operationId: 'x', method: 'PUT', url: '/a', body: { b: 1 } },
    threadId: 'th',
    teamId: 'team-1',
    expiresAt: new Date(),
};

function setup(claimed: unknown = action) {
    const actions = {
        claim: jest.fn().mockResolvedValue(claimed),
        finish: jest.fn().mockResolvedValue(undefined),
    };
    const thread = { append: jest.fn().mockResolvedValue(undefined) };
    const useCase = new AnswerPendingActionUseCase(
        actions as any,
        thread as any,
    );
    const run = (answer: 'confirm' | 'cancel') =>
        useCase.execute({ id: 'a1', answer, owner, session });
    return { actions, thread, run };
}

describe('AnswerPendingActionUseCase', () => {
    beforeEach(() => call.mockReset());

    it('runs exactly the stored call and tells the thread', async () => {
        call.mockResolvedValue({ ok: true, status: 200, data: { id: 1 } });
        const { run, actions, thread } = setup();
        expect(await run('confirm')).toEqual({
            title: action.title,
            status: 'done',
            result: { id: 1 },
        });
        expect(call).toHaveBeenCalledWith(action.request, session);
        expect(actions.finish).toHaveBeenCalledWith('a1', 'done');
        expect(thread.append.mock.calls[0][1][0].content).toContain(
            'Outcome: done',
        );
    });

    it('runs nothing when cancelled', async () => {
        const { run } = setup();
        expect((await run('cancel')).status).toBe('cancelled');
        expect(call).not.toHaveBeenCalled();
    });

    it('runs nothing when the action cannot be claimed', async () => {
        const { run } = setup(null);
        await expect(run('confirm')).rejects.toBeInstanceOf(GoneException);
        expect(call).not.toHaveBeenCalled();
    });

    it('reports a refusal or a silent API as failed', async () => {
        const { run, actions } = setup();
        call.mockResolvedValueOnce({ ok: false, status: 403, data: 'no' });
        expect((await run('confirm')).status).toBe('failed');
        call.mockRejectedValueOnce(new Error('timeout'));
        expect((await run('confirm')).status).toBe('failed');
        expect(actions.finish).toHaveBeenLastCalledWith('a1', 'failed');
    });

    it('answers what the API did when recording it fails', async () => {
        call.mockResolvedValue({ ok: true, status: 200, data: { id: 1 } });
        const { run, actions, thread } = setup();
        actions.finish.mockRejectedValue(new Error('mongo'));
        expect(await run('confirm')).toEqual({
            title: action.title,
            status: 'done',
            result: { id: 1 },
        });
        expect(thread.append).toHaveBeenCalledTimes(1);
    });

    it('stays done when only the note to the thread fails', async () => {
        call.mockResolvedValue({ ok: true, status: 200, data: null });
        const { run, thread } = setup();
        thread.append.mockRejectedValue(new Error('mongo'));
        expect((await run('confirm')).status).toBe('done');
    });
});
