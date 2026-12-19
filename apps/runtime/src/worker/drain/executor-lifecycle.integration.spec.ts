import { Pool } from 'pg';

import { EXECUTOR_LIVE_TTL_MS, PgExecutorRegistry } from '../../shared/persistence/executor-registry';
import { ensureRuntimeSchema } from '../../shared/persistence/runtime-schema';
import { isolatedDatabase } from '../../testing/isolated-database';
import { ExecutorLifecycle } from './executor-lifecycle';

// The drain on the real table (runtime.runtime_executors): a crash-looping new release never drains the old task for
// good, and an old task resumes once the task it drained for is gone.
const database = isolatedDatabase(process.env.RUNTIME_IT_DATABASE_URL ?? '', 'executor_lifecycle');
const skip = !database.url || process.env.SKIP_INTEGRATION === 'true';
/** One heartbeat, then one drain step (production runs them on separate timers). */
const tick = async (l: ExecutorLifecycle) => {
    await l.beat();
    await l.drainTick();
};

(skip ? describe.skip : describe)('ExecutorLifecycle on PgExecutorRegistry (integration, isolated Postgres)', () => {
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

    it('an old task drains for a new release that is up, and takes its intake back when that task dies', async () => {
        const target = { latestRelease: async () => 'v1', stopTimers: jest.fn(), outstandingWork: jest.fn(async () => 1), stopDispatch: jest.fn(async () => undefined), resume: jest.fn(async () => undefined) };
        const intake = { stop: jest.fn(async () => undefined), resume: jest.fn(async () => undefined), outstanding: () => 0 };
        const warns: any[] = [];
        const exit = jest.fn();
        const old = new ExecutorLifecycle(registry, { executorId: 'cl-old', slot: 'cl', release: 'v1', auto: true }, { drainMaxMs: 60 * 60_000, protection: { enable: async () => undefined, clear: async () => undefined }, intake, log: () => undefined, warn: (f) => warns.push(f), exit });
        await old.register();
        old.start(target);
        old.stop();
        // The new task wrote its row and died during launch: no drain.
        await registry.register({ executorId: 'cl-new', app: 'worker', slot: 'cl', release: 'v2' });
        await tick(old);
        expect(old.draining).toBe(false);
        // The next one launched and beat twice: drain.
        const up = await registry.register({ executorId: 'cl-new2', app: 'worker', slot: 'cl', release: 'v2' });
        await registry.heartbeat('cl-new2', up.launchedAt, true);
        await registry.heartbeat('cl-new2', up.launchedAt, true);
        await tick(old);
        expect(old.draining).toBe(true);
        expect(target.stopDispatch).toHaveBeenCalled();
        // It died: past the TTL, the old task resumes.
        await age('cl-new2', 181);
        await tick(old);
        expect(old.draining).toBe(false);
        expect(intake.resume).toHaveBeenCalledTimes(1);
        expect(target.resume).toHaveBeenCalledTimes(1);
        expect((await registry.live('worker', EXECUTOR_LIVE_TTL_MS)).find((r) => r.executorId === 'cl-old')!.drainingSince).toBeNull();
        expect(warns).toContainEqual(expect.objectContaining({ msg: 'drain.resumed' }));
        expect(exit).not.toHaveBeenCalled();
    });
});
