import { DBOS } from '@dbos-inc/dbos-sdk';

import type { RuntimeSuiteRequested } from '@libs/runtime/contracts/runtime-commands';
import { InMemoryRunProjectionStore } from '@libs/runtime/run/testing';
import { RuntimeMetrics } from '@libs/runtime/telemetry';

import { isolatedDatabase } from '../../testing/isolated-database';
import { InMemoryCommandStore, InMemoryDistributedLocks } from '../../shared/persistence/testing';
import type { SuiteStage, SuiteStageQueue } from '../run/ports';
import { RUN_SUITE_WORKFLOW, RunEngineService, runSuiteWorkflowId, SUITE_WORKFLOW, suiteWorkflowId } from './run-engine.service';

// The suite as a DBOS workflow of the real RunEngineService, against a real Postgres: the handler's start returns once DBOS
// holds it, the same suite run starts once, and the work is journalled as the steps the service names.
// Opt-in: RUNTIME_IT_DATABASE_URL.
const database = isolatedDatabase(process.env.RUNTIME_IT_DATABASE_URL ?? '', 'suite_workflow');
const url = database.url;
const skip = !url || process.env.SKIP_INTEGRATION === 'true';

const bodies: string[] = [];
/** The suite run ids whose long step saw the workflow's cancel signal abort, and the ones that waited to be cancelled. */
const sawCancel: string[] = [];
const waiting = new Set<string>();
const suite = {
    run: async (cmd: RuntimeSuiteRequested, step: <T>(name: string, fn: () => Promise<T>) => Promise<T>, opts: { cancellationSignal?: () => AbortSignal | undefined } = {}) => {
        if (cmd.key.startsWith('cancel-')) {
            return step('suite:run', async () => {
                const signal = opts.cancellationSignal?.();
                waiting.add(cmd.suiteRunId);
                await new Promise<void>((resolve) => (signal?.aborted ? resolve() : signal?.addEventListener('abort', () => resolve())));
                sawCancel.push(cmd.suiteRunId);
                return { status: 'ran', suiteRunId: cmd.suiteRunId, state: 'cancelled', replayed: false };
            });
        }
        const started = await step('suite:start', async () => ({ at: 1 }));
        bodies.push(`${cmd.suiteRunId}:${started.at}`);
        return step('suite:run', async () => ({ status: 'ran', suiteRunId: cmd.suiteRunId, state: 'passed', replayed: false }));
    },
};
/** A Run's suite stage (runtimeRunSuite) that runs until its workflow is cancelled: the Run ids whose stage started, and those that saw the cancel. */
const stageStarted: string[] = [];
const stageCancelled: string[] = [];
const stage: SuiteStage = {
    run: async (req, step, opts) =>
        step('suite:run', async () => {
            stageStarted.push(req.runId);
            const signal = opts?.cancellationSignal?.();
            await new Promise<void>((resolve) => (signal?.aborted ? resolve() : signal?.addEventListener('abort', () => resolve())));
            stageCancelled.push(req.runId);
            return { status: 'ran' as const, state: 'cancelled' as const };
        }),
};
const engine = new RunEngineService(
    { databaseUrl: url, globalConcurrency: 4, partitionConcurrency: 2, suitePerOrg: 2, suiteConcurrency: 2, dbosLogLevel: 'warn', sweeper: false } as any,
    { forRun: () => ({ suite: stage, canaries: { forRun: () => [] } }) as any, forStop: () => ({}) as any, reap: async () => 0 },
    new InMemoryRunProjectionStore(),
    new RuntimeMetrics(),
    new InMemoryCommandStore(),
    new InMemoryDistributedLocks(),
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    suite as any,
);

const cmd = (id: string): RuntimeSuiteRequested => ({
    suiteRunId: id,
    organizationId: 'org-it',
    environmentId: 'env-1',
    repositoryId: 'repo-1',
    mode: 'baseline',
    mainSha: 'a'.repeat(40),
    requestedAt: '2026-11-23T12:00:00.000Z',
    key: id,
});

