import type { RuntimeSuiteRequested } from '@libs/runtime/contracts/runtime-commands';
import { suiteDigestOf } from '@libs/runtime/suite';

import { FakeSuiteCell, FakeSuiteDemand, InMemorySuiteBaselines, InMemorySuiteRuns, InMemorySuiteSpecStats, SuiteClock, type FakeSuiteWorld } from './testing';
import { type SuiteConfig, SuiteEngine, type SuiteInputs } from './suite-engine';

// docs/runtime/e2e-suites.md section 4: the suite container answers localhost through a forwarder to the services the
// recipe exposes. A service that is not answering is the environment's fault: its specs are `infra`, never red tests,
// and a baseline that lost specs to it is run once more on a fresh host instead of being recorded incomplete.

const MIN = 60_000;
const ORG = 'org-a';
const ENV = 'env-shop';
const config: SuiteConfig = { runner: 'cypress', command: 'fake-runner --specs "{specs}"', service: 'e2e', env: {}, resultsGlob: 'results/*.xml', shardTimeoutMs: 25 * MIN, maxShards: 1 };
const sha = (c: string) => c.repeat(40);
const MAIN = sha('a');
const EXPOSE = [
    { service: 'web', port: 3000, kind: 'http' as const },
    { service: 'firebase', port: 5001, kind: 'http' as const },
];
const RESET = '`cy.request()` failed trying to load:\n\nhttp://127.0.0.1:5001/shop/us-central1/iam-api/healthz\n\nWe received this error at the network level:\n\n  > Error: read ECONNRESET';
const baselineRequest = (): RuntimeSuiteRequested => ({ suiteRunId: 'sr-b', organizationId: ORG, environmentId: ENV, repositoryId: 'repo-1', mode: 'baseline', mainSha: MAIN, requestedAt: '2026-11-23T12:00:00.000Z', key: 'sr-b' });
const prRequest = (): RuntimeSuiteRequested => ({ suiteRunId: 'sr-1', organizationId: ORG, environmentId: ENV, repositoryId: 'repo-1', mode: 'ci', prNumber: 7, prSha: sha('b'), mergeBase: MAIN, mainSha: MAIN, requestedAt: '2026-11-23T12:00:00.000Z', key: 'sr-1' });
/** The first shard's service dies 25 s after its claim came up, the way the environment's service did on a baseline shard. */
const shardZeroDiesAt25s = (claimId: string, ageMs: number) => (claimId.endsWith(':0') && ageMs >= 25_000 ? ['127.0.0.1:5001'] : []);

function world(scenario: Partial<FakeSuiteWorld> & Pick<FakeSuiteWorld, 'specs'>) {
    const clock = new SuiteClock();
    const cell = new FakeSuiteCell(clock, { expose: EXPOSE, ...scenario });
    const baselines = new InMemorySuiteBaselines();
    const runs = new InMemorySuiteRuns(clock);
    const engine = new SuiteEngine({ env: cell, runs, stats: new InMemorySuiteSpecStats(), demand: new FakeSuiteDemand(clock), clock, baselines });
    const specs = Object.keys(scenario.specs);
    const inputs = (): SuiteInputs => ({ config, specs: specs.map((path) => ({ path, sizeBytes: 100 })) });
    return { cell, baselines, runs, engine, inputs, digest: suiteDigestOf(config, specs), clock };
}
const statusOf = async (w: ReturnType<typeof world>, id: string) => Object.fromEntries((await w.runs.results(ORG, id)).filter((r) => r.phase === 'shard').map((r) => [r.spec, r.status]));

