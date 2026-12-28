import { EXECUTOR_HEARTBEAT_MS, EXECUTOR_HEARTBEAT_TIMEOUT_MS, PgExecutorRegistry } from './executor-registry';

describe('PgExecutorRegistry heartbeat', () => {
    // A half-open connection never answers: without a client-side timeout the heartbeat (and every tick after it) waits forever.
    it('gives up on its query after EXECUTOR_HEARTBEAT_TIMEOUT_MS, well before the next beat', async () => {
        const query = jest.fn(async (_config: unknown) => ({ rowCount: 1, rows: [] }));
        expect(await new PgExecutorRegistry({ query } as never).heartbeat('w-1', '2026-12-18 10:00:00.123456+00', true)).toBe(true);
        expect(query).toHaveBeenCalledWith(expect.objectContaining({ values: ['w-1', '2026-12-18 10:00:00.123456+00'], query_timeout: EXECUTOR_HEARTBEAT_TIMEOUT_MS }));
        expect(EXECUTOR_HEARTBEAT_TIMEOUT_MS).toBeLessThan(EXECUTOR_HEARTBEAT_MS);
    });
});

describe('PgExecutorRegistry register', () => {
    // Registration runs before DBOS.launch: a database that never answers must fail it (an auto boot stops, a fixed id
    // logs executor.register_failed and goes on), not hold the boot.
    it('bounds every query it sends with EXECUTOR_HEARTBEAT_TIMEOUT_MS', async () => {
        const query = jest.fn(async (_config: unknown) => ({ rowCount: 1, rows: [{ launched_at: '2026-12-18 10:00:00.123456+00' }] }));
        expect(await new PgExecutorRegistry({ query } as never).register({ executorId: 'w-1', app: 'worker', slot: 'w-1', release: 'v1' })).toEqual({ launchedAt: '2026-12-18 10:00:00.123456+00' });
        expect(query).toHaveBeenCalledTimes(2);
        for (const [config] of query.mock.calls) expect(config).toEqual(expect.objectContaining({ query_timeout: EXECUTOR_HEARTBEAT_TIMEOUT_MS }));
        expect(query.mock.calls[1][0]).toEqual(expect.objectContaining({ values: ['w-1', 'worker', 'w-1', 'v1'] }));
    });
});
