import { EXECUTOR_LIVE_TTL_MS, EXECUTOR_SELF_FENCE_MS, type ExecutorRegistry, type ExecutorRow } from '../../shared/persistence/executor-registry';
import { EcsTaskProtection, type TaskProtection } from './ecs-protection';
import { resolveExecutorIdentity, taskIdOfArn } from './executor-identity';
import { amqpIntake, DRAIN_MAX_MINUTES, type DrainTarget, ExecutorLifecycle, type ExecutorIdentity, executorLifecycleIdentity, MAINTENANCE_REFUSED_LOG_EVERY_MS } from './executor-lifecycle';

/**
 * One process's view of runtime_executors: rows keyed by id, a launch token per write, a clock the spec moves. A row is
 * started once a heartbeat said so, and ready to be drained for once a later heartbeat followed (startedInSlot).
 */
class FakeRegistry implements ExecutorRegistry {
    rows = new Map<string, ExecutorRow & { heartbeatAt: number; drainedAt: number | null; startedBeat: number | null }>();
    private seq = 0;
    constructor(private readonly clock: { t: number }) {}
    async register(e: { executorId: string; app: 'worker' | 'fleet'; slot: string; release: string }) {
        const launchedAt = String(++this.seq).padStart(6, '0');
        this.rows.set(e.executorId, { ...e, launchedAt, drainingSince: null, startedAt: null, heartbeatAt: this.clock.t, drainedAt: null, startedBeat: null });
        return { launchedAt };
    }
    private own(id: string, launchedAt: string) {
        const r = this.rows.get(id);
        return r && r.launchedAt === launchedAt ? r : undefined;
    }
    async heartbeat(id: string, launchedAt: string, started = false) {
        const r = this.own(id, launchedAt);
        if (!r) return false;
        r.heartbeatAt = this.clock.t;
        if (started && r.startedAt === null) {
            r.startedAt = String(this.clock.t);
            r.startedBeat = this.clock.t;
        }
        return true;
    }
    /** A task that launched and has beaten since: the shape of a newer task that is really up. */
    async up(e: { executorId: string; slot: string; release: string }) {
        const { launchedAt } = await this.register({ ...e, app: 'worker' });
        await this.heartbeat(e.executorId, launchedAt, true);
        this.clock.t += 1;
        await this.heartbeat(e.executorId, launchedAt, true);
        return launchedAt;
    }
    async markDraining(id: string, launchedAt: string) {
        const r = this.own(id, launchedAt);
        if (r) r.drainingSince ??= String(this.clock.t);
        return !!r;
    }
    async markDrained(id: string, launchedAt: string) {
        const r = this.own(id, launchedAt);
        if (r) r.drainedAt ??= this.clock.t;
        return !!r;
    }
    async undrain(id: string, launchedAt: string) {
        const r = this.own(id, launchedAt);
        if (r && r.drainedAt === null) r.drainingSince = null;
        return !!r && r.drainedAt === null;
    }
    async live(app: string, ttl: number) {
        return [...this.rows.values()].filter((r) => r.app === app && r.drainedAt === null && this.clock.t - r.heartbeatAt < ttl);
    }
    async isLive(id: string, ttl: number) {
        return (await this.live('worker', ttl)).some((r) => r.executorId === id);
    }
    async startedInSlot(app: string, slot: string, launchedAt: string, ttl: number) {
        return (await this.live(app, ttl))
            .filter((r) => r.slot === slot && r.startedBeat !== null && r.heartbeatAt > r.startedBeat)
            .sort((a, b) => b.launchedAt.localeCompare(a.launchedAt))
            .map((r) => ({ ...r, newer: r.launchedAt > launchedAt }));
    }
}

/** One heartbeat, then one drain step (production runs them on separate timers). */
const tick = async (l: ExecutorLifecycle) => {
    await l.beat();
    await l.drainTick();
};

function setup(identity: Partial<ExecutorIdentity> = {}, opts: { outstanding?: number[]; latest?: string; protection?: TaskProtection; intake?: any; clock?: () => number } = {}) {
    const clock = { t: 1_000_000 };
    const registry = new FakeRegistry(clock);
    const logs: any[] = [];
    const warns: any[] = [];
    const exit = jest.fn();
    const protection = opts.protection ?? { enable: jest.fn(async () => undefined), clear: jest.fn(async () => undefined) };
    const intake = opts.intake ?? { stop: jest.fn(async () => undefined), resume: jest.fn(async () => undefined), outstanding: jest.fn(() => 0) };
    const outstanding = [...(opts.outstanding ?? [0])];
    const target: jest.Mocked<DrainTarget> = {
        latestRelease: jest.fn(async () => opts.latest ?? 'v1'),
        stopTimers: jest.fn(),
        outstandingWork: jest.fn(async () => (outstanding.length > 1 ? outstanding.shift()! : outstanding[0])),
        stopDispatch: jest.fn(async () => undefined),
        resume: jest.fn(async () => undefined),
    };
    const id: ExecutorIdentity = { executorId: 'w-1', slot: 'w-1', release: 'v1', auto: false, ...identity };
    const lifecycle = new ExecutorLifecycle(registry, id, {
        drainMaxMs: DRAIN_MAX_MINUTES * 60_000,
        protection,
        intake,
        log: (f) => logs.push(f),
        warn: (f) => (warns.push(f), logs.push(f)),
        exit,
        ...(opts.clock ? { now: opts.clock } : { now: () => clock.t }),
    });
    /** register, start and stop the timers: the spec drives beat and drainTick itself. */
    const boot = async () => {
        await lifecycle.register();
        lifecycle.start(target);
        lifecycle.stop();
        // The beat start() sends at once, if any, has landed.
        await lifecycle.beat();
    };
    return { clock, registry, logs, warns, exit, protection, intake, target, lifecycle, boot };
}

