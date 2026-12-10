import type { RuntimeSuiteRequested } from '@libs/runtime/contracts/runtime-commands';

import { configureDegrade } from '../../shared/observability/degrade';
import type { KeepInput, KeepResult } from './suite-artifacts';
import { type SuiteConfig, SuiteEngine } from './suite-engine';
import { FakeSuiteCell, FakeSuiteDemand, InMemorySuiteQueue, InMemorySuiteRuns, InMemorySuiteSpecStats, SuiteClock, type FakeSuiteWorld } from './testing';

// A best-effort failure of the suite engine is no longer swallowed: it is counted (runtime.degraded{feature}) and
// the run goes on exactly as before (docs/runtime/degrade.md). Observability only: no verdict changes.

const MIN = 60_000;
const ORG = 'org-a';
const ENV = 'env-shop';
const MAIN = 'a'.repeat(40);
const config: SuiteConfig = { runner: 'cypress', command: 'fake-runner --specs "{specs}"', cwd: 'apps/dashboard', env: {}, resultsGlob: 'results/*.xml', shardTimeoutMs: 25 * MIN, maxShards: 1, artifacts: ['cypress/screenshots'] };
const ci: RuntimeSuiteRequested = { suiteRunId: 'sr-1', organizationId: ORG, environmentId: ENV, repositoryId: 'repo-1', mode: 'ci', prNumber: 7, prSha: 'b'.repeat(40), mergeBase: MAIN, mainSha: MAIN, requestedAt: '2026-11-28T12:00:00.000Z', key: 'sr-1' };
const baseline: RuntimeSuiteRequested = { ...ci, mode: 'baseline', key: 'sr-b', suiteRunId: 'sr-b' };

const counted: string[] = [];
beforeEach(() => {
    counted.length = 0;
    configureDegrade({ log: { write: () => undefined }, metrics: { recordDegraded: (f) => void counted.push(f), recordDegradeSinkFailed: () => undefined } });
});
afterEach(() => configureDegrade(undefined));

function world(spec: FakeSuiteWorld, deps: Record<string, unknown> = {}) {
    const clock = new SuiteClock();
    const cell = new FakeSuiteCell(clock, spec);
    const runs = new InMemorySuiteRuns(clock);
    const demand = new FakeSuiteDemand(clock);
    const engine = new SuiteEngine({ env: cell, runs, stats: new InMemorySuiteSpecStats(), demand, clock, ...deps } as never);
    const inputs = { config, specs: Object.keys(spec.specs).map((path) => ({ path, sizeBytes: 100 })) };
    return { clock, cell, runs, demand, engine, inputs };
}

describe('suite engine degrade', () => {
    it('a release, the demand end and the shard close that fail are counted as suite_cleanup and every cleanup call still runs', async () => {
        const w = world({ specs: { 'a.cy.ts': {}, 'b.cy.ts': {} } }, { claims: { forRun: async () => [{ claimId: 'claim:one', side: 'pr' }, { claimId: 'claim:two', side: 'pr' }] } });
        const release = w.cell.release.bind(w.cell);
        w.cell.release = async (id: string) => {
            if (id === 'claim:one') throw new Error('hub unreachable');
            return release(id);
        };
        w.demand.end = async () => {
            throw new Error('demand store down');
        };
        await w.engine.run({ ...baseline }, w.inputs);
        expect(w.cell.released).toContain('claim:two');
        expect(counted.filter((f) => f === 'suite_cleanup').length).toBeGreaterThanOrEqual(2);
        expect(counted.every((f) => f === 'suite_cleanup')).toBe(true);
    });

    it('a cleanup cancelled in the middle counts and carries on to the remaining releases', async () => {
        class DBOSWorkflowCancelledError extends Error {}
        const w = world({ specs: { 'a.cy.ts': {} } }, { claims: { forRun: async () => [{ claimId: 'claim:one', side: 'pr' }, { claimId: 'claim:two', side: 'pr' }] } });
        const release = w.cell.release.bind(w.cell);
        w.cell.release = async (id: string) => {
            if (id === 'claim:one') throw new DBOSWorkflowCancelledError('cancelled');
            return release(id);
        };
        await w.engine.run({ ...baseline }, w.inputs);
        expect(w.cell.released).toContain('claim:two');
        expect(w.demand.ended).toBe(1);
        expect(counted).toContain('suite_cleanup');
    });

    it('a run whose row cannot be closed after a throw counts suite_run_finish and still rethrows the original error', async () => {
        const w = world({ specs: { 'a.cy.ts': {} } });
        w.cell.acquire = async () => {
            throw new Error('hub answered 500');
        };
        w.runs.finish = async () => {
            throw new Error('db down');
        };
        await expect(w.engine.run({ ...baseline }, w.inputs)).rejects.toThrow('hub answered 500');
        expect(counted).toContain('suite_run_finish');
    });

    it('an artifact keeper that fails is counted as suite_artifacts and the suite still ends with its result', async () => {
        const keeper = {
            keep: async (_i: KeepInput): Promise<KeepResult> => {
                throw new Error('storage down');
            },
        };
        const w = world({ specs: { 'ok.cy.ts': {}, 'red.cy.ts': { pr: [{ fail: 'boom' }] } } }, { artifacts: keeper });
        const out = await w.engine.run({ ...ci }, w.inputs);
        expect(out.state).toBeDefined();
        expect(counted).toContain('suite_artifacts');
    });

    it('a queue release that fails at the end of a shard is counted as suite_queue', async () => {
        const queue = new InMemorySuiteQueue();
        queue.release = async () => {
            throw new Error('queue store down');
        };
        const w = world({ specs: { 'a.cy.ts': {}, 'b.cy.ts': {} } }, { queue });
        const out = await w.engine.run({ ...ci }, w.inputs);
        expect(out.state).toBeDefined();
        expect(counted).toContain('suite_queue');
    });

    it('a blocker write that fails is counted as suite_shard_blocker and does not fail the run', async () => {
        const w = world({ specs: { 'a.cy.ts': {} }, blocked: () => true });
        w.runs.recordShardBlocker = async () => {
            throw new Error('db down');
        };
        const out = await w.engine.run({ ...baseline }, w.inputs);
        expect(out.state).toBeDefined();
        expect(counted).toContain('suite_shard_blocker');
    });

    it('a shard mark that fails is counted as suite_shard_mark and does not fail the run', async () => {
        const w = world({ specs: { 'a.cy.ts': {} } });
        w.runs.markShard = async () => {
            throw new Error('db down');
        };
        const out = await w.engine.run({ ...baseline }, w.inputs);
        expect(out.state).toBeDefined();
        expect(counted).toContain('suite_shard_mark');
    });
});
