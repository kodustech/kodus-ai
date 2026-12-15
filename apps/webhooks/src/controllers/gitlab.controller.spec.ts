import { GitlabController } from './gitlab.controller';

it('queues GitLab default and configured pushes only, without caching misses or dropping pushes on lookup errors', async () => {
    const execute = jest.fn().mockResolvedValue(undefined);
    const query = jest
        .fn()
        .mockResolvedValueOnce([])
        .mockResolvedValue([{ found: 1 }]);
    const controller = new GitlabController({ execute } as any, { query });
    const filter = jest.spyOn(controller as any, 'shouldQueue');
    const send = async (branch: string) => {
        const body = {
            secret: 'canary-secret',
            project: { id: 7, default_branch: 'main', token: 'canary-secret' },
            ref: 'refs/heads/' + branch,
            after: 'a'.repeat(40),
        };
        const res = { status: jest.fn().mockReturnThis(), send: jest.fn() };
        await controller.handleWebhook(
            { headers: { 'x-gitlab-event': 'Push Hook' }, body } as any,
            res as any,
        );
        await new Promise((resolve) => setImmediate(resolve));
    };
    await send('main');
    expect(query).not.toHaveBeenCalled();
    await send('feature');
    await send('feature');
    await send('feature');
    expect(query).toHaveBeenCalledTimes(2);
    expect(filter.mock.calls).toEqual([
        ['7', 'feature'],
        ['7', 'feature'],
        ['7', 'feature'],
    ]);
    expect(JSON.stringify(filter.mock.calls)).not.toContain('canary-secret');
    query.mockRejectedValueOnce(new Error('unavailable'));
    await send('stable');
    expect(execute.mock.calls.map(([input]) => input.payload.ref)).toEqual([
        'refs/heads/main',
        'refs/heads/feature',
        'refs/heads/feature',
        'refs/heads/stable',
    ]);
});

it('queues excess pushes for the worker while limiting concurrent branch lookups', async () => {
    let finish!: (rows: unknown[]) => void;
    const pending = new Promise<unknown[]>((resolve) => {
        finish = resolve;
    });
    const query = jest.fn().mockReturnValue(pending);
    const execute = jest.fn().mockResolvedValue(undefined);
    const controller = new GitlabController({ execute } as any, { query });
    const send = async (id: number) => {
        const res = { status: jest.fn().mockReturnThis(), send: jest.fn() };
        await controller.handleWebhook(
            {
                headers: { 'x-gitlab-event': 'Push Hook' },
                body: {
                    project: { id, default_branch: 'main' },
                    ref: 'refs/heads/other',
                    after: 'b'.repeat(40),
                },
            } as any,
            res as any,
        );
        return res.status.mock.calls[0][0];
    };
    const requests = Array.from({ length: 16 }, (_, i) => send(i + 1));
    expect(await send(17)).toBe(200);
    await new Promise((resolve) => setImmediate(resolve));
    expect(execute).toHaveBeenCalledWith({
        platformType: 'GITLAB',
        event: 'Push Hook',
        payload: {
            project: { id: 17, default_branch: 'main' },
            ref: 'refs/heads/other',
            after: 'b'.repeat(40),
        },
    });
    expect(query).toHaveBeenCalledTimes(16);
    finish([]);
    expect(await Promise.all(requests)).toEqual(Array(16).fill(200));
    expect(await send(18)).toBe(200);
    expect(query).toHaveBeenCalledTimes(17);
    await new Promise((resolve) => setImmediate(resolve));
    expect(execute).toHaveBeenCalledTimes(1);
});
