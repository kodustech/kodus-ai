import { DBOS } from '@dbos-inc/dbos-sdk';

import { InMemoryRunProjectionStore } from '@libs/runtime/run/testing';

import { InMemoryDistributedLocks } from '../../shared/persistence/testing';
import { RUN_QUEUE, RUN_WORKFLOW, RunEngineService, stopOfStuckWorkflow } from './run-engine.service';

// The Runs queue holds every Run (DBOS DELAYED) and the line releases them oldest first (queue-line.ts):
// DBOS's own order across orgs is random.
describe('RunEngineService: the Runs wait in a line, oldest first', () => {
    afterEach(() => jest.restoreAllMocks());
    const HOUR = 60 * 60_000;
    const config = { sweeper: false, queueTimeoutMs: 2 * HOUR, globalConcurrency: 2, partitionConcurrency: 1 } as any;
    const req = (runId: string, organizationId: string) => ({ runId, organizationId, pullRequest: { fork: false, headSha: 'a'.repeat(40) } }) as any;
    const build = (locks = new InMemoryDistributedLocks()) => new RunEngineService(config, {} as any, new InMemoryRunProjectionStore(), {} as any, {} as any, locks);

    it('enqueues a Run held for its whole queue budget, then releases the line at once', async () => {
        const started: any[] = [];
        jest.spyOn(DBOS, 'startWorkflow').mockImplementation(((_fn: unknown, params: any) => async () => {
            started.push(params);
            return { workflowID: params.workflowID };
        }) as any);
        jest.spyOn(DBOS, 'listWorkflows').mockResolvedValue([
            { workflowID: 'run-1', workflowName: RUN_WORKFLOW, status: 'DELAYED', createdAt: 1, delayUntilEpochMS: Date.now() + HOUR, queuePartitionKey: 'org-a' } as any,
        ]);
        const release = jest.spyOn(DBOS, 'setWorkflowDelay').mockResolvedValue(undefined);
        const engine = build();
        await engine.start(req('run-1', 'org-a'));
        expect(started[0]).toEqual(expect.objectContaining({ workflowID: 'run-1', queueName: RUN_QUEUE, enqueueOptions: { queuePartitionKey: 'org-a', delaySeconds: 2 * 3600 } }));
        expect(release).toHaveBeenCalledWith('run-1', expect.any(Number));
    });

    it('a release pass asks DBOS for the queue and releases the oldest Runs that fit', async () => {
        const now = Date.now();
        const list = jest.spyOn(DBOS, 'listWorkflows').mockResolvedValue([
            { workflowID: 'young', status: 'DELAYED', createdAt: now - 1_000, delayUntilEpochMS: now + HOUR, queuePartitionKey: 'org-b' },
            { workflowID: 'old', status: 'DELAYED', createdAt: now - 60_000, delayUntilEpochMS: now + HOUR, queuePartitionKey: 'org-c' },
            { workflowID: 'busy', status: 'PENDING', createdAt: now - 90_000, queuePartitionKey: 'org-a' },
        ] as any);
        const release = jest.spyOn(DBOS, 'setWorkflowDelay').mockResolvedValue(undefined);
        expect(await build().releaseQueue(new Date(now))).toEqual(['old']);
        expect(list).toHaveBeenCalledWith(expect.objectContaining({ queueName: RUN_QUEUE, status: ['PENDING', 'ENQUEUED', 'DELAYED'], loadInput: false, loadOutput: false }));
        expect(release).toHaveBeenCalledTimes(1);
        expect(release).toHaveBeenCalledWith('old', expect.any(Number));
    });

    it('one replica releases at a time: a pass that finds the line busy does nothing', async () => {
        const locks = new InMemoryDistributedLocks();
        const list = jest.spyOn(DBOS, 'listWorkflows').mockResolvedValue([]);
        let free!: () => void;
        const holding = locks.withLock('runtime-worker/queue-line', () => new Promise<void>((ok) => (free = ok)));
        await new Promise((r) => setImmediate(r));
        expect(await build(locks).releaseQueue()).toEqual([]);
        expect(list).not.toHaveBeenCalled();
        free();
        await holding;
    });

    it('a replica runs one pass at a time: callers meanwhile share one follow-up pass, so the lock pool needs one queue line connection', async () => {
        let free!: () => void;
        let passes = 0;
        jest.spyOn(DBOS, 'listWorkflows').mockImplementation((async () => {
            passes++;
            if (passes === 1) await new Promise<void>((ok) => (free = ok));
            return [];
        }) as any);
        const locks = new InMemoryDistributedLocks();
        const tries = jest.spyOn(locks, 'tryWithLock');
        const engine = build(locks);
        const first = engine.releaseQueue();
        await new Promise((r) => setImmediate(r));
        const waiting = [engine.releaseQueue(), engine.releaseQueue(), engine.releaseQueue()];
        expect(tries).toHaveBeenCalledTimes(1);
        free();
        await Promise.all([first, ...waiting]);
        expect(passes).toBe(2);
        expect(tries).toHaveBeenCalledTimes(2);
        await engine.releaseQueue();
        expect(passes).toBe(3);
    });

    it('a Run still held in the line past the queue budget is swept as a capacity timeout, as one enqueued', () => {
        expect(stopOfStuckWorkflow('DELAYED', 2 * HOUR)).toEqual({ state: 'timed_out', reason: '120 min in the queue', timeoutCause: 'capacity' });
    });

    it('the sweep asks DBOS about held Runs too, and leaves one still inside its budget', async () => {
        const now = new Date('2026-12-07T12:00:00Z');
        const projection = new InMemoryRunProjectionStore();
        await projection.upsert('run-1', { organizationId: 'org-a', state: 'queued', requestedAt: now.toISOString(), attempt: 1, correlationId: 'c', headSha: 'a'.repeat(40) } as any);
        const asked: any[] = [];
        jest.spyOn(DBOS, 'listWorkflows').mockImplementation(async (input: any) => {
            asked.push(input);
            return [{ workflowID: 'run-1', workflowName: RUN_WORKFLOW, status: 'DELAYED', createdAt: now.getTime() - HOUR }] as any;
        });
        jest.spyOn(DBOS, 'getWorkflowStatus').mockResolvedValue({} as any);
        const engine = new RunEngineService(config, {} as any, projection, {} as any, {} as any, {} as any);
        const stop = jest.spyOn(engine, 'stop').mockResolvedValue(undefined as any);
        await engine.sweep(now);
        expect(asked[0].status).toEqual(expect.arrayContaining(['DELAYED', 'ENQUEUED']));
        expect(stop).not.toHaveBeenCalled();
        await engine.sweep(new Date(now.getTime() + 2 * HOUR));
        expect(stop).toHaveBeenCalledWith(expect.objectContaining({ runId: 'run-1' }), 'timed_out', '120 min in the queue', 'capacity');
    });
});
