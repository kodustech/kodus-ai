import { Pool } from 'pg';

import { isolatedDatabase } from '../../testing/isolated-database';
import { EXECUTOR_HEARTBEAT_TIMEOUT_MS, EXECUTOR_LIVE_TTL_MS, PgExecutorRegistry } from './executor-registry';
import { ensureRuntimeSchema } from './runtime-schema';

const database = isolatedDatabase(process.env.RUNTIME_IT_DATABASE_URL ?? '', 'executor_registry');
const skip = !database.url || process.env.SKIP_INTEGRATION === 'true';

(skip ? describe.skip : describe)('PgExecutorRegistry (integration, isolated Postgres)', () => {
    let pool: Pool;
    let registry: PgExecutorRegistry;
    const age = (id: string, seconds: number) => pool.query(`UPDATE runtime.runtime_executors SET heartbeat_at = now() - make_interval(secs => $2) WHERE executor_id = $1`, [id, seconds]);

    beforeAll(async () => {
        await database.create();
        pool = new Pool({ connectionString: database.url, max: 2 });
        await ensureRuntimeSchema(pool);
        registry = new PgExecutorRegistry(pool);
    });
    afterAll(async () => {
        await pool?.end();
        await database.drop();
    });

    it('a fixed id is one row: the next launch takes it over, and the old launch no longer owns it', async () => {
        const first = await registry.register({ executorId: 'w-1', app: 'worker', slot: 'w-1', release: 'v1' });
        expect(await registry.heartbeat('w-1', first.launchedAt, false)).toBe(true);
        const second = await registry.register({ executorId: 'w-1', app: 'worker', slot: 'w-1', release: 'v2' });
        expect(second.launchedAt > first.launchedAt).toBe(true);
        expect(await registry.heartbeat('w-1', first.launchedAt, false)).toBe(false);
        expect(await registry.heartbeat('w-1', second.launchedAt, false)).toBe(true);
        // The token round-trips at microsecond precision: the owner still matches it.
        expect(await registry.markDraining('w-1', second.launchedAt)).toBe(true);
        expect((await registry.live('worker', EXECUTOR_LIVE_TTL_MS)).filter((r) => r.executorId === 'w-1')).toEqual([expect.objectContaining({ release: 'v2' })]);
    });

    // What the drain reads: a row of its slot is a successor only once it launched and beat since (a task that wrote its
    // row and died before or during DBOS.launch never makes the older task drain).
    it('a task of the slot counts only once a heartbeat followed its start; a stale or drained one never does', async () => {
        const a = await registry.register({ executorId: 'svc-a', app: 'worker', slot: 'svc', release: 'v1' });
        const b = await registry.register({ executorId: 'svc-b', app: 'worker', slot: 'svc', release: 'v2' });
        await registry.register({ executorId: 'fleet-1', app: 'fleet', slot: 'svc', release: 'v3' });
        const inSlot = async (launchedAt: string) => (await registry.startedInSlot('worker', 'svc', launchedAt, EXECUTOR_LIVE_TTL_MS)).map((r) => [r.executorId, r.newer]);
        expect(await inSlot(a.launchedAt)).toEqual([]);
        await registry.heartbeat('svc-b', b.launchedAt, false);
        expect(await inSlot(a.launchedAt)).toEqual([]);
        // The first beat after start marks it started; the next one makes it count.
        await registry.heartbeat('svc-b', b.launchedAt, true);
        expect(await inSlot(a.launchedAt)).toEqual([]);
        await registry.heartbeat('svc-b', b.launchedAt, true);
        expect(await inSlot(a.launchedAt)).toEqual([['svc-b', true]]);
        expect(await inSlot(b.launchedAt)).toEqual([['svc-b', false]]);
        // A new launch of the id starts over.
        const b2 = await registry.register({ executorId: 'svc-b', app: 'worker', slot: 'svc', release: 'v2' });
        expect(await inSlot(a.launchedAt)).toEqual([]);
        await registry.heartbeat('svc-b', b2.launchedAt, true);
        await registry.heartbeat('svc-b', b2.launchedAt, true);
        expect(await inSlot(a.launchedAt)).toEqual([['svc-b', true]]);
        await age('svc-b', 181);
        expect(await inSlot(a.launchedAt)).toEqual([]);
        expect((await registry.live('worker', EXECUTOR_LIVE_TTL_MS)).map((r) => r.executorId)).not.toContain('svc-b');
        expect(await registry.isLive('svc-b', EXECUTOR_LIVE_TTL_MS)).toBe(false);
        expect(await registry.isLive('svc-a', EXECUTOR_LIVE_TTL_MS)).toBe(true);
        expect(await registry.markDrained('svc-a', a.launchedAt)).toBe(true);
        expect((await registry.live('worker', EXECUTOR_LIVE_TTL_MS)).map((r) => r.executorId)).not.toContain('svc-a');
        expect(await registry.isLive('svc-a', EXECUTOR_LIVE_TTL_MS)).toBe(false);
    });

    it('a draining launch can take its intake back; a drained one, or another launch, cannot', async () => {
        const a = await registry.register({ executorId: 'svc-u', app: 'worker', slot: 'svc-u', release: 'v1' });
        expect(await registry.markDraining('svc-u', a.launchedAt)).toBe(true);
        expect((await registry.live('worker', EXECUTOR_LIVE_TTL_MS)).find((r) => r.executorId === 'svc-u')!.drainingSince).not.toBeNull();
        expect(await registry.undrain('svc-u', a.launchedAt)).toBe(true);
        expect((await registry.live('worker', EXECUTOR_LIVE_TTL_MS)).find((r) => r.executorId === 'svc-u')!.drainingSince).toBeNull();
        expect(await registry.undrain('svc-u', '2000-01-01 00:00:00+00')).toBe(false);
        expect(await registry.markDrained('svc-u', a.launchedAt)).toBe(true);
        expect(await registry.undrain('svc-u', a.launchedAt)).toBe(false);
    });

    // Registration runs before DBOS.launch: a table that does not answer (here held by another session's lock) fails it
    // within the query timeout instead of holding the boot.
    it('a registration the database does not answer fails within the query timeout', async () => {
        const holder = new Pool({ connectionString: database.url, max: 1 });
        const blocked = new Pool({ connectionString: database.url, max: 1 });
        const lock = await holder.connect();
        try {
            await lock.query('BEGIN');
            await lock.query('LOCK TABLE runtime.runtime_executors IN ACCESS EXCLUSIVE MODE');
            const startedAt = Date.now();
            // Raced against a longer bound so the lock is released even when register would wait for ever.
            let bound: NodeJS.Timeout | undefined;
            const outcome = await Promise.race([
                new PgExecutorRegistry(blocked).register({ executorId: 'w-hung', app: 'worker', slot: 'w-hung', release: 'v1' }).then(
                    () => 'registered',
                    (e: Error) => `failed: ${e.message}`,
                ),
                new Promise<string>((resolve) => (bound = setTimeout(() => resolve('still waiting'), EXECUTOR_HEARTBEAT_TIMEOUT_MS + 5_000))),
            ]).finally(() => clearTimeout(bound));
            expect(outcome).toMatch(/^failed: .*timeout/i);
            const tookMs = Date.now() - startedAt;
            expect(tookMs).toBeGreaterThanOrEqual(EXECUTOR_HEARTBEAT_TIMEOUT_MS - 100);
            expect(tookMs).toBeLessThan(EXECUTOR_HEARTBEAT_TIMEOUT_MS + 3_000);
        } finally {
            await lock.query('ROLLBACK');
            lock.release();
            await holder.end();
            await blocked.end();
        }
    }, 20_000);
});
