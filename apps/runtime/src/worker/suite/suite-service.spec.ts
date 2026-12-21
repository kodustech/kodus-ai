import { suitePublishKey, type RuntimeSuitePublishRequested } from '@libs/runtime/run';
import { SuitePublisher } from './suite-publisher';
import { LIST_HOST_SHARD } from './spec-lister';
import type { AcquireRequest, ExecRequest } from '@libs/runtime/environment';
import type { RuntimeSuiteRequested } from '@libs/runtime/contracts/runtime-commands';

import { parseRecipe } from '@libs/runtime/protocol/recipe';
import { suiteDigestOf } from '@libs/runtime/suite';

import { InMemoryEvidenceStore } from '../../shared/evidence/testing';

import { suiteConfigOf } from './suite-config';
import { FakeSuiteCell, FakeSuiteDemand, InMemorySuiteBaselines, InMemorySuiteCoverageMaps, InMemorySuiteRuns, InMemorySuiteSelectionState, InMemorySuiteShadows, InMemorySuiteSpecStats, SuiteClock, type FakeSuiteWorld } from './testing';
import { SuiteService, type SuiteServiceDeps } from './suite-service';

// The workflow body of a suite run (docs/runtime/e2e-suites.md section 11): read the recipe's suite block, list the specs on
// a template host, run the engine, keep what the engine decided. Real engine and stores' twins; a fake cell.

const ORG = 'org-a';
const ENV = 'env-shop';
const MAIN = 'a'.repeat(40);
const PR = 'b'.repeat(40);
const RECIPE = `version: 1
services:
  compose:
    public: app
suite:
  runner: cypress
  command: fake-runner --specs "{specs}"
  cwd: apps/dashboard
  specs: "cypress/e2e/**/*.cy.ts"
  shards: 1
`;
const passthrough = <T>(_name: string, fn: () => Promise<T>) => fn();
const request = (over: Partial<RuntimeSuiteRequested> = {}): RuntimeSuiteRequested => ({
    suiteRunId: 'sr-1', organizationId: ORG, environmentId: ENV, repositoryId: 'repo-1', repositoryFullName: 'acme/shop', mode: 'ci', prNumber: 7, prSha: PR, mergeBase: MAIN, mainSha: MAIN,
    requestedAt: '2026-11-23T12:00:00.000Z', key: 'sr-1', repoToken: 'sealed:v1:t0', moreRepoTokens: ['sealed:v1:t1', 'sealed:v1:t2', 'sealed:v1:t3', 'sealed:v1:t4'], ...over,
});

const cancelError = () => Object.assign(new Error('workflow cancelled'), { name: 'DBOSWorkflowCancelledError' });

