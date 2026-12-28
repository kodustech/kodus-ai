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

it('accepts a burst and queues only configured pushes with at most 16 lookups in flight', async () => {
    let finish!: (rows: unknown[]) => void;
    const pending = new Promise<unknown[]>((resolve) => {
        finish = resolve;
    });
    const query = jest
        .fn()
        .mockImplementation((_sql: string, [id]: string[]) =>
            Number(id) <= 16
                ? pending
                : Promise.resolve(id === '17' ? [{ found: 1 }] : []),
        );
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
    const requests = Array.from({ length: 18 }, (_, i) => send(i + 1));
    await new Promise((resolve) => setImmediate(resolve));
    expect(query).toHaveBeenCalledTimes(16);
    expect(execute).not.toHaveBeenCalled();
    finish([]);
    expect(await Promise.all(requests)).toEqual(Array(18).fill(200));
    expect(query).toHaveBeenCalledTimes(18);
    await new Promise((resolve) => setImmediate(resolve));
    expect(execute).toHaveBeenCalledWith({
        platformType: 'GITLAB',
        event: 'Push Hook',
        signature: null,
        payload: {
            project: { id: 17, default_branch: 'main' },
            ref: 'refs/heads/other',
            after: 'b'.repeat(40),
        },
    });
    expect(execute).toHaveBeenCalledTimes(1);
});
