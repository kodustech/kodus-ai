import { EcsExecutorLiveness } from './ecs-executor-liveness';

jest.mock('@libs/core/log/logger', () => ({
    createLogger: () => ({ log: jest.fn(), warn: jest.fn(), error: jest.fn() }),
}));

const arn = (id: string) =>
    `arn:aws:ecs:us-east-1:123456789012:task/workers/${id}`;

describe('EcsExecutorLiveness', () => {
    it('confirms STOPPED tasks and tasks ECS no longer knows, per cluster', async () => {
        const describe = jest.fn(async ({ tasks }) => ({
            tasks: tasks
                .filter((t: string) => !t.endsWith('gone'))
                .map((t: string) => ({
                    taskArn: t,
                    lastStatus: t.endsWith('dead') ? 'STOPPED' : 'RUNNING',
                })),
            failures: tasks
                .filter((t: string) => t.endsWith('gone'))
                .map((t: string) => ({ arn: t, reason: 'MISSING' })),
        }));

        const stopped = await new EcsExecutorLiveness(describe).stopped([
            arn('dead'),
            arn('alive'),
            arn('gone'),
            'self-hosted:4242',
        ]);

        expect([...stopped].sort()).toEqual([arn('dead'), arn('gone')].sort());
        expect(describe).toHaveBeenCalledWith({
            region: 'us-east-1',
            cluster: 'workers',
            tasks: [arn('dead'), arn('alive'), arn('gone')],
        });
    });

    it('confirms nothing when ECS cannot be asked', async () => {
        const describe = jest.fn().mockRejectedValue(new Error('AccessDenied'));
        await expect(
            new EcsExecutorLiveness(describe).stopped([arn('dead')]),
        ).resolves.toEqual(new Set());
    });
});