describe('executor lifecycle: a fixed id is a record only', () => {
    it('a fixed id is its own slot: a newer launch of the same id takes the row over and no task ever drains', async () => {
        const t = setup();
        await t.boot();
        // The next release boots under the same fixed id (stop-then-start): one row per id.
        t.clock.t += 1_000;
        await t.registry.up({ executorId: 'w-1', slot: 'w-1', release: 'v2' });
        expect(t.registry.rows.size).toBe(1);
        // The old launch, were it still alive (an overlapping deploy), keeps running as before the table: it says so once
        // at warn, never exits, never drains, and its step fence never stops it.
        await tick(t.lifecycle);
        await tick(t.lifecycle);
        t.lifecycle.assertOwned();
        expect(t.target.stopTimers).not.toHaveBeenCalled();
        expect(t.intake.stop).not.toHaveBeenCalled();
        expect(t.exit).not.toHaveBeenCalled();
        expect(t.warns.filter((l) => l.msg === 'executor.superseded')).toEqual([{ msg: 'executor.superseded', executorId: 'w-1', release: 'v1' }]);
        expect(await t.lifecycle.maySweep()).toBe(true);
    });

    // Prod names the fixed id after the ECS service, which is the slot of an auto task: while switching, an auto row of a
    // newer release sits in the fixed id's "slot". A fixed id never drains, whatever shares its name.
    it('never drains for an auto task whose slot is its id', async () => {
        const t = setup({ executorId: 'runtime-worker', slot: 'runtime-worker' });
        await t.boot();
        t.clock.t += 1_000;
        await t.registry.up({ executorId: 'runtime-worker-0123', slot: 'runtime-worker', release: 'v2' });
        await tick(t.lifecycle);
        await tick(t.lifecycle);
        expect(t.lifecycle.draining).toBe(false);
        expect(t.intake.stop).not.toHaveBeenCalled();
        expect(t.target.stopDispatch).not.toHaveBeenCalled();
    });

    it('a registration that fails is logged at warn and the worker goes on without a row; the heartbeat stays idle', async () => {
        const t = setup();
        t.registry.register = jest.fn(async () => {
            throw new Error('connection refused');
        });
        const heartbeat = jest.spyOn(t.registry, 'heartbeat');
        await expect(t.lifecycle.register()).resolves.toBeUndefined();
        expect(t.warns).toEqual([expect.objectContaining({ msg: 'executor.register_failed', executorId: 'w-1', error: 'connection refused' })]);
        t.lifecycle.start(t.target);
        t.lifecycle.stop();
        await tick(t.lifecycle);
        expect(heartbeat).not.toHaveBeenCalled();
        expect(t.exit).not.toHaveBeenCalled();
        expect(await t.lifecycle.maySweep()).toBe(true);
    });

    it('heartbeats keep the row live and never drain without a newer row in the slot', async () => {
        const t = setup();
        await t.boot();
        for (let i = 0; i < 5; i++) {
            t.clock.t += 15_000;
            await tick(t.lifecycle);
        }
        expect((await t.lifecycle.liveRows()).map((r: any) => [r.executorId, r.release])).toEqual([['w-1', 'v1']]);
        expect(t.lifecycle.draining).toBe(false);
        expect(t.exit).not.toHaveBeenCalled();
        expect(await t.lifecycle.maySweep()).toBe(true);
    });

    it('a heartbeat gap past the TTL neither fences a fixed-id worker nor stops its maintenance (nobody recovers its workflows)', async () => {
        const t = setup();
        await t.boot();
        t.clock.t += EXECUTOR_LIVE_TTL_MS + 1;
        t.lifecycle.assertOwned();
        await tick(t.lifecycle);
        expect(t.exit).not.toHaveBeenCalled();
        expect(await t.lifecycle.maySweep()).toBe(true);
    });

    it('maintenance is not gated on the latest release, nor read from DBOS: a rollback whose setLatest failed still maintains', async () => {
        const t = setup({}, { latest: 'v2' });
        await t.boot();
        expect(await t.lifecycle.maySweep()).toBe(true);
        expect(t.target.latestRelease).not.toHaveBeenCalled();
        expect(t.logs.filter((l) => String(l.msg).startsWith('maintenance.'))).toEqual([]);
    });
});

describe('executor lifecycle: the maintenance gate with auto ids', () => {
    const auto = { executorId: 'svc-a', slot: 'svc', auto: true };

    it('an executor that is not the latest release refuses the tick, at warn, again every few minutes while it lasts, and says when it resumes', async () => {
        const t = setup(auto, { latest: 'v2' });
        await t.boot();
        const refused = () => t.warns.filter((l) => l.msg === 'maintenance.refused');
        expect(await t.lifecycle.maySweep()).toBe(false);
        expect(refused()).toEqual([{ msg: 'maintenance.refused', executorId: 'svc-a', release: 'v1', reason: 'not_latest', refusedForMs: 0 }]);
        // Every 15 s tick in between is quiet; the next warn comes once the interval has passed.
        for (let i = 0; i < 19; i++) {
            t.clock.t += 15_000;
            await tick(t.lifecycle);
            expect(await t.lifecycle.maySweep()).toBe(false);
        }
        expect(refused()).toHaveLength(1);
        t.clock.t += MAINTENANCE_REFUSED_LOG_EVERY_MS - 19 * 15_000;
        await tick(t.lifecycle);
        expect(await t.lifecycle.maySweep()).toBe(false);
        expect(refused()).toHaveLength(2);
        expect(refused()[1]).toMatchObject({ reason: 'not_latest', refusedForMs: MAINTENANCE_REFUSED_LOG_EVERY_MS });
        t.target.latestRelease.mockResolvedValue('v1');
        expect(await t.lifecycle.maySweep()).toBe(true);
        expect(t.logs).toContainEqual({ msg: 'maintenance.resumed', executorId: 'svc-a', refusedForMs: MAINTENANCE_REFUSED_LOG_EVERY_MS });
    });

    it('a new reason is said at once', async () => {
        const t = setup(auto, { latest: 'v2' });
        await t.boot();
        await t.lifecycle.maySweep();
        t.target.latestRelease.mockRejectedValue(new Error('db down'));
        await t.lifecycle.maySweep();
        expect(t.warns.filter((l) => l.msg === 'maintenance.refused').map((l) => l.reason)).toEqual(['not_latest', 'latest_unknown']);
    });

    it('a heartbeat gap stops maintenance before peers could read it as dead', async () => {
        const t = setup(auto);
        await t.boot();
        t.clock.t += EXECUTOR_SELF_FENCE_MS + 1;
        expect(await t.lifecycle.maySweep()).toBe(false);
        expect(t.warns).toContainEqual(expect.objectContaining({ msg: 'maintenance.refused', reason: 'heartbeat_stale' }));
    });

    it('a registration that fails stops the boot: peers would read the task as dead', async () => {
        const t = setup(auto);
        t.registry.register = jest.fn(async () => {
            throw new Error('connection refused');
        });
        await expect(t.lifecycle.register()).rejects.toThrow('connection refused');
    });

    it('another launch that took its row over fences it', async () => {
        const t = setup(auto);
        await t.boot();
        await t.registry.register({ executorId: 'svc-a', app: 'worker', slot: 'svc', release: 'v1' });
        await tick(t.lifecycle);
        expect(t.exit).toHaveBeenCalledWith(1);
        expect(t.warns).toContainEqual(expect.objectContaining({ msg: 'executor.fenced', reason: 'row_lost' }));
    });
});

