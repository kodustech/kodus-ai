import { DBOS } from '@dbos-inc/dbos-sdk';

import { type ExecutorRegistry, type ExecutorRow } from '../../shared/persistence/executor-registry';
import { DRAIN_MAX_MINUTES, ExecutorLifecycle } from '../drain/executor-lifecycle';
import { FORK_GATE_WORKFLOW, RUN_WORKFLOW, RunEngineService } from './run-engine.service';

// RUNTIME_EXECUTOR_ID=@auto, a deploy from v1 to v2 in one slot: the v1 task drains while the v2 task sweeps. DBOS rewinds
// only a workflow that ended, so a workflow two processes both cancel and rewind can end up with one of them refused
// (and the sweep then ends the Run as the deploy's), or with a Run the new task already started rewound to step 0.
// Every workflow has one mover: the v2 sweep.

type Wf = { workflowID: string; workflowName: string; status: string; applicationVersion: string; executorId: string; createdAt: number };

/** DBOS's workflow table as both processes see it: listings are snapshots, a rewind is refused unless the workflow ended. */
function fakeDbos(initial: Wf[]) {
    const table = new Map(initial.map((w) => [w.workflowID, { ...w }]));
    const calls: Array<[string, string]> = [];
    const statuses = (s: unknown) => (s === undefined ? undefined : Array.isArray(s) ? s : [s]);
    jest.spyOn(DBOS, 'listWorkflows').mockImplementation(async (input: any) =>
        [...table.values()]
            .filter((w) => !input.workflowIDs || input.workflowIDs.includes(w.workflowID))
            .filter((w) => !statuses(input.status) || statuses(input.status)!.includes(w.status))
            .filter((w) => !input.applicationVersion || w.applicationVersion === input.applicationVersion)
            .filter((w) => !input.executorId || w.executorId === input.executorId)
            .filter((w) => !input.workflowName || w.workflowName === input.workflowName)
            .map((w) => ({ ...w })) as any,
    );
    jest.spyOn(DBOS, 'getWorkflowStatus').mockImplementation(async (id: string) => (table.has(id) ? ({ ...table.get(id)! } as any) : null));
    jest.spyOn(DBOS, 'cancelWorkflow').mockImplementation(async (id: string) => {
        calls.push(['cancel', id]);
        table.get(id)!.status = 'CANCELLED';
    });
    jest.spyOn(DBOS, 'rewindWorkflow').mockImplementation(async (id: string, opts: any) => {
        calls.push(['rewind', id]);
        const w = table.get(id)!;
        if (!['CANCELLED', 'ERROR', 'SUCCESS'].includes(w.status)) throw new Error(`workflow ${id} is ${w.status}, not terminal`);
        Object.assign(w, { status: 'ENQUEUED', applicationVersion: opts.applicationVersion });
        return { workflowID: id } as any;
    });
    jest.spyOn(DBOS, 'recoverWorkflows').mockImplementation(async (ids: string[]) => {
        for (const w of table.values()) if (w.status === 'PENDING' && ids.includes(w.executorId)) w.status = 'ENQUEUED';
        return [] as any;
    });
    jest.spyOn(DBOS, 'deactivateEventReceivers').mockResolvedValue(undefined as any);
    return { table, calls };
}

/** runtime_executors in memory: started rows of a slot, draining and drained as the real table. */
class Rows implements ExecutorRegistry {
    rows = new Map<string, ExecutorRow & { drainedAt?: boolean; beats: number }>();
    private seq = 0;
    async register(e: { executorId: string; app: 'worker' | 'fleet'; slot: string; release: string }) {
        const launchedAt = String(++this.seq).padStart(6, '0');
        this.rows.set(e.executorId, { ...e, launchedAt, drainingSince: null, startedAt: null, beats: 0 });
        return { launchedAt };
    }
    private own(id: string, launchedAt: string) {
        const r = this.rows.get(id);
        return r && r.launchedAt === launchedAt ? r : undefined;
    }
    async heartbeat(id: string, launchedAt: string, started = false) {
        const r = this.own(id, launchedAt);
        if (r && started) {
            r.startedAt ??= 'started';
            r.beats++;
        }
        return !!r;
    }
    async markDraining(id: string, launchedAt: string) {
        const r = this.own(id, launchedAt);
        if (r) r.drainingSince ??= 'now';
        return !!r;
    }
    async markDrained(id: string, launchedAt: string) {
        const r = this.own(id, launchedAt);
        if (r) r.drainedAt = true;
        return !!r;
    }
    async undrain(id: string, launchedAt: string) {
        const r = this.own(id, launchedAt);
        if (r && !r.drainedAt) r.drainingSince = null;
        return !!r && !r.drainedAt;
    }
    async live(app: string) {
        return [...this.rows.values()].filter((r) => r.app === app && !r.drainedAt);
    }
    async isLive(id: string) {
        return (await this.live('worker')).some((r) => r.executorId === id);
    }
    async startedInSlot(app: string, slot: string, launchedAt: string) {
        return (await this.live(app)).filter((r) => r.slot === slot && r.beats >= 2).map((r) => ({ ...r, newer: r.launchedAt > launchedAt }));
    }
}