function world(over: { superseded?: boolean; cadenceMs?: number; lazySkipped?: string[]; recipe?: string | null; files?: Array<{ path: string; content: string }>; machineSize?: { memoryMb: number; cpus: number }; ready?: boolean; specs?: FakeSuiteWorld['specs']; main?: string[]; setupMissing?: boolean; publisher?: boolean; map?: any; maps?: InMemorySuiteCoverageMaps; baselines?: InMemorySuiteBaselines; diffSince?: SuiteServiceDeps['diffSince']; evidence?: InMemoryEvidenceStore; shots?: Record<string, Buffer>; shadow?: { shadows: InMemorySuiteShadows; selection: InMemorySuiteSelectionState; alerts?: unknown[] } } = {}) {
    const published: string[] = [];
    const finishedStates: string[] = [];
    const clock = new SuiteClock();
    const main = over.main ?? ['cypress/e2e/a.cy.ts', 'cypress/e2e/b.cy.ts'];
    const specs = over.specs ?? Object.fromEntries(main.map((p) => [p.replace(/^apps\/dashboard\//, ''), {}]));
    const cell = new FakeSuiteCell(clock, { specs });
    const tokens: string[] = [];
    const baselineStarted: string[] = [];
    const listing = main.map((p) => `  100 ${p}`).join('\n') + '\n  200 total\n';
    const env = {
        acquire: (r: AcquireRequest) => cell.acquire(r),
        release: (c: string) => cell.release(c),
        exec: async (c: string, r: ExecRequest) => {
            // The artifact keeper's reads: the files the runner left for the failed spec.
            if (r.stepId.includes(':art-list:')) return { stepId: r.stepId, exitCode: 0, stdout: Object.entries(over.shots ?? {}).map(([p, b]) => `${b.length} ${p}`).join('\n') + '\n', stderr: '', truncated: false, durationMs: 1, transport: 'ok' as const };
            if (r.stepId.includes(':art-read:')) {
                const file = Object.entries(over.shots ?? {}).find(([p]) => r.command.includes(p));
                return { stepId: r.stepId, exitCode: 0, stdout: file ? file[1].toString('hex') : '', stderr: '', truncated: false, durationMs: 1, transport: 'ok' as const };
            }
            return exec2(c, r);
        },
    };
    const exec2 = async (c: string, r: ExecRequest) => (r.stepId.endsWith('-list') ? { stepId: r.stepId, exitCode: 0, stdout: listing, stderr: '', truncated: false, durationMs: 1, transport: 'ok' as const } : cell.exec(c, r));
    const runs = new InMemorySuiteRuns(clock);
    const baselines = over.baselines ?? new InMemorySuiteBaselines();
    // A map is recorded by a baseline of main, in which every spec passed: the guard of selection (a spec with no pass on main always runs) finds them.
    if (over.map && !over.baselines) void baselines.record({ organizationId: ORG, environmentId: ENV, mainSha: over.map.mainSha, suiteDigest: over.map.suiteDigest, status: 'complete', specs: Object.fromEntries(Object.keys(over.map.specs).map((p) => [p, { status: 'passed' as const, durationMs: 1 }])), finishedAt: new Date(0) });
    const demand = new FakeSuiteDemand(clock);
    const demandScopes: unknown[] = [];
    const deps: SuiteServiceDeps = {
        setups: { get: async () => (over.setupMissing ? null : ({ environmentId: ENV, organizationId: ORG, imageId: 'img-1', expose: [], recipe: { path: '.kodus/workspace.yaml', sha: MAIN, state: over.recipe === null ? 'absent' : 'found', content: over.recipe ?? RECIPE, digest: 'rd-1', ...(over.files ? { files: over.files } : {}) }, ...(over.machineSize ? { machineSize: over.machineSize } : {}) } as never)) },
        environment: (ctx) => {
            tokens.push(...ctx.tokens);
            return env;
        },
        demand: (scope) => (demandScopes.push(scope), demand),
        runs,
        stats: new InMemorySuiteSpecStats(),
        baselines,
        ...(over.evidence ? { evidence: over.evidence } : {}),
        ...(over.shadow ? { shadows: over.shadow.shadows, selection: over.shadow.selection, alerts: (e: unknown) => void over.shadow!.alerts?.push(e) } : {}),
        templates: { hasReady: async () => over.ready ?? true },
        baselineRequests: { markStarted: async (_o, _e, sha) => (baselineStarted.push(sha), !over.superseded), markLazy: async (_o, _e, sha) => void over.lazySkipped?.push(sha) },
        ...(over.cadenceMs !== undefined ? { baselineCadenceMs: over.cadenceMs } : {}),
        clock,
        ...(over.diffSince ? { diffSince: over.diffSince } : {}),
        ...(over.maps ? { maps: over.maps } : over.map ? { maps: { newest: async () => over.map, record: async () => ({ stored: true }) } } : {}),
        ...(over.publisher ? { publisher: { started: async (c) => void published.push(`started:${c.mode}`), finished: async (_c, r, s) => void (published.push(`finished:${r.status}:${s.cwd}`), 'state' in r && finishedStates.push(r.state)), cancelled: async () => void published.push('cancelled') } } : {}),
    };
    return { deps, service: new SuiteService(deps), finishedStates, clockNow: () => clock.now(), cell, runs, baselines, demand, demandScopes, tokens, baselineStarted, published };
}

describe('running a suite as a workflow', () => {
    it('lists the specs of main on a template host, runs them in the PR claim and ends the run with its state', async () => {
        const w = world();
        const out = await w.service.run(request(), passthrough);
        expect(out).toMatchObject({ status: 'ran', suiteRunId: 'sr-1', state: 'passed', replayed: false });
        expect(w.cell.starts.flatMap((s) => s.specs).sort()).toEqual(['cypress/e2e/a.cy.ts', 'cypress/e2e/b.cy.ts']);
        expect((await w.runs.get(ORG, 'sr-1'))?.state).toBe('passed');
        // The listing host and every claim are released and the demand ended.
        expect(w.demand.ended).toBe(1);
        expect(w.cell.claims.size).toBe(w.cell.released.length);
    });

    // dev, 2026-11-25: the shards booted the checkout's own Dockerfile, not Kody's, so the Firebase emulator tried
    // storage.googleapis.com, the egress refused it and every shard failed compose_up while the Run's own claims booted.
    it('boots every claim it takes with the recipe and the machine size the setup recorded, with the files Kody wrote', async () => {
        const files = [{ path: '.kodus/Dockerfile.firebase', content: 'FROM node:22\n' }];
        const w = world({ files, machineSize: { memoryMb: 6144, cpus: 3 } });
        await w.service.run(request(), passthrough);
        expect(w.cell.acquires.length).toBeGreaterThan(1);
        for (const a of w.cell.acquires) {
            expect(a.recipe).toEqual({ path: '.kodus/workspace.yaml', content: RECIPE, digest: 'rd-1', files });
            expect(a.size).toEqual({ memoryMb: 6144, cpus: 3 });
        }
        // The shards' host demand carries the same size, so the fleet starts hosts of the shape the claims are placed on.
        expect(w.demandScopes).toEqual([{ organizationId: ORG, suiteRunId: 'sr-1', size: { memoryMb: 6144, cpus: 3 } }]);
    });

    it('runs a spec the PR adds, and leaves out one the PR removes', async () => {
        const w = world({ specs: { 'cypress/e2e/a.cy.ts': {}, 'cypress/e2e/new.cy.ts': {} } });
        await w.service.run(request({ changedFiles: ['apps/dashboard/cypress/e2e/new.cy.ts'], removedFiles: ['apps/dashboard/cypress/e2e/b.cy.ts'] }), passthrough);
        expect(w.cell.starts.flatMap((s) => s.specs).sort()).toEqual(['cypress/e2e/a.cy.ts', 'cypress/e2e/new.cy.ts']);
    });

    it('given a deadline (a suite inside a Run) it stops there: a spec still running is not_run and the run ends neutral', async () => {
        const w = world({ specs: { 'cypress/e2e/a.cy.ts': { ms: 60_000 }, 'cypress/e2e/b.cy.ts': { ms: 90 * 60_000 } } });
        const deadlineAt = new Date(w.clockNow() + 12 * 60_000).toISOString();
        const out = await w.service.run(request(), passthrough, { deadlineAt });
        expect(out).toMatchObject({ status: 'ran', state: 'neutral' });
        expect(w.clockNow()).toBeLessThanOrEqual(Date.parse(deadlineAt) + 2 * 60_000);
    });

    it('a cancelled suite closes its check cancelled inside its own step (the workflow runs no step after a cancel) and the run ends cancelled', async () => {
        const w = world({ publisher: true });
        const stop = new AbortController();
        stop.abort();
        const out = await w.service.run(request(), passthrough, { cancellationSignal: () => stop.signal });
        expect(out).toMatchObject({ status: 'ran', state: 'cancelled' });
        expect((await w.runs.get(ORG, 'sr-1'))?.state).toBe('cancelled');
        expect(w.finishedStates).toContain('cancelled');
        expect(w.cell.claims.size).toBe(w.cell.released.length);
    });

    // dev, 2026-11-28: a recovered baseline threw on a cell the hub did not hold and the workflow ended ERROR with its run `requested`.
    it('a workflow that throws ends the run errored, closes its check, gives back its claims and ends its demand, and the error goes on up', async () => {
        const w = world({ publisher: true });
        const acquire = w.cell.acquire.bind(w.cell);
        let n = 0;
        w.cell.acquire = async (r: AcquireRequest) => {
            // The listing host comes up; the first shard's claim does not.
            if (++n > 1) throw new Error('hub answered 500');
            return acquire(r);
        };
        await expect(w.service.run(request(), passthrough)).rejects.toThrow('hub answered 500');
        expect((await w.runs.get(ORG, 'sr-1'))?.state).toBe('errored');
        expect(w.published).toEqual(['started:ci', 'finished:ran:apps/dashboard']);
        expect(w.finishedStates).toEqual(['errored']);
        expect(w.demand.ended).toBeGreaterThanOrEqual(1);
        expect(w.cell.claims.size).toBe(w.cell.released.length);
    });

    it('a workflow cancelled after its check opened closes the check too, and the cancel goes on up', async () => {
        const w = world({ publisher: true });
        const step = async <T>(name: string, fn: () => Promise<T>): Promise<T> => {
            if (name === 'suite:run') throw cancelError();
            return fn();
        };
        await expect(w.service.run(request(), step)).rejects.toMatchObject({ name: 'DBOSWorkflowCancelledError' });
        expect(w.published).toEqual(['started:ci', 'cancelled']);
    });

    it('judges a PR against the drift the product counted: the run stores how many main commits were past the merge base', async () => {
        const MERGE_BASE = 'c'.repeat(40);
        const w = world();
        await w.service.run(request({ mergeBase: MERGE_BASE, mainBehind: 6 }), passthrough);
        expect((await w.runs.get(ORG, 'sr-1'))?.baseDrift).toBe(6);
        // With no count the worker only knows the merge base is not main: at least one.
        const w2 = world();
        await w2.service.run(request({ mergeBase: MERGE_BASE }), passthrough);
        expect((await w2.runs.get(ORG, 'sr-1'))?.baseDrift).toBe(1);
    });

    it("with main's specs from the product (the repository's tree) it boots no listing host and runs exactly those", async () => {
        const w = world();
        const mainSpecs = [{ path: 'cypress/e2e/a.cy.ts', sizeBytes: 120 }, { path: 'cypress/e2e/b.cy.ts', sizeBytes: 300 }];
        const out = await w.service.run(request({ mainSpecs }), passthrough);
        expect(out).toMatchObject({ status: 'ran' });
        expect(w.demand.requested.flat()).not.toContain(LIST_HOST_SHARD);
        expect(w.cell.starts.flatMap((x) => x.specs).sort()).toEqual(['cypress/e2e/a.cy.ts', 'cypress/e2e/b.cy.ts']);
        // Without them, the listing host is asked for.
        const listed = world();
        await listed.service.run(request(), passthrough);
        expect(listed.demand.requested.flat()).toContain(LIST_HOST_SHARD);
    });

    // dev, 2026-11-26: the product minted tokens for 3 shards while the worker planned 4; shard 3's host came up, its acquire
    // found no token left and the host was ended unused, its 19 specs left to the other shards.
    it('plans no more shards than the command has download tokens for, beside the listing host (and the fresh and main hosts of a PR run)', async () => {
        const main = ['cypress/e2e/a.cy.ts', 'cypress/e2e/b.cy.ts', 'cypress/e2e/c.cy.ts', 'cypress/e2e/d.cy.ts'];
        const unbounded = RECIPE.replace('  shards: 1\n', '');
        const shardsAsked = (demand: { requested: number[][] }) => [...new Set(demand.requested.flat())].filter((s) => s < LIST_HOST_SHARD).sort();

        const baseline = world({ recipe: unbounded, main });
        await baseline.service.run(request({ mode: 'baseline', prNumber: undefined, prSha: undefined, mergeBase: undefined, moreRepoTokens: ['sealed:v1:t1', 'sealed:v1:t2'] }), passthrough);
        expect(shardsAsked(baseline.demand)).toEqual([0, 1]);
        expect(baseline.cell.starts.flatMap((s) => s.specs).sort()).toEqual(main);

        const pr = world({ recipe: unbounded, main });
        await pr.service.run(request({ moreRepoTokens: Array.from({ length: 9 }, (_, i) => `sealed:v1:t${i + 1}`) }), passthrough);
        expect(shardsAsked(pr.demand)).toEqual([0, 1]);
    });

    it('a baseline is the whole suite on main, recorded for the baseline request, which is marked started', async () => {
        const w = world();
        const out = await w.service.run(request({ mode: 'baseline', prNumber: undefined, prSha: undefined, mergeBase: undefined }), passthrough);
        expect(out).toMatchObject({ status: 'ran', state: 'passed' });
        expect(w.baselineStarted).toEqual([MAIN]);
        expect([...w.baselines.rows.values()]).toEqual([expect.objectContaining({ mainSha: MAIN, status: 'complete' })]);
    });

    it('a baseline a newer main commit superseded while it waited in the queue runs nothing (dev 2026-12-08: superseded baselines still held the queue)', async () => {
        const w = world({ superseded: true });
        const out = await w.service.run(request({ mode: 'baseline', prNumber: undefined, prSha: undefined, mergeBase: undefined }), passthrough);
        expect(out).toEqual({ status: 'off', reason: 'baseline_superseded' });
        expect(w.cell.acquires).toEqual([]);
    });

    it('a baseline of an environment whose suite sets baseline false runs nothing', async () => {
        const w = world({ recipe: `${RECIPE}  baseline: false\n` });
        const out = await w.service.run(request({ mode: 'baseline', prNumber: undefined, prSha: undefined, mergeBase: undefined }), passthrough);
        expect(out).toEqual({ status: 'off', reason: 'baseline_disabled' });
        expect(w.cell.acquires).toEqual([]);
        expect(w.baselineStarted).toEqual([MAIN]);
    });

    // docs 7.2, lazy baseline: main runs the whole suite only when the suite, its coverage map or the cadence needs it.
    describe('the lazy baseline', () => {
        // The product sends main's spec files from the repository tree, so the worker decides without booting a listing host.
        const main = ['cypress/e2e/a.cy.ts', 'cypress/e2e/b.cy.ts'].map((path) => ({ path, sizeBytes: 100 }));
        const baseline = (over: Partial<RuntimeSuiteRequested> = {}) => request({ mode: 'baseline', prNumber: undefined, prSha: undefined, mergeBase: undefined, mainSpecs: main, ...over });
        const second = { suiteRunId: 'sr-2', key: 'sr-2', mainSha: 'c'.repeat(40) };

        // The suite did not change and the last full run is recent: the next main commit runs nothing, starts no host and its request ends lazily.
        it('runs nothing for a main commit when the suite and the cadence are fresh, and ends the request as lazy', async () => {
            const lazy: string[] = [];
            const w = world({ lazySkipped: lazy });
            await w.service.run(baseline(), passthrough);
            const acquires = w.cell.acquires.length;
            const out = await w.service.run(baseline(second), passthrough);
            expect(out).toEqual({ status: 'off', reason: 'baseline_lazy' });
            expect(w.cell.acquires).toHaveLength(acquires);
            expect(lazy).toEqual([second.mainSha]);
            expect(await w.runs.get(ORG, 'sr-2')).toBeNull();
        });

        it('executes an explicit full baseline with fresh results while the automatic cadence remains fresh', async () => {
            const w = world();
            await w.service.run(baseline(), passthrough);
            expect(await w.service.run(baseline({ ...second, fullBaseline: true }), passthrough)).toMatchObject({ status: 'ran' });
            expect(await w.service.run(baseline({ ...second, key: 'sr-3', suiteRunId: 'sr-3' }), passthrough)).toEqual({ status: 'off', reason: 'baseline_lazy' });
        });

        // The suite changed under the stored baseline (a spec was added on main): selection and stored results are stale, so the commit runs in full.
        it('runs a full baseline when the suite digest changed', async () => {
            const w = world();
            await w.service.run(baseline(), passthrough);
            const out = await w.service.run(baseline({ ...second, mainSpecs: ['cypress/e2e/a.cy.ts', 'cypress/e2e/b.cy.ts', 'cypress/e2e/c.cy.ts'].map((path) => ({ path, sizeBytes: 100 })) }), passthrough);
            expect(out).toMatchObject({ status: 'ran' });
        });

        // However fresh the suite, main goes no longer than the cadence without a full run.
        it('runs a full baseline once the cadence is over', async () => {
            const w = world({ cadenceMs: 0 });
            await w.service.run(baseline(), passthrough);
            expect(await w.service.run(baseline(second), passthrough)).toMatchObject({ status: 'ran' });
        });

        // Selection reads the coverage map: with none stored the next main commit refreshes it even inside the cadence.
        it('runs a full baseline when selection is on and no coverage map exists yet', async () => {
            const maps = new InMemorySuiteCoverageMaps();
            const w = world({ maps });
            await w.service.run(baseline(), passthrough);
            await maps.rows.clear();
            expect(await w.service.run(baseline(second), passthrough)).toMatchObject({ status: 'ran' });
        });

        // prod 2026-12-19: a suite whose runs give no dumps only ever records incomplete maps, and every new template ran the whole
        // suite again. The newest baseline already tried for this digest: the next commit waits for the cadence.
        it('runs nothing when the newest baseline of this digest could only record an incomplete map', async () => {
            const maps = new InMemorySuiteCoverageMaps();
            const w = world({ maps });
            await w.service.run(baseline(), passthrough);
            expect(maps.rows.size).toBe(1);
            for (const [k, m] of maps.rows) maps.rows.set(k, { ...m, status: 'incomplete' });
            expect(await w.service.run(baseline(second), passthrough)).toEqual({ status: 'off', reason: 'baseline_lazy' });
        });
    });

    it('does nothing for an environment whose recipe declares no suite, or has no recipe, or is unknown', async () => {
        for (const w of [world({ recipe: 'version: 1\nservices:\n  compose:\n    public: app\n' }), world({ recipe: null }), world({ setupMissing: true })]) {
            const out = await w.service.run(request(), passthrough);
            expect(out).toMatchObject({ status: 'off' });
            expect(w.cell.acquires).toEqual([]);
            expect(await w.runs.get(ORG, 'sr-1')).toBeNull();
        }
    });

    // e2e-suites.md section 5 "Template": with none ready the hosts boot the cell base and build cold; the PR side runs. Every
    // suite of kr-shop #47 and #49 on dev ended "could not run" while the template was rebuilt on a new cell base (24/11).
    it('with no ready template the PR side still runs, on hosts that build cold; only the main re-run waits for one', async () => {
        const w = world({ ready: false });
        const out = await w.service.run(request(), passthrough);
        expect(out).not.toMatchObject({ status: 'unavailable' });
        expect(w.cell.acquires.length).toBeGreaterThan(0);
    });

    it('hands the environment every sealed token of the command, the first one first', async () => {
        const w = world();
        await w.service.run(request(), passthrough);
        expect(w.tokens).toEqual(['sealed:v1:t0', 'sealed:v1:t1', 'sealed:v1:t2', 'sealed:v1:t3', 'sealed:v1:t4']);
    });

    it('a retry runs only the specs it names and keeps the digest of the whole suite', async () => {
        const w = world();
        await w.service.run(request({ specs: ['cypress/e2e/b.cy.ts'] }), passthrough);
        expect(w.cell.starts.flatMap((s) => s.specs)).toEqual(['cypress/e2e/b.cy.ts']);
    });

    it('asked again after it finished, answers the finished run and runs nothing', async () => {
        const w = world();
        await w.service.run(request(), passthrough);
        const starts = w.cell.starts.length;
        const again = await w.service.run(request(), passthrough);
        expect(again).toMatchObject({ status: 'ran', state: 'passed', replayed: true });
        expect(w.cell.starts).toHaveLength(starts);
    });

    it('a request without the repository name cannot fetch it: neutral, with the reason', async () => {
        const w = world();
        const out = await w.service.run(request({ repositoryFullName: undefined }), passthrough);
        expect(out).toMatchObject({ status: 'unavailable', reason: 'no_repository', state: 'neutral' });
        expect(w.cell.acquires).toEqual([]);
    });

    it.each([false, true])('keeps a pre-existing failure red in tests mode and retries a failed publication at finish (broker down: %s)', async (failEarlyPublish) => {
        const main = Array.from({ length: 6 }, (_, i) => `cypress/e2e/test-${i}.cy.ts`);
        const failure = { fail: 'already broken' as const };
        const specs = Object.fromEntries(main.map((path, i) => [path, i === 0 ? { pr: [failure, failure], main: [failure] } : {}]));
        const w = world({ recipe: `${RECIPE}  ci_result: tests\n`, main, specs });
        const sent: RuntimeSuitePublishRequested[] = [];
        const finalAttempts: number[] = [];
        const publisher = new SuitePublisher(w.runs, {
            request: async (message) => {
                if (message.check.status === 'completed') {
                    finalAttempts.push(w.cell.starts.length);
                    if (failEarlyPublish && finalAttempts.length === 1) throw new Error('broker unavailable');
                }
                sent.push(message);
            },
        });
        const out = await new SuiteService({ ...w.deps, publisher }).run(request(), passthrough);
        expect(out).toMatchObject({ status: 'ran', state: 'failed' });
        expect(sent).toMatchObject([
            { check: { status: 'in_progress' } },
            { key: suitePublishKey('sr-1', 'final'), check: { status: 'completed', conclusion: 'failure' }, report: { state: 'failed' } },
        ]);
        expect(finalAttempts).toEqual(failEarlyPublish ? [1, w.cell.starts.length] : [1]);
        expect((await w.runs.get(ORG, 'sr-1'))?.classification?.tests[0].class).toBe('pre_existing');
        expect(w.cell.starts.length).toBeGreaterThan(1);
    });

    it('replays tests mode with the quarantine snapshot journaled before diagnosis', async () => {
        const main = Array.from({ length: 6 }, (_, i) => `cypress/e2e/test-${i}.cy.ts`);
        const specs = Object.fromEntries(main.map((path, i) => [path, i === 0 ? { pr: [{ fail: 'new' }, 'pass' as const] } : {}]));
        const w = world({ recipe: `${RECIPE}  ci_result: tests\n`, main, specs });
        const read = jest.fn().mockResolvedValueOnce(new Map()).mockResolvedValue(new Map([[main[0], [
            { title: main[0] + ' works', signature: 'new', version: 1, reason: 'flaky' },
        ]]]));
        const service = new SuiteService({ ...w.deps, quarantine: {
            registerSpecs: async () => {}, observeTest: async () => {}, observeMain: async () => {}, quarantinedTests: read,
        } });
        let saved: string | undefined;
        const journal = async <T>(name: string, fn: () => Promise<T>): Promise<T> => {
            if (name === 'suite:start') saved ??= JSON.stringify(await fn());
            if (name === 'suite:start') return JSON.parse(saved!);
            if (name === 'suite:run' && read.mock.calls.length === 1 && !replaying) throw new Error('restart');
            return fn();
        };
        let replaying = false;
        await expect(service.run(request(), journal)).rejects.toThrow('restart');
        replaying = true;
        expect(await service.run(request(), journal)).toMatchObject({ state: 'failed' });
        expect(read).toHaveBeenCalledTimes(1);
    });

    it.each([false, true])('keeps quarantined failures out of the tests-mode check (also has active failure: %s)', async (activeFailure) => {
        const main = Array.from({ length: 12 }, (_, i) => `cypress/e2e/test-${i}.cy.ts`);
        const failure = { fail: 'already broken' as const };
        const broken = { pr: [failure, failure], main: [failure] };
        const specs = Object.fromEntries(main.map((path, i) => [path, i === 0 || (activeFailure && i === 1) ? broken : {}]));
        const w = world({ recipe: `${RECIPE}  ci_result: tests\n`, main, specs });
        const sent: RuntimeSuitePublishRequested[] = [];
        const publisher = new SuitePublisher(w.runs, { request: async m => void sent.push(m) });
        const early = jest.spyOn(publisher, 'testsFailed');
        const health = (spec: string) => [
            {
                title: `${spec} works`,
                signature: 'already broken',
                version: 1,
                reason: 'manual',
            },
        ];
        const held = new Map([[main[0], health(main[0])]]);
        const quarantine = {
            registerSpecs: async () => {},
            observeMain: async () => {}, quarantinedTests: async () => new Map(held),
            // Diagnosis can quarantine another spec for future runs. It cannot change this check retroactively.
            observeTest: async () => {
                if (activeFailure) held.set(main[1], health(main[1]));
            },
        };
        const result = await new SuiteService({ ...w.deps, publisher, quarantine }).run(request(), passthrough);
        expect(early).toHaveBeenCalledTimes(activeFailure ? 1 : 0);
        const state = activeFailure ? 'failed' : 'passed';
        expect(result).toStrictEqual({ status: 'ran', suiteRunId: 'sr-1', state, replayed: false });
        expect(sent.map(m => m.check)).toEqual([
            { status: 'in_progress' },
            { status: 'completed', conclusion: activeFailure ? 'failure' : 'success' },
        ]);
        const stored = await w.runs.get(ORG, 'sr-1');
        expect(stored?.state).toBe(state);
        expect(stored?.quarantineDecisions?.map(d => d.spec)).toEqual([main[0]]);
    });

    it('opens the check before the engine runs and closes it after, each as a publish step, with the suite directory for the annotation paths', async () => {
        const w = world({ publisher: true });
        const steps: string[] = [];
        await w.service.run(request(), async (name, fn) => {
            steps.push(name);
            return fn();
        });
        expect(steps).toEqual(['suite:start', 'publish:suite-started', 'suite:run', 'publish:suite-final']);
        expect(w.published).toEqual(['started:ci', 'finished:ran:apps/dashboard']);
    });

    it('publishes the reason a run could not start, and nothing for an environment with no suite', async () => {
        const unavailable = world({ publisher: true });
        await unavailable.service.run(request({ repositoryFullName: undefined }), passthrough);
        expect(unavailable.published).toEqual(['started:ci', 'finished:unavailable:apps/dashboard']);
        const off = world({ recipe: null, publisher: true });
        await off.service.run(request(), passthrough);
        expect(off.published).toEqual([]);
    });

    it('keeps the artifacts of a failed spec as evidence and records them on its result, the recipe naming the directory', async () => {
        const evidence = new InMemoryEvidenceStore();
        const shot = Buffer.from([0x89, 0x50, 0x4e, 0x47, 9, 8, 7]);
        const w = world({ evidence, recipe: `${RECIPE}  results:\n    artifacts: ["cypress/screenshots"]\n`, specs: { 'cypress/e2e/a.cy.ts': { pr: [{ fail: 'boom' }] }, 'cypress/e2e/b.cy.ts': {} }, shots: { 'cypress/screenshots/cypress/e2e/a.cy.ts/fail.png': shot } });
        await w.service.run(request(), passthrough);
        expect([...evidence.objects.values()]).toEqual([{ body: shot, contentType: 'image/png' }]);
        const row = (await w.runs.results(ORG, 'sr-1')).find((r) => r.spec === 'cypress/e2e/a.cy.ts' && r.phase === 'shard');
        expect(row?.artifacts).toMatchObject([{ name: 'cypress/screenshots/cypress/e2e/a.cy.ts/fail.png', contentType: 'image/png', bytes: shot.length }]);
    });

    describe('which specs run (docs section 6.1)', () => {
        const recipe = parseRecipe(RECIPE);
        const digest = suiteDigestOf(suiteConfigOf((recipe as { recipe: Parameters<typeof suiteConfigOf>[0] }).recipe)!.config, ['cypress/e2e/a.cy.ts', 'cypress/e2e/b.cy.ts']);
        const mapOf = (specs: Record<string, string[]>, over: { mainSha?: string; suiteDigest?: string; finishedAt?: Date } = {}) => ({ mainSha: MAIN, suiteDigest: digest, finishedAt: new Date('2026-11-23T11:00:00.000Z'), specs, ...over });

        it('runs the whole suite and keeps on the run why: there is no coverage map yet', async () => {
            const w = world();
            await w.service.run(request({ changedFiles: ['apps/dashboard/src/x.ts'] }), passthrough);
            expect(w.cell.starts.flatMap((s) => s.specs).sort()).toEqual(['cypress/e2e/a.cy.ts', 'cypress/e2e/b.cy.ts']);
            expect((await w.runs.get(ORG, 'sr-1'))?.selection).toEqual({ mode: 'full', reason: 'map_missing', total: 2 });
        });

        it('a baseline is the whole suite on main, whatever the map says', async () => {
            const w = world({ map: mapOf({ 'cypress/e2e/a.cy.ts': ['x.ts'] }) });
            await w.service.run(request({ mode: 'baseline', prNumber: undefined, prSha: undefined, mergeBase: undefined, changedFiles: ['x.ts'] }), passthrough);
            expect(w.cell.starts.flatMap((s) => s.specs).sort()).toEqual(['cypress/e2e/a.cy.ts', 'cypress/e2e/b.cy.ts']);
            expect((await w.runs.get(ORG, 'sr-1'))?.selection).toEqual({ mode: 'full', reason: 'baseline', total: 2 });
        });

        it('with a map, runs only the specs the change reaches, and says how many of how many', async () => {
            const w = world({ map: mapOf({ 'cypress/e2e/a.cy.ts': ['src/x.ts'], 'cypress/e2e/b.cy.ts': ['src/y.ts'] }) });
            await w.service.run(request({ changedFiles: ['src/x.ts'] }), passthrough);
            expect(w.cell.starts.flatMap((s) => s.specs)).toEqual(['cypress/e2e/a.cy.ts']);
            expect((await w.runs.get(ORG, 'sr-1'))?.selection).toEqual({ mode: 'selected', selected: 1, total: 2, reachedBy: { 'src/x.ts': ['cypress/e2e/a.cy.ts'] } });
        });

        // Behavior: a spec that never passed on main is not skipped just because the change does not reach it.
        it('runs a spec with no recorded pass on main even when the change does not reach it', async () => {
            const map = mapOf({ 'cypress/e2e/a.cy.ts': ['src/x.ts'], 'cypress/e2e/b.cy.ts': ['src/y.ts'] });
            const w = world({ map });
            await w.baselines.record({ organizationId: ORG, environmentId: ENV, mainSha: map.mainSha, suiteDigest: map.suiteDigest, status: 'incomplete', specs: {}, finishedAt: new Date(0) });
            const failing = new InMemorySuiteBaselines();
            await failing.record({ organizationId: ORG, environmentId: ENV, mainSha: map.mainSha, suiteDigest: map.suiteDigest, status: 'complete', specs: { 'cypress/e2e/a.cy.ts': { status: 'passed', durationMs: 1 }, 'cypress/e2e/b.cy.ts': { status: 'failed', durationMs: 1 } }, finishedAt: new Date(0) });
            const w2 = world({ map, baselines: failing });
            await w2.service.run(request({ changedFiles: ['src/x.ts'] }), passthrough);
            expect(w2.cell.starts.flatMap((x) => x.specs).sort()).toEqual(['cypress/e2e/a.cy.ts', 'cypress/e2e/b.cy.ts']);
        });

        // Behavior: with no spec passing on main at all, nothing is proven skippable: the whole suite, and the reason says so.
        it('runs the whole suite, with its reason, when no spec has a recorded pass on main', async () => {
            const map = mapOf({ 'cypress/e2e/a.cy.ts': ['src/x.ts'], 'cypress/e2e/b.cy.ts': ['src/y.ts'] });
            const w = world({ map, baselines: new InMemorySuiteBaselines() });
            await w.service.run(request({ changedFiles: ['src/x.ts'] }), passthrough);
            expect((await w.runs.get(ORG, 'sr-1'))?.selection).toEqual({ mode: 'full', reason: 'no_main_pass', total: 2 });
        });

        // Behavior: the recipe's unskippable list and full_run_files reach the selection.
        it('runs an unskippable spec of the recipe, and the whole suite when the diff passes full_run_files', async () => {
            const map = mapOf({ 'cypress/e2e/a.cy.ts': ['src/x.ts'], 'cypress/e2e/b.cy.ts': ['src/y.ts'] });
            const w = world({ recipe: `${RECIPE}  unskippable: ["cypress/e2e/b.*"]\n  full_run_files: 3\n`, map });
            await w.service.run(request({ changedFiles: ['src/x.ts'] }), passthrough);
            expect(w.cell.starts.flatMap((x) => x.specs).sort()).toEqual(['cypress/e2e/a.cy.ts', 'cypress/e2e/b.cy.ts']);
            const wide = world({ recipe: `${RECIPE}  full_run_files: 2\n`, map });
            await wide.service.run(request({ changedFiles: ['src/x.ts', 'src/a.ts', 'src/b.ts'] }), passthrough);
            expect((await wide.runs.get(ORG, 'sr-1'))?.selection).toEqual({ mode: 'full', reason: 'huge_diff', total: 2 });
        });

        // Behavior: when the merge base has no map, the diff is taken from the map's own main commit, so a file main changed since selects its specs.
        it('diffs against the last green main commit when the merge base has no map', async () => {
            const GREEN = 'd'.repeat(40);
            const map = { ...mapOf({ 'cypress/e2e/a.cy.ts': ['src/x.ts'], 'cypress/e2e/b.cy.ts': ['src/y.ts'] }), mainSha: GREEN };
            const asked: Array<{ base: string; head: string }> = [];
            const w = world({ map, diffSince: async (r) => (asked.push({ base: r.base, head: r.head }), ['src/x.ts', 'src/y.ts']) });
            await w.service.run(request({ changedFiles: ['src/x.ts'] }), passthrough);
            expect(asked).toEqual([{ base: GREEN, head: PR }]);
            expect(w.cell.starts.flatMap((x) => x.specs).sort()).toEqual(['cypress/e2e/a.cy.ts', 'cypress/e2e/b.cy.ts']);
            // Without a way to read that diff, or when it fails, nothing changed: a map of a commit main's history cannot place is stale.
            for (const diffSince of [undefined, async () => undefined, async () => { throw new Error('compare failed'); }]) {
                const w2 = world({ map, ...(diffSince ? { diffSince } : {}) });
                await w2.service.run(request({ changedFiles: ['src/x.ts'] }), passthrough);
                expect((await w2.runs.get(ORG, 'sr-1'))?.selection).toMatchObject({ mode: 'full', reason: 'map_stale' });
            }
        });

        // Behavior: the recipe's PR selection, picked by the product, runs exactly its specs the suite lists, whatever the map says.
        describe('the PR selection the product sends', () => {
            const sel = { specs: ['cypress/e2e/b.cy.ts', 'cypress/e2e/gone.cy.ts'], total: 3, always: '@tier critical', areas: ['billing'] };
            it('strict mode refuses an incomplete selection before any tests run', async () => {
                for (const specs of [sel.specs, ['cypress/e2e/gone.cy.ts']]) {
                    const w = world({ recipe: RECIPE + '  gate: strict\n' });
                    const result = await w.service.run(request({ changedFiles: ['src/x.ts'], prSelection: { ...sel, specs } }), passthrough);
                    expect(result).toMatchObject({ status: 'unavailable', reason: 'list_failed' });
                    expect(w.cell.starts).toHaveLength(0);
                }
            });

            it('strict mode accepts a complete selection and allows explicit retries', async () => {
                for (const retry of [false, true]) {
                    const w = world({ recipe: RECIPE + '  gate: strict\n' });
                    const specs = ['cypress/e2e/b.cy.ts'];
                    await w.service.run(request({ changedFiles: ['src/x.ts'], prSelection: retry ? sel : { ...sel, specs }, ...(retry ? { specs } : {}) }), passthrough);
                    expect(w.cell.starts.flatMap((x) => x.specs)).toEqual(specs);
                }
            });

            it('runs its specs (those the suite lists), skips the coverage selection and says what chose them', async () => {
                const w = world({ map: mapOf({ 'cypress/e2e/a.cy.ts': ['src/x.ts'], 'cypress/e2e/b.cy.ts': ['src/y.ts'] }) });
                await w.service.run(request({ changedFiles: ['src/x.ts'], prSelection: sel }), passthrough);
                expect(w.cell.starts.flatMap((x) => x.specs)).toEqual(['cypress/e2e/b.cy.ts']);
                expect((await w.runs.get(ORG, 'sr-1'))?.selection).toEqual({ mode: 'selected', selected: 1, total: 2, by: 'pr_selection', always: '@tier critical', areas: ['billing'] });
            });

            it('is not applied to a retry that names its specs, nor when the suite lists none of them', async () => {
                const retry = world();
                await retry.service.run(request({ changedFiles: ['src/x.ts'], prSelection: sel, specs: ['cypress/e2e/a.cy.ts'] }), passthrough);
                expect(retry.cell.starts.flatMap((x) => x.specs)).toEqual(['cypress/e2e/a.cy.ts']);
                const none = world();
                await none.service.run(request({ changedFiles: ['src/x.ts'], prSelection: { ...sel, specs: ['cypress/e2e/gone.cy.ts'] } }), passthrough);
                expect((await none.runs.get(ORG, 'sr-1'))?.selection).toEqual({ mode: 'full', reason: 'map_missing', total: 2 });
            });

            // Fail safe: a run the PR selection chose is no earlier run for the re-push rule, so a next push without it is not narrowed by it.
            it('is no previous run for the re-push rule', async () => {
                const w = world({ map: mapOf({ 'cypress/e2e/a.cy.ts': ['src/x.ts'], 'cypress/e2e/b.cy.ts': ['src/y.ts'] }) });
                await w.runs.create({ suiteRunId: 'sr-0', organizationId: ORG, environmentId: ENV, repositoryId: 'repo-1', mode: 'ci', prNumber: 7, prSha: 'c'.repeat(40), mergeBase: MAIN, mainSha: MAIN, requestedAt: new Date('2026-11-23T11:00:00.000Z'), selection: { mode: 'selected', selected: 1, total: 2, by: 'pr_selection', areas: [] } });
                await w.runs.finish(ORG, 'sr-0', 'passed', new Date('2026-11-23T11:20:00.000Z'));
                await w.service.run(request({ changedFiles: ['src/x.ts', 'src/y.ts'], deltaFiles: [] }), passthrough);
                expect(w.cell.starts.flatMap((x) => x.specs).sort()).toEqual(['cypress/e2e/a.cy.ts', 'cypress/e2e/b.cy.ts']);
            });
        });

        it('a change that reaches no spec ends the run green without a shard host, and says none ran', async () => {
            const w = world({ recipe: `${RECIPE}  ignore: ["docs/**"]\n`, map: mapOf({ 'cypress/e2e/a.cy.ts': ['src/x.ts'], 'cypress/e2e/b.cy.ts': ['src/y.ts'] }) });
            const out = await w.service.run(request({ changedFiles: ['docs/a.md'] }), passthrough);
            expect(out).toMatchObject({ status: 'ran', state: 'passed' });
            expect(w.cell.starts).toEqual([]);
            expect((await w.runs.get(ORG, 'sr-1'))).toMatchObject({ state: 'passed', selection: { mode: 'none', total: 2 } });
        });

        it('a re-push of the PR runs what was red before plus what the new commits reach, and runs the red spec first', async () => {
            const w = world({ map: mapOf({ 'cypress/e2e/a.cy.ts': ['src/x.ts'], 'cypress/e2e/b.cy.ts': ['src/y.ts'] }) });
            await w.runs.create({ suiteRunId: 'sr-0', organizationId: ORG, environmentId: ENV, repositoryId: 'repo-1', mode: 'ci', prNumber: 7, prSha: 'c'.repeat(40), mergeBase: MAIN, mainSha: MAIN, requestedAt: new Date('2026-11-23T11:00:00.000Z'), selection: { mode: 'selected', selected: 1, total: 2 } });
            await w.runs.finish(ORG, 'sr-0', 'failed', new Date('2026-11-23T11:20:00.000Z'), { classification: { tests: [{ spec: 'cypress/e2e/b.cy.ts', title: 't', class: 'regression', blocks: true, finding: true, baseDrift: 0 }], massFailure: false, requestTemplateBuild: false } });
            await w.service.run(request({ changedFiles: ['src/x.ts', 'src/y.ts'], deltaFiles: ['src/x.ts'] }), passthrough);
            expect(w.cell.starts[0].specs).toEqual(['cypress/e2e/b.cy.ts', 'cypress/e2e/a.cy.ts']);
            expect((await w.runs.get(ORG, 'sr-1'))?.selection).toEqual({ mode: 'selected', selected: 2, total: 2 });
        });

        it('a map of another commit than the one the run is judged on, or older than three days, is stale: the whole suite, with the reason', async () => {
            const specs = { 'cypress/e2e/a.cy.ts': ['src/x.ts'], 'cypress/e2e/b.cy.ts': ['src/y.ts'] };
            const other = world({ map: mapOf(specs, { mainSha: 'd'.repeat(40) }) });
            await other.service.run(request({ changedFiles: ['src/x.ts'] }), passthrough);
            expect((await other.runs.get(ORG, 'sr-1'))?.selection).toEqual({ mode: 'full', reason: 'map_stale', total: 2 });
            const old = world({ map: mapOf(specs, { finishedAt: new Date('2026-11-19T12:00:00.000Z') }) });
            await old.service.run(request({ changedFiles: ['src/x.ts'] }), passthrough);
            expect((await old.runs.get(ORG, 'sr-1'))?.selection).toEqual({ mode: 'full', reason: 'map_stale', total: 2 });
        });

        it('a spec list that changed gives another digest: the map of the old list is not reused', async () => {
            const w = world({ main: ['cypress/e2e/a.cy.ts', 'cypress/e2e/b.cy.ts', 'cypress/e2e/c.cy.ts'], map: mapOf({ 'cypress/e2e/a.cy.ts': ['src/x.ts'], 'cypress/e2e/b.cy.ts': ['src/y.ts'] }) });
            await w.service.run(request({ changedFiles: ['src/x.ts'] }), passthrough);
            expect((await w.runs.get(ORG, 'sr-1'))?.selection).toEqual({ mode: 'full', reason: 'map_digest', total: 3 });
            expect(w.cell.starts.flatMap((s) => s.specs)).toHaveLength(3);
        });

        describe('a regression while main is ahead of the merge base (section 9.3)', () => {
            const MERGE_BASE = 'c'.repeat(40);
            // Five specs, so that one red spec is no mass failure (more than 25% would be).
            const names = ['a', 'b', 'c', 'd', 'e'].map((n) => `cypress/e2e/${n}.cy.ts`);
            const five = suiteDigestOf(suiteConfigOf((recipe as { recipe: Parameters<typeof suiteConfigOf>[0] }).recipe)!.config, names);
            const covers = { 'cypress/e2e/a.cy.ts': ['src/x.ts'], 'cypress/e2e/b.cy.ts': ['src/y.ts'], 'cypress/e2e/c.cy.ts': ['src/z.ts'], 'cypress/e2e/d.cy.ts': ['src/w.ts'], 'cypress/e2e/e.cy.ts': ['src/v.ts'] };
            const specs = { 'cypress/e2e/a.cy.ts': { pr: [{ fail: 'boom' as const }] } };
            const ahead = (over: Partial<RuntimeSuiteRequested> = {}) => request({ mergeBase: MERGE_BASE, mainBehind: 4, changedFiles: ['src/x.ts', 'src/y.ts', 'src/z.ts', 'src/w.ts', 'src/v.ts'], ...over });
            const world5 = (over: Parameters<typeof world>[0] = {}) => world({ main: names, specs, ...over });
            const classes = async (w: ReturnType<typeof world>) => (await w.runs.get(ORG, 'sr-1'))?.classification?.tests.map((t) => t.class);

            it('is a regression and fails the run when the coverage map says the diff reaches the spec', async () => {
                const w = world5({ map: mapOf(covers, { suiteDigest: five }) });
                const out = await w.service.run(ahead(), passthrough);
                expect(await classes(w)).toEqual(['regression']);
                expect(out).toMatchObject({ status: 'ran', state: 'failed' });
            });

            it('stays unconfirmed when the map says the diff does not reach the spec (a retry runs the whole suite on the same diff)', async () => {
                const w = world5({ map: mapOf(covers, { suiteDigest: five }) });
                const out = await w.service.run(ahead({ changedFiles: ['src/y.ts'], specs: names }), passthrough);
                expect(await classes(w)).toEqual(['regression_unconfirmed']);
                expect(out).not.toMatchObject({ state: 'failed' });
            });

            it('with no map it stays unconfirmed, and the run keeps the structured reason for the check', async () => {
                const w = world5();
                const out = await w.service.run(ahead(), passthrough);
                expect(await classes(w)).toEqual(['regression_unconfirmed']);
                expect(out).not.toMatchObject({ state: 'failed' });
                expect((await w.runs.get(ORG, 'sr-1'))?.selection).toEqual({ mode: 'full', reason: 'map_missing', total: 5, reachUnknown: 'map_missing' });
            });

            it('a spec the PR changed itself is reached even with no map; a lockfile reaches every spec', async () => {
                const own = world5();
                await own.service.run(ahead({ changedFiles: ['apps/dashboard/cypress/e2e/a.cy.ts'] }), passthrough);
                expect(await classes(own)).toEqual(['regression']);
                const lock = world5();
                await lock.service.run(ahead({ changedFiles: ['pnpm-lock.yaml'] }), passthrough);
                expect(await classes(lock)).toEqual(['regression']);
                expect((await lock.runs.get(ORG, 'sr-1'))?.selection).toEqual({ mode: 'full', reason: 'lockfile', total: 5 });
            });

            it('when main is not ahead the reason is not stored: nothing waits for the branch to update', async () => {
                const w = world5();
                await w.service.run(request({ changedFiles: ['src/x.ts'] }), passthrough);
                expect((await w.runs.get(ORG, 'sr-1'))?.selection).toEqual({ mode: 'full', reason: 'map_missing', total: 5 });
            });
        });

        it('a baseline collects coverage into the map store, and the next PR run selects by that map', async () => {
            const maps = new InMemorySuiteCoverageMaps();
            const covers = { 'cypress/e2e/a.cy.ts': { covers: ['src/x.ts'] }, 'cypress/e2e/b.cy.ts': { covers: ['src/y.ts'] } };
            const base = world({ maps, specs: covers });
            await base.service.run(request({ suiteRunId: 'sr-b', key: 'sr-b', mode: 'baseline', prNumber: undefined, prSha: undefined, mergeBase: undefined }), passthrough);
            expect(base.cell.starts.map((x) => x.specs.length)).toEqual([1, 1]);
            expect((await maps.newest(ORG, ENV))?.specs).toEqual({ 'cypress/e2e/a.cy.ts': ['src/x.ts'], 'cypress/e2e/b.cy.ts': ['src/y.ts'] });
            const pr = world({ maps, baselines: base.baselines, specs: covers });
            await pr.service.run(request({ changedFiles: ['src/y.ts'] }), passthrough);
            expect(pr.cell.starts.flatMap((x) => x.specs)).toEqual(['cypress/e2e/b.cy.ts']);
            expect(pr.cell.starts.some((x) => 'NODE_V8_COVERAGE' in x.env)).toBe(false);
            expect((await pr.runs.get(ORG, 'sr-1'))?.selection).toEqual({ mode: 'selected', selected: 1, total: 2, reachedBy: { 'src/y.ts': ['cypress/e2e/b.cy.ts'] } });
        });

        it('does not take itself for the previous run when a crashed step runs again', async () => {
            const w = world();
            await w.service.run(request(), passthrough);
            await w.runs.finish(ORG, 'sr-1', 'failed', new Date(), {});
            // A replay of the step finds the run it created: a finished one is answered, never planned against itself.
            expect(await w.service.run(request(), passthrough)).toMatchObject({ replayed: true });
        });
    });
});

// docs/runtime/e2e-suites.md section 6.1 (Proof b) and D14, build-plan step 19: the shadow check of selection.
describe('a benchmark (a private CI measurement on a pinned head)', () => {
    const BENCH = { maxShards: 1, reuseRunner: false };
    const bench = (over: Partial<RuntimeSuiteRequested> = {}) => request({ suiteRunId: 'bm-1', key: 'bm-1', manualCi: true, benchmark: BENCH, ...over });

    it('runs the suite and stores the run as a benchmark, but publishes nothing, records no spec times and is no earlier run of the PR', async () => {
        const w = world({ publisher: true });
        expect(await w.service.run(bench(), passthrough)).toMatchObject({ status: 'ran' });
        expect(w.cell.starts.flatMap((x) => x.specs).sort()).toEqual(['cypress/e2e/a.cy.ts', 'cypress/e2e/b.cy.ts']);
        expect(w.published).toEqual([]);
        expect(await w.runs.get(ORG, 'bm-1')).toMatchObject({ mode: 'ci', manualCi: true, benchmark: BENCH });
        expect(await w.runs.latestForPr(ORG, ENV, 7)).toBeNull();
        expect((w.deps.stats as InstanceType<typeof InMemorySuiteSpecStats>).rows.size).toBe(0);
        // The same run as the PR's CI records them.
        const ci = world();
        await ci.service.run(request(), passthrough);
        expect((ci.deps.stats as InstanceType<typeof InMemorySuiteSpecStats>).rows.size).toBeGreaterThan(0);
    });

    it('plans no more shards than the benchmark allows, whatever the recipe and the tokens', async () => {
        const main = ['cypress/e2e/a.cy.ts', 'cypress/e2e/b.cy.ts', 'cypress/e2e/c.cy.ts', 'cypress/e2e/d.cy.ts'];
        const shardsAsked = (demand: { requested: number[][] }) => [...new Set(demand.requested.flat())].filter((x) => x < LIST_HOST_SHARD).sort();
        const tokens = { moreRepoTokens: Array.from({ length: 9 }, (_, i) => `sealed:v1:t${i + 1}`) };
        const w = world({ recipe: RECIPE.replace('  shards: 1\n', ''), main });
        await w.service.run(bench(tokens), passthrough);
        expect(shardsAsked(w.demand)).toEqual([0]);
        expect(w.cell.starts.flatMap((x) => x.specs).sort()).toEqual(main);
    });

    it('runs only the specs it names when main lists them all, and none when one is not in the suite', async () => {
        const w = world();
        await w.service.run(bench({ specs: ['cypress/e2e/b.cy.ts'] }), passthrough);
        expect(w.cell.starts.flatMap((x) => x.specs)).toEqual(['cypress/e2e/b.cy.ts']);
        const unlisted = world({ publisher: true });
        expect(await unlisted.service.run(bench({ specs: ['cypress/e2e/b.cy.ts', 'cypress/e2e/zz.cy.ts'] }), passthrough)).toMatchObject({ status: 'unavailable' });
        expect(unlisted.cell.starts).toEqual([]);
        expect(unlisted.published).toEqual([]);
    });
});

describe('the shadow check of selection', () => {
    const recipe = parseRecipe(RECIPE);
    const names = ['cypress/e2e/a.cy.ts', 'cypress/e2e/b.cy.ts', 'cypress/e2e/c.cy.ts', 'cypress/e2e/d.cy.ts', 'cypress/e2e/e.cy.ts'];
    const digest = suiteDigestOf(suiteConfigOf((recipe as { recipe: Parameters<typeof suiteConfigOf>[0] }).recipe)!.config, names);
    const map = { mainSha: MAIN, suiteDigest: digest, finishedAt: new Date('2026-11-23T11:00:00.000Z'), specs: { 'cypress/e2e/a.cy.ts': ['src/x.ts'], 'cypress/e2e/b.cy.ts': ['src/y.ts'], 'cypress/e2e/c.cy.ts': ['src/z.ts'], 'cypress/e2e/d.cy.ts': ['src/d.ts'], 'cypress/e2e/e.cy.ts': ['src/e.ts'] } };
    const plain = Object.fromEntries(names.map((n) => [n, {}]));
    const kit = () => ({ shadows: new InMemorySuiteShadows(), selection: new InMemorySuiteSelectionState(), alerts: [] as unknown[] });
    const pr = (n: number, over: Partial<RuntimeSuiteRequested> = {}) => request({ suiteRunId: `sr-${n}`, key: `sr-${n}`, prNumber: n, changedFiles: ['src/x.ts'], ...over });
    const w = (shadow: ReturnType<typeof kit>, over: Parameters<typeof world>[0] = {}) => world({ main: names, map, shadow, ...over });
    const shadowOf = (n: number, over: Partial<RuntimeSuiteRequested> = {}) => request({ suiteRunId: `sh-${n}`, key: `sh-${n}`, mode: 'shadow', prNumber: n, changedFiles: ['src/x.ts'], ...over });

    it('every 5th selected run of an environment also enqueues a full background run, with the specs it ran and the files the PR changed', async () => {
        const shadow = kit();
        for (let n = 1; n <= 4; n++) await w(shadow).service.run(pr(n), passthrough);
        expect(shadow.shadows.rows.size).toBe(0);
        await w(shadow).service.run(pr(5), passthrough);
        expect([...shadow.shadows.rows.values()]).toEqual([expect.objectContaining({ organizationId: ORG, environmentId: ENV, sourceRunId: 'sr-5', prNumber: 5, prSha: PR, mergeBase: MAIN, mainSha: MAIN, state: 'queued', selected: ['cypress/e2e/a.cy.ts'], changedFiles: ['src/x.ts'] })]);
    });

    it('counts only runs that were selected: the whole suite, a retry and a baseline never count', async () => {
        const shadow = kit();
        // Five whole-suite runs (the safety net: a lockfile changed) and five retries.
        for (let n = 1; n <= 5; n++) await w(shadow).service.run(pr(n, { changedFiles: ['pnpm-lock.yaml'] }), passthrough);
        for (let n = 6; n <= 10; n++) await w(shadow).service.run(pr(n, { specs: ['cypress/e2e/a.cy.ts'] }), passthrough);
        expect(shadow.shadows.rows.size).toBe(0);
        expect(shadow.selection.rows.get(ENV)?.selected ?? 0).toBe(0);
    });

    it('never counts a run the PR selection of the recipe chose', async () => {
        const shadow = kit();
        for (let n = 1; n <= 5; n++) await w(shadow).service.run(pr(n, { prSelection: { specs: ['cypress/e2e/a.cy.ts'], total: 5, areas: [] } }), passthrough);
        expect(shadow.shadows.rows.size).toBe(0);
        expect(shadow.selection.rows.get(ENV)?.selected ?? 0).toBe(0);
    });

    it('never counts a benchmark', async () => {
        const shadow = kit();
        for (let n = 1; n <= 5; n++) await w(shadow).service.run(pr(n, { manualCi: true, benchmark: { maxShards: 1, reuseRunner: false } }), passthrough);
        expect(shadow.shadows.rows.size).toBe(0);
        expect(shadow.selection.rows.get(ENV)?.selected ?? 0).toBe(0);
    });

    it('the shadow is the whole suite in the background: never published, whatever it finds, and it is no earlier run of the PR', async () => {
        const shadow = kit();
        const x = w(shadow, { publisher: true, specs: { ...plain, 'cypress/e2e/b.cy.ts': { pr: [{ fail: 'boom' }] } } });
        const out = await x.service.run(shadowOf(1), passthrough);
        expect(out).toMatchObject({ status: 'ran', state: 'failed' });
        expect(x.published).toEqual([]);
        expect([...x.cell.starts[0].specs].sort()).toEqual(names);
        expect((await x.runs.get(ORG, 'sh-1'))?.selection).toEqual({ mode: 'full', reason: 'shadow', total: 5 });
        expect(await x.runs.latestForPr(ORG, ENV, 1)).toBeNull();
    });

    describe('what a shadow finds', () => {
        const broken = { ...plain, 'cypress/e2e/b.cy.ts': { pr: [{ fail: 'boom' as const }] } };
        const queue = async (shadow: ReturnType<typeof kit>, n: number, selected = ['cypress/e2e/a.cy.ts']) => {
            await shadow.shadows.request({ shadowRunId: `sh-${n}`, organizationId: ORG, environmentId: ENV, repositoryId: 'repo-1', sourceRunId: `sr-${n}`, prNumber: n, prSha: PR, mergeBase: MAIN, mainSha: MAIN, selected, changedFiles: ['src/x.ts'], removedFiles: [] });
        };

        it('a spec the selection skipped and the full run fails is a selection miss, stored with the changed files; the environment runs the whole suite for the next 10 PRs and an alert is raised', async () => {
            const shadow = kit();
            await queue(shadow, 1);
            await w(shadow, { specs: broken }).service.run(shadowOf(1), passthrough);
            expect(await shadow.shadows.get(ORG, 'sh-1')).toMatchObject({ state: 'done', misses: ['cypress/e2e/b.cy.ts'], conclusive: true, changedFiles: ['src/x.ts'] });
            expect(await shadow.selection.read(ORG, ENV)).toEqual({ off: false, fullPrsLeft: 10 });
            expect(shadow.alerts).toEqual([expect.objectContaining({ type: 'selection_miss', environmentId: ENV, specs: ['cypress/e2e/b.cy.ts'], off: false })]);
            // The next pull request runs the whole suite, with the reason; the window counts it once, however often it is pushed.
            const next = w(shadow, { specs: broken });
            await next.service.run(pr(2), passthrough);
            expect((await next.runs.get(ORG, 'sr-2'))?.selection).toEqual({ mode: 'full', reason: 'selection_miss', total: 5 });
            expect((await shadow.selection.read(ORG, ENV)).fullPrsLeft).toBe(9);
            const again = w(shadow, { specs: broken });
            await again.runs.create({ suiteRunId: 'sr-2', organizationId: ORG, environmentId: ENV, repositoryId: 'repo-1', mode: 'ci', prNumber: 2, prSha: 'c'.repeat(40), mergeBase: MAIN, mainSha: MAIN, requestedAt: new Date('2026-11-23T11:00:00.000Z'), selection: { mode: 'full', reason: 'selection_miss', total: 5 } });
            await again.runs.finish(ORG, 'sr-2', 'passed', new Date('2026-11-23T11:20:00.000Z'));
            await again.service.run(pr(2, { suiteRunId: 'sr-2b', key: 'sr-2b' }), passthrough);
            expect((await again.runs.get(ORG, 'sr-2b'))?.selection).toMatchObject({ mode: 'full', reason: 'selection_miss' });
            expect((await shadow.selection.read(ORG, ENV)).fullPrsLeft).toBe(9);
        });

        it('two misses in ten shadows turn selection off for the environment until a person turns it on: every PR then runs the whole suite', async () => {
            const shadow = kit();
            await queue(shadow, 1);
            await queue(shadow, 2);
            await w(shadow, { specs: broken }).service.run(shadowOf(1), passthrough);
            expect((await shadow.selection.read(ORG, ENV)).off).toBe(false);
            await w(shadow, { specs: broken }).service.run(shadowOf(2), passthrough);
            expect((await shadow.selection.read(ORG, ENV)).off).toBe(true);
            expect(shadow.alerts.map((a) => (a as { type: string; off: boolean }).off)).toEqual([false, true]);
            const next = w(shadow);
            await next.service.run(pr(3), passthrough);
            expect((await next.runs.get(ORG, 'sr-3'))?.selection).toEqual({ mode: 'full', reason: 'selection_off', total: 5 });
            await shadow.selection.reenable(ORG, ENV);
            const back = w(shadow);
            await back.service.run(pr(4), passthrough);
            expect((await back.runs.get(ORG, 'sr-4'))?.selection).toMatchObject({ mode: 'selected' });
        });

        it('noise is no miss: a flaky spec, one red on main too, and a spec the selection did run', async () => {
            const shadow = kit();
            await queue(shadow, 1, ['cypress/e2e/a.cy.ts']);
            const specs = { ...plain, 'cypress/e2e/a.cy.ts': { pr: [{ fail: 'boom' as const }] }, 'cypress/e2e/b.cy.ts': { pr: [{ fail: 'x' as const }, 'pass' as const] }, 'cypress/e2e/c.cy.ts': { pr: [{ fail: 'old' as const }], main: [{ fail: 'old' as const }] } };
            await w(shadow, { specs }).service.run(shadowOf(1), passthrough);
            expect(await shadow.shadows.get(ORG, 'sh-1')).toMatchObject({ state: 'done', misses: [], conclusive: true });
            expect(await shadow.selection.read(ORG, ENV)).toEqual({ off: false, fullPrsLeft: 0 });
            expect(shadow.alerts).toEqual([]);
        });

        it('a shadow that could not run is no evidence: it is completed inconclusive and the brake stays where it was', async () => {
            const shadow = kit();
            await queue(shadow, 1);
            await w(shadow).service.run({ ...shadowOf(1), repositoryFullName: undefined }, passthrough);
            expect(await shadow.shadows.get(ORG, 'sh-1')).toMatchObject({ state: 'done', misses: [], conclusive: false });
            expect(await shadow.selection.read(ORG, ENV)).toEqual({ off: false, fullPrsLeft: 0 });
        });

        it('a shadow asked again after it finished changes nothing: the brake is applied once', async () => {
            const shadow = kit();
            await queue(shadow, 1);
            const x = w(shadow, { specs: broken });
            await x.service.run(shadowOf(1), passthrough);
            await shadow.selection.consumeFullPr(ORG, ENV);
            await x.service.run(shadowOf(1), passthrough);
            expect((await shadow.selection.read(ORG, ENV)).fullPrsLeft).toBe(9);
            expect(shadow.alerts).toHaveLength(1);
        });
    });
});