describe('executor lifecycle: the heartbeat and the fence (auto ids)', () => {
    const auto = { executorId: 'svc-a', slot: 'svc', auto: true };
    afterEach(() => jest.useRealTimers());

    // Peers read a task as dead at EXECUTOR_LIVE_TTL_MS (3 min): it must have stopped itself before then.
    it('fences itself before a step once its last heartbeat is past the self-fence, a minute before peers read it dead', async () => {
        const t = setup(auto);
        await t.lifecycle.register();
        t.clock.t += EXECUTOR_SELF_FENCE_MS - 1;
        t.lifecycle.assertOwned();
        expect(t.exit).not.toHaveBeenCalled();
        t.clock.t += 2;
        t.lifecycle.assertOwned();
        expect(EXECUTOR_SELF_FENCE_MS).toBeLessThanOrEqual(EXECUTOR_LIVE_TTL_MS - 60_000);
        expect(t.exit).toHaveBeenCalledWith(1);
        expect(t.logs).toContainEqual(expect.objectContaining({ msg: 'executor.fenced', reason: 'heartbeat_gap' }));
    });

    it('a heartbeat that fails for longer than the self-fence fences on the heartbeat timer, with no step needed', async () => {
        const t = setup(auto);
        await t.boot();
        t.registry.heartbeat = jest.fn(async () => {
            throw new Error('timeout');
        });
        for (let i = 0; i < 10; i++) {
            t.clock.t += 15_000;
            await t.lifecycle.beat();
        }
        expect(t.exit).toHaveBeenCalledWith(1);
        expect(t.warns).toContainEqual(expect.objectContaining({ msg: 'executor.fenced', reason: 'heartbeat_gap' }));
    });

    // The fence counts from when the last beat that the database took was sent: the row's heartbeat_at is no older.
    it('a beat that answered late counts from when it was sent', async () => {
        const t = setup(auto);
        await t.boot();
        const realBeat = t.registry.heartbeat.bind(t.registry);
        t.registry.heartbeat = jest.fn(async (...a: any[]) => {
            const r = await (realBeat as any)(...a);
            t.clock.t += 4_000; // the answer took 4 s
            return r;
        });
        t.clock.t += 10_000;
        const sentAt = t.clock.t;
        await t.lifecycle.beat();
        t.registry.heartbeat = jest.fn(async () => {
            throw new Error('down');
        });
        t.clock.t = sentAt + EXECUTOR_SELF_FENCE_MS + 1;
        t.lifecycle.assertOwned();
        expect(t.exit).toHaveBeenCalledWith(1);
    });

    it('beats from registration, before start (a slow DBOS launch never lapses the row nor fences)', async () => {
        jest.useFakeTimers();
        const t = setup(auto, { clock: () => Date.now() });
        const heartbeat = jest.spyOn(t.registry, 'heartbeat');
        await t.lifecycle.register();
        await jest.advanceTimersByTimeAsync(EXECUTOR_LIVE_TTL_MS + 30_000);
        expect(heartbeat.mock.calls.length).toBeGreaterThanOrEqual(10);
        t.lifecycle.assertOwned();
        expect(t.exit).not.toHaveBeenCalled();
        t.lifecycle.stop();
    });

    it('a drain step that hangs never holds the heartbeat back', async () => {
        jest.useFakeTimers();
        const t = setup(auto, { clock: () => Date.now() });
        await t.lifecycle.register();
        t.lifecycle.start(t.target);
        t.target.outstandingWork.mockImplementation(() => new Promise(() => undefined));
        await t.registry.up({ executorId: 'svc-b', slot: 'svc', release: 'v2' });
        const heartbeat = jest.spyOn(t.registry, 'heartbeat');
        await jest.advanceTimersByTimeAsync(5 * 60_000);
        expect(heartbeat.mock.calls.length).toBeGreaterThanOrEqual(15);
        expect(t.exit).not.toHaveBeenCalled();
        // The hung call timed out and was said, at warn.
        expect(t.warns).toContainEqual(expect.objectContaining({ msg: 'drain.tick_failed' }));
        t.lifecycle.stop();
    });

    it('reads a monotonic clock by default: a wall clock jump never fences', async () => {
        let wall = Date.now();
        const spy = jest.spyOn(Date, 'now').mockImplementation(() => wall);
        try {
            const exit = jest.fn();
            const lifecycle = new ExecutorLifecycle(new FakeRegistry({ t: 0 }), { executorId: 'svc-a', slot: 'svc', release: 'v1', auto: true }, {
                drainMaxMs: 1,
                protection: { enable: async () => undefined, clear: async () => undefined },
                intake: { stop: async () => undefined, resume: async () => undefined, outstanding: () => 0 },
                log: () => undefined,
                exit,
            });
            await lifecycle.register();
            lifecycle.stop();
            wall += 60 * 60_000; // NTP steps the wall clock an hour ahead
            lifecycle.assertOwned();
            expect(exit).not.toHaveBeenCalled();
        } finally {
            spy.mockRestore();
        }
    });
});

