import { QUEUE_TIMEOUT_MS } from '../run/run-orchestrator';
import { DBOS } from '@dbos-inc/dbos-sdk';

import { approvedRunWorkflowId, queuedPastLimit, RUN_WORKFLOW, RunEngineService, runPastLimit, stopOfStuckWorkflow, SWEEP_BATCH, sweptTimeoutCause } from './run-engine.service';

describe('sweep: a queued Run with no workflow', () => {
    const now = new Date('2026-10-31T12:00:00Z');
    const ago = (ms: number) => new Date(now.getTime() - ms).toISOString();

    it('is a candidate only once queued past the queue limit and its margin', () => {
        expect(queuedPastLimit({ state: 'queued', requestedAt: ago(QUEUE_TIMEOUT_MS + 6 * 60_000) }, now)).toBe(true);
        expect(queuedPastLimit({ state: 'queued', requestedAt: ago(QUEUE_TIMEOUT_MS) }, now)).toBe(false);
        expect(queuedPastLimit({ state: 'awaiting_approval', requestedAt: ago(10 * QUEUE_TIMEOUT_MS) }, now)).toBe(false);
        expect(queuedPastLimit({ state: 'testing', requestedAt: ago(10 * QUEUE_TIMEOUT_MS) }, now)).toBe(false);
    });

    it('follows the queue limit the worker is configured with', () => {
        const twoHours = 2 * 60 * 60_000;
        expect(queuedPastLimit({ state: 'queued', requestedAt: ago(QUEUE_TIMEOUT_MS + 6 * 60_000) }, now, twoHours)).toBe(false);
        expect(queuedPastLimit({ state: 'queued', requestedAt: ago(twoHours + 6 * 60_000) }, now, twoHours)).toBe(true);
    });
});

describe('sweep: the 45 min of a Run that waited for room (ADR-070)', () => {
    const now = new Date('2026-10-31T12:00:00Z');
    const ago = (ms: number) => new Date(now.getTime() - ms).toISOString();
    const MIN = 60_000;
    const waiting = (sinceMs: number, atMs: number) => ({ side: 'pr' as const, since: ago(sinceMs), at: ago(atMs), signature: 'no_capacity', message: 'no room' });

    it('a Run still waiting for room, or booting the side that just got it, is not past its 45 min', () => {
        // Booting 50 min ago, but the PR side waited 29 min and was refused for the last time 20 s ago: its machine boots now.
        expect(runPastLimit({ state: 'booting', bootingAt: ago(50 * MIN), capacityWait: waiting(50 * MIN, 20_000) }, now)).toBe(false);
        // Last refused 30 min ago: 30 min of boot and test since the side had room.
        expect(runPastLimit({ state: 'booting', bootingAt: ago(60 * MIN), capacityWait: waiting(60 * MIN, 30 * MIN) }, now)).toBe(false);
    });

    it('counts from the last refusal: 45 min after it the Run is past its limit, as one that never waited', () => {
        expect(runPastLimit({ state: 'booting', bootingAt: ago(80 * MIN), capacityWait: waiting(80 * MIN, 46 * MIN) }, now)).toBe(true);
        expect(runPastLimit({ state: 'testing', bootingAt: ago(46 * MIN), capacityWait: null }, now)).toBe(true);
        expect(runPastLimit({ state: 'testing', bootingAt: ago(44 * MIN) }, now)).toBe(false);
        // A projection from before `at` was recorded: from bootingAt, as before.
        expect(runPastLimit({ state: 'booting', bootingAt: ago(46 * MIN), capacityWait: { side: 'pr', since: ago(46 * MIN), signature: 'no_capacity', message: '' } }, now)).toBe(true);
    });
});

