import { DBOS } from '@dbos-inc/dbos-sdk';

import { suiteRunIdOfRun } from '@libs/runtime/contracts/derive-id';

import { shopRunRequest } from '../../e2e/fixtures';
import * as orchestrator from '../run/run-orchestrator';
import type { SuiteStageQueue } from '../run/ports';
import { RUN_SUITE_WORKFLOW, RUN_WORKFLOW, RunEngineService, SUITE_QUEUE, runSuiteWorkflowId, suiteWorkflowId } from './run-engine.service';

jest.mock('../run/run-orchestrator', () => ({
    ...jest.requireActual('../run/run-orchestrator'),
    runRuntimeRun: jest.fn(),
    runSuiteStage: jest.fn(),
    finalizeStoppedRun: jest.fn(),
}));

// docs/runtime/e2e-suites.md 10.2 and 11: a Run's e2e suite is a workflow of its own on the suite queue, partitioned by org, so it
// counts against RUNTIME_SUITE_PER_ORG and RUNTIME_SUITE_CONCURRENCY like any suite and never holds the Run's queue slot. Its
// workflow id is the suite run the Run names, so a replay of the Run finds it and a cancel by suite run id reaches it.

const req = shopRunRequest();
const stage = { run: jest.fn() };

function engineWith(opts: { suiteService?: boolean; suiteStage?: boolean } = {}) {
    const registered = new Map<string, (...args: any[]) => Promise<unknown>>();
    jest.spyOn(DBOS, 'registerWorkflow').mockImplementation(((fn: any, o: any) => (registered.set(o.name, fn), fn)) as any);
    jest.spyOn(DBOS, 'setConfig').mockImplementation(() => undefined);
    jest.spyOn(DBOS, 'launch').mockResolvedValue(undefined);
    jest.spyOn(DBOS, 'registerQueue').mockResolvedValue(undefined);
    const forRun = jest.fn(() => ({ ...(opts.suiteStage === false ? {} : { suite: stage }) }));
    const engine = new RunEngineService(
        { sweeper: false, releaseVersion: 'r1', globalConcurrency: 4, partitionConcurrency: 2, suitePerOrg: 2, suiteConcurrency: 4 } as any,
        { forRun, forStop: () => ({}) } as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        opts.suiteService === false ? undefined : ({ run: jest.fn() } as any),
    );
    return { engine, registered, forRun };
}

/** The deps the Run workflow hands runRuntimeRun. */
async function runDeps(registered: Map<string, (...args: any[]) => Promise<unknown>>) {
    let seen: any;
    jest.mocked(orchestrator.runRuntimeRun).mockImplementation(async (_r, deps) => ((seen = deps), { state: 'no_regressions' }));
    await registered.get(RUN_WORKFLOW)!(req, {});
    return seen as { suiteQueue?: SuiteStageQueue; suite?: unknown };
}