describe('executor lifecycle: drain (auto ids, one per ECS task)', () => {
    const auto = (executorId: string) => ({ executorId, slot: 'svc', auto: true });

    it('drains for a newer task of another release: intake, timers and dispatch off at once, drained once nothing is left', async () => {
        const t = setup(auto('svc-a'), { outstanding: [3, 0] });
        await t.boot();
        t.clock.t += 1_000;
        await t.registry.up({ executorId: 'svc-b', slot: 'svc', release: 'v2' });
        await tick(t.lifecycle);
        expect(t.lifecycle.draining).toBe(true);
        expect(t.intake.stop).toHaveBeenCalled();
        expect(t.target.stopTimers).toHaveBeenCalled();
        // No new work from the moment it drains: dispatch off at once.
        expect(t.target.stopDispatch).toHaveBeenCalled();
        expect(t.lifecycle.drained).toBe(false);
        expect(await t.lifecycle.maySweep()).toBe(false);
        t.clock.t += 15_000;
        await tick(t.lifecycle);
        expect(t.lifecycle.drained).toBe(true);
        expect(t.protection.clear).toHaveBeenCalledTimes(1);
        // Drained reads as dead: the sweep of the newer task recovers or ends whatever is left.
        expect((await t.lifecycle.liveRows()).map((r: any) => r.executorId)).toEqual(['svc-b']);
        expect(t.logs).toContainEqual(expect.objectContaining({ msg: 'drain.done' }));
        expect(t.exit).not.toHaveBeenCalled();
    });

    // A draining row serves no release: the newer release's sweep moves that release's queued Runs from then on. Were the
    // row written first, this task could still dequeue a Run the sweep is moving.
    it('the row reads draining only once dispatch is off; while the dispatch stop fails it still reads serving', async () => {
        const t = setup(auto('svc-a'), { outstanding: [1] });
        const order: string[] = [];
        t.target.stopDispatch.mockImplementationOnce(async () => {
            order.push('dispatch_off_failed');
            throw new Error('busy');
        });
        await t.boot();
        await t.registry.up({ executorId: 'svc-b', slot: 'svc', release: 'v2' });
        const markDraining = jest.spyOn(t.registry, 'markDraining');
        await tick(t.lifecycle);
        expect(markDraining).not.toHaveBeenCalled();
        expect((await t.lifecycle.liveRows()).find((r) => r.executorId === 'svc-a')).toMatchObject({ serving: true });
        t.target.stopDispatch.mockImplementation(async () => void order.push('dispatch_off'));
        markDraining.mockImplementation(async (id, launchedAt) => (order.push('row_draining'), FakeRegistry.prototype.markDraining.call(t.registry, id, launchedAt)));
        t.clock.t += 15_000;
        await t.registry.heartbeat('svc-b', t.registry.rows.get('svc-b')!.launchedAt, true);
        await tick(t.lifecycle);
        expect(order.slice(0, 3)).toEqual(['dispatch_off_failed', 'dispatch_off', 'row_draining']);
        expect((await t.lifecycle.liveRows()).find((r) => r.executorId === 'svc-a')).toMatchObject({ serving: false });
    });

    it('a broker stop that fails does not keep the row serving once dispatch is off; the step is still retried', async () => {
        const t = setup(auto('svc-a'), { outstanding: [0] });
        t.intake.stop.mockRejectedValueOnce(new Error('channel closed'));
        await t.boot();
        await t.registry.up({ executorId: 'svc-b', slot: 'svc', release: 'v2' });
        await tick(t.lifecycle);
        expect((await t.lifecycle.liveRows()).find((r) => r.executorId === 'svc-a')).toMatchObject({ serving: false });
        expect(t.warns).toContainEqual(expect.objectContaining({ msg: 'drain.intake_stop_failed' }));
        // The failed step holds the count back until it succeeds.
        expect(t.lifecycle.drained).toBe(false);
        t.clock.t += 15_000;
        await t.registry.heartbeat('svc-b', t.registry.rows.get('svc-b')!.launchedAt, true);
        await tick(t.lifecycle);
        expect(t.intake.stop).toHaveBeenCalledTimes(2);
        expect(t.lifecycle.drained).toBe(true);
    });

    it('on done it stops dispatch, then counts again, and marks drained only if nothing came in meanwhile', async () => {
        const t = setup(auto('svc-a'), { outstanding: [0, 1, 0] });
        const order: string[] = [];
        t.target.stopDispatch.mockImplementation(async () => void order.push('dispatch_off'));
        t.target.outstandingWork.mockImplementation(async () => (order.push('count'), [0, 1, 0][order.filter((o) => o === 'count').length - 1] ?? 0));
        await t.boot();
        await t.registry.up({ executorId: 'svc-b', slot: 'svc', release: 'v2' });
        await tick(t.lifecycle);
        expect(t.lifecycle.drained).toBe(false);
        expect(order.slice(-3)).toEqual(['count', 'dispatch_off', 'count']);
        t.clock.t += 15_000;
        await tick(t.lifecycle);
        expect(t.lifecycle.drained).toBe(true);
    });

    it('once drained, a step fences the process: peers may recover whatever it still held', async () => {
        const t = setup(auto('svc-a'), { outstanding: [0] });
        await t.boot();
        await t.registry.up({ executorId: 'svc-b', slot: 'svc', release: 'v2' });
        await tick(t.lifecycle);
        expect(t.lifecycle.drained).toBe(true);
        expect(t.exit).not.toHaveBeenCalled();
        t.lifecycle.assertOwned();
        expect(t.exit).toHaveBeenCalledWith(1);
    });

    it('at the cap it lets its Runs go to the peers: fenced, protection cleared, drained, and the process exits', async () => {
        const t = setup(auto('svc-a'), { outstanding: [2] });
        await t.boot();
        await t.registry.up({ executorId: 'svc-b', slot: 'svc', release: 'v2' });
        await tick(t.lifecycle);
        for (let m = 0; m < 152 && !t.exit.mock.calls.length; m += 2) {
            t.clock.t += 2 * 60_000;
            // The newer task stays up.
            await t.registry.heartbeat('svc-b', t.registry.rows.get('svc-b')!.launchedAt, true);
            await tick(t.lifecycle);
        }
        expect(t.exit).toHaveBeenCalledWith(1);
        expect(t.lifecycle.drained).toBe(true);
        expect(t.registry.rows.get('svc-a')!.drainedAt).not.toBeNull();
        expect(t.protection.clear).toHaveBeenCalledTimes(1);
        expect(t.warns).toContainEqual(expect.objectContaining({ msg: 'drain.cap_reached', left: 2 }));
    });

    it('at the cap it says so before anything can exit it: a step that reaches the fence while the row is marked drained', async () => {
        const t = setup(auto('svc-a'), { outstanding: [2] });
        const order: string[] = [];
        t.exit.mockImplementation(() => void order.push('exit'));
        await t.boot();
        await t.registry.up({ executorId: 'svc-b', slot: 'svc', release: 'v2' });
        await tick(t.lifecycle);
        // A workflow step in flight reaches the fence whenever the drain counts or marks the row.
        t.target.outstandingWork.mockImplementation(async () => (t.lifecycle.assertOwned(), 2));
        const markDrained = t.registry.markDrained.bind(t.registry);
        jest.spyOn(t.registry, 'markDrained').mockImplementation(async (id, launchedAt) => {
            t.lifecycle.assertOwned();
            return markDrained(id, launchedAt);
        });
        t.warns.length = 0;
        const warn = t.warns.push.bind(t.warns);
        t.warns.push = (...items: any[]) => (items.forEach((i) => order.push(i.msg)), warn(...items));
        for (let m = 0; m < 152 && !order.includes('exit'); m += 2) {
            t.clock.t += 2 * 60_000;
            await t.registry.heartbeat('svc-b', t.registry.rows.get('svc-b')!.launchedAt, true);
            await tick(t.lifecycle);
        }
        expect(order[0]).toBe('drain.cap_reached');
        expect(order.indexOf('exit')).toBeGreaterThan(0);
        expect(t.warns).toContainEqual(expect.objectContaining({ msg: 'drain.cap_reached', left: 2 }));
    });

    it('the cap is checked before the count: a count that keeps failing cannot hold the task past it', async () => {
        const t = setup(auto('svc-a'));
        t.target.outstandingWork.mockRejectedValue(new Error('db down'));
        await t.boot();
        await t.registry.up({ executorId: 'svc-b', slot: 'svc', release: 'v2' });
        for (let m = 0; m <= 152 && !t.exit.mock.calls.length; m += 2) {
            await tick(t.lifecycle);
            t.clock.t += 2 * 60_000;
            // The newer task stays up.
            await t.registry.heartbeat('svc-b', t.registry.rows.get('svc-b')!.launchedAt, true);
        }
        expect(t.exit).toHaveBeenCalledWith(1);
        expect(t.warns).toContainEqual(expect.objectContaining({ msg: 'drain.cap_reached' }));
    });

    it('a drain step that keeps failing cannot hold the task past the cap either', async () => {
        const t = setup(auto('svc-a'), { outstanding: [1] });
        t.target.stopDispatch.mockRejectedValue(new Error('dispatch busy'));
        await t.boot();
        await t.registry.up({ executorId: 'svc-b', slot: 'svc', release: 'v2' });
        for (let m = 0; m <= 152 && !t.exit.mock.calls.length; m += 2) {
            await tick(t.lifecycle);
            t.clock.t += 2 * 60_000;
            await t.registry.heartbeat('svc-b', t.registry.rows.get('svc-b')!.launchedAt, true);
        }
        expect(t.exit).toHaveBeenCalledWith(1);
        expect(t.warns).toContainEqual(expect.objectContaining({ msg: 'drain.dispatch_stop_failed' }));
        expect(t.warns).toContainEqual(expect.objectContaining({ msg: 'drain.cap_reached' }));
    });

    it('a newer task of the same release never drains it (auto drains between releases), and same-release peers are said at warn once', async () => {
        const t = setup(auto('svc-a'), { outstanding: [1] });
        await t.boot();
        t.clock.t += 1_000;
        await t.registry.up({ executorId: 'svc-b', slot: 'svc', release: 'v1' });
        await tick(t.lifecycle);
        await tick(t.lifecycle);
        expect(t.lifecycle.draining).toBe(false);
        expect(t.intake.stop).not.toHaveBeenCalled();
        expect(t.target.stopDispatch).not.toHaveBeenCalled();
        expect(t.warns.filter((w) => w.msg === 'drain.same_release_peers')).toEqual([expect.objectContaining({ executorId: 'svc-a', release: 'v1', peers: ['svc-b'] })]);
    });

    // Desired count 2, then a deploy: both old tasks drain for the new release, the new ones never drain each other.
    it('with two tasks per release, older-release tasks drain and the newer release keeps both', async () => {
        const a = setup(auto('svc-a'), { outstanding: [1] });
        await a.boot();
        const reg = a.registry;
        await reg.up({ executorId: 'svc-b', slot: 'svc', release: 'v1' });
        await reg.up({ executorId: 'svc-c', slot: 'svc', release: 'v2' });
        await reg.up({ executorId: 'svc-d', slot: 'svc', release: 'v2' });
        await tick(a.lifecycle);
        expect(a.lifecycle.draining).toBe(true);
        // svc-c's view: svc-d is newer, of its own release.
        const cTarget = { ...a.target, stopDispatch: jest.fn(async () => undefined) };
        const c = new ExecutorLifecycle(reg, { executorId: 'svc-c', slot: 'svc', release: 'v2', auto: true }, {
            drainMaxMs: 1, protection: a.protection, intake: { stop: jest.fn(async () => undefined), resume: jest.fn(async () => undefined), outstanding: () => 0 }, log: () => undefined, exit: jest.fn(), now: () => a.clock.t,
        });
        (c as any).launchedAt = reg.rows.get('svc-c')!.launchedAt;
        (c as any).lastBeatAt = a.clock.t;
        c.start(cTarget);
        c.stop();
        await tick(c);
        expect(c.draining).toBe(false);
        expect(cTarget.stopDispatch).not.toHaveBeenCalled();
    });

    // A crash-looping deploy: the new task wrote its row (before DBOS launched) and died, or launched and died.
    it('never drains for a newer row that has not beaten since its start', async () => {
        const t = setup(auto('svc-a'));
        await t.boot();
        t.clock.t += 1_000;
        const { launchedAt } = await t.registry.register({ executorId: 'svc-b', app: 'worker', slot: 'svc', release: 'v2' });
        await t.registry.heartbeat('svc-b', launchedAt, false);
        await tick(t.lifecycle);
        expect(t.lifecycle.draining).toBe(false);
        // Started, but no beat after: still not.
        await t.registry.heartbeat('svc-b', launchedAt, true);
        await tick(t.lifecycle);
        expect(t.lifecycle.draining).toBe(false);
        t.clock.t += 15_000;
        await t.registry.heartbeat('svc-b', launchedAt, true);
        await tick(t.lifecycle);
        expect(t.lifecycle.draining).toBe(true);
    });

    it('resumes intake when the task it drained for dies before it is drained: consumers, dispatch, timers back, row no longer draining', async () => {
        const t = setup(auto('svc-a'), { outstanding: [2] });
        await t.boot();
        await t.registry.up({ executorId: 'svc-b', slot: 'svc', release: 'v2' });
        await tick(t.lifecycle);
        expect(t.lifecycle.draining).toBe(true);
        // svc-b stops beating; past the TTL it is dead.
        for (let i = 0; i < 13; i++) {
            t.clock.t += 15_000;
            await tick(t.lifecycle);
        }
        expect(t.lifecycle.draining).toBe(false);
        expect(t.lifecycle.drained).toBe(false);
        expect(t.intake.resume).toHaveBeenCalledTimes(1);
        expect(t.target.resume).toHaveBeenCalledTimes(1);
        expect(t.registry.rows.get('svc-a')!.drainingSince).toBeNull();
        expect(t.warns).toContainEqual(expect.objectContaining({ msg: 'drain.resumed', executorId: 'svc-a', newerExecutorId: 'svc-b' }));
        expect(await t.lifecycle.maySweep()).toBe(true);
        t.lifecycle.assertOwned();
        expect(t.exit).not.toHaveBeenCalled();
    });

    it('cancels the broker consumers again on every drain step: a reconnect re-attaches them', async () => {
        const amqp = { consumerTags: ['run'], cancelConsumer: jest.fn(async () => undefined), resumeConsumer: jest.fn(async () => 'run'), outstandingMessageProcessing: new Set() };
        const t = setup(auto('svc-a'), { outstanding: [1], intake: amqpIntake(amqp) });
        await t.boot();
        await t.registry.up({ executorId: 'svc-b', slot: 'svc', release: 'v2' });
        await tick(t.lifecycle);
        expect(amqp.cancelConsumer.mock.calls).toEqual([['run']]);
        // The broker connection dropped and came back: golevelup subscribed again under a new tag.
        amqp.consumerTags = ['run', 'amq.ctag-2'];
        t.clock.t += 15_000;
        await t.registry.heartbeat('svc-b', t.registry.rows.get('svc-b')!.launchedAt, true);
        await tick(t.lifecycle);
        expect((amqp.cancelConsumer.mock.calls as unknown as string[][]).map((c) => c[0])).toContain('amq.ctag-2');
    });

    it('a drain step that failed is done again next time, before the drain counts down', async () => {
        const t = setup(auto('svc-a'), { outstanding: [1] });
        await t.boot();
        await t.registry.up({ executorId: 'svc-b', slot: 'svc', release: 'v2' });
        const markDraining = jest.spyOn(t.registry, 'markDraining').mockRejectedValueOnce(new Error('db blip'));
        await tick(t.lifecycle);
        t.clock.t += 15_000;
        await t.registry.heartbeat('svc-b', t.registry.rows.get('svc-b')!.launchedAt, true);
        await tick(t.lifecycle);
        expect(markDraining).toHaveBeenCalledTimes(2);
        expect(t.intake.stop).toHaveBeenCalled();
        expect(t.target.stopDispatch).toHaveBeenCalled();
        expect(t.registry.rows.get('svc-a')!.drainingSince).not.toBeNull();
    });

    it('a broker or dispatch stop that fails is said at warn and tried again', async () => {
        const t = setup(auto('svc-a'), { outstanding: [1] });
        await t.boot();
        await t.registry.up({ executorId: 'svc-b', slot: 'svc', release: 'v2' });
        t.intake.stop.mockRejectedValueOnce(new Error('channel closed'));
        t.target.stopDispatch.mockRejectedValueOnce(new Error('busy'));
        await tick(t.lifecycle);
        expect(t.warns).toContainEqual(expect.objectContaining({ msg: 'drain.intake_stop_failed' }));
        expect(t.warns).toContainEqual(expect.objectContaining({ msg: 'drain.dispatch_stop_failed' }));
        t.clock.t += 15_000;
        await t.registry.heartbeat('svc-b', t.registry.rows.get('svc-b')!.launchedAt, true);
        await tick(t.lifecycle);
        expect(t.intake.stop.mock.calls.length).toBeGreaterThanOrEqual(2);
        expect(t.target.stopDispatch.mock.calls.length).toBeGreaterThanOrEqual(2);
    });

    it('a row it no longer owns when marking draining or drained fences it', async () => {
        const t = setup(auto('svc-a'), { outstanding: [1] });
        await t.boot();
        await t.registry.up({ executorId: 'svc-b', slot: 'svc', release: 'v2' });
        jest.spyOn(t.registry, 'markDraining').mockResolvedValue(false);
        await t.lifecycle.drainTick();
        expect(t.exit).toHaveBeenCalledWith(1);
        expect(t.warns).toContainEqual(expect.objectContaining({ msg: 'executor.fenced', reason: 'row_lost' }));
    });

    it('another slot never drains it', async () => {
        const t = setup(auto('svc-a'));
        await t.boot();
        await t.registry.up({ executorId: 'other-b', slot: 'other', release: 'v2' });
        await tick(t.lifecycle);
        expect(t.lifecycle.draining).toBe(false);
    });
});

