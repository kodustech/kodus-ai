import type { RuntimeSuiteRequested } from '@libs/runtime/contracts/runtime-commands';
import { suiteDigestOf } from '@libs/runtime/suite';

import { FakeSuiteCell, FakeSuiteDemand, InMemorySuiteBaselines, InMemorySuiteRuns, InMemorySuiteSpecStats, SuiteClock, type FakeSuiteWorld } from './testing';
import { CLAIM_WAIT_LOG_MS, type SuiteConfig, SuiteEngine, type SuiteInputs } from './suite-engine';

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
/** The first shard's service dies 15 s after its claim came up (right after a.cy.ts finishes at 10 s, before b.cy.ts fails at 20 s). */
const shardZeroDiesAt25s = (claimId: string, ageMs: number) => (claimId.endsWith(':0') && ageMs >= 15_000 ? ['127.0.0.1:5001'] : []);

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

describe('a suite service that forwards its own ports, without Kodus\'s forwarder', () => {
    // The probe asks the service itself there (`firebase:5001`), never 127.0.0.1: that is what the container reports when the emulators died.
    const serviceDiesAt25s = (claimId: string, ageMs: number) => (claimId.endsWith(':0') && ageMs >= 15_000 ? ['firebase:5001'] : []);
    const MEMORY = ['current 2147483648', 'max 2147483648', 'oom 3', 'oom_kill 2', 'proc 41 1800000 00:20:11 java', 'proc 90 3000 00:21:00 node'].join('\n');
    const diagExecs = (w: ReturnType<typeof world>) => w.cell.execServices.filter((e) => e.stepId.includes(':diag:'));

    it('leaves the spec that reset on 127.0.0.1 and the rest infra with the forward_down cause when the service probe says it is down, and records its memory facts once', async () => {
        const reset = { fail: RESET };
        const w = world({ specs: { 'a.cy.ts': {}, 'b.cy.ts': { main: [reset] }, 'c.cy.ts': { main: [reset] }, 'd.cy.ts': { main: [reset] } }, forwardDown: serviceDiesAt25s, diagnostics: (svc) => (svc === 'firebase' ? MEMORY : '') });
        await w.engine.run(baselineRequest(), w.inputs());
        const status = await statusOf(w, 'sr-b');
        expect(status['a.cy.ts']).toBe('passed');
        expect(Object.values(status).filter((x) => x === 'failed')).toEqual([]);
        expect(status['b.cy.ts']).toBe('infra');
        expect((await w.runs.results(ORG, 'sr-b')).find((r) => r.spec === 'b.cy.ts')?.errorSignature).toBe('forward_down: firebase:5001 did not answer from the suite container');
        // Once per claim: the shard's host and the fresh host the lost specs were given (it dies the same way).
        expect(diagExecs(w).map((e) => e.stepId)).toEqual(['sr-b-0:diag:firebase', 'sr-b-62:diag:firebase']);
        const shard0 = (await w.runs.shards(ORG, 'sr-b')).find((x) => x.shard === 0)!;
        expect(shard0.diagnostics).toEqual([{ service: 'firebase', claimId: expect.any(String), memoryCurrent: 2147483648, memoryMax: 2147483648, oom: 3, oomKill: 2, top: [{ pid: 41, rssKb: 1800000, elapsedSec: 1211, name: 'java' }, { pid: 90, rssKb: 3000, elapsedSec: 1260, name: 'node' }] }]);
    });

    it('logs one line with the memory numbers and the oom_kill count of the service found down', async () => {
        const lines: Array<Record<string, unknown>> = [];
        const w = world({ specs: { 'a.cy.ts': {}, 'b.cy.ts': {} }, forwardDown: () => ['firebase:5001'], diagnostics: () => MEMORY });
        const engine = new SuiteEngine({ ...(w.engine as unknown as { d: ConstructorParameters<typeof SuiteEngine>[0] }).d, log: (l) => lines.push(l) });
        await engine.run(baselineRequest(), w.inputs());
        expect(lines.filter((l) => l.service === 'firebase' && l.shard === 0)).toEqual([expect.objectContaining({ msg: 'suite.service_down', memoryCurrent: 2147483648, memoryMax: 2147483648, oomKill: 2 })]);
    });

    it('starts no command and records the diagnostics once when the service never answers', async () => {
        const w = world({ specs: { 'a.cy.ts': {}, 'b.cy.ts': {} }, forwardDown: () => ['firebase:5001'], diagnostics: () => MEMORY });
        await w.engine.run(baselineRequest(), w.inputs());
        expect(w.cell.starts).toEqual([]);
        expect(await statusOf(w, 'sr-b')).toEqual({ 'a.cy.ts': 'infra', 'b.cy.ts': 'infra' });
        expect(diagExecs(w).length).toBeGreaterThan(0);
        const perClaim = new Map<string, number>();
        for (const e of diagExecs(w)) perClaim.set(e.stepId.split(':')[0], (perClaim.get(e.stepId.split(':')[0]) ?? 0) + 1);
        expect([...perClaim.values()].every((n) => n === 1)).toBe(true);
    });

    it('keeps the spec a plain failure and reads nothing from the service when it answers', async () => {
        const w = world({ specs: { 'a.cy.ts': {}, 'b.cy.ts': { main: [{ fail: RESET }] } }, diagnostics: () => MEMORY });
        await w.engine.run(baselineRequest(), w.inputs());
        expect(await statusOf(w, 'sr-b')).toEqual({ 'a.cy.ts': 'passed', 'b.cy.ts': 'failed' });
        expect(diagExecs(w)).toEqual([]);
    });

    it('still runs the verdict when the diagnostics cannot be read', async () => {
        const w = world({ specs: { 'a.cy.ts': {}, 'b.cy.ts': {} }, forwardDown: () => ['firebase:5001'] });
        await w.engine.run(baselineRequest(), w.inputs());
        expect(await statusOf(w, 'sr-b')).toEqual({ 'a.cy.ts': 'infra', 'b.cy.ts': 'infra' });
        const shard0 = (await w.runs.shards(ORG, 'sr-b')).find((x) => x.shard === 0)!;
        expect(shard0.diagnostics?.[0]).toEqual({ service: 'firebase', claimId: expect.any(String), top: [], unreadable: 'empty' });
    });
});