describe('sweep: the workflows of the live Runs, not a window of DBOS history', () => {
    afterEach(() => jest.restoreAllMocks());

    // A window of the last 200 stopped workflows of the last 6 h filled with Runs already final; a
    // live Run past it, or older than the window, was never swept.
    it('asks DBOS about every live Run in batches and stops the one whose workflow stopped, however old', async () => {
        const now = new Date('2026-11-16T12:00:00Z');
        const live = Array.from({ length: 250 }, (_, i) => ({ runId: `run-${i}`, organizationId: 'org-a', state: 'testing', requestedAt: now.toISOString(), bootingAt: now.toISOString() }));
        const asked: string[][] = [];
        jest.spyOn(DBOS, 'listWorkflows').mockImplementation(async (input: any) => {
            asked.push(input.workflowIDs);
            expect(input).not.toHaveProperty('startTime');
            // run-249 errored 7 h ago, past the old window.
            return input.workflowIDs.includes('run-249') ? [{ workflowID: 'run-249', workflowName: RUN_WORKFLOW, status: 'ERROR', createdAt: now.getTime() - 7 * 3_600_000 }] as any : [];
        });
        jest.spyOn(DBOS, 'getWorkflowStatus').mockResolvedValue({} as any);
        const projection = { listLive: async () => live, get: async (id: string) => live.find((r) => r.runId === id) ?? null };
        const engine = new RunEngineService({ sweeper: false } as any, {} as any, projection as any, {} as any, {} as any, {} as any);
        const stop = jest.spyOn(engine, 'stop').mockResolvedValue(undefined as any);
        await engine.sweep(now);
        expect(asked.every((ids) => ids.length <= SWEEP_BATCH)).toBe(true);
        expect(asked.flat()).toHaveLength(500);
        expect(asked.flat()).toEqual(expect.arrayContaining(['run-0', approvedRunWorkflowId('run-0'), 'run-249']));
        expect(stop).toHaveBeenCalledTimes(1);
        expect(stop.mock.calls[0][1]).toBe('errored');
    });
});

describe('sweep: what a stopped Run is labelled', () => {
    afterEach(() => jest.restoreAllMocks());
    const MIN = 60_000;

    // A Run swept at the 45 min while its last word was a wait for room never ran: the PR must not read "took longer than the limit".
    it('a Run swept while still waiting for room timed out for capacity, one that booted past the wait ran too long', () => {
        const wait = { side: 'pr' as const, since: 'x', at: 'y', signature: 'no_capacity', message: 'no room' };
        expect(sweptTimeoutCause({ phase: 'capacity', capacityWait: wait })).toBe('capacity');
        expect(sweptTimeoutCause({ phase: 'booting', capacityWait: null })).toBe('ran_too_long');
        expect(sweptTimeoutCause({ phase: 'testing' })).toBe('ran_too_long');
    });

    // stop() cancels the workflow for a user stop, a newer push or a deadline: a swept CANCELLED workflow says nothing of a time limit.
    it('a cancelled workflow is swept as cancelled, never as one that ran too long', () => {
        expect(stopOfStuckWorkflow('CANCELLED', 30 * MIN)).toEqual({ state: 'cancelled', reason: 'workflow cancelled' });
        expect(stopOfStuckWorkflow('ERROR', 30 * MIN)).toEqual({ state: 'errored', reason: 'workflow failed' });
        expect(stopOfStuckWorkflow('ENQUEUED', 30 * MIN)).toEqual({ state: 'timed_out', reason: '30 min in the queue', timeoutCause: 'capacity' });
    });

    it('the sweep stops a live Run whose workflow was cancelled as cancelled', async () => {
        const now = new Date('2026-11-16T12:00:00Z');
        const live = [{ runId: 'run-1', organizationId: 'org-a', state: 'testing', requestedAt: now.toISOString(), bootingAt: now.toISOString() }];
        jest.spyOn(DBOS, 'listWorkflows').mockResolvedValue([{ workflowID: 'run-1', workflowName: RUN_WORKFLOW, status: 'CANCELLED', createdAt: now.getTime() }] as any);
        jest.spyOn(DBOS, 'getWorkflowStatus').mockResolvedValue({} as any);
        const projection = { listLive: async () => live, get: async (id: string) => live.find((r) => r.runId === id) ?? null };
        const engine = new RunEngineService({ sweeper: false } as any, {} as any, projection as any, {} as any, {} as any, {} as any);
        const stop = jest.spyOn(engine, 'stop').mockResolvedValue(undefined as any);
        await engine.sweep(now);
        expect(stop).toHaveBeenCalledTimes(1);
        expect(stop.mock.calls[0].slice(1)).toEqual(['cancelled', 'workflow cancelled', undefined]);
    });

    // Nothing ran for a fork nobody approved: the cause says so, and the PR check is not "took longer than the limit".
    it('a fork whose approval expired is stopped with the approval_expired cause', async () => {
        const now = new Date('2026-11-16T12:00:00Z');
        const request = { runId: 'run-1', organizationId: 'org-a', attempt: 1, correlationId: 'c', pullRequest: { headSha: 'abc' } };
        const record = { state: 'awaiting_approval', payload: { kind: 'run', request }, approvalDeadlineAt: new Date(now.getTime() - 1000).toISOString() };
        const engine = new RunEngineService({ sweeper: false, durableAdmission: true } as any, {} as any, {} as any, {} as any, {} as any, {} as any);
        (engine as any).admission = { store: { due: async () => [{ organizationId: 'org-a', kind: 'run', key: 'run-1' }], get: async () => record } };
        const stop = jest.spyOn(engine, 'stop').mockResolvedValue(undefined as any);
        await engine.repairAdmission(now);
        expect(stop).toHaveBeenCalledTimes(1);
        expect(stop.mock.calls[0].slice(1)).toEqual(['timed_out', 'fork approval expired', 'approval_expired']);
    });
});

