import { GitStep } from './git.step';

const connections = [
    { uuid: 'conn-gh', platform: 'GITHUB', teamId: 'team-1' },
    { uuid: 'conn-gl', platform: 'GITLAB', teamId: 'team-1' },
];

function make(byConnection: Record<string, any[] | (() => any[])>) {
    const dataSource = { query: jest.fn().mockResolvedValue(connections) };
    const cleanup = {
        cleanup: jest.fn(async ({ integrationId }) => {
            const value = byConnection[integrationId];
            return typeof value === 'function' ? value() : value;
        }),
    };
    return { step: new GitStep(dataSource as any, cleanup as any), cleanup };
}

const ctx = (data?: Record<string, unknown>) =>
    ({
        deletionId: 'del-1',
        organizationId: 'org-1',
        state: data ? { status: 'waiting', data } : undefined,
        steps: {},
        report: {},
        checkpoint: jest.fn().mockResolvedValue(true),
    }) as any;

describe('GitStep', () => {
    it('cleans every Git connection, including switched-off ones, and reports per connection', async () => {
        const { step, cleanup } = make({
            'conn-gh': [
                { kind: 'installation', target: '77', outcome: 'removed' },
            ],
            'conn-gl': [
                {
                    kind: 'repository_hook',
                    target: '1',
                    label: 'acme/one',
                    outcome: 'auth_revoked',
                },
                {
                    kind: 'repository_hook',
                    target: '2',
                    outcome: 'kept_shared',
                },
            ],
        });
        const context = ctx();

        await expect(step.run(context)).resolves.toMatchObject({
            status: 'done',
        });

        expect(cleanup.cleanup).toHaveBeenCalledWith({
            organizationId: 'org-1',
            teamId: 'team-1',
            integrationId: 'conn-gl',
            platform: 'GITLAB',
        });
        expect(context.report.git).toMatchObject({
            'conn-gh': {
                platform: 'GITHUB',
                results: [{ outcome: 'removed' }],
            },
        });
        expect(context.report.manualCleanup).toEqual([
            { provider: 'GITLAB', target: 'acme/one' },
        ]);
    });

    it('retries only the connections that had a transient failure, with growing delays', async () => {
        let ghCalls = 0;
        const { step, cleanup } = make({
            'conn-gh': () => {
                ghCalls++;
                return [
                    {
                        kind: 'connection',
                        target: 'conn-gh',
                        outcome: 'transient_error',
                    },
                ];
            },
            'conn-gl': [
                { kind: 'repository_hook', target: '1', outcome: 'removed' },
            ],
        });

        const first = await step.run(ctx());
        expect(first).toMatchObject({ status: 'wait' });

        const second = await step.run(ctx((first as any).data));
        expect(second).toMatchObject({ status: 'wait' });
        expect(cleanup.cleanup).toHaveBeenCalledTimes(3);
        expect(ghCalls).toBe(2);
        expect((second as any).until.getTime() - Date.now()).toBeGreaterThan(
            (first as any).until.getTime() - Date.now(),
        );
    });
});
