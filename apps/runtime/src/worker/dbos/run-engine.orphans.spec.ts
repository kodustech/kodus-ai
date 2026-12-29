import { DBOS } from '@dbos-inc/dbos-sdk';

import { InMemoryDistributedLocks } from '../../shared/persistence/testing';
import { FORK_GATE_WORKFLOW, OTHER_RELEASE_REASON, RUN_QUEUE, RUN_WORKFLOW, RunEngineService } from './run-engine.service';

// The sweep ends or moves a Run workflow only when it is an orphan: the executor that runs it has no live row in
// runtime.runtime_executors for the workflow's release (heartbeat older than 3 min, or drained), and, for a queued one,
// no live executor of its release would dequeue it. Live rows are keyed on (executor id, release), and read only with
// RUNTIME_EXECUTOR_ID=@auto. Today every worker keeps one fixed id across releases, and the sweep keeps the rule from
// before the table: only this release is served.
describe('sweep: orphans of a dead executor', () => {
    afterEach(() => jest.restoreAllMocks());
    /** RUNTIME_EXECUTOR_ID=@auto (the live rows decide) or a fixed id (they are never read). */
    let auto = false;
    const withAutoIds = () => {
        beforeEach(() => (auto = true));
        afterEach(() => (auto = false));
    };
    const now = new Date('2026-12-17T12:00:00Z');
    const run = (state: string, runId = 'run-a') => ({ runId, organizationId: 'org-a', state, requestedAt: now.toISOString(), bootingAt: now.toISOString() });
    const wf = (o: { id?: string; name?: string; status: string; version: string; executor: string }) => ({
        workflowID: o.id ?? 'run-a', workflowName: o.name ?? RUN_WORKFLOW, status: o.status, applicationVersion: o.version, executorId: o.executor, createdAt: now.getTime(),
    });

    /** This worker: fixed id w-1 on release v2 (today's prod shape), with the given live rows (its own included or not). */
    function engineWith(live: any[], workflows: any[], liveRows: Array<{ executorId: string; release: string; serving?: boolean }>, config: any = {}) {
        const statuses = (s: unknown) => (Array.isArray(s) ? s : [s]);
        const list = jest.spyOn(DBOS, 'listWorkflows').mockImplementation(async (input: any) =>
            workflows.filter((w) => (input.workflowIDs ? input.workflowIDs.includes(w.workflowID) : true) && statuses(input.status).includes(w.status)),
        );
        // Read again right before a queued orphan is moved (auto): as listed.
        jest.spyOn(DBOS, 'getWorkflowStatus').mockImplementation(async (id: string) => ({ ...(workflows.find((w) => w.workflowID === id) ?? {}) }) as any);
        const cancel = jest.spyOn(DBOS, 'cancelWorkflow').mockResolvedValue(undefined as any);
        const rewind = jest.spyOn(DBOS, 'rewindWorkflow').mockResolvedValue({ workflowID: 'run-a' } as any);
        const recover = jest.spyOn(DBOS, 'recoverWorkflows').mockResolvedValue([] as any);
        const projection = { listLive: async () => live, get: async (id: string) => live.find((r) => r.runId === id) ?? null };
        const engine = new RunEngineService({ sweeper: false, releaseVersion: 'v2', executorId: 'w-1', ...config } as any, {} as any, projection as any, {} as any, {} as any, {} as any);
        // The worker's executor lifecycle (worker/drain): only what the sweep reads of it.
        const rows = () => liveRows.map((r) => ({ serving: true, ...r }));
        const readLive = jest.fn(async () => rows());
        const isLive = jest.fn(async (id: string) => rows().some((r) => r.executorId === id));
        (engine as any).executors = { identity: { auto }, liveRows: readLive, isLive, maySweep: async () => true, assertOwned: () => undefined };
        const stop = jest.spyOn(engine, 'stop').mockResolvedValue(undefined as any);
        return { engine, stop, cancel, rewind, recover, readLive, isLive, list };
    }

    describe('today: one worker, a fixed id, a deploy stops the old release before the new one starts', () => {
        // The new release upserted the shared id w-1 under v2: the v1 workflows of w-1 have no live (w-1, v1) row.
        const today = [{ executorId: 'w-1', release: 'v2' }];

        it('a PENDING Run workflow of the previous release is ended as today, never recovered', async () => {
            const t = engineWith([run('testing')], [wf({ status: 'PENDING', version: 'v1', executor: 'w-1' })], today);
            await t.engine.sweep(now);
            expect(t.recover).not.toHaveBeenCalled();
            expect(t.stop).toHaveBeenCalledTimes(1);
            expect(t.stop.mock.calls[0].slice(1)).toEqual(['errored', OTHER_RELEASE_REASON]);
        });

        it.each(['ENQUEUED', 'DELAYED'])('a %s Run of the previous release that never booted moves to this release, as today', async (status) => {
            const t = engineWith([run('queued')], [wf({ status, version: 'v1', executor: 'w-1' })], today);
            await t.engine.sweep(now);
            expect(t.stop).not.toHaveBeenCalled();
            expect(t.rewind).toHaveBeenCalledWith('run-a', { startStep: 0, applicationVersion: 'v2', queueName: RUN_QUEUE, queuePartitionKey: 'org-a' });
        });

        it("a fork's gate of the previous release moves to this release, as today", async () => {
            const t = engineWith([run('awaiting_approval')], [wf({ name: FORK_GATE_WORKFLOW, status: 'PENDING', version: 'v1', executor: 'w-1' })], today);
            await t.engine.sweep(now);
            expect(t.stop).not.toHaveBeenCalled();
            expect(t.rewind).toHaveBeenCalledWith('run-a', { startStep: 0, applicationVersion: 'v2' });
            expect(t.recover).not.toHaveBeenCalled();
        });

        it("this release's own workflows are left running", async () => {
            for (const status of ['PENDING', 'ENQUEUED', 'DELAYED']) {
                const t = engineWith([run('testing')], [wf({ status, version: 'v2', executor: 'w-1' })], today);
                await t.engine.sweep(now);
                expect(t.stop).not.toHaveBeenCalled();
                expect(t.rewind).not.toHaveBeenCalled();
                expect(t.recover).not.toHaveBeenCalled();
                jest.restoreAllMocks();
            }
        });

        // The first deploy of the liveness table: the previous release never wrote a row, so its executor reads as dead.
        it('workflows of an executor that never wrote a liveness row are orphans of a dead executor', async () => {
            const t = engineWith([run('testing')], [wf({ status: 'PENDING', version: 'v1', executor: 'w-1' })], []);
            await t.engine.sweep(now);
            expect(t.recover).not.toHaveBeenCalled();
            expect(t.stop.mock.calls[0].slice(1)).toEqual(['errored', OTHER_RELEASE_REASON]);
        });

        // A heartbeat this worker missed must never make it sweep its own Runs.
        it('its own workflows are never orphans, even when its row is missing from the live rows', async () => {
            const t = engineWith([run('testing')], [wf({ status: 'PENDING', version: 'v2', executor: 'w-1' })], []);
            await t.engine.sweep(now);
            expect(t.stop).not.toHaveBeenCalled();
            expect(t.recover).not.toHaveBeenCalled();
        });
    });

    describe('a fixed id never reads the live rows: the sweep is the one from before the table', () => {
        it("another executor id's PENDING Run of this release is left running, whatever the live rows say", async () => {
            const t = engineWith([run('testing')], [wf({ status: 'PENDING', version: 'v2', executor: 'w-7' })], [{ executorId: 'w-1', release: 'v2' }]);
            await t.engine.sweep(now);
            expect(t.readLive).not.toHaveBeenCalled();
            expect(t.recover).not.toHaveBeenCalled();
            expect(t.stop).not.toHaveBeenCalled();
            // The same DBOS reads as before the table: the Runs' workflows by id, nothing else.
            expect(t.list.mock.calls.every(([input]: any[]) => Array.isArray(input.workflowIDs))).toBe(true);
        });

        it('a queued Run of the previous release is ended or moved even while a v1 row is live', async () => {
            const t = engineWith([run('queued')], [wf({ status: 'ENQUEUED', version: 'v1', executor: 'w-9' })], [{ executorId: 'w-9', release: 'v1' }]);
            await t.engine.sweep(now);
            expect(t.readLive).not.toHaveBeenCalled();
            expect(t.rewind.mock.calls.length + t.stop.mock.calls.length + t.cancel.mock.calls.length).toBeGreaterThan(0);
        });
    });

    describe('case 1: a live executor of the workflow release exists', () => {
        withAutoIds();
        it('a PENDING Run of a dead executor is recovered for that release, not ended', async () => {
            const live = [{ executorId: 'w-1', release: 'v2' }, { executorId: 'w-9', release: 'v1' }];
            const t = engineWith([run('testing')], [wf({ status: 'PENDING', version: 'v1', executor: 'w-a' })], live);
            await t.engine.sweep(now);
            expect(t.recover).toHaveBeenCalledWith(['w-a']);
            expect(t.stop).not.toHaveBeenCalled();
            expect(t.rewind).not.toHaveBeenCalled();
        });

        it('a PENDING Run of a dead executor of this release is recovered', async () => {
            const t = engineWith([run('testing')], [wf({ status: 'PENDING', version: 'v2', executor: 'w-b' })], [{ executorId: 'w-1', release: 'v2' }]);
            await t.engine.sweep(now);
            expect(t.recover).toHaveBeenCalledWith(['w-b']);
            expect(t.stop).not.toHaveBeenCalled();
        });

        it('a dead executor is recovered once per pass, however many of its Runs are listed', async () => {
            const live = [run('testing', 'run-a'), run('booting', 'run-b')];
            const workflows = [wf({ id: 'run-a', status: 'PENDING', version: 'v2', executor: 'w-b' }), wf({ id: 'run-b', status: 'PENDING', version: 'v2', executor: 'w-b' })];
            const t = engineWith(live, workflows, [{ executorId: 'w-1', release: 'v2' }]);
            await t.engine.sweep(now);
            expect(t.recover).toHaveBeenCalledTimes(1);
            expect(t.stop).not.toHaveBeenCalled();
        });

        // DBOS recovers by executor id across every release: recovering an id a live executor holds under another release
        // would re-enqueue that executor's own running workflows.
        it('an id that lives on under another release is never recovered; its old workflow is ended as today', async () => {
            const live = [{ executorId: 'w-1', release: 'v2' }, { executorId: 'w-9', release: 'v1' }];
            const t = engineWith([run('testing')], [wf({ status: 'PENDING', version: 'v1', executor: 'w-1' })], live);
            await t.engine.sweep(now);
            expect(t.recover).not.toHaveBeenCalled();
            expect(t.stop.mock.calls[0].slice(1)).toEqual(['errored', OTHER_RELEASE_REASON]);
        });

        it('a recovery DBOS refuses is tried again on the next pass; the Run is not ended', async () => {
            const live = [{ executorId: 'w-1', release: 'v2' }, { executorId: 'w-9', release: 'v1' }];
            const t = engineWith([run('testing')], [wf({ status: 'PENDING', version: 'v1', executor: 'w-a' })], live);
            t.recover.mockRejectedValue(new Error('boom'));
            await expect(t.engine.sweep(now)).resolves.toBeUndefined();
            expect(t.stop).not.toHaveBeenCalled();
        });

        it('a PENDING Run of a live peer is left running', async () => {
            const live = [{ executorId: 'w-1', release: 'v2' }, { executorId: 'w-9', release: 'v1' }];
            const t = engineWith([run('testing')], [wf({ status: 'PENDING', version: 'v1', executor: 'w-9' })], live);
            await t.engine.sweep(now);
            expect(t.stop).not.toHaveBeenCalled();
            expect(t.recover).not.toHaveBeenCalled();
        });

        // A queued workflow is dequeued by any executor of its release: it is an orphan only when none is live.
        it('a queued Run of the previous release is left in the queue while an executor of that release is live', async () => {
            const live = [{ executorId: 'w-1', release: 'v2' }, { executorId: 'w-9', release: 'v1' }];
            const t = engineWith([run('queued')], [wf({ status: 'DELAYED', version: 'v1', executor: 'w-9' })], live);
            await t.engine.sweep(now);
            expect(t.stop).not.toHaveBeenCalled();
            expect(t.rewind).not.toHaveBeenCalled();
        });
    });

    describe('who is live is read after the workflows are listed (a task that registers and claims in between)', () => {
        withAutoIds();
        // w-new registers its row, launches DBOS and claims run-a while the sweep is between its two reads. Read before the
        // listing, the rows would not hold w-new, and recovering it would re-enqueue a workflow a live task runs.
        it('a PENDING Run claimed by a task that registered during the pass is left to it', async () => {
            const liveRows = [{ executorId: 'w-1', release: 'v2' }];
            const t = engineWith([run('testing')], [], liveRows);
            const workflows = [wf({ status: 'PENDING', version: 'v2', executor: 'w-new' })];
            t.list.mockImplementation(async (input: any) => {
                if (!liveRows.some((r) => r.executorId === 'w-new')) liveRows.push({ executorId: 'w-new', release: 'v2' });
                const statuses = Array.isArray(input.status) ? input.status : [input.status];
                return workflows.filter((w) => (input.workflowIDs ? input.workflowIDs.includes(w.workflowID) : true) && statuses.includes(w.status)) as any;
            });
            await t.engine.sweep(now);
            expect(t.recover).not.toHaveBeenCalled();
            expect(t.stop).not.toHaveBeenCalled();
        });

        it('an executor read as dead is read again right before it is recovered, and left alone if it is live by then', async () => {
            const t = engineWith([run('testing')], [wf({ status: 'PENDING', version: 'v2', executor: 'w-b' })], [{ executorId: 'w-1', release: 'v2' }]);
            t.isLive.mockResolvedValue(true);
            await t.engine.sweep(now);
            expect(t.isLive).toHaveBeenCalledWith('w-b');
            expect(t.recover).not.toHaveBeenCalled();
            expect(t.stop).not.toHaveBeenCalled();
        });
    });

    describe('every PENDING workflow of a dead executor is recovered, not only those of live Runs', () => {
        withAutoIds();
        // A setup, a suite or an admission attempt holds its queue's concurrency while PENDING, whoever runs it.
        it.each(['runtimeEnvironmentSetup', 'runtimeSuite', 'runtimeAdmission'])('a dead executor whose only PENDING workflow is %s is recovered', async (name) => {
            const t = engineWith([], [wf({ id: 'setup-1', name, status: 'PENDING', version: 'v2', executor: 'w-dead' })], [{ executorId: 'w-1', release: 'v2' }]);
            await t.engine.sweep(now);
            expect(t.recover).toHaveBeenCalledWith(['w-dead']);
            expect(t.stop).not.toHaveBeenCalled();
        });

        it('a live executor, a draining one and this one are never recovered', async () => {
            const workflows = [
                wf({ id: 's-1', name: 'runtimeEnvironmentSetup', status: 'PENDING', version: 'v2', executor: 'w-9' }),
                wf({ id: 's-2', name: 'runtimeEnvironmentSetup', status: 'PENDING', version: 'v1', executor: 'w-old' }),
                wf({ id: 's-3', name: 'runtimeEnvironmentSetup', status: 'PENDING', version: 'v2', executor: 'w-1' }),
            ];
            const t = engineWith([], workflows, [{ executorId: 'w-9', release: 'v2' }, { executorId: 'w-old', release: 'v1', serving: false }]);
            await t.engine.sweep(now);
            expect(t.recover).not.toHaveBeenCalled();
        });

        it('a dead executor is recovered once per pass, Runs and setups alike', async () => {
            const workflows = [wf({ status: 'PENDING', version: 'v2', executor: 'w-b' }), wf({ id: 'setup-1', name: 'runtimeEnvironmentSetup', status: 'PENDING', version: 'v2', executor: 'w-b' })];
            const t = engineWith([run('testing')], workflows, [{ executorId: 'w-1', release: 'v2' }]);
            await t.engine.sweep(now);
            expect(t.recover).toHaveBeenCalledTimes(1);
            expect(t.recover).toHaveBeenCalledWith(['w-b']);
            expect(t.stop).not.toHaveBeenCalled();
        });

        // A draining executor stopped its dispatch: it never dequeues a recovered workflow of its release.
        it('a release only draining executors run is not served: a dead executor\'s PENDING Run of it is ended, not handed to them', async () => {
            const live = [{ executorId: 'w-1', release: 'v2' }, { executorId: 'w-9', release: 'v1', serving: false }];
            const t = engineWith([run('testing')], [wf({ status: 'PENDING', version: 'v1', executor: 'w-a' })], live);
            await t.engine.sweep(now);
            expect(t.stop.mock.calls[0].slice(1)).toEqual(['errored', OTHER_RELEASE_REASON]);
        });
    });

    describe('case 2 and 3: no live executor of the workflow release', () => {
        withAutoIds();
        it('a queued Run that never booted moves; a PENDING one is ended with the deploy reason', async () => {
            const live = [run('queued', 'run-a'), run('testing', 'run-b')];
            const workflows = [wf({ id: 'run-a', status: 'ENQUEUED', version: 'v1', executor: 'w-a' }), wf({ id: 'run-b', status: 'PENDING', version: 'v1', executor: 'w-a' })];
            const t = engineWith(live, workflows, [{ executorId: 'w-1', release: 'v2' }]);
            await t.engine.sweep(now);
            // The dead id is recovered (its PENDING workflows stop holding their queue's concurrency), and its Run, of a
            // release nobody serves, is still ended.
            expect(t.recover).toHaveBeenCalledWith(['w-a']);
            expect(t.rewind).toHaveBeenCalledTimes(1);
            expect(t.rewind.mock.calls[0][0]).toBe('run-a');
            expect(t.stop).toHaveBeenCalledTimes(1);
            expect(t.stop.mock.calls[0][0]).toMatchObject({ runId: 'run-b' });
            expect(t.stop.mock.calls[0].slice(1)).toEqual(['errored', OTHER_RELEASE_REASON]);
        });
    });
});

describe('maintenance tick: only the latest, non-draining executor maintains', () => {
    afterEach(() => jest.restoreAllMocks());

    it('an executor that may not sweep skips the tick without taking the lock', async () => {
        const locks = new InMemoryDistributedLocks();
        const tryWithLock = jest.spyOn(locks, 'tryWithLock');
        const recordMaintenancePass = jest.fn();
        const engine = new RunEngineService({ sweeper: false, releaseVersion: 'v2' } as any, { reap: async () => 0 } as any, {} as any, { recordMaintenancePass } as any, {} as any, locks);
        (engine as any).executors = { identity: { auto: true }, liveRows: async () => [], maySweep: async () => false, assertOwned: () => undefined };
        const sweep = jest.spyOn(engine, 'sweep').mockResolvedValue(undefined);
        expect(await engine.maintenanceTick(new Date())).toBe(false);
        expect(sweep).not.toHaveBeenCalled();
        expect(tryWithLock).not.toHaveBeenCalled();
        // Counted apart from a lost lock ('skipped'), so a refusal that lasts shows on its own.
        expect(recordMaintenancePass).toHaveBeenCalledWith('refused');
    });
});
