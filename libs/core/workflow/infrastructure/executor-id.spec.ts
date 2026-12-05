import { resolveExecutorId, resetExecutorIdForTests } from './executor-id';

describe('resolveExecutorId', () => {
    const env = process.env.ECS_CONTAINER_METADATA_URI_V4;
    afterEach(() => {
        resetExecutorIdForTests();
        if (env === undefined) delete process.env.ECS_CONTAINER_METADATA_URI_V4;
        else process.env.ECS_CONTAINER_METADATA_URI_V4 = env;
    });

    it('is the ECS task ARN when the task metadata endpoint answers', async () => {
        process.env.ECS_CONTAINER_METADATA_URI_V4 = 'http://169.254.170.2/v4/x';
        const fetch = jest.fn().mockResolvedValue({
            ok: true,
            json: async () => ({
                TaskARN: 'arn:aws:ecs:us-east-1:111:task/cluster/abc',
            }),
        });

        await expect(resolveExecutorId(fetch as any)).resolves.toBe(
            'arn:aws:ecs:us-east-1:111:task/cluster/abc',
        );
        expect(fetch).toHaveBeenCalledWith(
            'http://169.254.170.2/v4/x/task',
            expect.anything(),
        );
    });

    it('is host:pid outside ECS', async () => {
        delete process.env.ECS_CONTAINER_METADATA_URI_V4;
        await expect(resolveExecutorId(jest.fn() as any)).resolves.toMatch(
            new RegExp(`:${process.pid}$`),
        );
    });

    it('falls back to host:pid when the metadata endpoint fails, and asks only once', async () => {
        process.env.ECS_CONTAINER_METADATA_URI_V4 = 'http://169.254.170.2/v4/x';
        const fetch = jest.fn().mockRejectedValue(new Error('no route'));

        const first = await resolveExecutorId(fetch as any);
        const second = await resolveExecutorId(fetch as any);

        expect(first).toMatch(new RegExp(`:${process.pid}$`));
        expect(second).toBe(first);
        expect(fetch).toHaveBeenCalledTimes(1);
    });
});
