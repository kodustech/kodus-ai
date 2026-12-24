import { PendingActionRepository } from './pending-action.repository';

const owner = { organizationId: 'org-1', userId: 'user-1' };
const ID = '64b7f0c2a1b2c3d4e5f60718';
const request = {
    operationId: 'x',
    method: 'PUT',
    url: '/a',
    body: { 'a.b': { $set: 1 } },
};

function setup(found: unknown = null) {
    const model = {
        create: jest.fn(async (doc: object) => ({ _id: ID, ...doc })),
        updateOne: jest.fn(() => ({ exec: async () => undefined })),
        findOneAndUpdate: jest.fn(() => ({ exec: async () => found })),
        find: jest.fn(() => ({
            sort: () => ({ exec: async () => (found ? [found] : []) }),
        })),
    };
    return { model, repository: new PendingActionRepository(model as any) };
}

describe('PendingActionRepository', () => {
    it('keeps the call whole, whatever keys its body has', async () => {
        const { repository, model } = setup();
        const action = await repository.create(owner, {
            title: 't',
            request,
            threadId: 'th',
        });
        expect(action).toMatchObject({ id: ID, request });
        expect(model.create.mock.calls[0][0]).toMatchObject({
            ...owner,
            status: 'pending',
            request: JSON.stringify(request),
        });
        const left = action.expiresAt.getTime() - Date.now();
        expect(left).toBeGreaterThan(14 * 60_000);
        expect(left).toBeLessThanOrEqual(15 * 60_000);
    });

    it('takes only a pending, unexpired action of this very member, in one write', async () => {
        const { repository, model } = setup();
        expect(await repository.claim(owner, ID, 'running')).toBeNull();
        expect(model.findOneAndUpdate).toHaveBeenCalledWith(
            {
                _id: ID,
                ...owner,
                status: 'pending',
                expiresAt: { $gt: expect.any(Date) },
            },
            { $set: { status: 'running' } },
        );
    });

    it('records the outcome only of an action that is running', async () => {
        const { repository, model } = setup();
        await repository.finish(ID, 'done');
        expect(model.updateOne).toHaveBeenCalledWith(
            { _id: ID, status: 'running' },
            { $set: { status: 'done' } },
        );
    });

    it('lists only what this member can still answer in the thread', async () => {
        const { repository, model } = setup({
            _id: ID,
            title: 't',
            request: JSON.stringify(request),
            threadId: 'th',
        });
        expect(await repository.listPending(owner, 'th')).toMatchObject([
            { id: ID, request },
        ]);
        expect(model.find).toHaveBeenCalledWith({
            ...owner,
            threadId: 'th',
            status: 'pending',
            expiresAt: { $gt: expect.any(Date) },
        });
    });

    it('does not query for something that is not an id', async () => {
        const { repository, model } = setup();
        expect(await repository.claim(owner, 'nope', 'running')).toBeNull();
        expect(model.findOneAndUpdate).not.toHaveBeenCalled();
    });
});