describe('ECS task protection', () => {
    const answer = (body: unknown, status = 200) => ({ ok: status < 300, status, text: async () => JSON.stringify(body) });
    const held = { protection: { ExpirationDate: '2026-12-18T10:00:00Z', ProtectionEnabled: true, TaskArn: 'arn:aws:ecs:us-east-1:1:task/c/t' } };

    it('off (a fixed id, or outside ECS): no call at all', async () => {
        const fetchImpl = jest.fn();
        const p = new EcsTaskProtection(undefined, () => undefined, () => undefined, fetchImpl as any);
        await p.enable(20);
        await p.clear();
        expect(fetchImpl).not.toHaveBeenCalled();
    });

    it('on puts the protection state through the agent', async () => {
        const logs: any[] = [];
        const fetchImpl = jest.fn(async () => answer(held));
        const p = new EcsTaskProtection({ agentUri: 'http://agent' }, (f) => logs.push(f), () => undefined, fetchImpl as any);
        await p.enable(20);
        await p.clear();
        expect(fetchImpl.mock.calls.map((c: any[]) => [c[0], c[1].method, JSON.parse(c[1].body)])).toEqual([
            ['http://agent/task-protection/v1/state', 'PUT', { ProtectionEnabled: true, ExpiresInMinutes: 20 }],
            ['http://agent/task-protection/v1/state', 'PUT', { ProtectionEnabled: false }],
        ]);
        expect(logs.map((l) => l.msg)).toEqual(['drain.protection_held', 'drain.protection_cleared']);
    });

    it('AccessDenied (no ecs:UpdateTaskProtection yet) warns once per reason and never throws', async () => {
        const warns: any[] = [];
        const denied = { requestID: 'r', error: { Arn: 'arn:aws:ecs:us-east-1:1:task/c/t', Code: 'AccessDeniedException', Message: 'User: arn:aws:sts::1:assumed-role/x is not authorized' } };
        const fetchImpl = jest.fn(async () => answer(denied, 400));
        const p = new EcsTaskProtection({ agentUri: 'http://agent' }, () => undefined, (f) => warns.push(f), fetchImpl as any);
        await expect(p.enable(20)).resolves.toBeUndefined();
        await expect(p.enable(20)).resolves.toBeUndefined();
        await expect(p.clear()).resolves.toBeUndefined();
        expect(fetchImpl).toHaveBeenCalledTimes(3);
        expect(warns).toEqual([{ msg: 'drain.protection_failed', enabled: true, reason: 'AccessDeniedException' }]);
        expect(JSON.stringify(warns)).not.toContain('assumed-role');
        // A new reason is said once too: a failure body under 200, a throttle, the agent down, a bare HTTP error.
        fetchImpl.mockImplementationOnce(async () => answer({ failure: { Arn: 'a', Detail: null, Reason: 'TASK_NOT_VALID' } }));
        fetchImpl.mockImplementationOnce(async () => answer({ error: { Code: 'ThrottlingException', Message: 'Rate exceeded' } }, 400));
        fetchImpl.mockImplementationOnce(async () => { throw Object.assign(new Error('down'), { name: 'TimeoutError' }); });
        fetchImpl.mockImplementationOnce(async () => ({ ok: false, status: 503, text: async () => 'Service Unavailable' }));
        fetchImpl.mockImplementationOnce(async () => { throw Object.assign(new Error('down'), { name: 'TimeoutError' }); });
        for (let i = 0; i < 5; i++) await expect(p.enable(20)).resolves.toBeUndefined();
        expect(warns.map((w) => w.reason)).toEqual(['AccessDeniedException', 'TASK_NOT_VALID', 'ThrottlingException', 'TimeoutError', 'http_503']);
    });

    it('a denied protection never blocks the drain: it still ends drained', async () => {
        const warns: any[] = [];
        const denied = new EcsTaskProtection({ agentUri: 'http://agent' }, () => undefined, (f) => warns.push(f), (async () => answer({ error: { Code: 'AccessDeniedException' } }, 400)) as any);
        const t = setup({ executorId: 'svc-a', slot: 'svc', auto: true }, { outstanding: [0], protection: denied });
        await t.boot();
        t.clock.t += 1_000;
        await t.registry.up({ executorId: 'svc-b', slot: 'svc', release: 'v2' });
        await tick(t.lifecycle);
        expect(t.lifecycle.drained).toBe(true);
        expect(t.exit).not.toHaveBeenCalled();
        expect(t.logs).toContainEqual(expect.objectContaining({ msg: 'drain.done' }));
        // Held at start, cleared at the end: both denied, said once.
        expect(warns).toEqual([expect.objectContaining({ msg: 'drain.protection_failed', reason: 'AccessDeniedException' })]);
    });
});

