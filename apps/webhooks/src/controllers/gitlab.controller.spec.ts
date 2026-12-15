import { GitlabController } from './gitlab.controller';

it('queues GitLab default and configured pushes only, sharing the branch lookup for a project', async () => {
    const execute = jest.fn().mockResolvedValue(undefined);
    const query = jest.fn().mockResolvedValue([{ branch: 'stable' }]);
    const controller = new GitlabController({ execute } as any, { query });
    const send = async (branch: string) => {
        const body = {
            project: { id: 7, default_branch: 'main' },
            ref: 'refs/heads/' + branch,
            after: 'a'.repeat(40),
        };
        const res = { status: jest.fn().mockReturnThis(), send: jest.fn() };
        controller.handleWebhook(
            { headers: { 'x-gitlab-event': 'Push Hook' }, body } as any,
            res as any,
        );
        await new Promise((resolve) => setImmediate(resolve));
    };
    await send('main');
    expect(query).not.toHaveBeenCalled();
    await send('feature');
    await send('another');
    await send('stable');
    expect(query).toHaveBeenCalledTimes(1);
    expect(execute.mock.calls.map(([input]) => input.payload.ref)).toEqual([
        'refs/heads/main',
        'refs/heads/stable',
    ]);
});