// A deploy sets a new RUNTIME_RELEASE_VERSION and stops the old worker (no overlap: kodus-infra
// runtime-control-plane, minimum healthy 0). DBOS recovers only workflows of its own version, and
// resumeWorkflow keeps a workflow's version, so an in-flight Run of the old release never runs again:
// it waited 45 min (booting/testing), 2 h (queued) or for ever (PENDING while still queued).
describe('sweep: a Run whose workflow belongs to another release', () => {
    afterEach(() => jest.restoreAllMocks());
    const now = new Date('2026-12-08T12:00:00Z');
    const run = (state: string) => ({ runId: 'run-a', organizationId: 'org-a', state, requestedAt: now.toISOString(), bootingAt: now.toISOString() });

    function engineWith(live: any[], workflows: any[]) {
        const asked: any[] = [];
        jest.spyOn(DBOS, 'listWorkflows').mockImplementation(async (input: any) => {
            asked.push(input);
            return workflows.filter((w) => input.workflowIDs.includes(w.workflowID) && input.status.includes(w.status));
        });
        jest.spyOn(DBOS, 'getWorkflowStatus').mockResolvedValue({} as any);
        const projection = { listLive: async () => live, get: async (id: string) => live.find((r) => r.runId === id) ?? null };
        const engine = new RunEngineService({ sweeper: false, releaseVersion: 'v2' } as any, {} as any, projection as any, {} as any, {} as any, {} as any);
        const stop = jest.spyOn(engine, 'stop').mockResolvedValue(undefined as any);
        return { engine, stop, asked };
    }

    it.each(['PENDING', 'ENQUEUED', 'DELAYED'])('a %s Run workflow of the previous release is ended now, with a reason that says to run it again', async (status) => {
        const t = engineWith([run('testing')], [{ workflowID: 'run-a', workflowName: RUN_WORKFLOW, status, applicationVersion: 'v1', createdAt: now.getTime() }]);
        await t.engine.sweep(now);
        expect(t.stop).toHaveBeenCalledTimes(1);
        expect(t.stop.mock.calls[0][1]).toBe('errored');
        expect(t.stop.mock.calls[0][2]).toMatch(/updated.*run it again/i);
    });

    it("the approved fork's Run workflow of the previous release is ended too", async () => {
        const t = engineWith([run('booting')], [{ workflowID: approvedRunWorkflowId('run-a'), workflowName: RUN_WORKFLOW, status: 'PENDING', applicationVersion: 'v1', createdAt: now.getTime() }]);
        await t.engine.sweep(now);
        expect(t.stop).toHaveBeenCalledTimes(1);
    });

    it('a PENDING or freshly queued Run workflow of this release is left running', async () => {
        for (const status of ['PENDING', 'ENQUEUED', 'DELAYED']) {
            const t = engineWith([run('testing')], [{ workflowID: 'run-a', workflowName: RUN_WORKFLOW, status, applicationVersion: 'v2', createdAt: now.getTime() }]);
            await t.engine.sweep(now);
            expect(t.stop).not.toHaveBeenCalled();
            jest.restoreAllMocks();
        }
    });

    it("a fork's approval gate of the previous release is not ended by the sweep (it waits on an approval, not on a worker)", async () => {
        const t = engineWith([run('awaiting_approval')], [{ workflowID: 'run-a', workflowName: 'runtimeForkGate', status: 'PENDING', applicationVersion: 'v1', createdAt: now.getTime() }]);
        await t.engine.sweep(now);
        expect(t.stop).not.toHaveBeenCalled();
    });
});