describe('the environment_down stop', () => {
    // 14 specs red on a localhost request that timed out (ETIMEDOUT, a form the forward probe used to ignore): the stop must probe and read the service like the gate does.
    const many = Array.from({ length: 14 }, (_, i) => `e${String(i).padStart(2, '0')}.cy.ts`);
    const ETIMEDOUT = { fail: '`cy.request()` failed trying to load:\n\nhttp://localhost:5001/shop/x\n\nError: connect ETIMEDOUT 127.0.0.1:5001' };
    const failing = () => Object.fromEntries(many.map((n) => [n, { ms: 60_000, pr: [ETIMEDOUT] }]));
    const MEMORY = ['current 100', 'max 200', 'proc 41 1800000 00:20:11 java'].join('\n');
    const shardZero = async (w: ReturnType<typeof world>) => (await w.runs.shards(ORG, 'sr-1')).find((x) => x.shard === 0)!;
    const notRunCauses = async (w: ReturnType<typeof world>) => (await w.runs.results(ORG, 'sr-1')).filter((r) => r.status === 'not_run').map((r) => r.errorSignature);
    const inputs = (w: ReturnType<typeof world>) => ({ ...w.inputs(), specs: many.map((path) => ({ path, sizeBytes: 100 })) });

    it('probes the forwarded ports and stores the diagnostics of the service found down before it stops', async () => {
        // The gate and the probes of the red specs answer; once ten results are stored (the batch the stop judges) firebase is found down.
        let recorded = 0;
        const w = world({ specs: failing(), diagnostics: (svc) => (svc === 'firebase' ? MEMORY : ''), forwardDown: () => (recorded >= 10 ? ['firebase:5001'] : []) });
        const record = w.runs.recordResults.bind(w.runs);
        w.runs.recordResults = async (org, id, from, rows) => {
            recorded += rows.length;
            await record(org, id, from, rows);
        };
        await w.engine.run(prRequest(), inputs(w));
        const causes = await notRunCauses(w);
        expect(causes.length).toBeGreaterThan(0);
        expect(causes.every((c) => c === 'environment_down')).toBe(true);
        expect((await shardZero(w)).diagnostics).toEqual([expect.objectContaining({ service: 'firebase', memoryCurrent: 100, memoryMax: 200 })]);
    });

    it('stores a marker saying why when it has no service to ask (a localhost port no forward target owns)', async () => {
        const w = world({ specs: Object.fromEntries(many.map((n) => [n, { ms: 60_000, pr: [{ fail: ETIMEDOUT.fail.replace('5001', '7777') }] }])), forwarder: false });
        await w.engine.run(prRequest(), inputs(w));
        expect((await notRunCauses(w)).length).toBeGreaterThan(0);
        expect((await shardZero(w)).diagnostics).toEqual([{ service: 'environment_down', claimId: expect.any(String), top: [], unreadable: 'no_target' }]);
    });

    it('stores a marker when every forwarded service answers at the stop', async () => {
        const w = world({ specs: failing() });
        await w.engine.run(prRequest(), inputs(w));
        expect((await notRunCauses(w)).length).toBeGreaterThan(0);
        expect((await shardZero(w)).diagnostics).toEqual([expect.objectContaining({ service: 'environment_down', unreadable: 'answering' })]);
    });
});