describe('a suite whose forwarded services are down', () => {
    it('waits for every forwarded service to answer before the suite command starts', async () => {
        const w = world({ specs: { 'a.cy.ts': {}, 'b.cy.ts': {} }, forwardDown: (_c, age) => (age < 20_000 ? ['firebase:5001'] : []) });
        const out = await w.engine.run(baselineRequest(), w.inputs());
        expect(w.cell.starts).toHaveLength(1);
        expect(out.state).toBe('passed');
        expect(await w.baselines.find(ORG, ENV, MAIN, w.digest)).toMatchObject({ status: 'complete' });
    });

    it('starts no command when a service never answers: every spec is infra with a forward_down cause, none is a red test', async () => {
        const w = world({ specs: { 'a.cy.ts': {}, 'b.cy.ts': {} }, forwardDown: () => ['firebase:5001'] });
        await w.engine.run(baselineRequest(), w.inputs());
        expect(w.cell.starts).toEqual([]);
        expect(await statusOf(w, 'sr-b')).toEqual({ 'a.cy.ts': 'infra', 'b.cy.ts': 'infra' });
        const rows = await w.runs.results(ORG, 'sr-b');
        expect(rows.find((r) => r.spec === 'a.cy.ts')?.errorSignature).toBe('forward_down: firebase:5001 did not answer from the suite container');
    });

    it('stops the shard when a service stops answering in the middle: the spec that hit it and the rest are infra, not red', async () => {
        const reset = { fail: RESET };
        const w = world({ specs: { 'a.cy.ts': {}, 'b.cy.ts': { main: [reset] }, 'c.cy.ts': { main: [reset] }, 'd.cy.ts': { main: [reset] } }, forwardDown: shardZeroDiesAt25s });
        await w.engine.run(baselineRequest(), w.inputs());
        const first = w.cell.starts[0];
        expect(first.specs).toHaveLength(4);
        const status = await statusOf(w, 'sr-b');
        expect(status['a.cy.ts']).toBe('passed');
        expect(Object.values(status).filter((s) => s === 'failed')).toEqual([]);
        expect(status['b.cy.ts']).toBe('infra');
    });

    it('keeps a red spec red when the forwarded services answer: the reset was the test\'s own', async () => {
        const w = world({ specs: { 'a.cy.ts': {}, 'b.cy.ts': { main: [{ fail: RESET }] } } });
        await w.engine.run(baselineRequest(), w.inputs());
        expect(await statusOf(w, 'sr-b')).toEqual({ 'a.cy.ts': 'passed', 'b.cy.ts': 'failed' });
    });
});

describe('a baseline that lost specs to the environment', () => {
    it('runs them once more on a fresh host on main and records the baseline complete', async () => {
        const reset = { fail: RESET };
        const w = world({ specs: { 'a.cy.ts': {}, 'b.cy.ts': { main: [reset, 'pass'] }, 'c.cy.ts': { main: [reset, 'pass'] } }, forwardDown: shardZeroDiesAt25s });
        const out = await w.engine.run(baselineRequest(), w.inputs());
        const fresh = w.cell.acquires.filter((a) => a.shard === 62);
        expect(fresh).toHaveLength(1);
        expect(fresh[0].ref).toEqual({ side: 'base', sha: MAIN });
        expect(await w.baselines.find(ORG, ENV, MAIN, w.digest)).toMatchObject({ status: 'complete', specs: { 'a.cy.ts': { status: 'passed' }, 'b.cy.ts': { status: 'passed' }, 'c.cy.ts': { status: 'passed' } } });
        expect(out.state).toBe('passed');
    });

    it('is recorded incomplete, with the specs infra, when the fresh host loses them too', async () => {
        const w = world({ specs: { 'a.cy.ts': {}, 'b.cy.ts': {} }, forwardDown: () => ['firebase:5001'] });
        const out = await w.engine.run(baselineRequest(), w.inputs());
        expect(w.cell.acquires.filter((a) => a.shard === 62)).toHaveLength(1);
        expect(await w.baselines.find(ORG, ENV, MAIN, w.digest)).toBeNull();
        expect(out.state).toBe('neutral');
    });
});

describe('a PR run whose service dies in the middle of a shard', () => {
    it('gives the specs it lost a fresh host instead of recording them red', async () => {
        const reset = { fail: RESET };
        const w = world({ specs: { 'a.cy.ts': {}, 'b.cy.ts': { pr: [reset, 'pass'] }, 'c.cy.ts': { pr: [reset, 'pass'] } }, forwardDown: shardZeroDiesAt25s });
        const out = await w.engine.run(prRequest(), w.inputs());
        expect(w.cell.acquires.filter((a) => a.shard === 62)).toHaveLength(1);
        expect(out.firstPass.map((s) => s.status)).toEqual(['passed', 'passed', 'passed']);
    });
});
