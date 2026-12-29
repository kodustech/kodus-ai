import { DBOS } from '@dbos-inc/dbos-sdk';

import type { EnvironmentSetupRecord } from '@libs/runtime/run';

import { ExecutorLiveness } from '../../shared/persistence/executor-registry';
import { EnvironmentSetupService } from '../setup/environment-setup.service';
import { InMemoryEnvironmentSetupStore } from '../setup/testing';
import { RunEngineService, SETUP_STRANDED_GRACE_MS, SETUP_WORKFLOW, setupWorkflowId, strandedSetupCause } from './run-engine.service';

// A setup's record says `setting_up` until its workflow saves its end. A workflow that was cancelled runs no further
// step, one that errored stopped before it, and one of a release no live worker runs (a deploy replaced the worker
// mid-setup) is never resumed: none of them ends the record, and the environment read as setting up for ever.

const now = new Date('2026-12-20T12:00:00Z');
const ago = (ms: number) => new Date(now.getTime() - ms).toISOString();
const MIN = 60_000;
const liveness = ExecutorLiveness.releaseOnly('v2');
const wf = (status: string, version = 'v2', executorId = 'w-1') => ({ workflowName: SETUP_WORKFLOW, status, applicationVersion: version, executorId });

describe('strandedSetupCause: which open setup records no workflow will end', () => {
    it('ends a cancelled, errored or vanished setup once its record went quiet', () => {
        expect(strandedSetupCause(wf('CANCELLED'), { updatedAt: ago(5 * MIN) }, liveness, now)).toBe('cancelled');
        expect(strandedSetupCause(wf('ERROR'), { updatedAt: ago(5 * MIN) }, liveness, now)).toBe('failed');
        expect(strandedSetupCause(wf('MAX_RECOVERY_ATTEMPTS_EXCEEDED'), { updatedAt: ago(5 * MIN) }, liveness, now)).toBe('failed');
        expect(strandedSetupCause(null, { updatedAt: ago(5 * MIN) }, liveness, now)).toBe('lost');
    });

    it('leaves a just-cancelled setup a moment: a step still running reads the signal first', () => {
        expect(strandedSetupCause(wf('CANCELLED'), { updatedAt: ago(SETUP_STRANDED_GRACE_MS - 1_000) }, liveness, now)).toBeUndefined();
    });

    it('ends at once a setup of a release no live worker runs, running or queued', () => {
        expect(strandedSetupCause(wf('PENDING', 'v1', 'w-old'), { updatedAt: ago(1_000) }, liveness, now)).toBe('orphaned');
        expect(strandedSetupCause(wf('ENQUEUED', 'v1'), { updatedAt: ago(1_000) }, liveness, now)).toBe('orphaned');
    });

    it('never ends a setup a live worker runs, or one whose dead executor a live worker of its release recovers', () => {
        expect(strandedSetupCause(wf('PENDING'), { updatedAt: ago(60 * MIN) }, liveness, now)).toBeUndefined();
        const live = ExecutorLiveness.of([{ executorId: 'w-2', release: 'v2' }], { executorId: 'w-3', release: 'v2' });
        expect(strandedSetupCause(wf('PENDING', 'v2', 'w-dead'), { updatedAt: ago(60 * MIN) }, live, now)).toBeUndefined();
    });
});

describe('sweep: setups no workflow will end', () => {
    afterEach(() => jest.restoreAllMocks());

    const record = (key: string, updatedAt: string): EnvironmentSetupRecord =>
        ({ environmentId: `env-${key}`, organizationId: 'org-a', key, state: 'setting_up', requestedAt: ago(90 * MIN), updatedAt, steps: [], blockers: [] }) as unknown as EnvironmentSetupRecord;

    it('ends the cancelled and the orphaned ones blocked, cancels the orphans, and leaves the live ones', async () => {
        const records = [record('cancelled', ago(5 * MIN)), record('orphan', ago(1_000)), record('queued-orphan', ago(1_000)), record('live', ago(60 * MIN)), record('just-cancelled', ago(30_000))];
        const statuses: Record<string, ReturnType<typeof wf>> = {
            [setupWorkflowId('cancelled')]: wf('CANCELLED'),
            [setupWorkflowId('orphan')]: wf('PENDING', 'v1', 'w-old'),
            [setupWorkflowId('queued-orphan')]: wf('ENQUEUED', 'v1'),
            [setupWorkflowId('live')]: wf('PENDING'),
            [setupWorkflowId('just-cancelled')]: wf('CANCELLED'),
        };
        jest.spyOn(DBOS, 'listWorkflows').mockResolvedValue([]);
        jest.spyOn(DBOS, 'getWorkflowStatus').mockImplementation(async (id: string) => ({ workflowID: id, ...statuses[id] }) as any);
        const cancel = jest.spyOn(DBOS, 'cancelWorkflow').mockResolvedValue(undefined as any);
        const ended: Array<[string, string]> = [];
        const setup = {
            run: jest.fn(),
            runningSetups: jest.fn(async () => records),
            endStranded: jest.fn(async (r: EnvironmentSetupRecord, cause: string) => {
                ended.push([r.key, cause]);
                return true;
            }),
        };
        const projection = { listLive: async () => [], get: async () => null };
        const engine = new RunEngineService({ sweeper: false, releaseVersion: 'v2' } as any, {} as any, projection as any, {} as any, {} as any, {} as any, setup as any);

        await engine.sweep(now);

        expect(ended.sort()).toEqual([['cancelled', 'cancelled'], ['orphan', 'orphaned'], ['queued-orphan', 'orphaned']]);
        expect(cancel.mock.calls.map(([id]) => id).sort()).toEqual([setupWorkflowId('orphan'), setupWorkflowId('queued-orphan')]);
    });

    it('still ends the other setups when the workflow of one cannot be read, and never ends that one', async () => {
        const records = [record('unreadable', ago(5 * MIN)), record('cancelled', ago(5 * MIN))];
        jest.spyOn(DBOS, 'listWorkflows').mockResolvedValue([]);
        jest.spyOn(DBOS, 'getWorkflowStatus').mockImplementation(async (id: string) => {
            if (id === setupWorkflowId('unreadable')) throw new Error('status read failed');
            return { workflowID: id, ...wf('CANCELLED') } as any;
        });
        const ended: Array<[string, string]> = [];
        const setup = {
            run: jest.fn(),
            runningSetups: jest.fn(async () => records),
            endStranded: jest.fn(async (r: EnvironmentSetupRecord, cause: string) => {
                ended.push([r.key, cause]);
                return true;
            }),
        };
        const projection = { listLive: async () => [], get: async () => null };
        const engine = new RunEngineService({ sweeper: false, releaseVersion: 'v2' } as any, {} as any, projection as any, {} as any, {} as any, {} as any, setup as any);

        await engine.sweep(now);

        expect(ended).toEqual([['cancelled', 'cancelled']]);
    });
});