describe('a service found down whose diagnostics cannot be read', () => {
    const down = () => ['firebase:5001'];
    const shard0 = async (w: ReturnType<typeof world>) => (await w.runs.shards(ORG, 'sr-b')).find((x) => x.shard === 0)!;

    it('stores an unreadable marker with the reason when the exec exits non-zero', async () => {
        const w = world({ specs: { 'a.cy.ts': {} }, forwardDown: down });
        const exec = w.cell.exec.bind(w.cell);
        w.cell.exec = (async (claimId: string, req: Parameters<typeof exec>[1]) => ((req as { stepId: string }).stepId.includes(':diag:') ? { ...(await exec(claimId, req)), exitCode: 1, stdout: '' } : exec(claimId, req))) as typeof exec;
        await w.engine.run(baselineRequest(), w.inputs());
        expect((await shard0(w)).diagnostics?.[0]).toEqual({ service: 'firebase', claimId: expect.any(String), top: [], unreadable: 'exit_nonzero' });
    });

    it('keeps what a read printed even when its status is not zero', async () => {
        const w = world({ specs: { 'a.cy.ts': {} }, forwardDown: down });
        const exec = w.cell.exec.bind(w.cell);
        w.cell.exec = (async (claimId: string, req: Parameters<typeof exec>[1]) => ((req as { stepId: string }).stepId.includes(':diag:') ? { ...(await exec(claimId, req)), exitCode: 1, stdout: 'current 5\nproc 4 100 00:05 emulator' } : exec(claimId, req))) as typeof exec;
        await w.engine.run(baselineRequest(), w.inputs());
        expect((await shard0(w)).diagnostics?.[0]).toMatchObject({ service: 'firebase', memoryCurrent: 5, top: [{ pid: 4, rssKb: 100, elapsedSec: 5, name: 'emulator' }] });
        expect((await shard0(w)).diagnostics?.[0]?.unreadable).toBeUndefined();
    });

    it('records container_exited with the exit code and OOM flag the cell read when the exec could not enter the container', async () => {
        const w = world({ specs: { 'a.cy.ts': {} }, forwardDown: down });
        const exec = w.cell.exec.bind(w.cell);
        const stderr = 'container_exited status=exited exit_code=137 oom_killed=true restarts=2\nError response from daemon: container x is not running';
        w.cell.exec = (async (claimId: string, req: Parameters<typeof exec>[1]) => ((req as { stepId: string }).stepId.includes(':diag:') ? { ...(await exec(claimId, req)), exitCode: 126, stdout: '', stderr } : exec(claimId, req))) as typeof exec;
        await w.engine.run(baselineRequest(), w.inputs());
        expect((await shard0(w)).diagnostics?.[0]).toEqual({ service: 'firebase', claimId: expect.any(String), top: [], unreadable: 'container_exited', cause: ['container_exited: status exited, exit code 137, oom killed true, 2 restarts'] });
    });

    it('stores an unreadable marker when the exec throws', async () => {
        const w = world({ specs: { 'a.cy.ts': {} }, forwardDown: down });
        const exec = w.cell.exec.bind(w.cell);
        w.cell.exec = (async (claimId: string, req: Parameters<typeof exec>[1]) => ((req as { stepId: string }).stepId.includes(':diag:') ? Promise.reject(new Error('gone')) : exec(claimId, req))) as typeof exec;
        await w.engine.run(baselineRequest(), w.inputs());
        expect((await shard0(w)).diagnostics?.[0]).toEqual({ service: 'firebase', claimId: expect.any(String), top: [], unreadable: 'error' });
    });

    it('creates the shard row when there is none (a host that was never planned) instead of dropping the diagnostics', async () => {
        const w = world({ specs: { 'a.cy.ts': {} } });
        await w.runs.create({ suiteRunId: 'sr-x', organizationId: ORG, environmentId: ENV, repositoryId: 'repo-1', mode: 'baseline', state: 'running', mainSha: MAIN, requestedAt: new Date(0) } as never);
        await w.runs.recordShardDiagnostics(ORG, 'sr-x', 62, { service: 'db', top: [], unreadable: 'no_answer' });
        expect(await w.runs.shards(ORG, 'sr-x')).toEqual([{ shard: 62, specs: [], state: 'planned', diagnostics: [{ service: 'db', top: [], unreadable: 'no_answer' }] }]);
    });
});