describe('executor lifecycle identity', () => {
    it('auto takes the slot resolved from the task metadata, never the executor id', () => {
        expect(executorLifecycleIdentity({ releaseVersion: 'v1', executorId: 'svc-0123', executorAuto: { metadataUri: 'http://m', slot: 'svc' } })).toEqual({ executorId: 'svc-0123', slot: 'svc', release: 'v1', auto: true });
    });

    it('auto whose slot was not resolved is refused instead of making every task its own slot', () => {
        expect(() => executorLifecycleIdentity({ releaseVersion: 'v1', executorAuto: { metadataUri: 'http://m' } })).toThrow(/not resolved/);
        expect(() => executorLifecycleIdentity({ releaseVersion: 'v1', executorId: 'svc-0123', executorAuto: { metadataUri: 'http://m' } })).toThrow(/not resolved/);
    });

    it('a fixed id is its own slot (drain inert), and no id is local', () => {
        expect(executorLifecycleIdentity({ releaseVersion: 'v1', executorId: 'runtime-worker-0' })).toEqual({ executorId: 'runtime-worker-0', slot: 'runtime-worker-0', release: 'v1', auto: false });
        expect(executorLifecycleIdentity({ releaseVersion: 'development' })).toMatchObject({ executorId: 'local', slot: 'local' });
    });
});