(skip ? describe.skip : describe)('the suite workflow (integration, real Postgres)', () => {
    beforeAll(async () => {
        await database.create();
        await engine.onModuleInit();
    }, 60_000);
    afterAll(async () => {
        await engine.onApplicationShutdown();
        await database.drop();
    });

    it('enqueues once per suite run on the suites queue and journals the service steps', async () => {
        const id = '0b5c2f6e-6f1d-4c53-9a43-1d1f5f3a9c11';
        const first = await engine.startSuite(cmd(id));
        const again = await engine.startSuite(cmd(id));
        expect(first).toBe(suiteWorkflowId(id));
        expect(again).toBe(first);
        const result: any = await DBOS.retrieveWorkflow(first as string).getResult();
        expect(result).toMatchObject({ status: 'ran', state: 'passed' });
        expect(bodies).toEqual([`${id}:1`]);
        const status = await DBOS.getWorkflowStatus(first as string);
        expect(status?.workflowName).toBe(SUITE_WORKFLOW);
        expect(status?.queueName).toBe('runtime-suites');
        expect((await DBOS.listWorkflowSteps(first as string))!.map((s) => s.name)).toEqual(expect.arrayContaining(['suite:start', 'suite:run']));
    }, 60_000);

    it('cancelling a running suite run aborts the cancel signal its long step reads, so the engine can stop and release', async () => {
        const id = '0b5c2f6e-6f1d-4c53-9a43-1d1f5f3a9c21';
        const workflowId = (await engine.startSuite({ ...cmd(id), key: 'cancel-1' })) as string;
        for (let i = 0; i < 100 && !waiting.has(id); i++) await new Promise((r) => setTimeout(r, 100));
        expect(waiting.has(id)).toBe(true);
        await engine.cancelSuite(id);
        for (let i = 0; i < 100 && !sawCancel.includes(id); i++) await new Promise((r) => setTimeout(r, 100));
        expect(sawCancel).toContain(id);
        expect((await DBOS.getWorkflowStatus(workflowId))?.status).toBe('CANCELLED');
        // A suite that was never started has nothing to cancel.
        await expect(engine.cancelSuite('0b5c2f6e-6f1d-4c53-9a43-1d1f5f3a9c99')).resolves.toBeUndefined();
    }, 60_000);

    // docs/runtime/e2e-suites.md 10.2: a Run's suite stage is a workflow of its own on the suite queue, so the org's suite cap
    // (RUNTIME_SUITE_PER_ORG, 2 here) holds it like any suite, and the stop its Run asks for cancels it, queued or running.
    it("a Run's suite stage waits on the suite queue behind the org's cap, and its Run's stop cancels it, queued or running", async () => {
        const queue = (engine as unknown as { suiteQueueFor(d: { suite?: SuiteStage }): SuiteStageQueue }).suiteQueueFor({ suite: stage });
        const runReq = (n: number) => ({ runId: `0b5c2f6e-6f1d-4c53-9a43-1d1f5f3a9d0${n}`, organizationId: 'org-stage', suite: { mainSha: 'a'.repeat(40), repoToken: 'sealed:v1:x' } }) as any;
        const [first, second, third] = [1, 2, 3].map(runReq);
        for (const r of [first, second, third]) await queue.start(r, { deadlineAt: '2026-11-23T13:17:00.000Z' });
        // The same Run asks again (a replay, a redelivery): the same workflow, nothing more on the queue.
        await queue.start(first, { deadlineAt: '2026-11-23T13:17:00.000Z' });
        for (let i = 0; i < 100 && stageStarted.length < 2; i++) await new Promise((r) => setTimeout(r, 100));
        await new Promise((r) => setTimeout(r, 1_000));
        expect(stageStarted.sort()).toEqual([first.runId, second.runId].sort());
        const waiting = await DBOS.getWorkflowStatus(runSuiteWorkflowId(third));
        expect(waiting).toMatchObject({ status: 'ENQUEUED', workflowName: RUN_SUITE_WORKFLOW, queueName: 'runtime-suites' });
        // Its Run ends while it waits: cancelled, it never runs.
        await expect(queue.stop(third)).resolves.toBe('queued');
        await expect(queue.stop(first)).resolves.toBe('running');
        await expect(queue.stop(second)).resolves.toBe('running');
        for (let i = 0; i < 100 && stageCancelled.length < 2; i++) await new Promise((r) => setTimeout(r, 100));
        expect(stageCancelled.sort()).toEqual([first.runId, second.runId].sort());
        await new Promise((r) => setTimeout(r, 1_000));
        expect(stageStarted).not.toContain(third.runId);
        expect((await DBOS.getWorkflowStatus(runSuiteWorkflowId(third)))?.status).toBe('CANCELLED');
        await expect(queue.stop(third)).resolves.toBe('ended');
    }, 60_000);

    it('has no suite to start when the worker has no suite service', async () => {
        const bare = new RunEngineService({ databaseUrl: url, globalConcurrency: 1, partitionConcurrency: 1 } as any, {} as any, new InMemoryRunProjectionStore(), new RuntimeMetrics(), new InMemoryCommandStore(), new InMemoryDistributedLocks());
        expect(await bare.startSuite(cmd('0b5c2f6e-6f1d-4c53-9a43-1d1f5f3a9c12'))).toBe(false);
    });
});