describe("a Run's suite stage on the suite queue", () => {
    afterEach(() => jest.restoreAllMocks());

    it('names the workflow after the suite run the Run names: the same id on every replay, and the one a cancel by suite run reaches', () => {
        expect(runSuiteWorkflowId(req)).toBe(suiteWorkflowId(suiteRunIdOfRun(req.organizationId, req.runId)));
        expect(runSuiteWorkflowId(req)).toBe(runSuiteWorkflowId({ organizationId: req.organizationId, runId: req.runId }));
    });

    it("enqueues the stage on the suite queue, partitioned by the Run's org, with its deadline, as a child of the Run's workflow", async () => {
        const { engine, registered } = engineWith();
        await engine.onModuleInit();
        expect(registered.has(RUN_SUITE_WORKFLOW)).toBe(true);
        const deps = await runDeps(registered);
        expect(deps.suiteQueue).toBeDefined();
        const enqueue = jest.fn(async () => ({ workflowID: runSuiteWorkflowId(req) }));
        const start = jest.spyOn(DBOS, 'startWorkflow').mockReturnValue(enqueue as any);
        await deps.suiteQueue!.start(req, { deadlineAt: '2026-01-01T01:17:00.000Z' });
        expect(start).toHaveBeenCalledWith(registered.get(RUN_SUITE_WORKFLOW), {
            workflowID: runSuiteWorkflowId(req),
            queueName: SUITE_QUEUE,
            enqueueOptions: { queuePartitionKey: req.organizationId },
        });
        expect(enqueue).toHaveBeenCalledWith(req, { deadlineAt: '2026-01-01T01:17:00.000Z' });
    });

    it.each([
        ['ENQUEUED', 'queued', true],
        ['DELAYED', 'queued', true],
        ['PENDING', 'running', true],
        ['SUCCESS', 'ended', false],
        ['ERROR', 'ended', false],
        ['CANCELLED', 'ended', false],
    ] as const)('the stop of a stage %s says it was %s and cancels it only when it had not ended', async (status, where, cancels) => {
        const { engine, registered } = engineWith();
        await engine.onModuleInit();
        const deps = await runDeps(registered);
        jest.spyOn(DBOS, 'getWorkflowStatus').mockResolvedValue({ status } as any);
        const cancel = jest.spyOn(DBOS, 'cancelWorkflow').mockResolvedValue(undefined);
        await expect(deps.suiteQueue!.stop(req)).resolves.toBe(where);
        if (cancels) expect(cancel).toHaveBeenCalledWith(runSuiteWorkflowId(req));
        else expect(cancel).not.toHaveBeenCalled();
    });

    it('the stop of a stage that was never enqueued has nothing to cancel', async () => {
        const { engine, registered } = engineWith();
        await engine.onModuleInit();
        const deps = await runDeps(registered);
        jest.spyOn(DBOS, 'getWorkflowStatus').mockResolvedValue(null);
        const cancel = jest.spyOn(DBOS, 'cancelWorkflow').mockResolvedValue(undefined);
        await expect(deps.suiteQueue!.stop(req)).resolves.toBe('absent');
        expect(cancel).not.toHaveBeenCalled();
    });

    it("runs the stage's body with the engine's step runner and reads the cancel signal only inside a step", async () => {
        const { engine, registered, forRun } = engineWith();
        await engine.onModuleInit();
        const controller = new AbortController();
        let insideStep = false;
        const status = jest.spyOn(DBOS, 'stepStatus', 'get').mockImplementation(() => {
            expect(insideStep).toBe(true);
            return { stepID: 1, cancelSignal: controller.signal } as any;
        });
        jest.spyOn(DBOS, 'runStep').mockImplementation(async (fn: any) => {
            insideStep = true;
            try {
                return await fn();
            } finally {
                insideStep = false;
            }
        });
        jest.mocked(orchestrator.runSuiteStage).mockImplementation(async (r, deps, deadlineAt) => {
            expect(r).toBe(req);
            expect(deadlineAt).toBe('2026-01-01T01:17:00.000Z');
            expect(deps.suite).toBe(stage);
            await deps.step('suite:start', async () => expect(deps.cancellationSignal?.()).toBe(controller.signal));
            return { status: 'ran', state: 'passed' };
        });
        await expect(registered.get(RUN_SUITE_WORKFLOW)!(req, { deadlineAt: '2026-01-01T01:17:00.000Z' })).resolves.toEqual({ status: 'ran', state: 'passed' });
        expect(forRun).toHaveBeenCalledWith(req);
        expect(status).toHaveBeenCalledTimes(1);
    });

    it('a worker with no suite service (no suite queue) hands the Run no suite queue: the request carries its suite section alone', async () => {
        const { engine, registered } = engineWith({ suiteService: false });
        await engine.onModuleInit();
        expect(registered.has(RUN_SUITE_WORKFLOW)).toBe(false);
        expect((await runDeps(registered)).suiteQueue).toBeUndefined();
    });

    it('a Run whose deps have no stage gets no suite queue', async () => {
        const { engine, registered } = engineWith({ suiteStage: false });
        await engine.onModuleInit();
        expect((await runDeps(registered)).suiteQueue).toBeUndefined();
    });

    it("stopping a Run (a cancel, a newer head, the sweep) cancels its suite's workflow too: a cancelled workflow cannot stop it itself", async () => {
        const { engine } = engineWith();
        await engine.onModuleInit();
        jest.spyOn(DBOS, 'getWorkflowStatus').mockImplementation(async (id: string) => (id === runSuiteWorkflowId(req) ? ({ status: 'PENDING' } as any) : null));
        const cancel = jest.spyOn(DBOS, 'cancelWorkflow').mockResolvedValue(undefined);
        jest.spyOn(DBOS, 'startWorkflow').mockReturnValue((async () => ({ workflowID: `${req.runId}:stop` })) as any);
        await engine.stop({ runId: req.runId, organizationId: req.organizationId, attempt: req.attempt, correlationId: req.correlationId, headSha: req.pullRequest.headSha }, 'superseded', 'a newer head');
        expect(cancel).toHaveBeenCalledWith(req.runId);
        expect(cancel).toHaveBeenCalledWith(runSuiteWorkflowId(req));
    });
});