describe('auto executor id', () => {
    const config = (auto?: { metadataUri: string }) => ({ releaseVersion: 'v1', ...(auto ? { executorAuto: auto } : { executorId: 'fixed-1' }) }) as any;
    const arn = 'arn:aws:ecs:us-east-1:123456789012:task/cluster-a/0123456789abcdef0123456789abcdef';
    const metadata = (body: unknown) => jest.fn(async () => ({ ok: true, json: async () => body }));

    it('a fixed id is left as it is, with no metadata read', async () => {
        const fetchImpl = jest.fn();
        expect(await resolveExecutorIdentity(config(), fetchImpl as any)).toMatchObject({ executorId: 'fixed-1' });
        expect(fetchImpl).not.toHaveBeenCalled();
    });

    it('auto is <ServiceName>-<task id> from the task metadata, and the slot is the service name', async () => {
        const fetchImpl = metadata({ TaskARN: arn, ServiceName: 'runtime-worker', Family: 'runtime-worker-task' });
        const out = await resolveExecutorIdentity(config({ metadataUri: 'http://169.254.170.2/v4/x' }), fetchImpl as any);
        expect(out.executorId).toBe('runtime-worker-0123456789abcdef0123456789abcdef');
        expect(out.executorAuto).toEqual({ metadataUri: 'http://169.254.170.2/v4/x', slot: 'runtime-worker' });
        expect((fetchImpl.mock.calls[0] as any[])[0]).toBe('http://169.254.170.2/v4/x/task');
        expect(executorLifecycleIdentity(out)).toMatchObject({ slot: 'runtime-worker', auto: true });
    });

    it('refuses to boot without a ServiceName (a task outside a service, or an older EC2 agent)', async () => {
        const auto = { metadataUri: 'http://m' };
        await expect(resolveExecutorIdentity(config(auto), metadata({ TaskARN: arn, Family: 'runtime-worker-task' }) as any)).rejects.toThrow(/no ServiceName/);
        await expect(resolveExecutorIdentity(config(auto), metadata({ TaskARN: arn, ServiceName: '' }) as any)).rejects.toThrow(/no ServiceName/);
        await expect(resolveExecutorIdentity(config(auto), metadata({ TaskARN: arn, ServiceName: 7 }) as any)).rejects.toThrow(/no ServiceName/);
    });

    it('refuses to boot on a ServiceName that cannot make an executor id', async () => {
        const auto = { metadataUri: 'http://m' };
        await expect(resolveExecutorIdentity(config(auto), metadata({ TaskARN: arn, ServiceName: 'svc/x' }) as any)).rejects.toThrow(/ServiceName must be 1-91/);
        await expect(resolveExecutorIdentity(config(auto), metadata({ TaskARN: arn, ServiceName: 's'.repeat(92) }) as any)).rejects.toThrow(/ServiceName must be 1-91/);
        await expect(resolveExecutorIdentity(config(auto), metadata({ TaskARN: arn, ServiceName: '-svc' }) as any)).rejects.toThrow(/ServiceName must be 1-91/);
        const longest = await resolveExecutorIdentity(config(auto), metadata({ TaskARN: arn, ServiceName: 's'.repeat(91) }) as any);
        expect(longest.executorId!.length).toBe(124);
    });

    it('refuses to boot when the metadata cannot give a task id', async () => {
        const auto = { metadataUri: 'http://m' };
        await expect(resolveExecutorIdentity(config(auto), jest.fn(async () => ({ ok: false, status: 500 })) as any)).rejects.toThrow(/answered 500/);
        await expect(resolveExecutorIdentity(config(auto), metadata({ ServiceName: 'svc' }) as any)).rejects.toThrow(/no TaskARN/);
        expect(() => taskIdOfArn('arn:aws:ecs:r:1:task/c/id with spaces')).toThrow(/not an ECS task id/);
    });
});