// A setup that waited SETUP_TURN_MAX_WAIT_MS for an earlier one of its environment ends blocked on setup:turn_timeout.
// Its saves (newer request) replaced the earlier one's running row: that one's own end was then dropped as older (an
// active result never served), and the sweep no longer saw it running (review of #3187).
describe('a setup whose turn expired', () => {
    afterEach(() => jest.restoreAllMocks());

    // Its workflow stays PENDING after its record ended: Kody's learn loop saves it again (environment-setup.service.ts).
    it.each([
        ['still running', { state: 'setting_up' }],
        ['ended blocked and still learning', { state: 'blocked', blockers: [{ kind: 'platform', signature: 'build_failed', message: 'the build failed', at: ago(MIN) }] }],
    ])('ends blocked without replacing the record of the earlier setup %s, whose saves still land', async (_name, patch) => {
        const environmentId = 'env-turn';
        const earlierKey = `${environmentId}:2026-12-20T06:00:00.000Z`;
        const cmd = { environmentId, organizationId: 'org-a', teamId: 'team', repositoryId: 'repo', repositoryName: 'shop', key: `${environmentId}:2026-12-20T08:30:00.000Z`, requestedAt: '2026-12-20T08:30:00.000Z', requestedBy: { userId: 'user' }, ref: { sha: 'a'.repeat(40), branch: 'main' } };
        const store = new InMemoryEnvironmentSetupStore();
        const earlier = { environmentId, organizationId: 'org-a', repositoryId: 'repo', key: earlierKey, state: 'setting_up', steps: [], blockers: [], requestedAt: '2026-12-20T06:00:00.000Z', updatedAt: ago(MIN), ...patch } as unknown as EnvironmentSetupRecord;
        await store.save(earlier);
        const acquire = jest.fn();
        const setup = new EnvironmentSetupService({ envForSetup: () => ({ acquire }) as any }, store, { capacityWaitMs: 0 });
        jest.spyOn(DBOS, 'runStep').mockImplementation(async (fn: any) => fn());
        const created = Date.now() - 3 * 60 * MIN - 1_000;
        jest.spyOn(DBOS, 'getWorkflowStatus').mockImplementation(async (id: string) => ({ workflowID: id, status: 'PENDING', createdAt: created }) as any);
        jest.spyOn(DBOS, 'listWorkflows').mockResolvedValue([{ workflowID: setupWorkflowId(earlierKey), status: 'PENDING', createdAt: created - 60 * MIN }] as any);
        const engine = new RunEngineService({ sweeper: false, releaseVersion: 'v2' } as any, {} as any, {} as any, {} as any, {} as any, {} as any, setup);

        const result = (await (engine as any).executeSetupWorkflow(cmd, {})) as EnvironmentSetupRecord;

        expect(result.state).toBe('blocked');
        expect(result.blockers.map((b) => b.signature)).toEqual(['setup:turn_timeout']);
        expect(acquire).not.toHaveBeenCalled();
        expect(await store.get(environmentId)).toMatchObject({ key: earlierKey, ...patch, yieldedRequestedAt: cmd.requestedAt });
        const last = { ...earlier, ...(earlier.state === 'blocked' ? { learn: { state: 'learned' } } : { state: 'active' }), updatedAt: now.toISOString() } as unknown as EnvironmentSetupRecord;
        await store.save(last);
        expect(await store.get(environmentId)).toMatchObject({ ...last, yieldedRequestedAt: cmd.requestedAt });
    });
});