describe('a suite container without Kodus\'s forwarder', () => {
    const EXPOSE2 = [...EXPOSE, { service: 'app', port: 4400, kind: 'http' as const }, { service: 'app', port: 9099, kind: 'http' as const }];
    const RESET_9099 = RESET.replace('127.0.0.1:5001/shop/us-central1/iam-api/healthz', '127.0.0.1:9099/identitytoolkit');
    const probesOf = (w: ReturnType<typeof world>) => w.cell.probes.map((c) => c.slice(c.lastIndexOf("' ") + 2));

    it('runs its specs even when a service port no test reaches on localhost (4400) never answers: no pre-shard gate', async () => {
        const w = world({ specs: { 'a.cy.ts': {}, 'b.cy.ts': {} }, expose: EXPOSE2, forwarder: false, forwardDown: () => ['app:4400'] });
        const out = await w.engine.run(baselineRequest(), w.inputs());
        expect(w.cell.starts).toHaveLength(1);
        expect(out.state).toBe('passed');
        expect(probesOf(w).every((p) => p.startsWith('gate '))).toBe(true);
    });

    it('leaves a spec that reset on 127.0.0.1:5001 and the rest infra when firebase:5001 is down, probing only that port', async () => {
        const reset = { fail: RESET };
        const w = world({ specs: { 'a.cy.ts': {}, 'b.cy.ts': { main: [reset] }, 'c.cy.ts': { main: [reset] }, 'd.cy.ts': { main: [reset] } }, expose: EXPOSE2, forwarder: false, forwardDown: (c, age) => (c.endsWith(':0') && age >= 15_000 ? ['firebase:5001', 'app:4400'] : []) });
        await w.engine.run(baselineRequest(), w.inputs());
        const status = await statusOf(w, 'sr-b');
        expect(status['b.cy.ts']).toBe('infra');
        expect((await w.runs.results(ORG, 'sr-b')).find((r) => r.spec === 'b.cy.ts')?.errorSignature).toBe('forward_down: firebase:5001 did not answer from the suite container');
        expect(probesOf(w).filter((p) => !p.startsWith('gate '))[0]).toBe('firebase:5001');
    });

    it('keeps a spec that reset on 127.0.0.1:9099 a plain failure when 9099 is not a forward target, and probes nothing', async () => {
        const w = world({ specs: { 'a.cy.ts': {}, 'b.cy.ts': { main: [{ fail: RESET_9099 }] } }, expose: [{ service: 'firebase', port: 5001, kind: 'http' as const }], forwarder: false, forwardDown: () => ['firebase:5001'] });
        await w.engine.run(baselineRequest(), w.inputs());
        expect(await statusOf(w, 'sr-b')).toEqual({ 'a.cy.ts': 'passed', 'b.cy.ts': 'failed' });
        expect(probesOf(w).filter((p) => !p.startsWith('gate '))).toEqual([]);
    });

    it('keeps the spec a plain failure when the reset service answers', async () => {
        const w = world({ specs: { 'a.cy.ts': {}, 'b.cy.ts': { main: [{ fail: RESET }] } }, forwarder: false });
        await w.engine.run(baselineRequest(), w.inputs());
        expect(await statusOf(w, 'sr-b')).toEqual({ 'a.cy.ts': 'passed', 'b.cy.ts': 'failed' });
    });

    it('still gates the shard when Kodus\'s forwarder is there and a port never answers', async () => {
        const w = world({ specs: { 'a.cy.ts': {} }, expose: EXPOSE2, forwardDown: () => ['app:4400'] });
        await w.engine.run(baselineRequest(), w.inputs());
        expect(w.cell.starts).toEqual([]);
        expect(await statusOf(w, 'sr-b')).toEqual({ 'a.cy.ts': 'infra' });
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

describe('a down service whose container is already gone', () => {
    const down = () => ['firebase:5001'];
    const deadExec = (w: ReturnType<typeof world>) => {
        const exec = w.cell.exec.bind(w.cell);
        w.cell.exec = (async (claimId: string, req: Parameters<typeof exec>[1]) => ((req as { stepId: string }).stepId.includes(':diag:') ? { ...(await exec(claimId, req)), exitCode: 1, stdout: '' } : exec(claimId, req))) as typeof exec;
    };
    const run = async (workloadStates: (org: string, claimId: string, limit: number) => Promise<Array<{ signature: string; message: string }>>) => {
        const w = world({ specs: { 'a.cy.ts': {} }, forwardDown: down });
        deadExec(w);
        const engine = new SuiteEngine({ env: w.cell, runs: w.runs, stats: new InMemorySuiteSpecStats(), demand: new FakeSuiteDemand(w.clock), clock: w.clock, baselines: w.baselines, claims: { forRun: async () => [], workloadStates } });
        await engine.run(baselineRequest(), w.inputs());
        return (await w.runs.shards(ORG, 'sr-b')).find((x) => x.shard === 0)!;
    };

    it('names the cause from the claim workload_state rows next to the unreadable marker', async () => {
        const asked: Array<[string, string, number]> = [];
        const shard = await run(async (org, claimId, limit) => {
            asked.push([org, claimId, limit]);
            return [{ signature: 'app:oom_killed:137:2', message: 'service app oom killed (exit 137)' }, { signature: 'cgroup:oom_kill:1', message: '' }];
        });
        expect(shard.diagnostics).toEqual([{ service: 'firebase', claimId: expect.any(String), top: [], unreadable: 'exit_nonzero', cause: ['app:oom_killed:137:2: service app oom killed (exit 137)', 'cgroup:oom_kill:1'] }]);
        expect(asked[0]![0]).toBe(ORG);
        expect(asked[0]![2]).toBe(8);
    });

    it('keeps at most 8 entries of at most 240 characters, one line each', async () => {
        const shard = await run(async () => Array.from({ length: 12 }, (_, i) => ({ signature: `app:exited:1:${i}`, message: `line one\nline two ${'x'.repeat(400)}` })));
        const cause = shard.diagnostics![0]!.cause!;
        expect(cause).toHaveLength(8);
        expect(cause.every((c) => c.length <= 240 && !c.includes('\n'))).toBe(true);
    });

    it('still stores the marker, without a cause, when the rows cannot be read', async () => {
        const shard = await run(async () => {
            throw new Error('pg down');
        });
        expect(shard.diagnostics).toEqual([{ service: 'firebase', claimId: expect.any(String), top: [], unreadable: 'exit_nonzero' }]);
    });
});

describe('a shard waiting for its claim', () => {
    it('logs suite.claim_waiting at the log pace with the waited time, and stops when the claim comes', async () => {
        let ticks: Array<() => void> = [];
        const paces: number[] = [];
        const ticker = (ms: number, fn: () => void) => {
            paces.push(ms);
            ticks.push(fn);
            return () => {
                ticks = ticks.filter((t) => t !== fn);
            };
        };
        const lines: Array<Record<string, unknown>> = [];
        const w = world({ specs: { 'a.cy.ts': {} } });
        let release!: () => void;
        const held = new Promise<void>((r) => (release = r));
        let holding = 0;
        const acquire = w.cell.acquire.bind(w.cell);
        w.cell.acquire = async (r) => {
            holding++;
            await held;
            return acquire(r);
        };
        const engine = new SuiteEngine({ env: w.cell, runs: w.runs, stats: new InMemorySuiteSpecStats(), demand: new FakeSuiteDemand(w.clock), clock: w.clock, baselines: w.baselines, ticker, log: (l) => lines.push(l) });
        const done = engine.run(baselineRequest(), w.inputs());
        while (holding === 0) await new Promise((r) => setImmediate(r));
        expect(paces).toContain(CLAIM_WAIT_LOG_MS);
        w.clock.t += 2 * CLAIM_WAIT_LOG_MS;
        for (const t of [...ticks]) t();
        const waiting = lines.filter((l) => l.msg === 'suite.claim_waiting');
        expect(waiting).toEqual([expect.objectContaining({ suiteRunId: 'sr-b', 'kodus.organization.id': expect.any(String), shard: 0, idempotencyKey: expect.stringContaining('sr-b'), claimId: expect.stringMatching(/\S/), waitedMs: 2 * CLAIM_WAIT_LOG_MS })]);
        release();
        await done;
        expect(ticks).toEqual([]);
    });
});

describe('a suite whose workload service the cell reported dead', () => {
    const OOM = { signature: 'app:oom_killed:137:0', message: 'service app oom killed (status exited, exit code 137, 0 restarts, memory limit 9546 MB, kill confirmed by the container state)' };
    const run = async (rows: Array<{ signature: string; message: string }>) => {
        const clock = new SuiteClock();
        const cell = new FakeSuiteCell(clock, { specs: { 'a.cy.ts': {}, 'b.cy.ts': { main: [{ fail: RESET }] }, 'c.cy.ts': { main: [{ fail: RESET }] } }, expose: [] });
        const runs = new InMemorySuiteRuns(clock);
        const engine = new SuiteEngine({ env: cell, runs, stats: new InMemorySuiteSpecStats(), demand: new FakeSuiteDemand(clock), clock, baselines: new InMemorySuiteBaselines(), claims: { forRun: async () => [], workloadStates: async () => rows } });
        const specs = ['a.cy.ts', 'b.cy.ts', 'c.cy.ts'];
        await engine.run(baselineRequest(), { config, specs: specs.map((path) => ({ path, sizeBytes: 100 })) });
        const results = (await runs.results(ORG, 'sr-b')).filter((r) => r.phase === 'shard');
        return Object.fromEntries(results.map((r) => [r.spec, r]));
    };

    it('leaves the specs that reset after the death infra, with the service and the reason as the cause, not red', async () => {
        const by = await run([OOM, { signature: 'cgroup:oom_kill:1', message: '' }]);
        expect(by['b.cy.ts']!.status).toBe('infra');
        expect(by['b.cy.ts']!.errorSignature).toMatch(/^service_died: app was killed for memory \(exit 137\): .*memory limit 9546 MB/);
        expect(Object.values(by).filter((r) => r.status === 'failed')).toEqual([]);
    });

    it('keeps the red spec red when the cell reported no service dead', async () => {
        const by = await run([]);
        expect(by['b.cy.ts']!.status).toBe('failed');
    });

    it('does not take a cgroup-only row for a named service', async () => {
        const by = await run([{ signature: 'cgroup:oom_kill:1', message: 'the kernel OOM-killed 1 process(es)' }]);
        expect(by['b.cy.ts']!.status).toBe('failed');
    });
});

describe('the cell\'s workload report is attached to the shard whatever its specs failed on', () => {
    const OOM = [{ signature: 'app:oom_killed:137:0', message: 'service app oom killed (status exited, exit code 137, 0 restarts)' }, { signature: 'cgroup:oom_kill:3', message: "the kernel OOM-killed 3 process(es) in the claim's memory budget since ready" }];
    const run = async (rows: Array<{ signature: string; message: string }>, specs: Record<string, { pr?: unknown[] }> = { 'a.cy.ts': { pr: [{ fail: 'login timed out after 30000ms' }] } }) => {
        const w = world({ specs: specs as never });
        const lines: Array<Record<string, unknown>> = [];
        const engine = new SuiteEngine({ env: w.cell, runs: w.runs, stats: new InMemorySuiteSpecStats(), demand: new FakeSuiteDemand(w.clock), clock: w.clock, baselines: w.baselines, claims: { forRun: async () => [], workloadStates: async () => rows }, log: (l) => lines.push(l) });
        await engine.run(baselineRequest(), w.inputs());
        return { shards: await w.runs.shards(ORG, 'sr-b'), lines };
    };

    it('stores one entry per service (the claim\'s cgroup count apart) when every spec failed on something that is not a connection reset', async () => {
        const { shards, lines } = await run(OOM);
        expect(shards.find((s) => s.shard === 0)?.diagnostics).toEqual([
            { service: 'app', claimId: expect.any(String), top: [], reported: true, cause: ['app:oom_killed:137:0: service app oom killed (status exited, exit code 137, 0 restarts)'] },
            { service: 'claim', claimId: expect.any(String), top: [], reported: true, cause: ["cgroup:oom_kill:3: the kernel OOM-killed 3 process(es) in the claim's memory budget since ready"] },
        ]);
        expect(lines.filter((l) => l.msg === 'suite.workload_state').map((l) => l.service)).toEqual(['app', 'claim']);
    });

    it('stores nothing when the cell reported nothing, and redacts a token in a message', async () => {
        expect((await run([])).shards.every((s) => s.diagnostics === undefined)).toBe(true);
        const token = `ghp_${'a1B2c3D4e5'.repeat(4)}`;
        const { shards } = await run([{ signature: 'app:exited:1:0', message: `service app exited ${token}` }]);
        expect(JSON.stringify(shards)).not.toContain(token);
    });

    it('adds nothing when a down service\'s diagnostics already carry the rows', async () => {
        const w = world({ specs: { 'a.cy.ts': {} }, forwardDown: () => ['firebase:5001'] });
        const engine = new SuiteEngine({ env: w.cell, runs: w.runs, stats: new InMemorySuiteSpecStats(), demand: new FakeSuiteDemand(w.clock), clock: w.clock, baselines: w.baselines, claims: { forRun: async () => [], workloadStates: async () => OOM } });
        await engine.run(baselineRequest(), w.inputs());
        const entries = (await w.runs.shards(ORG, 'sr-b')).flatMap((s) => s.diagnostics ?? []);
        expect(entries.length).toBeGreaterThan(0);
        expect(entries.filter((e) => e.reported)).toEqual([]);
        expect(new Set(entries.map((e) => e.service))).toEqual(new Set(['firebase']));
    });
});

describe('a service the cell reported dead, read on any failed spec', () => {
    const ASSERT = 'AssertionError: expected http://localhost:3000/login to match /dashboard/\n\nTimed out retrying after 4000ms: cy.wait() timed out waiting 5000ms for the 1st request to the route: `session`. No request ever occurred.';
    const OOM = { signature: 'app:oom_killed:0:0', message: 'service app oom killed (status running, exit code 0, 0 restarts, memory limit 9547 MB, kill confirmed by the container state)' };
    const EXIT = { signature: 'app:exited:1:0', message: 'service app exited (status exited, exit code 1, 0 restarts)' };
    const names = ['a.cy.ts', 'b.cy.ts', 'c.cy.ts', 'd.cy.ts'];
    const run = async (rows: Array<{ signature: string; message: string }>, failing: string[] = ['b.cy.ts', 'c.cy.ts', 'd.cy.ts']) => {
        const w = world({ specs: Object.fromEntries(names.map((n) => [n, failing.includes(n) ? { pr: [{ fail: ASSERT }], main: [{ fail: ASSERT }] } : {}])) as never, expose: [] });
        let reads = 0;
        const engine = new SuiteEngine({ env: w.cell, runs: w.runs, stats: new InMemorySuiteSpecStats(), demand: new FakeSuiteDemand(w.clock), clock: w.clock, baselines: w.baselines, claims: { forRun: async () => [], workloadStates: async () => (reads++, rows) } });
        const out = await engine.run(prRequest(), w.inputs());
        const by = Object.fromEntries((await w.runs.results(ORG, 'sr-1')).filter((r) => r.phase === 'shard').map((r) => [r.spec, r]));
        return { out, by, w, reads: () => reads, freshHosts: w.cell.acquires.filter((a) => a.shard === 62).length };
    };

    it('leaves a spec that failed on an assertion infra with the OOM cause, no PR regression and no fresh host', async () => {
        const { out, by, freshHosts } = await run([OOM]);
        expect(by['b.cy.ts']!.status).toBe('infra');
        expect(by['b.cy.ts']!.errorSignature).toMatch(/^service_died: app was killed for memory \(exit 0\): .*memory limit 9547 MB/);
        expect(Object.values(by).filter((r) => r.status === 'failed')).toEqual([]);
        expect(out.classification?.tests.some((t) => t.class === 'regression')).toBe(false);
        expect(freshHosts).toBe(0);
    });

    it('handles a plain exit as a death too and still gives its unrun specs a fresh host', async () => {
        const { by, freshHosts } = await run([EXIT]);
        expect(by['b.cy.ts']!.status).toBe('infra');
        expect(by['b.cy.ts']!.errorSignature).toBe('service_died: app exited (exit 1): service app exited (status exited, exit code 1, 0 restarts)');
        expect(freshHosts).toBe(1);
    });

    it('records the assertion failure as the test\'s own when no workload died', async () => {
        const { by, freshHosts } = await run([]);
        expect(by['b.cy.ts']!.status).toBe('failed');
        expect(freshHosts).toBe(0);
    });

    it('reads the workload rows once per poll, not once per failing spec', async () => {
        // Every spec takes the same time, so the 30 results arrive in one poll.
        const readsWith = async (plan: Record<string, unknown>) => {
            const w = world({ specs: Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`s${i}.cy.ts`, { ms: 100, ...plan }])) as never, expose: [] });
            let reads = 0;
            const engine = new SuiteEngine({ env: w.cell, runs: w.runs, stats: new InMemorySuiteSpecStats(), demand: new FakeSuiteDemand(w.clock), clock: w.clock, baselines: w.baselines, claims: { forRun: async () => [], workloadStates: async () => (reads++, []) } });
            await engine.run(baselineRequest(), w.inputs());
            return reads;
        };
        // The shard's end reads once anyway: 30 failing specs in one poll add exactly one read.
        expect((await readsWith({ main: [{ fail: ASSERT }] })) - (await readsWith({}))).toBe(1);
    });
});