describe('broker intake', () => {
    it('cancels every consumer and counts the deliveries still being handled', async () => {
        const amqp = { consumerTags: ['run', 'control'], cancelConsumer: jest.fn(async () => undefined), resumeConsumer: jest.fn(async (tag: string) => tag), outstandingMessageProcessing: new Set([1]) };
        const intake = amqpIntake(amqp);
        await intake.stop();
        expect(amqp.cancelConsumer.mock.calls).toEqual([['run'], ['control']]);
        expect(intake.outstanding()).toBe(1);
    });

    // The worker's subscriptions take broker-made tags: a reconnect subscribes again under new ones.
    it('cancels a consumer once however often it is asked, a re-attached one again, and resumes only what it cancelled', async () => {
        const amqp = {
            consumerTags: ['amq.ctag-1', 'amq.ctag-2'],
            cancelConsumer: jest.fn(async () => undefined),
            resumeConsumer: jest.fn(async (tag: string) => `${tag}-r`),
            outstandingMessageProcessing: new Set(),
        };
        const intake = amqpIntake(amqp);
        await intake.stop();
        await intake.stop();
        expect(amqp.cancelConsumer).toHaveBeenCalledTimes(2);
        // A reconnect: the first subscription is back under a new tag, active.
        amqp.consumerTags = ['amq.ctag-3', 'amq.ctag-2'];
        await intake.stop();
        expect((amqp.cancelConsumer.mock.calls as unknown as string[][]).map((c) => c[0])).toEqual(['amq.ctag-1', 'amq.ctag-2', 'amq.ctag-3']);
        // A subscription that came back after the last stop is not resumed (it is active: resuming would subscribe twice).
        amqp.consumerTags = ['amq.ctag-3', 'amq.ctag-2', 'amq.ctag-4'];
        await intake.resume();
        expect((amqp.resumeConsumer.mock.calls as unknown as string[][]).map((c) => c[0])).toEqual(['amq.ctag-3', 'amq.ctag-2']);
        amqp.consumerTags = ['amq.ctag-3-r', 'amq.ctag-2-r', 'amq.ctag-4'];
        await intake.stop();
        expect(amqp.cancelConsumer).toHaveBeenCalledTimes(6);
    });
});