describe('drain and sweep across a deploy (auto ids): one mover per workflow', () => {
    afterEach(() => jest.restoreAllMocks());
    const now = new Date('2026-12-18T12:00:00Z');
    const live = (runId: string, state: string) => ({ runId, organizationId: 'org-a', state, requestedAt: now.toISOString(), bootingAt: now.toISOString() });
    const wf = (workflowID: string, workflowName: string, status: string, executorId = 'svc-a'): Wf => ({ workflowID, workflowName, status, applicationVersion: 'v1', executorId, createdAt: now.getTime() });

    async function deploy(workflows: Wf[], runs: ReturnType<typeof live>[]) {
        const dbos = fakeDbos(workflows);
        const projection = { listLive: async () => runs, get: async (id: string) => runs.find((r) => r.runId === id) ?? null };
        const registry = new Rows();
        const quiet = { log: () => undefined, warn: () => undefined };
        const engine = (release: string, executorId: string) =>
            new RunEngineService({ sweeper: false, releaseVersion: release, executorId } as any, {} as any, projection as any, {} as any, {} as any, {} as any);
        const v1 = engine('v1', 'svc-a');
        const v2 = engine('v2', 'svc-b');
        jest.spyOn(v1, 'stopTimers').mockImplementation(() => undefined);
        const old = new ExecutorLifecycle(registry, { executorId: 'svc-a', slot: 'svc', release: 'v1', auto: true }, {
            drainMaxMs: DRAIN_MAX_MINUTES * 60_000,
            protection: { enable: async () => undefined, clear: async () => undefined },
            intake: { stop: async () => undefined, resume: async () => undefined, outstanding: () => 0 },
            ...quiet,
            exit: () => undefined,
            now: () => 0,
        });
        await old.register();
        old.start(v1);
        old.stop();
        const { launchedAt } = await registry.register({ executorId: 'svc-b', app: 'worker', slot: 'svc', release: 'v2' });
        await registry.heartbeat('svc-b', launchedAt, true);
        await registry.heartbeat('svc-b', launchedAt, true);
        // The v2 task's view of the rows; `between` runs after the sweep listed the workflows and before it reads the rows.
        let between: () => Promise<void> = async () => undefined;
        const liveRows = async () => {
            await between();
            return (await registry.live('worker')).map((r) => ({ executorId: r.executorId, release: r.release, serving: r.drainingSince === null }));
        };
        (v2 as any).executors = { identity: { auto: true }, liveRows, isLive: (id: string) => registry.isLive(id), maySweep: async () => true, assertOwned: () => undefined };
        const stop = jest.spyOn(v2, 'stop').mockResolvedValue(undefined as any);
        return { dbos, registry, old, v1, v2, stop, setBetween: (fn: () => Promise<void>) => (between = fn) };
    }

    const count = (calls: Array<[string, string]>, op: string, id: string) => calls.filter(([o, i]) => o === op && i === id).length;

    it('the old task drains between the sweep listing and its row read: its queued Run and its fork gate are each moved once, nothing ended', async () => {
        const t = await deploy([wf('run-q', RUN_WORKFLOW, 'ENQUEUED'), wf('run-g', FORK_GATE_WORKFLOW, 'PENDING')], [live('run-q', 'queued'), live('run-g', 'awaiting_approval')]);
        t.setBetween(async () => {
            t.setBetween(async () => undefined);
            await t.old.drainTick();
        });
        await t.v2.sweep(now);
        expect(t.old.drained).toBe(true);
        for (const id of ['run-q', 'run-g']) {
            expect([id, count(t.dbos.calls, 'cancel', id), count(t.dbos.calls, 'rewind', id)]).toEqual([id, 1, 1]);
            expect(t.dbos.table.get(id)).toMatchObject({ status: 'ENQUEUED', applicationVersion: 'v2' });
        }
        expect(t.stop).not.toHaveBeenCalled();
    });

    it('the drain itself never cancels nor rewinds: a draining task moves nothing, and a fork gate does not keep it up', async () => {
        const t = await deploy([wf('run-q', RUN_WORKFLOW, 'ENQUEUED'), wf('run-g', FORK_GATE_WORKFLOW, 'PENDING'), wf('run-p', RUN_WORKFLOW, 'PENDING')], [live('run-q', 'queued'), live('run-g', 'awaiting_approval'), live('run-p', 'testing')]);
        await t.old.drainTick();
        expect(t.old.draining).toBe(true);
        expect(t.dbos.calls).toEqual([]);
        // Only the Run it is running counts.
        expect(await t.v1.outstandingWork()).toBe(1);
        t.dbos.table.get('run-p')!.status = 'SUCCESS';
        await t.old.drainTick();
        expect(t.old.drained).toBe(true);
        // The v2 sweep then moves the queued Run and the gate, once each.
        await t.v2.sweep(now);
        expect(t.dbos.calls.filter(([op]) => op === 'cancel').map(([, id]) => id).sort()).toEqual(['run-g', 'run-q']);
        expect(t.stop).not.toHaveBeenCalled();
    });

    it('a queued Run the old task dequeued after the sweep listed it, before its row read draining, is left to it', async () => {
        const t = await deploy([wf('run-q', RUN_WORKFLOW, 'ENQUEUED')], [live('run-q', 'queued')]);
        t.setBetween(async () => {
            t.setBetween(async () => undefined);
            // The old task's dispatch dequeued it just before it stopped; the row reads draining only after that.
            t.dbos.table.get('run-q')!.status = 'PENDING';
            await t.old.drainTick();
        });
        await t.v2.sweep(now);
        expect(t.old.draining).toBe(true);
        expect(t.dbos.calls).toEqual([]);
        expect(t.stop).not.toHaveBeenCalled();
    });
});
