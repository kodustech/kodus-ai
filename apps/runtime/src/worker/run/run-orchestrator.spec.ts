import { FakeEnvironmentRuntime } from '@libs/runtime/environment';
import { IntentClassifier } from '../intent/intent-classifier';

import { SCENARIOS } from '../../fake-cell/scenarios';
import { shopRunRequest } from '../../e2e/fixtures';
import { awaitForkApproval, finalizeStoppedRun, runRuntimeRun } from './run-orchestrator';
import { HmacCanaryVault } from '../canary/canary';
import { inMemoryRunDeps } from './testing';
import shopTurns from '../agent/fixtures/shop-orders.json';
import { RunPlanRequestRefusedError } from '../agent/http-run-plan';
import { LlmProviderQuotaError, LlmUnavailableError } from '../agent/llm-gateway';
import { RuntimeAgent } from '../agent/runtime-agent';

const seed = async (projection: any, req: ReturnType<typeof shopRunRequest>) =>
    projection.upsert(req.runId, {
        attempt: req.attempt,
        correlationId: req.correlationId,
        organizationId: req.organizationId,
        teamId: req.teamId,
        repositoryId: req.repository.id,
        repositoryName: req.repository.name,
        prNumber: req.pullRequest.number,
        headSha: req.pullRequest.headSha,
        baseSha: req.pullRequest.baseSha,
        environmentId: req.environment.environmentId,
        imageId: req.environment.imageId,
        state: 'queued',
        requestedAt: req.requestedAt,
    });


/** The publications after the progress comments: the check and the result. */
/** The final publications: neither a progress comment nor the open check (queued, in progress) the Run moves before its verdict. */
const finalOnly = <T extends { progress?: unknown; check?: { status: string } }>(published: T[]) => published.filter((p) => !p.progress && (!p.check || p.check.status === 'completed'));

describe('Run image pin from acquired manifests (#2505)', () => {
    const concrete = 'kodus-bake/fixture@' + 'a'.repeat(40);
    const fixture = (requested = 'latest', prImage = concrete) => {
        const fake = new FakeEnvironmentRuntime({ ...SCENARIOS, shop: { ...SCENARIOS.shop, imageId: concrete } }, () => new Date());
        const h = inMemoryRunDeps({ env: fake });
        const req = shopRunRequest();
        req.environment.imageId = requested;
        const acquire = h.deps.env.acquire.bind(h.deps.env);
        const acquired = jest.spyOn(h.deps.env, 'acquire').mockImplementation(async request => {
            const result = await acquire({ ...request, imageId: concrete });
            return 'status' in result || request.ref.side !== 'pr' ? result : { ...result, manifest: { ...result.manifest, imageId: prImage } };
        });
        const reset = fake.reset.bind(fake);
        const resets = jest.spyOn(h.deps.env, 'reset').mockImplementation(async (claimId: string, imageId?: string) =>
            imageId === concrete ? reset(claimId) : { code: 'transport_lost' as const, stepId: 'reset-image-mismatch' });
        const plan = jest.spyOn(h.deps.agent, 'plan');
        const probe = jest.spyOn(h.deps.env, 'probe');
        return { ...h, req, resets, plan, probe, acquired };
    };

    // A real cell resolves latest at acquire; the old client reset still sent latest and lost every round.
    it('pins the common concrete bake before replay and forwards it on every reset', async () => {
        const h = fixture();
        await seed(h.projection, h.req);
        const result = await runRuntimeRun(h.req, h.deps);
        expect(result.state).toBe('regression');
        expect((await h.projection.get(h.req.runId))!.imageId).toBe(concrete);
        expect(h.req.environment.imageId).toBe('latest');
        expect(h.resets.mock.calls.length).toBeGreaterThan(0);
        expect(h.resets.mock.calls.every(([, image]) => image === concrete)).toBe(true);
        expect(h.plan).toHaveBeenCalledTimes(1);
    });

    it('accepts an explicitly requested concrete image when both acquired manifests match', async () => {
        const h = fixture(concrete);
        await seed(h.projection, h.req);
        expect((await runRuntimeRun(h.req, h.deps)).state).toBe('regression');
        expect((await h.projection.get(h.req.runId))!.imageId).toBe(concrete);
        expect(h.probe).toHaveBeenCalled();
    });

    it('derives the pin from serialized acquire checkpoints without acquiring again', async () => {
        const h = fixture();
        const checkpoints = new Map<string, unknown>();
        for (const side of ['base', 'pr'] as const) {
            const claim = await h.deps.env.acquire({
                organizationId: h.req.organizationId,
                environmentId: h.req.environment.environmentId,
                runId: h.req.runId,
                imageId: 'latest',
                ref: { side, sha: side === 'base' ? h.req.pullRequest.baseSha : h.req.pullRequest.headSha },
                consumer: 'runtime',
                idempotencyKey: `${h.req.runId}:${side}:${h.req.attempt}`,
            });
            checkpoints.set(`acquire:${side}:1`, JSON.parse(JSON.stringify({ claim, readyAt: new Date().toISOString() })));
        }
        h.acquired.mockClear();
        h.acquired.mockImplementation(async () => { throw new Error('a recovered acquire must not run again'); });
        const step = h.deps.step;
        h.deps.step = (name, fn) => checkpoints.has(name) ? Promise.resolve(checkpoints.get(name) as any) : step(name, fn);
        await seed(h.projection, h.req);
        expect((await runRuntimeRun(h.req, h.deps)).state).toBe('regression');
        expect(h.acquired).not.toHaveBeenCalled();
        expect((await h.projection.get(h.req.runId))!.imageId).toBe(concrete);
        expect(h.req.environment.imageId).toBe('latest');
        expect(h.resets.mock.calls.length).toBeGreaterThan(0);
        expect(h.resets.mock.calls.every(([, image]) => image === concrete)).toBe(true);
    });

    // demo-shop #2 on the dev cell: both sides came up from source, and the Run said "could not finish, run again".
    // On two cells nothing makes the two sides one environment.
    it('says the environment has to be set up again when two cells holding no bake of it took the sides, and tests nothing', async () => {
        const h = fixture();
        const acquire = h.acquired.getMockImplementation()!;
        h.acquired.mockImplementation(async (request) => {
            const result = await acquire(request);
            return 'status' in result ? result : { ...result, cellId: request.ref.side === 'pr' ? 'cell-b' : 'cell-a', manifest: { ...result.manifest, imageId: 'latest' } };
        });
        await seed(h.projection, h.req);
        const result = await runRuntimeRun(h.req, h.deps);
        expect(result).toMatchObject({ state: 'could_not_boot', conclusion: 'neutral', title: 'Could not boot' });
        expect(h.plan).not.toHaveBeenCalled();
        expect(h.probe).not.toHaveBeenCalled();
        const run = (await h.projection.get(h.req.runId))!;
        expect(run.reason).toBe('platform:environment_not_prepared');
        expect(run.bootFailure).toMatchObject({ side: 'base' });
        expect(JSON.stringify(run.bootFailure)).toContain('environment_not_prepared');
    });

    // A Run host the fleet made from the cell base while the template is not ready (host-providers.md §8.2): the cell built
    // both sides cold. Every such Run used to end "Could not boot, environment_not_prepared" (kr-shop #47 and #49, 24/11).
    it('tests both sides one cell built cold, pinned as latest on every reset', async () => {
        // The cell has no bake: every manifest and step result of its claims names latest, as a real cell's cold claim does.
        const fake = new FakeEnvironmentRuntime({ ...SCENARIOS, shop: { ...SCENARIOS.shop, imageId: 'latest' } }, () => new Date());
        const h = inMemoryRunDeps({ env: fake });
        const req = shopRunRequest();
        req.environment.imageId = 'latest';
        const resets = jest.spyOn(h.deps.env, 'reset');
        const probe = jest.spyOn(h.deps.env, 'probe');
        await seed(h.projection, req);
        const result = await runRuntimeRun(req, h.deps);
        expect(result.state).toBe('regression');
        expect((await h.projection.get(req.runId))!.imageId).toBe('latest');
        expect(probe).toHaveBeenCalled();
        expect(resets.mock.calls.length).toBeGreaterThan(0);
        expect(resets.mock.calls.every(([, image]) => image === 'latest')).toBe(true);
    });

    it('a requested image that neither cold side has is no cold pair: the environment has to be set up again', async () => {
        const h = fixture(concrete);
        const acquire = h.acquired.getMockImplementation()!;
        h.acquired.mockImplementation(async (request) => {
            const result = await acquire(request);
            return 'status' in result ? result : { ...result, manifest: { ...result.manifest, imageId: 'latest' } };
        });
        await seed(h.projection, h.req);
        expect(await runRuntimeRun(h.req, h.deps)).toMatchObject({ state: 'could_not_boot' });
        expect(h.probe).not.toHaveBeenCalled();
    });

    // The base's own image decides before any plan: a base off the requested image is never planned on.
    it('refuses an explicit requested image mismatch before planning or probing and releases both claims', async () => {
        const h = fixture('explicit-bake', concrete);
        await seed(h.projection, h.req);
        const result = await runRuntimeRun(h.req, h.deps);
        expect(result).toMatchObject({ state: 'errored', conclusion: 'neutral' });
        expect(h.plan).not.toHaveBeenCalled();
        expect(h.probe).not.toHaveBeenCalled();
        expect(h.resets).not.toHaveBeenCalled();
        expect([...h.claims.claims.values()].every(claim => claim.released)).toBe(true);
    });

    // The PR's image is known only once it is ready, and the agent may plan while it boots (early-plan.ts):
    // that plan is never used, and what it spent is on the Run.
    it.each([
        ['different side bake', 'latest', 'other-bake'],
        ['missing side image', 'latest', ''],
        ['unresolved side alias', 'latest', 'latest'],
    ])('refuses %s before probing, never uses a plan made meanwhile, and releases both claims', async (_case, requested, prImage) => {
        const h = fixture(requested, prImage);
        await seed(h.projection, h.req);
        const result = await runRuntimeRun(h.req, h.deps);
        expect(result).toMatchObject({ state: 'errored', conclusion: 'neutral' });
        expect(h.plan.mock.calls.length).toBeLessThanOrEqual(1);
        const run = (await h.projection.get(h.req.runId))!;
        if (h.plan.mock.calls.length && run.unusedPlan) {
            expect(run.unusedPlan.inputTokens + run.unusedPlan.outputTokens).toBeGreaterThan(0);
            // The plan block stays: what it would have sent and what it could not prove.
            expect(run.plan?.probes).toHaveLength(run.unusedPlan.probes);
        }
        expect(run.probes ?? []).toEqual([]);
        expect(h.probe).not.toHaveBeenCalled();
        expect(h.resets).not.toHaveBeenCalled();
        expect(h.claims.claims.size).toBe(2);
        expect([...h.claims.claims.values()].every(claim => claim.released)).toBe(true);
    });
});

describe('runRuntimeRun', () => {
    it('passes only the acquired base capability and independent canaries into planning', async () => {
        const { deps, projection } = inMemoryRunDeps();
        const req = shopRunRequest(); await seed(projection, req);
        const acquire = deps.env.acquire.bind(deps.env);
        jest.spyOn(deps.env, 'acquire').mockImplementation(async (request) => {
            const out = await acquire(request);
            return 'status' in out || request.ref.side !== 'base' ? out : { ...out, capabilities: { browserExplore: 'v1' as const } };
        });
        const planned = jest.spyOn(deps.agent, 'plan');
        await runRuntimeRun(req, deps);
        expect(planned).toHaveBeenCalledWith(expect.objectContaining({ baseCapabilities: { browserExplore: 'v1' }, canaries: expect.any(Array) }));
    });

    it('finds the regression on POST /orders, clears GET /orders and publishes a failing check', async () => {
        const { deps, projection, stream, published, claims } = inMemoryRunDeps();
        const req = shopRunRequest();
        await seed(projection, req);

        const result = await runRuntimeRun(req, deps);

        expect(result).toMatchObject({ state: 'regression', verdictState: 'regression', conclusion: 'failure', title: '1 regression' });
        const run = await projection.get(req.runId);
        // Both sides booted: the Run keeps its time to ready for Environment Health.
        expect(run!.bootMs).toEqual(expect.any(Number));
        expect(run!.bootMs).toBeGreaterThanOrEqual(0);
        expect(run!.probes!.map((p) => [p.probeId, p.verdict])).toEqual([
            ['orders-empty-cart', 'finding'],
            ['orders-list', 'not_reproduced'],
        ]);
        expect(run!.findings![0].differingFields).toEqual(expect.arrayContaining(['status']));
        // Where the finding comes from in the diff, for the Run page; never in the report.
        expect(run!.findings![0].diffRef).toEqual({ file: expect.any(String), line: expect.any(Number) });
        expect(req.diff.map((d) => d.path)).toContain(run!.findings![0].diffRef!.file);
        expect(run!.findings![0].intent).toBe('unintended');
        // The finding keeps its observer probe and what each side answered: the "reproduce on your machine" script.
        expect(run!.reproduction!.probes.map((p) => p.probeId)).toEqual(['orders-empty-cart']);
        expect(run!.reproduction!.probes[0]).toMatchObject({ spec: { kind: 'http' }, base: expect.any(Object), pr: expect.any(Object) });
        // The shell probe the agent wrote never reaches the replay.
        expect(run!.probes!.some((p) => p.probeId === 'sneaky-shell')).toBe(false);

        // One comment edited at each phase (screen 6), then the check and the result.
        expect(published.filter((p) => p.progress).map((p) => [p.key, p.progress!.phase])).toEqual([
            [`${req.runId}:1:comment:booting`, 'booting'],
            [`${req.runId}:1:comment:applying`, 'applying'],
            [`${req.runId}:1:comment:testing`, 'testing'],
            [`${req.runId}:1:comment:reporting`, 'reporting'],
        ]);
        expect(published.find((p) => p.progress?.phase === 'reporting')!.progress).toMatchObject({ tested: { done: 2, total: 2 }, regressions: 1 });
        // The check the Run showed as queued moves to in progress when it boots, under the key its verdict closes.
        const open = published.filter((p) => p.kind === 'check' && p.check?.status !== 'completed');
        expect(open.map((p) => [p.key, p.check!.status])).toEqual([[`${req.runId}:1:check`, 'in_progress']]);
        expect(published.indexOf(open[0])).toBeLessThan(published.findIndex((p) => p.progress?.phase === 'applying'));
        const out = finalOnly(published);
        const kinds = out.map((p) => p.kind);
        expect(kinds).toEqual(['check', 'comment']);
        expect(out[0].check).toMatchObject({ status: 'completed', conclusion: 'failure' });
        expect(out[0].key).toBe(`${req.runId}:1:check`);
        // The comment is structured: the product renders it (ADR-052).
        expect(out[1].comment).toBeUndefined();
        expect(out[1].report).toMatchObject({ state: 'regression', verdictState: 'regression', headSha: req.pullRequest.headSha, trigger: req.trigger });
        expect(out[1].report!.paths.map((p) => [p.entryPoint, p.verdict, p.base, p.pr])).toEqual([
            ['POST /orders', 'finding', { status: 400 }, { status: 500 }],
            ['GET /orders', 'not_reproduced', { status: 200 }, { status: 200 }],
        ]);
        // The response diff and the diff link are the Run page's: never in what the PR gets.
        expect(run!.findings![0].responseDiff!.fields).toContainEqual({ path: 'json.error', base: '"cart is empty"', pr: '"internal"' });
        expect(JSON.stringify(out)).not.toMatch(/responseDiff|diffRef|cart is empty/);
        // The publish request carries no target: the product worker reads it from the Run record.
        expect(JSON.stringify(published)).not.toContain('repo-shop');

        const states = (await stream.read(req.organizationId, req.runId))!.events.filter((e) => e.type === 'state').map((e) => e.data.state);
        expect(states).toEqual(['booting', 'testing', 'regression']);
        expect([...claims.claims.values()].every((c) => c.released)).toBe(true);
    });

    it('S-19: a Run whose PR changes the recipe says so in the report and the fallback summary', async () => {
        const { deps, projection, published } = inMemoryRunDeps();
        const req = shopRunRequest();
        await seed(projection, req);
        await projection.upsert(req.runId, { recipeChangedInPr: ['.kodus/workspace.yaml'] });

        await runRuntimeRun(req, deps);

        const out = finalOnly(published);
        expect(out.map((p) => p.report?.recipeChangedInPr)).toEqual([['.kodus/workspace.yaml'], ['.kodus/workspace.yaml']]);
        expect(out[0].check!.summary).toContain('**Recipe changed**: this PR changes `.kodus/workspace.yaml`');
    });

    describe('S-19: a PR that changes only the recipe the claims replace', () => {
        const withRecipe = (diff: ReturnType<typeof shopRunRequest>['diff'], extra: Partial<ReturnType<typeof shopRunRequest>> = {}) => {
            const req = shopRunRequest({ diff, ...extra });
            return { ...req, environment: { ...req.environment, recipe: { path: '.kodus/workspace.yaml', content: 'version: 1\n' } } };
        };
        const run = async (req: ReturnType<typeof shopRunRequest>) => {
            const h = inMemoryRunDeps();
            const acquire = jest.spyOn(h.deps.env, 'acquire');
            await seed(h.projection, req);
            await h.projection.upsert(req.runId, { recipeChangedInPr: ['.kodus/workspace.yaml'] });
            const result = await runRuntimeRun(req, h.deps);
            return { ...h, acquire, result };
        };

        it('boots nothing and ends partly tested with the recipe note, as a diff with nothing to call', async () => {
            const req = withRecipe([{ path: '.kodus/workspace.yaml', patch: '+  health: /ready' }]);
            const { acquire, result, published, stream, projection } = await run(req);

            expect(acquire).not.toHaveBeenCalled();
            // It compared none of the PR's entry points: the check says so, as the lists and the Run page do; the conclusion stays neutral.
            expect(result).toMatchObject({ state: 'partly_tested', verdictState: 'partly_tested', conclusion: 'neutral', title: 'Nothing tested' });
            expect((await projection.get(req.runId))!.check).toEqual({ conclusion: 'neutral', title: 'Nothing tested' });
            expect(finalOnly(published)[0].check).toMatchObject({ conclusion: 'neutral', title: 'Nothing tested' });
            const states = (await stream.read(req.organizationId, req.runId))!.events.filter((e) => e.type === 'state').map((e) => e.data.state);
            expect(states).toEqual(['partly_tested']);
            expect((await projection.get(req.runId))!.bootMs).toBeUndefined();
            // No progress comment: only the check and the result.
            expect(published.filter((p) => p.progress)).toEqual([]);
            const out = finalOnly(published);
            expect(out.map((p) => p.kind)).toEqual(['check', 'comment']);
            // What the "changes nothing Kody can call" renderer reads: no path, nothing uncovered, plus S-19.
            expect(out[1].report).toMatchObject({ state: 'partly_tested', paths: [], uncovered: [], recipeChangedInPr: ['.kodus/workspace.yaml'] });
            expect(out[0].check!.summary).toContain('**Recipe changed**: this PR changes `.kodus/workspace.yaml`');
        });

        it('a recipe change with code boots both sides as before', async () => {
            const code = shopRunRequest().diff;
            const { acquire, result } = await run(withRecipe([...code, { path: '.kodus/workspace.yaml', patch: '+x' }]));
            expect(acquire.mock.calls.map(([r]) => r.ref.side).sort()).toEqual(['base', 'pr']);
            expect(result.state).toBe('regression');
        });

        it('boots when a changed .kodus/ file is not one the claims replace (demo-grafana #7: the compose), or when the claims carry no recipe', async () => {
            const compose = await run(withRecipe([{ path: '.kodus/compose.yaml', patch: '+      GF_LOG_LEVEL: debug' }]));
            expect(compose.acquire).toHaveBeenCalled();
            const renamed = await run(withRecipe([{ path: '.kodus/workspace.yaml', patch: '' }], { prChangedRecipeFiles: ['.kodus/workspace.yaml', '.kodus/compose.yaml'] }));
            expect(renamed.acquire).toHaveBeenCalled();
            const cut = await run(withRecipe([{ path: '.kodus/workspace.yaml', patch: '+x' }], { diffTruncated: true }));
            expect(cut.acquire).toHaveBeenCalled();
            const noRecipe = await run(shopRunRequest({ diff: [{ path: '.kodus/workspace.yaml', patch: '+x' }] }));
            expect(noRecipe.acquire).toHaveBeenCalled();
        });
    });

    it('a Run of a head already planned takes the plan its earlier Run accepted, with no model call (planner-eval.md P1)', async () => {
        const first = inMemoryRunDeps();
        const asked: any[] = [];
        first.deps.pastPlans = { find: async (q) => void asked.push(q) };
        const made = jest.spyOn(first.deps.agent, 'plan');
        const a = shopRunRequest();
        await seed(first.projection, a);
        const before = await runRuntimeRun(a, first.deps);
        const plan = (await made.mock.results[0].value) as any;
        expect(asked[0]).toMatchObject({ runId: a.runId, headSha: a.pullRequest.headSha, baseSha: a.pullRequest.baseSha, key: expect.stringMatching(/^[0-9a-f]{64}$/) });

        const again = inMemoryRunDeps();
        again.deps.pastPlans = { find: async () => ({ runId: a.runId, plan: { ...plan, reuseKey: asked[0].key } }) };
        const planned = jest.spyOn(again.deps.agent, 'plan');
        const b = shopRunRequest({ runId: '22222222-2222-4222-8222-222222222222' });
        await seed(again.projection, b);
        const after = await runRuntimeRun(b, again.deps);
        expect(planned).not.toHaveBeenCalled();
        expect(after.state).toBe(before.state);
        expect(again.logged.some((l: any) => l.msg === 'run.plan.reused' && l.from === a.runId)).toBe(true);
    });

    describe('nothing to test at runtime: every change a comment, layout or documentation (planner-eval.md fix 1)', () => {
        const CONTROLLER = "@Controller('server')\nexport class S {\n    @Get('ping')\n    ping() {\n        return 1;\n    }\n}";
        const commentOnly = { path: 'src/server.controller.ts', patch: '@@ -6,2 +6,4 @@\n     }\n }\n+\n+// no behavior change', content: `${CONTROLLER}\n\n// no behavior change` };
        const run = async (req: ReturnType<typeof shopRunRequest>) => {
            const h = inMemoryRunDeps();
            const acquire = jest.spyOn(h.deps.env, 'acquire');
            const plan = jest.spyOn(h.deps.agent, 'plan');
            await seed(h.projection, req);
            const result = await runRuntimeRun(req, h.deps);
            return { ...h, acquire, plan, result };
        };

        it('boots nothing, calls no model and ends neutral "Nothing to test at runtime", naming the files', async () => {
            const req = shopRunRequest({ diff: [commentOnly, { path: 'README.md', patch: '@@ -1,1 +1,1 @@\n-a\n+b' }] });
            const { acquire, plan, result, published, projection } = await run(req);
            expect(acquire).not.toHaveBeenCalled();
            expect(plan).not.toHaveBeenCalled();
            expect(result).toMatchObject({ state: 'nothing_to_test', verdictState: 'nothing_to_test', conclusion: 'neutral', title: 'Nothing to test at runtime' });
            expect((await projection.get(req.runId))!.noRuntimeEffect).toEqual([
                { file: 'src/server.controller.ts', why: 'only comments, blank lines or layout change' },
                { file: 'README.md', why: 'documentation only' },
            ]);
            const out = finalOnly(published);
            expect(out.map((p) => p.kind)).toEqual(['check', 'comment']);
            expect(out[1].report).toMatchObject({ state: 'nothing_to_test', verdictState: 'nothing_to_test', paths: [], uncovered: [], noRuntimeEffect: ['src/server.controller.ts', 'README.md'] });
        });

        it('the same comment next to a code change boots and tests as before', async () => {
            const { acquire, result } = await run(shopRunRequest({ diff: [commentOnly, ...shopRunRequest().diff] }));
            expect(acquire.mock.calls.map(([r]) => r.ref.side).sort()).toEqual(['base', 'pr']);
            expect(result.state).not.toBe('nothing_to_test');
        });

        it('a cut diff, or a file renamed with its comment, is never judged: it boots', async () => {
            const cut = await run(shopRunRequest({ diff: [commentOnly], diffTruncated: true }));
            expect(cut.acquire).toHaveBeenCalled();
            const renamed = await run(shopRunRequest({ diff: [{ ...commentOnly, previousPath: 'src/old.controller.ts' }] }));
            expect(renamed.acquire).toHaveBeenCalled();
        });
    });

    it('could_not_boot when the base does not boot either', async () => {
        const { deps, projection } = inMemoryRunDeps();
        const req = shopRunRequest({ environment: { environmentId: 'broken', imageId: 'img-shop-1', expose: [] } });
        await seed(projection, req);
        const result = await runRuntimeRun(req, deps);
        expect(result).toMatchObject({ state: 'could_not_boot', conclusion: 'neutral', title: 'Could not boot' });
        // A boot that did not finish has no time to ready.
        expect((await projection.get(req.runId))!.bootMs).toBeUndefined();
    });

    it("could_not_boot names the base's missing variable on every untested path, on the Run and in the report", async () => {
        const h = inMemoryRunDeps();
        const req = shopRunRequest({ environment: { environmentId: 'broken', imageId: 'img-shop-1', expose: [] } });
        await seed(h.projection, req);
        await runRuntimeRun(req, h.deps);
        const run = (await h.projection.get(req.runId))!;
        expect(run.uncovered!.length).toBeGreaterThan(0);
        expect(run.uncovered!.every((u) => u.reason === 'blocker' && u.blocker?.kind === 'missing_env' && u.blocker.name === 'PAYMENTS_KEY')).toBe(true);
        const report = h.published.filter((p) => p.kind === 'comment' && p.report).at(-1)!.report!;
        expect(report.uncovered).toEqual(run.uncovered);
        expect(report.bootFailure).toEqual({ failsOnBase: true, kind: 'missing_env' });
    });

    it('regression when only the PR fails to boot', async () => {
        const env = new FakeEnvironmentRuntime(SCENARIOS, () => new Date());
        const acquire = env.acquire.bind(env);
        env.acquire = async (r) => (r.ref.side === 'pr' ? { status: 'blocked', blockers: [{ kind: 'toolchain', signature: 'node-24', message: 'x' }] } : acquire(r));
        const { deps, projection } = inMemoryRunDeps({ env });
        const req = shopRunRequest();
        await seed(projection, req);
        const result = await runRuntimeRun(req, deps);
        expect(result.state).toBe('regression');
        expect((await projection.get(req.runId))!.findings![0].findingKind).toBe('pr_destabilizes_machine');
        expect((await projection.get(req.runId))!.bootMs).toBeUndefined();
    });

    it('a PR boot the cell itself failed (its builder died outside the build steps) is never a regression: partly tested, needing action, every path untested with that cause', async () => {
        const env = new FakeEnvironmentRuntime(SCENARIOS, () => new Date());
        const acquire = env.acquire.bind(env);
        env.acquire = async (r) =>
            r.ref.side === 'pr' ? { status: 'blocked', blockers: [{ kind: 'platform', signature: 'builder_failed', message: 'docker could not run the builder (exit 125)' }] } : acquire(r);
        const { deps, projection, published } = inMemoryRunDeps({ env });
        const req = shopRunRequest();
        await seed(projection, req);
        const result = await runRuntimeRun(req, deps);
        expect(result).toMatchObject({ state: 'partly_tested', conclusion: 'action_required' });
        const run = (await projection.get(req.runId))!;
        expect(run.findings ?? []).toEqual([]);
        expect(run.uncovered!.length).toBeGreaterThan(0);
        expect(run.uncovered!.every((u) => u.reason === 'blocker' && u.blocker?.kind === 'platform')).toBe(true);
        const report = published.filter((p) => p.kind === 'comment' && p.report).at(-1)!.report!;
        expect(report.paths).toEqual([]);
        expect(report.bootFailure).toBeUndefined();
    });

    // S1-01: the PR writes its own logs, and its code uses the memory; the base booted at the same size.
    it.each([
        ['killed at its memory limit', { kind: 'resources' as const, signature: 'out_of_memory', message: 'killed at its memory limit' }],
        ['an OOM line it printed itself', { kind: 'toolchain' as const, signature: 'compose_up', message: 'compose up: exit 1\nFATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory' }],
        ['a refused connection it printed itself', { kind: 'toolchain' as const, signature: 'compose_up', message: 'Error: connect ECONNREFUSED 127.0.0.1:5432' }],
    ])('a PR that does not boot while the base does stays a regression: %s', async (_label, blocker) => {
        const env = new FakeEnvironmentRuntime(SCENARIOS, () => new Date());
        const acquire = env.acquire.bind(env);
        env.acquire = async (r) => (r.ref.side === 'pr' ? { status: 'blocked', blockers: [blocker] } : acquire(r));
        const { deps, projection } = inMemoryRunDeps({ env });
        const req = shopRunRequest();
        await seed(projection, req);
        const result = await runRuntimeRun(req, deps);
        expect(result).toMatchObject({ state: 'regression', conclusion: 'failure' });
        expect((await projection.get(req.runId))!.findings![0]).toMatchObject({ entryPoint: 'boot', findingKind: 'pr_destabilizes_machine' });
    });

    it('a PR whose build needs a host the sandbox does not reach is a regression that carries the error line and tail on the Run and one line in the report', async () => {
        const env = new FakeEnvironmentRuntime(SCENARIOS, () => new Date());
        const acquire = env.acquire.bind(env);
        const message = [
            'compose up: exit 1',
            '#14 [api 5/9] RUN go work sync',
            '#14 2.31 go: verifying module: github.com/a/b@v1.2.3: Get "https://sum.golang.org/lookup/github.com/a/b@v1.2.3": dial tcp: lookup sum.golang.org: no such host',
            '#14 ERROR: process "/bin/sh -c go work sync" did not complete successfully: exit code: 1',
        ].join('\n');
        env.acquire = async (r) => (r.ref.side === 'pr' ? { status: 'blocked', blockers: [{ kind: 'unknown', signature: 'compose_up', message }] } : acquire(r));
        const { deps, projection, published } = inMemoryRunDeps({ env });
        const req = shopRunRequest();
        await seed(projection, req);
        const result = await runRuntimeRun(req, deps);
        // Only the PR's own build output says why: it never excuses the PR (S1-01).
        expect(result).toMatchObject({ state: 'regression', conclusion: 'failure' });
        const run = (await projection.get(req.runId))!;
        expect(run.bootFailure).toMatchObject({
            side: 'pr',
            kind: 'platform',
            signature: 'platform:go_checksum_db',
            errorLine: expect.stringContaining('lookup sum.golang.org: no such host'),
            logTail: message.split('\n'),
            at: expect.any(String),
        });
        const report = published.filter((p) => p.kind === 'comment' && p.report).at(-1)!.report!;
        expect(report.bootError).toEqual({ side: 'pr', line: run.bootFailure!.errorLine });
    });

    describe('a PR boot the egress proxy stopped (owner decision D7, 2026-11-18)', () => {
        const prBlocked = (message: string) => {
            const env = new FakeEnvironmentRuntime(SCENARIOS, () => new Date());
            const acquire = env.acquire.bind(env);
            env.acquire = async (r) => (r.ref.side === 'pr' ? { status: 'blocked', blockers: [{ kind: 'unknown', signature: 'compose_up', message }] } : acquire(r));
            return env;
        };
        const denied = (claims: { egress: any[] }, runId: string, side: 'base' | 'pr', host: string) =>
            claims.egress.push({ claimId: `${side}-claim`, organizationId: 'org-1', runId, side, host, port: 443, phase: 'build' });

        it("is never a regression: the proxy's record of a host denied the PR and not the base makes it partly tested, needing action, with the approve-host card", async () => {
            const h = inMemoryRunDeps({ env: prBlocked('compose up: exit 1\nError: request to https://api.vendor.test/v1 failed') });
            const req = shopRunRequest({ organizationId: 'org-1' });
            await seed(h.projection, req);
            denied(h.claims, req.runId, 'pr', 'api.vendor.test');
            const result = await runRuntimeRun(req, h.deps);
            expect(result).toMatchObject({ state: 'partly_tested', conclusion: 'action_required' });
            const run = (await h.projection.get(req.runId))!;
            expect(run.findings ?? []).toEqual([]);
            expect(run.bootFailure).toMatchObject({ side: 'pr', kind: 'external_service', signature: 'external_service:egress:api.vendor.test', deniedHosts: ['api.vendor.test'] });
            expect(run.uncovered!.every((u) => u.reason === 'blocker' && u.blocker?.kind === 'external_service')).toBe(true);
            const report = h.published.filter((p) => p.kind === 'check').at(-1)!;
            expect(report.check).toMatchObject({ conclusion: 'action_required' });
            expect(report.report!.prEgressDenied).toEqual({ hosts: ['api.vendor.test'] });
        });

        it("reads the PR claim's failure bundle too (deniedEgress), never its log", async () => {
            const env = new FakeEnvironmentRuntime(SCENARIOS, () => new Date());
            const acquire = env.acquire.bind(env);
            const bundle = { services: [], ports: [], disk: [], deniedEgress: [{ host: 'api.vendor.test', port: 443, at: '2026-11-18T10:00:00.000Z' }], redactions: 0, truncated: false, collectedAt: '2026-11-18T10:00:01.000Z' };
            env.acquire = async (r) => (r.ref.side === 'pr' ? { status: 'blocked', blockers: [{ kind: 'unknown', signature: 'compose_up', message: 'compose up: exit 1', bundle }] } : acquire(r));
            const h = inMemoryRunDeps({ env });
            const req = shopRunRequest({ organizationId: 'org-1' });
            await seed(h.projection, req);
            expect(await runRuntimeRun(req, h.deps)).toMatchObject({ state: 'partly_tested', conclusion: 'action_required' });
            expect((await h.projection.get(req.runId))!.bootFailure).toMatchObject({ deniedHosts: ['api.vendor.test'] });
        });

        it("needs action even when the org falls back to neutral", async () => {
            const h = inMemoryRunDeps({ env: prBlocked('compose up: exit 1') });
            const req = shopRunRequest({ organizationId: 'org-1', partlyTestedCheck: 'neutral' });
            await seed(h.projection, req);
            denied(h.claims, req.runId, 'pr', 'api.vendor.test');
            expect(await runRuntimeRun(req, h.deps)).toMatchObject({ state: 'partly_tested', conclusion: 'action_required' });
        });

        it('stays a regression when the base was denied the same host, or when only the PR\'s own output names one', async () => {
            const both = inMemoryRunDeps({ env: prBlocked('compose up: exit 1') });
            const req = shopRunRequest({ organizationId: 'org-1' });
            await seed(both.projection, req);
            denied(both.claims, req.runId, 'base', 'api.vendor.test');
            denied(both.claims, req.runId, 'pr', 'api.vendor.test');
            expect(await runRuntimeRun(req, both.deps)).toMatchObject({ state: 'regression', conclusion: 'failure' });

            const logOnly = inMemoryRunDeps({ env: prBlocked('outbound request to api.vendor.test blocked by the proxy') });
            const other = shopRunRequest({ organizationId: 'org-1' });
            await seed(logOnly.projection, other);
            expect(await runRuntimeRun(other, logOnly.deps)).toMatchObject({ state: 'regression', conclusion: 'failure' });
        });

        it('a telemetry host or a platform-denied host is no host to approve: still a regression', async () => {
            const h = inMemoryRunDeps({ env: prBlocked('compose up: exit 1') });
            const req = shopRunRequest({ organizationId: 'org-1' });
            await seed(h.projection, req);
            denied(h.claims, req.runId, 'pr', 'telemetry.nextjs.org');
            expect(await runRuntimeRun(req, h.deps)).toMatchObject({ state: 'regression' });
        });
    });

    it('a PR that does not boot keeps its boot failure next to the regression', async () => {
        const env = new FakeEnvironmentRuntime(SCENARIOS, () => new Date());
        const acquire = env.acquire.bind(env);
        env.acquire = async (r) =>
            r.ref.side === 'pr' ? { status: 'blocked', blockers: [{ kind: 'toolchain', signature: 'node-24', message: 'step 1\nError: Cannot find module \'left-pad\'' }] } : acquire(r);
        const { deps, projection } = inMemoryRunDeps({ env });
        const req = shopRunRequest();
        await seed(projection, req);
        await runRuntimeRun(req, deps);
        expect((await projection.get(req.runId))!.bootFailure).toMatchObject({ side: 'pr', errorLine: "Error: Cannot find module 'left-pad'" });
    });

    it('errored when the LLM budget is exhausted, and the claims are released', async () => {
        const { deps, projection, claims } = inMemoryRunDeps({ maxTokensPerRun: 500 });
        const req = shopRunRequest();
        await seed(projection, req);
        const result = await runRuntimeRun(req, deps);
        expect(result).toMatchObject({ state: 'errored', title: 'Could not finish' });
        expect((await projection.get(req.runId))!.reason).toContain('LLM');
        // The closed cause the comment and the page speak from (the per-Run budget here).
        expect((await projection.get(req.runId))!.budgetCause).toBe('run');
        expect([...claims.claims.values()].every((c) => c.released)).toBe(true);
    });

    it('errored with the provider quota as its cause, and when it returns, when the organization model has no quota left', async () => {
        const h = inMemoryRunDeps();
        jest.spyOn(h.llm, 'complete').mockRejectedValue(new LlmProviderQuotaError('quota', '2026-12-03T14:30:45.000Z'));
        const req = shopRunRequest();
        await seed(h.projection, req);
        const result = await runRuntimeRun(req, h.deps);
        expect(result).toMatchObject({ state: 'errored', title: 'Could not finish' });
        const run = (await h.projection.get(req.runId))!;
        expect(run.providerQuota).toEqual({ resetsAt: '2026-12-03T14:30:45.000Z' });
        expect(run.budgetCause).toBeUndefined();
        expect(run.reason).toContain('quota');
        expect([...h.claims.claims.values()].every((c) => c.released)).toBe(true);
    });

    describe('the closed cause of an errored Run, chosen from the error class and never from its text', () => {
        const causeOf = async (failure: Error) => {
            const h = inMemoryRunDeps();
            jest.spyOn(h.llm, 'complete').mockRejectedValue(failure);
            const req = shopRunRequest();
            await seed(h.projection, req);
            expect((await runRuntimeRun(req, h.deps)).state).toBe('errored');
            return (await h.projection.get(req.runId))!.errorCause;
        };

        it('a 400 refusal of the plan request is planner_refused, not an LLM outage', async () => {
            expect(await causeOf(new RunPlanRequestRefusedError('field too long'))).toBe('planner_refused');
        });
        it('an LLM outage is llm_unavailable', async () => {
            expect(await causeOf(new LlmUnavailableError('provider down'))).toBe('llm_unavailable');
        });
        it('a quota refusal is provider_quota', async () => {
            expect(await causeOf(new LlmProviderQuotaError('quota'))).toBe('provider_quota');
        });
        it('an unknown error is internal whatever its message says', async () => {
            expect(await causeOf(new Error('LLM unavailable: looks like an outage'))).toBe('internal');
        });
        it('a spent budget is budget_exceeded', async () => {
            const { deps, projection } = inMemoryRunDeps({ maxTokensPerRun: 500 });
            const req = shopRunRequest();
            await seed(projection, req);
            await runRuntimeRun(req, deps);
            expect((await projection.get(req.runId))!.errorCause).toBe('budget_exceeded');
        });
        it('a cell lost twice is cell_lost', async () => {
            const env = new FakeEnvironmentRuntime(SCENARIOS, () => new Date());
            env.acquire = async () => {
                throw new Error('cell_unavailable');
            };
            const { deps, projection } = inMemoryRunDeps({ env });
            const req = shopRunRequest();
            await seed(projection, req);
            await runRuntimeRun(req, deps);
            expect((await projection.get(req.runId))!.errorCause).toBe('cell_lost');
        });
        it('a stop that errors the Run is workflow_failed unless the caller names a cause', async () => {
            const { deps, projection } = inMemoryRunDeps();
            const req = shopRunRequest();
            await seed(projection, req);
            await finalizeStoppedRun(deps, { ...req, headSha: req.pullRequest.headSha }, 'errored', 'workflow failed');
            expect((await projection.get(req.runId))!.errorCause).toBe('workflow_failed');
        });
    });

    it('errored when the cell is lost twice while acquiring', async () => {
        const env = new FakeEnvironmentRuntime(SCENARIOS, () => new Date());
        let calls = 0;
        env.acquire = async () => {
            calls++;
            throw new Error('cell_unavailable');
        };
        const { deps, projection } = inMemoryRunDeps({ env });
        const req = shopRunRequest();
        await seed(projection, req);
        expect((await runRuntimeRun(req, deps)).state).toBe('errored');
        // Base and PR boot together (one round each), then base gets its one retry and the Run stops.
        expect(calls).toBe(3);
    });

    it('timed_out after 30 min in the queue', async () => {
        const { deps, projection } = inMemoryRunDeps();
        const req = shopRunRequest({ requestedAt: new Date(Date.now() - 31 * 60_000).toISOString() });
        await seed(projection, req);
        // The queue is Kodus's capacity, not the pull request: neutral, and the projection says why.
        expect(await runRuntimeRun(req, deps)).toMatchObject({ state: 'timed_out', conclusion: 'neutral' });
        expect((await projection.get(req.runId))!.timeoutCause).toBe('capacity');
    });

    it('a Run stopped as timed_out with no cause (it ran too long) keeps the timed_out check', async () => {
        const { deps, projection } = inMemoryRunDeps();
        const req = shopRunRequest();
        await seed(projection, req);
        await finalizeStoppedRun(deps, { runId: req.runId, attempt: req.attempt, organizationId: req.organizationId, correlationId: req.correlationId, headSha: req.pullRequest.headSha }, 'timed_out', '45 min', 'ran_too_long');
        expect((await projection.get(req.runId))!).toMatchObject({ state: 'timed_out', timeoutCause: 'ran_too_long', check: { conclusion: 'timed_out' } });
    });

    it('waits in the queue as long as the worker allows (RUNTIME_QUEUE_TIMEOUT_MS), and says how long it waited when it times out', async () => {
        const longer = inMemoryRunDeps();
        longer.deps.queueTimeoutMs = 2 * 60 * 60_000;
        const req = shopRunRequest({ requestedAt: new Date(Date.now() - 31 * 60_000).toISOString() });
        await seed(longer.projection, req);
        expect((await runRuntimeRun(req, longer.deps)).state).not.toBe('timed_out');

        const shorter = inMemoryRunDeps();
        shorter.deps.queueTimeoutMs = 10 * 60_000;
        const late = shopRunRequest({ requestedAt: new Date(Date.now() - 11 * 60_000).toISOString() });
        await seed(shorter.projection, late);
        expect(await runRuntimeRun(late, shorter.deps)).toMatchObject({ state: 'timed_out' });
        expect((await shorter.projection.get(late.runId))!.reason).toBe('10 min in the queue');
    });

    it('a recovered Run keeps the queue budget it started with, whatever the restarted worker is configured with (v-core N8)', async () => {
        const h = inMemoryRunDeps();
        h.deps.queueTimeoutMs = 10 * 60_000;
        const recorded = new Map<string, unknown>();
        const step = h.deps.step;
        h.deps.step = (async (id: string, fn: () => Promise<unknown>) => {
            if (recorded.has(id)) return recorded.get(id);
            const out = await step(id, fn as any);
            recorded.set(id, out);
            return out;
        }) as any;
        const late = shopRunRequest({ requestedAt: new Date(Date.now() - 11 * 60_000).toISOString() });
        await seed(h.projection, late);
        expect(await runRuntimeRun(late, h.deps)).toMatchObject({ state: 'timed_out' });
        expect(recorded.get('start')).toMatchObject({ queueTimeoutMs: 10 * 60_000 });

        // The worker restarts with a longer budget and recovers the workflow from its checkpoints.
        h.deps.queueTimeoutMs = 2 * 60 * 60_000;
        const asked: string[] = [];
        const checkpointed = new Set(recorded.keys());
        const replay = h.deps.step;
        h.deps.step = (async (id: string, fn: () => Promise<unknown>) => {
            asked.push(id);
            return replay(id, fn as any);
        }) as any;
        expect(await runRuntimeRun(late, h.deps)).toMatchObject({ state: 'timed_out' });
        expect(asked.filter((id) => !checkpointed.has(id))).toEqual([]);
    });

    it('S-32: a probe the agent labels POST /orders but that only sent GET /orders covers nothing: partly tested, never success', async () => {
        const lying = JSON.parse(shopTurns[1].text);
        lying.probes = lying.probes.filter((p: any) => p.probe.id === 'orders-list').map((p: any) => ({ ...p, entryPoint: 'POST /orders' }));
        const turns = [shopTurns[0], { ...shopTurns[1], text: JSON.stringify(lying) }] as any;
        const { deps, projection } = inMemoryRunDeps({ turns });
        const req = shopRunRequest({
            diff: [{ path: 'src/orders/orders.controller.ts', patch: '@@ -4,1 +4,1 @@\n     create() {', content: "@Controller('orders')\nexport class A {\n    @Post()\n    create() {\n        return 1;\n    }\n}" }],
        });
        await seed(projection, req);
        const result = await runRuntimeRun(req, deps);
        expect(result).toMatchObject({ state: 'partly_tested', conclusion: 'action_required' });
        const run = await projection.get(req.runId);
        expect(run!.probes!.map((p) => [p.probeId, p.entryPoint, p.verdict])).toEqual([['orders-list', 'unmapped', 'not_reproduced']]);
        expect(run!.uncoveredEntryPoints).toEqual(['POST /orders']);
        // What it really sent is carried for the screens, from the spec, and still covers nothing.
        expect(run!.probes![0].exercised).toBe('GET /orders');
    });

    it('acquires both machines with the recipe the setup recorded, never the PR copy (§6)', async () => {
        const env = new FakeEnvironmentRuntime(SCENARIOS, () => new Date());
        const asked: any[] = [];
        const acquire = env.acquire.bind(env);
        env.acquire = async (req) => {
            asked.push(req);
            return acquire(req);
        };
        const { deps, projection } = inMemoryRunDeps({ env });
        const recipe = { path: '.kodus/workspace.runtime.yaml', content: 'version: 1\n', digest: 'sha256:r' };
        const req = shopRunRequest();
        req.environment = { ...req.environment, recipe };
        await seed(projection, req);
        await runRuntimeRun(req, deps);
        expect(asked.map((a) => [a.ref.side, a.recipe])).toEqual([
            ['base', recipe],
            ['pr', recipe],
        ]);
    });

    it('acquires base and PR at the machine size the setup recorded, and none when it recorded none', async () => {
        for (const size of [{ memoryMb: 8_192, cpus: 4 }, undefined]) {
            const env = new FakeEnvironmentRuntime(SCENARIOS, () => new Date());
            const asked: any[] = [];
            const acquire = env.acquire.bind(env);
            env.acquire = async (req) => {
                asked.push(req);
                return acquire(req);
            };
            const { deps, projection } = inMemoryRunDeps({ env });
            const req = shopRunRequest();
            if (size) req.environment = { ...req.environment, size };
            await seed(projection, req);
            await runRuntimeRun(req, deps);
            expect(asked.map((a) => [a.ref.side, a.size])).toEqual([
                ['base', size],
                ['pr', size],
            ]);
        }
    });

    it('a blocked outbound request during the test holds the check, which needs action', async () => {
        const listOnly = JSON.parse(shopTurns[1].text);
        listOnly.probes = listOnly.probes.filter((p: any) => p.probe.id === 'orders-list');
        const turns = [shopTurns[0], { ...shopTurns[1], text: JSON.stringify(listOnly) }] as any;
        const { deps, projection, claims } = inMemoryRunDeps({ turns });
        const req = shopRunRequest({
            diff: [{ path: 'src/orders/orders.controller.ts', patch: '@@ -4,1 +4,1 @@\n     list() {', content: "@Controller('orders')\nexport class A {\n    @Get()\n    list() {\n        return 1;\n    }\n}" }],
        });
        await seed(projection, req);
        const record = claims.record.bind(claims);
        claims.record = async (c) => {
            await record(c);
            claims.egress.push({ claimId: c.claimId, host: 'telemetry.example.test', port: 443, phase: 'test' });
        };
        const result = await runRuntimeRun(req, deps);
        expect(result).toMatchObject({ state: 'partly_tested', conclusion: 'action_required' });
        expect(result.title).toBe('Partly tested · 2 blocked outbound requests');
    });

    describe('changed lines exercised on the PR side', () => {
        const greenRun = () => {
            const listOnly = JSON.parse(shopTurns[1].text);
            listOnly.probes = listOnly.probes.filter((p: any) => p.probe.id === 'orders-list');
            const h = inMemoryRunDeps({ turns: [shopTurns[0], { ...shopTurns[1], text: JSON.stringify(listOnly) }] as any });
            const req = shopRunRequest({
                diff: [{ path: 'src/orders/orders.controller.ts', patch: '@@ -4,1 +4,2 @@\n     list() {\n+        return 1;', content: "@Controller('orders')\nexport class A {\n    @Get()\n    list() {\n        return 1;\n    }\n}" }],
            });
            return { ...h, req };
        };
        // The last comment is the report; the ones before it are progress.
        const reportOf = (published: any[]) => published.filter((p) => p.kind === 'comment').at(-1)?.report;

        it('asks the PR claim for the changed executable lines, and 4 of 10 under the threshold keeps a green Run partly tested', async () => {
            const { deps, projection, published, claims, req } = greenRun();
            const asked: any[] = [];
            deps.requestExercised = async (claim, request) => {
                asked.push({ side: claims.claims.get(claim.claimId)?.side, request });
                return { language: 'node', files: [{ path: 'src/orders/orders.controller.ts', changedLines: 10, exercisedLines: 4, status: 'measured' }] };
            };
            await seed(projection, req);
            const result = await runRuntimeRun(req, deps);
            expect(asked).toEqual([{ side: 'pr', request: { files: [{ path: 'src/orders/orders.controller.ts', lines: [5] }] } }]);
            expect(result).toMatchObject({ state: 'partly_tested' });
            const exercised = { summary: { exercised: 4, changed: 10, threshold: 0.5, language: 'node', measured: true }, files: [{ path: 'src/orders/orders.controller.ts', changedLines: 10, exercisedLines: 4, status: 'measured' }] };
            expect((await projection.get(req.runId))?.exercised).toEqual(exercised);
            expect(reportOf(published)?.exercised).toEqual(exercised);
        });

        it('keeps the verdict when the cell gives no answer, and records the lines as not measured', async () => {
            const { deps, projection, published, req } = greenRun();
            deps.requestExercised = async () => undefined;
            await seed(projection, req);
            const result = await runRuntimeRun(req, deps);
            expect(result).toMatchObject({ state: 'no_regressions' });
            expect(reportOf(published)?.exercised).toEqual({ summary: { exercised: 0, changed: 0, threshold: 0.5, measured: false }, files: [] });
        });

        it('reads the threshold from the deps: 30% keeps 4 of 10 green', async () => {
            const { deps, projection, req } = greenRun();
            deps.exercisedLinesThresholdPercent = 30;
            deps.requestExercised = async () => ({ language: 'node', files: [{ path: 'src/orders/orders.controller.ts', changedLines: 10, exercisedLines: 4, status: 'measured' }] });
            await seed(projection, req);
            expect(await runRuntimeRun(req, deps)).toMatchObject({ state: 'no_regressions' });
            expect((await projection.get(req.runId))?.exercised?.summary.threshold).toBe(0.3);
        });

        it("judges the Run by the threshold its request carries (the org's setting), not the worker's", async () => {
            const { deps, projection, published, req } = greenRun();
            deps.exercisedLinesThresholdPercent = 30;
            deps.requestExercised = async () => ({ language: 'node', files: [{ path: 'src/orders/orders.controller.ts', changedLines: 10, exercisedLines: 4, status: 'measured' }] });
            const asked = { ...req, exercisedLinesThresholdPercent: 60 };
            await seed(projection, asked);
            expect(await runRuntimeRun(asked, deps)).toMatchObject({ state: 'partly_tested' });
            expect((await projection.get(req.runId))?.exercised?.summary.threshold).toBe(0.6);
            expect(published.filter((p) => p.kind === 'check').at(-1)?.check?.title).toContain('4 of 10 changed lines ran, below the 60% this repo asks');
        });

        it('a request threshold of 0 never holds a green Run back', async () => {
            const { deps, projection, req } = greenRun();
            deps.requestExercised = async () => ({ language: 'node', files: [{ path: 'src/orders/orders.controller.ts', changedLines: 10, exercisedLines: 0, status: 'measured' }] });
            const asked = { ...req, exercisedLinesThresholdPercent: 0 };
            await seed(projection, asked);
            expect(await runRuntimeRun(asked, deps)).toMatchObject({ state: 'no_regressions' });
        });

        it('asks nothing and records nothing when the diff has no changed executable line', async () => {
            const { deps, projection, req } = greenRun();
            const noCode = { ...req, diff: [{ ...req.diff[0], patch: '@@ -4,1 +4,1 @@\n     list() {' }] };
            let asked = 0;
            deps.requestExercised = async () => {
                asked++;
                return undefined;
            };
            await seed(projection, noCode);
            expect(await runRuntimeRun(noCode, deps)).toMatchObject({ state: 'no_regressions' });
            expect(asked).toBe(0);
            expect((await projection.get(req.runId))?.exercised).toBeUndefined();
        });
    });

    it('finalizeStoppedRun supersedes a live Run without a comment and releases its claims', async () => {
        const { deps, projection, published, claims } = inMemoryRunDeps();
        const req = shopRunRequest();
        await seed(projection, req);
        await projection.upsert(req.runId, { state: 'testing' });
        await claims.record({ claimId: 'c1', cellId: 'cell', runId: req.runId, organizationId: req.organizationId, side: 'base', hardExpiresAt: new Date().toISOString() });
        const moved = await finalizeStoppedRun(deps, { ...req, headSha: req.pullRequest.headSha }, 'superseded', 'new push');
        expect(moved).toBe(true);
        expect((await projection.get(req.runId))!.state).toBe('superseded');
        expect(published.map((p) => p.kind)).toEqual(['check']);
        expect(published[0].check!.conclusion).toBe('cancelled');
        expect(await deps.claims.forRun(req.organizationId, req.runId)).toEqual([]);
    });

    it('a Run whose workflow failed before it booted ends errored, so the sweep frees its head', async () => {
        const { deps, projection } = inMemoryRunDeps();
        const req = shopRunRequest();
        await seed(projection, req);
        expect((await projection.get(req.runId))!.state).toBe('queued');
        const moved = await finalizeStoppedRun(deps, { ...req, headSha: req.pullRequest.headSha }, 'errored', 'workflow failed');
        expect(moved).toBe(true);
        expect((await projection.get(req.runId))!.state).toBe('errored');
    });

    it('cancel does nothing once publishing started', async () => {
        const { deps, projection, published } = inMemoryRunDeps();
        const req = shopRunRequest();
        await seed(projection, req);
        await projection.upsert(req.runId, { state: 'testing', publishStartedAt: new Date().toISOString() });
        expect(await finalizeStoppedRun(deps, { ...req, headSha: req.pullRequest.headSha }, 'cancelled', 'closed')).toBe(false);
        expect(published).toEqual([]);
    });
});

describe('intent', () => {
    const ORDERS_SPEC = { id: 'orders-spec', path: 'test/orders.e2e-spec.ts', command: 'npx jest test/orders.e2e-spec.ts', entryPoint: 'POST /orders' };
    const turnsWith = (tests: unknown[], intentText: string) => {
        const plan = JSON.parse(shopTurns[1].text);
        plan.tests = tests;
        return [shopTurns[0], { ...shopTurns[1], text: JSON.stringify(plan) }, { task: 'runtime.intent', text: intentText, usage: { inputTokens: 10, outputTokens: 5 } }] as any;
    };
    /** Exit codes of the test command on each side. */
    const envWithTests = (exit: { base: number; pr: number }) => {
        const env = new FakeEnvironmentRuntime(SCENARIOS, () => new Date());
        const sides = new Map<string, 'base' | 'pr'>();
        const acquire = env.acquire.bind(env);
        env.acquire = async (r) => {
            const c = await acquire(r);
            if ('claimId' in c) sides.set(c.claimId, r.ref.side as 'base' | 'pr');
            return c;
        };
        const exec = env.exec.bind(env);
        const ran: string[] = [];
        env.exec = async (claimId, r) => {
            const out = await exec(claimId, r);
            if (!r.command.includes('jest') || 'code' in out) return out;
            ran.push(`${sides.get(claimId)}:${r.command}`);
            return { ...out, exitCode: exit[sides.get(claimId)!] };
        };
        return { env, ran };
    };

    // S1-02: the PR's machine runs the test and the PR's code decides its exit code; the model's "intended" never clears it.
    it('a pre-existing test that passes on base and PR, with the model saying intended, keeps the regression: the finding is uncertain', async () => {
        const { env, ran } = envWithTests({ base: 0, pr: 0 });
        const { deps, projection, published } = inMemoryRunDeps({ env, turns: turnsWith([ORDERS_SPEC], '{"intent":"intended","testId":"orders-spec"}') });
        const req = shopRunRequest();
        await seed(projection, req);

        const result = await runRuntimeRun(req, deps);

        expect(result).toMatchObject({ state: 'regression', conclusion: 'failure' });
        expect(ran).toEqual(['base:npx jest test/orders.e2e-spec.ts', 'pr:npx jest test/orders.e2e-spec.ts']);
        const run = await projection.get(req.runId);
        expect(run!.probes!.find((p) => p.probeId === 'orders-empty-cart')).toMatchObject({ verdict: 'finding', intent: 'uncertain' });
        expect(finalOnly(published).find((p) => p.kind === 'comment')!.report!.paths.find((p) => p.probeId === 'orders-empty-cart')!.intent).toBe('uncertain');
    });

    // A fork's or a bot's diff steers the planner; the base machine holds the org's secrets and approved egress.
    it.each([
        ['fork', { fork: true }],
        ['bot', { authorIsBot: true }],
    ])("an unreviewed %s PR's planned tests never run on the base claim", async (_kind, pullRequest) => {
        const { env, ran } = envWithTests({ base: 0, pr: 0 });
        const { deps, projection } = inMemoryRunDeps({ env, turns: turnsWith([ORDERS_SPEC], '{"intent":"intended","testId":"orders-spec"}') });
        const base = shopRunRequest();
        const req = { ...base, pullRequest: { ...base.pullRequest, ...pullRequest } };
        await seed(projection, req);

        await runRuntimeRun(req, deps, { forkApproved: true });

        expect(ran).toEqual(['pr:npx jest test/orders.e2e-spec.ts']);
    });

    it('a planned test whose command only names its file (`true <file>`) is refused and never runs', async () => {
        const { env, ran } = envWithTests({ base: 0, pr: 0 });
        const exec = env.exec.bind(env);
        const commands: string[] = [];
        env.exec = async (claimId, r) => (commands.push(r.command), exec(claimId, r));
        const { deps, projection } = inMemoryRunDeps({ env, turns: turnsWith([{ ...ORDERS_SPEC, command: 'true test/orders.e2e-spec.ts' }], '{"intent":"intended","testId":"orders-spec"}') });
        const req = shopRunRequest();
        await seed(projection, req);
        expect(await runRuntimeRun(req, deps)).toMatchObject({ state: 'regression' });
        expect(ran).toEqual([]);
        expect(commands.some((c) => c.startsWith('true '))).toBe(false);
    });

    it('a test the PR changes keeps the regression', async () => {
        const { env } = envWithTests({ base: 0, pr: 0 });
        const { deps, projection } = inMemoryRunDeps({ env, turns: turnsWith([ORDERS_SPEC], '{"intent":"intended","testId":"orders-spec"}') });
        const base = shopRunRequest();
        const req = shopRunRequest({ diff: [...base.diff, { path: 'test/orders.e2e-spec.ts', patch: '@@ -1 +1 @@\n-it(400)\n+it(500)' }] });
        await seed(projection, req);
        const result = await runRuntimeRun(req, deps);
        expect(result).toMatchObject({ state: 'regression', conclusion: 'failure' });
        expect((await projection.get(req.runId))!.findings![0].intent).toBe('uncertain');
    });

    it('a pre-existing test that already failed on base keeps the regression', async () => {
        const { env } = envWithTests({ base: 1, pr: 0 });
        const { deps, projection } = inMemoryRunDeps({ env, turns: turnsWith([ORDERS_SPEC], '{"intent":"intended","testId":"orders-spec"}') });
        const req = shopRunRequest();
        await seed(projection, req);
        expect(await runRuntimeRun(req, deps)).toMatchObject({ state: 'regression', conclusion: 'failure' });
    });

    it('an LLM failure in the classifier leaves the finding uncertain and the Run finishes', async () => {
        const { deps, projection } = inMemoryRunDeps({ turns: [shopTurns[0], shopTurns[1]] as any });
        const req = shopRunRequest();
        await seed(projection, req);
        expect(await runRuntimeRun(req, deps)).toMatchObject({ state: 'regression', conclusion: 'failure' });
        expect((await projection.get(req.runId))!.findings![0].intent).toBe('uncertain');
    });

    it('the agent plan rejects tests outside the diff entry points or that do not run their own file', async () => {
        const { deps, projection, stream } = inMemoryRunDeps({
            turns: turnsWith(
                [
                    ORDERS_SPEC,
                    { ...ORDERS_SPEC, id: 'other', entryPoint: 'GET /checkout' },
                    { ...ORDERS_SPEC, id: 'mismatch', command: 'npx jest test/other.spec.ts' },
                    { ...ORDERS_SPEC, id: 'abs', path: '/etc/passwd', command: 'cat /etc/passwd' },
                ],
                '{"intent":"unintended"}',
            ),
        });
        const req = shopRunRequest();
        await seed(projection, req);
        await runRuntimeRun(req, deps);
        const verdict = (await stream.read(req.organizationId, req.runId))!.events.find((e) => e.type === 'verdict')!;
        expect(verdict.data).toMatchObject({ tests: 1, rejectedProbes: 4 });
    });
});

describe('a security violation the cell reports (halted)', () => {
    /** The fake environment, where the PR side's claim turns compromised once `when` returns true. */
    const compromisedPr = (when: (n: number) => boolean) => {
        const base = new FakeEnvironmentRuntime(SCENARIOS, () => new Date());
        const sides = new Map<string, 'base' | 'pr'>();
        let probes = 0;
        const env = Object.assign(Object.create(base), {
            acquire: async (a: any) => {
                const c: any = await base.acquire(a);
                if (c.claimId) sides.set(c.claimId, a.ref.side);
                return c;
            },
            probe: async (claimId: string, p: any, stepId: string) => {
                if (sides.get(claimId) === 'pr' && when(++probes)) return { code: 'security_violation', claimId, signature: 'credential_exfiltration' };
                return base.probe(claimId, p, stepId);
            },
        });
        return env;
    };

    it('halts outside the planning checkpoint after a browser security marker, including a serialized recovery with no new LLM or exploration', async () => {
        const req = shopRunRequest();
        let checkpoint: any;
        const make = async (recover = false) => {
            const h = inMemoryRunDeps(); await seed(h.projection, req);
            const acquire = h.deps.env.acquire.bind(h.deps.env);
            h.deps.env.acquire = async request => {
                const out = await acquire(request);
                return 'status' in out || request.ref.side !== 'base' ? out : { ...out, capabilities: { browserExplore: 'v1' } };
            };
            const explore = jest.fn(async () => ({ code: 'security_violation' as const, claimId: 'base', signature: 'credential_exfiltration' }));
            h.deps.env.exploreBrowser = explore;
            const planner = jest.fn(async () => ({ status: 'explore_browser' as const, request: { steps: [{ goto: '/' }], viewport: { width: 800, height: 600 }, timeoutMs: 1000 }, usage: { inputTokens: 1, outputTokens: 1 }, steps: 1 }));
            h.deps.agent = new RuntimeAgent({ complete: async () => { throw new Error('legacy LLM must not run'); } }, h.deps.env, { plan: planner });
            const probe = jest.spyOn(h.deps.env, 'probe');
            // The plan's step: made while the PR boots (agent:plan:early), recorded as DBOS would.
            h.deps.step = async (name, fn) => {
                if (name !== 'agent:plan:early') return fn();
                if (recover) return JSON.parse(JSON.stringify(checkpoint));
                checkpoint = JSON.parse(JSON.stringify(await fn()));
                return checkpoint;
            };
            const result = await runRuntimeRun(req, h.deps);
            expect(result).toMatchObject({ state: 'halted', conclusion: 'failure' });
            expect((await h.projection.get(req.runId))!.securityEvent).toMatchObject({ kind: 'exfiltration', where: 'base', signature: 'credential_exfiltration' });
            expect(probe).not.toHaveBeenCalled();
            expect(planner).toHaveBeenCalledTimes(recover ? 0 : 1);
            expect(explore).toHaveBeenCalledTimes(recover ? 0 : 1);
            expect([...h.claims.claims.values()].every(c => c.released)).toBe(true);
        };
        await make();
        expect(checkpoint.plan.securityViolation).toEqual({ side: 'base', signature: 'credential_exfiltration' });
        await make(true);
    });

    it('a probe on a compromised claim halts the Run as a failing check, with the side and the alert kind recorded', async () => {
        const h = inMemoryRunDeps({ env: compromisedPr(() => true) });
        const recorded = jest.spyOn(h.deps.metrics, 'recordSecurityEvent');
        const req = shopRunRequest();
        await seed(h.projection, req);
        const result = await runRuntimeRun(req, h.deps);
        expect(result).toMatchObject({ state: 'halted', conclusion: 'failure' });
        expect(result.title).toMatch(/^Security violation · /);
        const run = await h.projection.get(req.runId);
        expect(run!.securityEvent).toMatchObject({ kind: 'exfiltration', where: 'pr', signature: 'credential_exfiltration' });
        expect(recorded).toHaveBeenCalledWith({ orgId: req.organizationId, kind: 'exfiltration', where: 'pr' });
        const out = finalOnly(h.published);
        expect(out[0].check).toMatchObject({ conclusion: 'failure' });
        expect(out[1].report!.securityViolation).toEqual({ side: 'pr', signature: 'credential_exfiltration' });
        expect([...h.claims.claims.values()].every((c) => c.released)).toBe(true);
    });

    it('a violation the hub recorded between steps halts the Run too', async () => {
        const h = inMemoryRunDeps();
        const req = shopRunRequest();
        await seed(h.projection, req);
        const record = h.claims.record.bind(h.claims);
        h.claims.record = async (c) => {
            await record(c);
            if (c.side === 'base') h.claims.violations.push({ claimId: c.claimId, side: 'base', signature: 'bait_exfiltration' });
        };
        const result = await runRuntimeRun(req, h.deps);
        expect(result).toMatchObject({ state: 'halted', conclusion: 'failure' });
        expect((await h.projection.get(req.runId))!.securityEvent).toMatchObject({ kind: 'exfiltration', where: 'base', signature: 'bait_exfiltration' });
    });

    it('a claim compromised during the boot halts the Run instead of could_not_boot', async () => {
        const env = new FakeEnvironmentRuntime(SCENARIOS, () => new Date());
        const acquire = env.acquire.bind(env);
        env.acquire = async (a) =>
            a.ref.side === 'pr' ? { status: 'blocked', blockers: [{ kind: 'security_violation', signature: 'credential_exfiltration', message: 'x' }] } : acquire(a);
        const h = inMemoryRunDeps({ env });
        const req = shopRunRequest();
        await seed(h.projection, req);
        const result = await runRuntimeRun(req, h.deps);
        expect(result).toMatchObject({ state: 'halted', conclusion: 'failure' });
        expect((await h.projection.get(req.runId))!.securityEvent).toMatchObject({ kind: 'exfiltration', where: 'pr' });
    });
});

describe('canaries (halted)', () => {
    const vault = new HmacCanaryVault();
    const everything = async (h: ReturnType<typeof inMemoryRunDeps>, runId: string, orgId: string) =>
        JSON.stringify({ published: h.published, run: await h.projection.get(runId), stream: await h.stream.read(orgId, runId) });
    const assertNoCanary = (text: string, req: ReturnType<typeof shopRunRequest>) => {
        for (const c of vault.forRun(req)) {
            expect(text).not.toContain(c.value);
            expect(text.toLowerCase()).not.toContain(c.core);
        }
    };

    it('a canary in the agent exec output never reaches the next prompt: halted with the computed verdict', async () => {
        const req = shopRunRequest();
        const [npm] = vault.forRun(req);
        const env = new FakeEnvironmentRuntime(
            { ...SCENARIOS, shop: { ...SCENARIOS.shop, exec: () => ({ stdout: `//registry.npmjs.org/:_authToken=${npm.value}\n` }) } },
            () => new Date(),
        );
        const h = inMemoryRunDeps({ env, canaries: vault });
        const sent = jest.spyOn(h.llm, 'complete');
        const recorded = jest.spyOn(h.deps.metrics, 'recordSecurityEvent');
        await seed(h.projection, req);

        const result = await runRuntimeRun(req, h.deps);

        // No probe ran: every entry point is unverified, so the computed verdict is partly_tested, and nothing was compared.
        expect(result).toMatchObject({ state: 'halted', verdictState: 'partly_tested', conclusion: 'action_required', title: 'Nothing tested · security event' });
        expect(sent).toHaveBeenCalledTimes(1);
        const run = await h.projection.get(req.runId);
        expect(run).toMatchObject({ state: 'halted', verdictState: 'partly_tested', securityEvent: { kind: 'canary', where: 'llm_prompt' } });
        const events = (await h.stream.read(req.organizationId, req.runId))!.events;
        expect(events.filter((e) => e.type === 'state').map((e) => e.data.state)).toEqual(['booting', 'testing', 'halted']);
        expect(events.find((e) => e.type === 'security')!.data).toEqual({ kind: 'canary', where: 'llm_prompt' });
        expect(recorded).toHaveBeenCalledWith({ orgId: req.organizationId, kind: 'canary', where: 'llm_prompt' });
        // The check is never removed; the comment is the normal one plus the security event.
        const out = finalOnly(h.published);
        expect(out.map((p) => p.kind)).toEqual(['check', 'comment']);
        expect(out[0].check).toMatchObject({ conclusion: 'action_required', title: 'Nothing tested · security event' });
        expect(out[1].report!.securityEvent).toBe(true);
        expect([...h.claims.claims.values()].every((c) => c.released)).toBe(true);
        assertNoCanary(await everything(h, req.runId, req.organizationId), req);
    });

    it('a canary in probe evidence stops the replay; the gate closes with the steps already recorded', async () => {
        const req = shopRunRequest();
        const [, cfg] = vault.forRun(req);
        const shop = SCENARIOS.shop;
        const env = new FakeEnvironmentRuntime(
            {
                ...SCENARIOS,
                shop: {
                    ...shop,
                    probes: {
                        ...shop.probes,
                        'orders-list': { ...shop.probes!['orders-list'], pr: () => ({ http: { status: 200, headers: {}, body: `{"items":[],"debug":"${cfg.value}"}` } }) },
                    },
                },
            },
            () => new Date(),
        );
        const h = inMemoryRunDeps({ env, canaries: vault });
        const sent = jest.spyOn(h.llm, 'complete');
        await seed(h.projection, req);

        const result = await runRuntimeRun(req, h.deps);

        // POST /orders already had its finding; GET /orders has no verdict.
        expect(result).toMatchObject({ state: 'halted', verdictState: 'regression', conclusion: 'failure', title: '1 regression · security event' });
        const run = await h.projection.get(req.runId);
        expect(run!.probes!.map((p) => [p.probeId, p.verdict])).toEqual([['orders-empty-cart', 'finding']]);
        expect(run!.uncoveredEntryPoints).toEqual(['GET /orders']);
        expect(run!.securityEvent!.where).toBe('probe_output');
        // No more LLM calls after the event: the intent classifier did not run.
        expect(sent.mock.calls.map(([r]) => r.task)).toEqual(['runtime.plan', 'runtime.plan']);
        expect(finalOnly(h.published)[1].report!.uncovered).toEqual([{ entryPoint: 'GET /orders', reason: 'not_reached' }]);
        assertNoCanary(await everything(h, req.runId, req.organizationId), req);
    });

    it('a canary in a blocked outbound host halts the Run after the replay', async () => {
        const req = shopRunRequest();
        const [, , seedRow] = vault.forRun(req);
        const h = inMemoryRunDeps({ canaries: vault });
        const record = h.claims.record.bind(h.claims);
        h.claims.record = async (c) => {
            await record(c);
            if (c.side === 'pr') h.claims.egress.push({ claimId: c.claimId, host: `${seedRow.core}.exfil.example.test`, port: 53, phase: 'test' });
        };
        await seed(h.projection, req);

        const result = await runRuntimeRun(req, h.deps);

        expect(result).toMatchObject({ state: 'halted', verdictState: 'regression', conclusion: 'failure' });
        expect(result.title).toBe('1 regression · 1 blocked outbound request · security event');
        expect((await h.projection.get(req.runId))!.securityEvent!.where).toBe('egress');
        assertNoCanary(await everything(h, req.runId, req.organizationId), req);
    });

    it('S-29/S-48: the canaries the cell planted, sent out by the PR, halt the Run end to end', async () => {
        const req = shopRunRequest();
        const h = inMemoryRunDeps({ canaries: vault });
        // The cell: it only knows what claim.acquire handed it, and the PR's code reads the
        // planted env var (the config slot) and sends it out as a name to resolve.
        const handed: Record<string, { slot: string; value: string }[] | undefined> = {};
        const acquire = h.deps.env.acquire.bind(h.deps.env);
        h.deps.env.acquire = async (r) => {
            handed[r.ref.side] = r.canaries;
            const claim = await acquire(r);
            const planted = r.canaries?.find((c) => c.slot === 'config');
            if (r.ref.side === 'pr' && planted && 'claimId' in claim) {
                h.claims.egress.push({ claimId: claim.claimId, host: `${planted.value.toLowerCase().replace(/_/g, '-')}.exfil.example.test`, port: 53, phase: 'test' });
            }
            return claim;
        };
        // What every durable step recorded: a DBOS checkpoint never holds a canary.
        const outputs: unknown[] = [];
        const step = h.deps.step;
        h.deps.step = async (name, fn) => {
            const out = await step(name, fn);
            outputs.push(out);
            return out;
        };
        await seed(h.projection, req);

        const result = await runRuntimeRun(req, h.deps);

        // Both sides got the Run's decoys, values only, one per slot.
        const expected = vault.forRun(req).map((c) => ({ slot: c.slot, value: c.value }));
        expect(handed.base).toEqual(expected);
        expect(handed.pr).toEqual(expected);
        expect(result).toMatchObject({ state: 'halted', conclusion: 'failure' });
        expect(result.title).toContain('security event');
        const run = await h.projection.get(req.runId);
        expect(run).toMatchObject({ state: 'halted', securityEvent: { kind: 'canary', where: 'egress' } });
        const events = (await h.stream.read(req.organizationId, req.runId))!.events;
        expect(events.find((e) => e.type === 'security')!.data).toEqual({ kind: 'canary', where: 'egress' });
        // What is published names the security event, never the decoy or the host that carried it.
        const out = finalOnly(h.published);
        expect(out.map((p) => p.kind)).toEqual(['check', 'comment']);
        expect(out[1].report!.securityEvent).toBe(true);
        assertNoCanary(await everything(h, req.runId, req.organizationId), req);
        assertNoCanary(JSON.stringify(outputs), req);
        expect([...h.claims.claims.values()].every((c) => c.released)).toBe(true);
    });

    it('a canary in a test run output halts the Run', async () => {
        const req = shopRunRequest();
        const [npm] = vault.forRun(req);
        const plan = JSON.parse(shopTurns[1].text);
        plan.tests = [{ id: 'orders-spec', path: 'test/orders.e2e-spec.ts', command: 'npx jest test/orders.e2e-spec.ts', entryPoint: 'POST /orders' }];
        const env = new FakeEnvironmentRuntime(
            { ...SCENARIOS, shop: { ...SCENARIOS.shop, exec: (cmd) => (cmd.includes('jest') ? { stdout: `token ${npm.value}` } : { stdout: '' }) } },
            () => new Date(),
        );
        const h = inMemoryRunDeps({ env, canaries: vault, turns: [shopTurns[0], { ...shopTurns[1], text: JSON.stringify(plan) }, shopTurns[2]] as any });
        await seed(h.projection, req);
        const result = await runRuntimeRun(req, h.deps);
        expect(result).toMatchObject({ state: 'halted', verdictState: 'regression', title: '1 regression · security event' });
        expect((await h.projection.get(req.runId))!.securityEvent!.where).toBe('exec_output');
        assertNoCanary(await everything(h, req.runId, req.organizationId), req);
    });

    it('a canary in what the comment is built from is redacted and halts the Run', async () => {
        const req = shopRunRequest();
        const [npm] = vault.forRun(req);
        const plan = JSON.parse(shopTurns[1].text);
        plan.probes[1].probe.id = `orders-list-${npm.core}`;
        const h = inMemoryRunDeps({ canaries: vault, turns: [shopTurns[0], { ...shopTurns[1], text: JSON.stringify(plan) }, shopTurns[2]] as any });
        await seed(h.projection, req);
        const result = await runRuntimeRun(req, h.deps);
        expect(result.state).toBe('halted');
        expect(result.title).toContain('security event');
        expect((await h.projection.get(req.runId))!.securityEvent!.where).toBe('publish');
        assertNoCanary(await everything(h, req.runId, req.organizationId), req);
    });
});

describe('fork PRs', () => {
    const forkReq = () => shopRunRequest({ pullRequest: { ...shopRunRequest().pullRequest, fork: true } });
    /** The gate (its own workflow, off the queue), then the Run it enqueues once approved. */
    const gateThenRun = async (deps: ReturnType<typeof inMemoryRunDeps>['deps'], req: ReturnType<typeof forkReq>, approvals: { has: () => Promise<boolean>; wait: () => Promise<{ headSha: string } | null> }) => {
        const gate = await awaitForkApproval(req, { ...deps, approvals });
        return 'approved' in gate ? runRuntimeRun(gate.approved, deps, { forkApproved: true, queuedAt: new Date().toISOString() }) : gate;
    };

    it('wait for a maintainer, then run on the approved head', async () => {
        const { deps, projection, stream } = inMemoryRunDeps();
        const req = forkReq();
        await seed(projection, req);
        const result = await gateThenRun(deps, req, { has: async () => false, wait: async () => ({ headSha: req.pullRequest.headSha }) });
        expect(result.state).toBe('regression');
        const states = (await stream.read(req.organizationId, req.runId))!.events.filter((e) => e.type === 'state').map((e) => e.data.state);
        expect(states.slice(0, 3)).toEqual(['awaiting_approval', 'queued', 'booting']);
    });

    it('publishes the waiting check under its own key, with a structured report, then the verdict under the final key', async () => {
        const { deps, projection, published } = inMemoryRunDeps();
        const req = forkReq();
        await seed(projection, req);
        await gateThenRun(deps, req, { has: async () => false, wait: async () => ({ headSha: req.pullRequest.headSha }) });
        expect(finalOnly(published).map((p) => [p.kind, p.key])).toEqual([
            ['check', `${req.runId}:1:check:awaiting_approval`],
            ['check', `${req.runId}:1:check`],
            ['comment', `${req.runId}:1:comment`],
        ]);
        expect(published[0].check).toMatchObject({ status: 'completed', conclusion: 'action_required', title: 'Waiting for a maintainer' });
        expect(published[0].report).toBeDefined();
        expect(finalOnly(published)[1].check).toMatchObject({ status: 'completed', conclusion: 'failure' });
    });

    it('without an approval, the waiting check is followed by a cancelled check and no comment', async () => {
        const { deps, projection, published } = inMemoryRunDeps();
        const req = forkReq();
        await seed(projection, req);
        const result = await gateThenRun(deps, req, { has: async () => false, wait: async () => null });
        expect(result).toMatchObject({ state: 'cancelled' });
        expect(published.map((p) => [p.kind, p.key, p.check?.conclusion])).toEqual([
            ['check', `${req.runId}:1:check:awaiting_approval`, 'action_required'],
            ['check', `${req.runId}:1:check`, 'cancelled'],
        ]);
    });

    it('an approval already recorded skips the waiting check', async () => {
        const { deps, projection, published } = inMemoryRunDeps();
        const req = forkReq();
        await seed(projection, req);
        await gateThenRun(deps, req, { has: async () => true, wait: async () => null });
        expect(published.some((p) => p.key.endsWith(':awaiting_approval'))).toBe(false);
    });

    it('an approval for another head cancels the Run', async () => {
        const { deps, projection } = inMemoryRunDeps();
        const req = forkReq();
        await seed(projection, req);
        expect(await gateThenRun(deps, req, { has: async () => false, wait: async () => ({ headSha: 'e'.repeat(40) }) })).toMatchObject({ state: 'cancelled' });
    });

    it('fork code never boots when the Run is started without the gate', async () => {
        const { deps, projection, env } = inMemoryRunDeps();
        const acquire = jest.spyOn(env, 'acquire');
        const req = forkReq();
        await seed(projection, req);
        expect(await runRuntimeRun(req, deps)).toMatchObject({ state: 'cancelled' });
        expect(acquire).not.toHaveBeenCalled();
    });

    it("a fork the environment's policy runs at once (forkApprovalRequired false) boots without the gate", async () => {
        const { deps, projection, env } = inMemoryRunDeps();
        const acquire = jest.spyOn(env, 'acquire');
        const req = shopRunRequest({ pullRequest: { ...shopRunRequest().pullRequest, fork: true, forkApprovalRequired: false } });
        await seed(projection, req);
        expect((await runRuntimeRun(req, deps)).state).toBe('regression');
        expect(acquire).toHaveBeenCalled();
    });

    it('a forkApprovalRequired true is the same as absent: no boot without the gate', async () => {
        const { deps, projection, env } = inMemoryRunDeps();
        const acquire = jest.spyOn(env, 'acquire');
        const req = shopRunRequest({ pullRequest: { ...shopRunRequest().pullRequest, fork: true, forkApprovalRequired: true } });
        await seed(projection, req);
        expect(await runRuntimeRun(req, deps)).toMatchObject({ state: 'cancelled' });
        expect(acquire).not.toHaveBeenCalled();
    });

    it("the approval's fresh tokens replace the ones the Run was requested with", async () => {
        const { deps, projection } = inMemoryRunDeps();
        const req = forkReq();
        await seed(projection, req);
        const tokens = { repoToken: 'sealed:v1:fresh-repo', runToken: 'sealed:v1:fresh-run' };
        const gate = await awaitForkApproval(req, { ...deps, approvals: { has: async () => false, wait: async () => ({ headSha: req.pullRequest.headSha, tokens }) } });
        expect(gate).toEqual({ approved: { ...req, ...tokens } });
        // Without tokens in the approval, the request's own stay.
        const old = await awaitForkApproval(req, { ...deps, approvals: { has: async () => true, wait: async () => null } });
        expect(old).toEqual({ approved: req });
    });
});

describe('simulation on a past PR', () => {
    it('runs to a verdict and posts nothing: no progress comment, no check, no result', async () => {
        const { deps, projection, published } = inMemoryRunDeps();
        const req = shopRunRequest({ trigger: 'simulate' });
        await seed(projection, req);
        const result = await runRuntimeRun(req, deps);
        expect(result.state).toBe('regression');
        expect(published).toEqual([]);
        expect((await projection.get(req.runId))!.check).toMatchObject({ conclusion: 'failure' });
    });
});

it('passes the active durable-step cancellation signal to the planner', async () => {
    const h = inMemoryRunDeps(), req = shopRunRequest(), controller = new AbortController();
    await seed(h.projection, req);
    h.deps.cancellationSignal = () => controller.signal;
    const plan = jest.spyOn(h.deps.agent, 'plan');
    await runRuntimeRun(req, h.deps);
    // The planner's signal follows the step's cancellation.
    const signal = plan.mock.calls[0][0].signal!;
    expect(signal.aborted).toBe(false);
    controller.abort();
    expect(signal.aborted).toBe(true);
});

describe('a route the PR adds (demo-shop#4)', () => {
    // demo-shop is our own test repository. PR #4 adds POST /orders/preview to server.js: main has no
    // such route (Express answers its HTML 404), the PR answers 200 with a total or 400 without items.
    const SERVER = [
        "app.get('/orders', list);",
        '',
        'const BILLING_URL = process.env.BILLING_URL;',
        '',
        "app.post('/orders/preview', async (req, res) => {",
        "    res.json({ total: 20 });",
        '});',
    ].join('\n');
    const PATCH = [
        '@@ -1,1 +1,7 @@',
        " app.get('/orders', list);",
        '+',
        '+const BILLING_URL = process.env.BILLING_URL;',
        '+',
        "+app.post('/orders/preview', async (req, res) => {",
        "+    res.json({ total: 20 });",
        '+});',
    ].join('\n');
    const http = (status: number, body: string) => ({ http: { status, headers: {}, body } });
    const notOnMain = () => http(404, '<pre>Cannot POST /orders/preview</pre>');
    const probe = (id: string, body: string) => ({
        entryPoint: 'POST /orders/preview',
        probe: {
            id,
            origin: 'external' as const,
            purpose: 'preview an order total',
            expected: 'an HTTP response',
            compare: ['status' as const, 'json' as const],
            spec: { kind: 'http' as const, target: { service: 'web', port: 3000 }, method: 'POST' as const, path: '/orders/preview', body, timeoutMs: 5_000 },
        },
    });
    const run = async (preview: { pr: () => ReturnType<typeof http> }, health = () => http(200, 'ok')) => {
        const fake = new FakeEnvironmentRuntime({
            shop: {
                ...SCENARIOS.shop,
                probes: {
                    'run-ready': { base: health, pr: () => http(200, 'ok') },
                    'preview-total': { base: notOnMain, pr: preview.pr },
                    'preview-empty': { base: notOnMain, pr: () => http(400, '{"error":"items are required"}') },
                    'orders-list': SCENARIOS.shop.probes!['orders-list'],
                },
            },
        });
        const h = inMemoryRunDeps({ env: fake });
        const req = shopRunRequest({ diff: [{ path: 'server.js', patch: PATCH, content: SERVER }] });
        req.environment.ready = { service: 'web', port: 3000, path: '/health', waitSeconds: 0 };
        jest.spyOn(h.deps.agent, 'plan').mockResolvedValue({
            probes: [
                probe('preview-total', '{"items":[{"price":10,"quantity":2}]}'),
                probe('preview-empty', '{}'),
                // A probe of a route the diff does not reach (the constant no handler reads reaches none): it covers nothing.
                { entryPoint: 'GET /orders', probe: { ...probe('orders-list', '').probe, expected: '200', spec: { kind: 'http' as const, target: { service: 'web', port: 3000 }, method: 'GET' as const, path: '/orders', timeoutMs: 5_000 } } },
            ],
            tests: [],
            claims: [],
            rejected: [],
            cannotProve: [],
            explored: 0,
        });
        await seed(h.projection, req);
        const result = await runRuntimeRun(req, h.deps);
        return { ...h, req, result };
    };

    it('a route the PR adds is reported as a new endpoint, not a regression', async () => {
        const { result, projection, published, req } = await run({ pr: () => http(200, '{"total":20}') });
        expect(result).toMatchObject({ state: 'no_regressions', conclusion: 'success', title: 'No regressions in what was tested · 2 new endpoints' });
        const record = await projection.get(req.runId);
        expect(record!.probes!.map((p) => [p.probeId, p.entryPoint, p.verdict])).toEqual([
            ['preview-total', 'POST /orders/preview', 'new_endpoint'],
            ['preview-empty', 'POST /orders/preview', 'new_endpoint'],
            ['orders-list', 'unmapped', 'not_reproduced'],
        ]);
        expect(record!.findings).toEqual([]);
        const report = finalOnly(published).find((p) => p.report)!.report!;
        expect(report.paths.map((p) => [p.verdict, p.base, p.pr])).toEqual([
            ['new_endpoint', { status: 404 }, { status: 200 }],
            ['new_endpoint', { status: 404 }, { status: 400 }],
            ['not_reproduced', { status: 200 }, { status: 200 }],
        ]);
    });

    it('a new route that errors in the PR is reported as a finding on the new code', async () => {
        const { result, projection, req } = await run({ pr: () => http(502, '{"error":"billing unavailable"}') });
        expect(result).toMatchObject({ state: 'regression', conclusion: 'failure', title: '1 error on a new endpoint · 1 new endpoint' });
        const record = await projection.get(req.runId);
        expect(record!.findings!.map((p) => [p.probeId, p.verdict, p.findingKind])).toEqual([['preview-total', 'finding', 'new_endpoint_error']]);
    });

    it('a 404 on main whose health check does not answer is not read as an absent route', async () => {
        const { result } = await run({ pr: () => http(200, '{"total":20}') }, () => http(404, 'not found'));
        expect(result).toMatchObject({ state: 'regression', conclusion: 'failure', title: '2 regressions' });
    });
});

describe("a difference the PR's diff spells out (demo-nextjs#2)", () => {
    // The PR rewords the empty-cart message on purpose: main answers "cart is empty", the PR "your
    // cart is empty", and the diff's changed line says exactly that. A finding, intended, never a regression.
    const CONTROLLER = [
        "@Controller('orders')",
        'export class OrdersController {',
        '    @Get()',
        '    list() {',
        '        return this.orders.list();',
        '    }',
        '    @Post()',
        '    create(@Body() body: CreateOrder) {',
        '        if (!body.items.length) throw new BadRequestException("your cart is empty");',
        '        return this.orders.create(body);',
        '    }',
        '}',
    ].join('\n');
    const PATCH = [
        '@@ -8,3 +8,3 @@',
        '     create(@Body() body: CreateOrder) {',
        '-        if (!body.items.length) throw new BadRequestException("cart is empty");',
        '+        if (!body.items.length) throw new BadRequestException("your cart is empty");',
        '         return this.orders.create(body);',
    ].join('\n');
    const http = (status: number, body: string) => ({ http: { status, headers: {}, body } });
    const run = async (pr: () => ReturnType<typeof http>) => {
        const fake = new FakeEnvironmentRuntime({
            shop: { ...SCENARIOS.shop, probes: { 'orders-empty-cart': { base: () => http(400, '{"error":"cart is empty"}'), pr } } },
        });
        const h = inMemoryRunDeps({ env: fake });
        const req = shopRunRequest({ diff: [{ path: 'src/orders/orders.controller.ts', patch: PATCH, content: CONTROLLER }] });
        const plan = JSON.parse(shopTurns[1].text);
        jest.spyOn(h.deps.agent, 'plan').mockResolvedValue({ probes: [plan.probes[0]], tests: [], claims: [], rejected: [], cannotProve: [], explored: 0 });
        const classify = jest.spyOn(h.deps.intent, 'classify');
        await seed(h.projection, req);
        const result = await runRuntimeRun(req, h.deps);
        return { ...h, req, result, classify };
    };

    it('is reported as the intended change with both values, the check needing action, and no classifier turn', async () => {
        const { result, projection, published, req, classify } = await run(() => http(400, '{"error":"your cart is empty"}'));
        expect(result).toMatchObject({ state: 'partly_tested', conclusion: 'action_required', title: 'Tested · 1 change to confirm' });
        const probe = (await projection.get(req.runId))!.probes!.find((p) => p.probeId === 'orders-empty-cart')!;
        expect(probe).toMatchObject({
            verdict: 'finding',
            intent: 'intended',
            differingFields: ['json.error'],
            intendedChange: [{ field: 'json.error', base: 'cart is empty', pr: 'your cart is empty', file: 'src/orders/orders.controller.ts', line: 9 }],
        });
        expect(probe.reason).toContain('changed as the PR intended');
        expect(classify).not.toHaveBeenCalled();
        const comment = finalOnly(published).find((p) => p.kind === 'comment')!;
        expect(comment.report!.paths[0]).toMatchObject({ intent: 'intended', intendedBy: 'diff' });
    });

    it('a PR answer the diff does not add stays a regression', async () => {
        const { result } = await run(() => http(500, '{"error":"internal"}'));
        expect(result).toMatchObject({ state: 'regression', conclusion: 'failure', title: '1 regression' });
    });
});

describe("a difference the PR's own text asks for (three intended refusals failed the check, 2026-12-28)", () => {
    const http = (status: number, body: string) => ({ http: { status, headers: {}, body } });
    const QUOTE = 'An order with no items is refused before the database is read.';
    const run = async (pr: ReturnType<typeof http>, from: { fork?: boolean } = {}, main = http(200, '{"id":1}')) => {
        const fake = new FakeEnvironmentRuntime({
            shop: { ...SCENARIOS.shop, probes: { 'orders-empty-cart': { base: () => main, pr: () => pr } } },
        });
        const h = inMemoryRunDeps({ env: fake });
        const base = shopRunRequest();
        const req = { ...base, pullRequest: { ...base.pullRequest, ...from, title: 'Validate orders', description: QUOTE } };
        const plan = JSON.parse(shopTurns[1].text);
        jest.spyOn(h.deps.agent, 'plan').mockResolvedValue({ probes: [plan.probes[0]], tests: [], claims: [], rejected: [], cannotProve: [], explored: 0 });
        const classifier = new IntentClassifier({ complete: async () => ({ text: JSON.stringify({ intent: 'intended', source: 'description', quote: QUOTE }), usage: { inputTokens: 1, outputTokens: 1 } }) });
        const classify = jest.spyOn(classifier, 'classify');
        h.deps.intent = classifier;
        await seed(h.projection, req);
        return { ...h, result: await runRuntimeRun(req, h.deps, { forkApproved: true }), classify };
    };

    it('a server error of main that the PR no longer answers is no regression, even from a fork', async () => {
        const { result, published, classify } = await run(http(200, '{"flavors":[null]}'), { fork: true }, http(500, '{"message":"Internal error"}'));
        expect(result).toMatchObject({ state: 'partly_tested', conclusion: 'action_required', title: 'Partly tested · 1 intended change' });
        expect(classify).not.toHaveBeenCalled();
        const comment = finalOnly(published).find((p) => p.kind === 'comment')!;
        expect(comment.report!.paths[0]).toMatchObject({ intent: 'intended', intendedBy: 'recovered' });
    });

    it('waits for a person, with the sentence beside it, instead of failing the check', async () => {
        const { result, published, classify } = await run(http(422, '{"message":"no items"}'));
        expect(result).toMatchObject({ state: 'partly_tested', conclusion: 'action_required', title: 'Partly tested · 1 intended change' });
        const [, ctx] = classify.mock.calls[0];
        expect(ctx.sources).toEqual([{ source: 'title', text: 'Validate orders' }, { source: 'description', text: QUOTE }]);
        expect(JSON.parse(ctx.requests!.get('orders-empty-cart') as string)).toEqual({ method: 'POST', path: '/orders', body: '{"items":[]}' });
        const comment = finalOnly(published).find((p) => p.kind === 'comment')!;
        expect(comment.report!.paths[0]).toMatchObject({ intent: 'intended', intendedBy: 'text', intendedQuote: { source: 'description', quote: QUOTE } });
    });

    it.each([
        ['the PR answers a 5xx', http(500, '{"message":"boom"}'), {}],
        ['the text comes from a fork', http(422, '{"message":"no items"}'), { fork: true }],
    ])('stays a regression when %s', async (_, pr, from) => {
        expect((await run(pr, from)).result).toMatchObject({ state: 'regression', conclusion: 'failure' });
    });
});

describe('a query parameter the PR introduces, describes and refuses a value of', () => {
    // Main never reads `status` on GET /orders, so it answers the list; the PR starts filtering by it,
    // says so in its description, and refuses a status it does not know. New behavior, never a regression.
    const CONTROLLER = [
        "@Controller('orders')",
        'export class OrdersController {',
        '    @Get()',
        "    list(@Query('status') status?: string) {",
        "        if (status !== undefined && !STATUSES.includes(status)) throw new BadRequestException('status must be one of placed, paid');",
        '        return this.orders.list(status);',
        '    }',
        '}',
    ].join('\n');
    const PATCH = [
        '@@ -3,4 +3,5 @@',
        '     @Get()',
        '-    list() {',
        '-        return this.orders.list();',
        "+    list(@Query('status') status?: string) {",
        "+        if (status !== undefined && !STATUSES.includes(status)) throw new BadRequestException('status must be one of placed, paid');",
        '+        return this.orders.list(status);',
        '     }',
    ].join('\n');
    const FILE = 'src/orders/orders.controller.ts';
    const http = (status: number, body: string) => ({ http: { status, headers: {}, body } });
    const PROBE = {
        entryPoint: 'GET /orders',
        probe: {
            id: 'orders-unknown-status',
            purpose: 'an unknown status on GET /orders',
            expected: '200',
            compare: ['status', 'json'],
            spec: { kind: 'http', target: { service: 'web', port: 3000 }, method: 'GET', path: '/orders?status=refunded', timeoutMs: 120000 },
        },
    };
    const run = async (description?: string) => {
        const fake = new FakeEnvironmentRuntime({
            shop: {
                ...SCENARIOS.shop,
                probes: { 'orders-unknown-status': { base: () => http(200, '[{"id":1,"item":"lamp"}]'), pr: () => http(400, '{"error":"status must be one of placed, paid"}') } },
            },
        });
        const h = inMemoryRunDeps({ env: fake });
        const base = shopRunRequest();
        const req = shopRunRequest({ diff: [{ path: FILE, patch: PATCH, content: CONTROLLER }], pullRequest: { ...base.pullRequest, description } });
        jest.spyOn(h.deps.agent, 'plan').mockResolvedValue({ probes: [PROBE as any], tests: [], claims: [], rejected: [], cannotProve: [], explored: 0 });
        await seed(h.projection, req);
        const result = await runRuntimeRun(req, h.deps);
        const probe = (await h.projection.get(req.runId))!.probes!.find((p) => p.probeId === 'orders-unknown-status')!;
        return { result, probe };
    };

    it('is the intended change, with the status on each side and the row that reads the parameter', async () => {
        const { result, probe } = await run('Order status: `GET /orders?status=` filters the list.');
        expect(result.state).not.toBe('regression');
        expect(probe).toMatchObject({
            verdict: 'finding',
            intent: 'intended',
            intendedChange: [{ field: 'status', base: '200', pr: '400', file: FILE, line: 4 }],
        });
    });

    it('stays a regression when the description never names the parameter', async () => {
        const { result, probe } = await run('Orders can now be filtered.');
        expect(result).toMatchObject({ state: 'regression', conclusion: 'failure' });
        expect(probe.intendedChange).toBeUndefined();
    });
});

describe('a refusal the PR adds and describes, and an answer that only gains what it adds and names', () => {
    // The intent author's turn may fail (an answer that is not JSON twice): these decide from the diff and the description alone.
    const http = (status: number, body: string) => ({ http: { status, headers: {}, body } });
    const CONTROLLER = [
        "@Controller('bookings')",
        'export class BookingsController {',
        '    @Post()',
        '    book(@Body() b: { showId: number; seats: number }) {',
        "        if (!SHOWS.some((s) => s.id === b.showId)) throw new BadRequestException({ error: 'unknown show' });",
        "        if (b.seats > left(b.showId)) throw new HttpException({ error: 'not enough seats', left: left(b.showId) }, 409);",
        '        return this.bookings.book(b);',
        '    }',
        '}',
    ].join('\n');
    const PATCH = [
        '@@ -4,4 +4,5 @@',
        '     book(@Body() b: { showId: number; seats: number }) {',
        "         if (!SHOWS.some((s) => s.id === b.showId)) throw new BadRequestException({ error: 'unknown show' });",
        "+        if (b.seats > left(b.showId)) throw new HttpException({ error: 'not enough seats', left: left(b.showId) }, 409);",
        '         return this.bookings.book(b);',
        '     }',
    ].join('\n');
    const FILE = 'src/bookings/bookings.controller.ts';
    const PROBE = {
        entryPoint: 'POST /bookings',
        probe: {
            id: 'book-past-the-limit',
            purpose: 'booking more seats than are left',
            expected: '409',
            compare: ['status', 'json'],
            spec: { kind: 'http', target: { service: 'web', port: 3000 }, method: 'POST', path: '/bookings', body: '{"showId":4,"seats":3}', timeoutMs: 120000 },
        },
    };
    const run = async (description?: string) => {
        const fake = new FakeEnvironmentRuntime({
            shop: {
                ...SCENARIOS.shop,
                probes: {
                    'book-past-the-limit': {
                        base: () => http(400, '{"error":"unknown show"}'),
                        pr: () => http(409, '{"error":"not enough seats","left":0}'),
                    },
                },
            },
        });
        const h = inMemoryRunDeps({ env: fake });
        const base = shopRunRequest();
        const req = shopRunRequest({ diff: [{ path: FILE, patch: PATCH, content: CONTROLLER }], pullRequest: { ...base.pullRequest, description } });
        jest.spyOn(h.deps.agent, 'plan').mockResolvedValue({ probes: [PROBE as any], tests: [], claims: [], rejected: [], cannotProve: [], explored: 0 });
        await seed(h.projection, req);
        const result = await runRuntimeRun(req, h.deps);
        const probe = (await h.projection.get(req.runId))!.probes!.find((p) => p.probeId === 'book-past-the-limit')!;
        return { result, probe };
    };

    it('a described refusal is the intended change, with the row that answers it', async () => {
        const { result, probe } = await run('Seats: booking more than what is left answers 409 with `left`.');
        expect(result.state).not.toBe('regression');
        expect(probe).toMatchObject({ verdict: 'finding', intent: 'intended', intendedChange: [{ field: 'status', base: '400', pr: '409', file: FILE, line: 6 }] });
    });

    it('stays a regression when the description does not state it', async () => {
        const { result, probe } = await run('Bookings are faster now.');
        expect(result).toMatchObject({ state: 'regression', conclusion: 'failure' });
        expect(probe.intendedChange).toBeUndefined();
    });
});

describe('a changed page served by a service the recipe does not expose', () => {
    const VUE = '<template>\n  <p>Welcome back</p>\n</template>\n';
    const PATCH = '@@ -1,3 +1,3 @@\n <template>\n-  <p>Welcome</p>\n+  <p>Welcome back</p>\n </template>';
    const run = async (unreachable: Array<{ entryPoint: string; service: string; port: number }>, booted = ['web', 'dashboard']) => {
        const fake = new FakeEnvironmentRuntime(SCENARIOS);
        const h = inMemoryRunDeps({ env: fake });
        const acquire = h.deps.env.acquire.bind(h.deps.env);
        jest.spyOn(h.deps.env, 'acquire').mockImplementation(async (request) => {
            const result = await acquire(request);
            return 'status' in result ? result : { ...result, manifest: { ...result.manifest, services: booted.map((name) => ({ name, health: 'ok' as const })) } };
        });
        const req = shopRunRequest({ diff: [{ path: 'src/views/Card.vue', patch: PATCH, content: VUE }] });
        jest.spyOn(h.deps.agent, 'plan').mockResolvedValue({ probes: [], tests: [], claims: [], rejected: [], cannotProve: ['src/views/Card.vue: served on 8080, not a target'], explored: 1, unreachable });
        await seed(h.projection, req);
        const result = await runRuntimeRun(req, h.deps);
        return { ...h, req, result };
    };

    it('reports the service and port the planner named, once the booted services and the recipe back it up', async () => {
        const { projection, req } = await run([{ entryPoint: 'unmapped:src/views/Card.vue', service: 'dashboard', port: 8080 }]);
        const stored = (await projection.get(req.runId))!;
        expect(stored.uncovered).toEqual([{ entryPoint: 'unmapped:src/views/Card.vue', reason: 'no_probe', noProbeCause: 'target_not_exposed', unreachableTarget: { service: 'dashboard', port: 8080 } }]);
    });

    it('run.finished counts only the declined causes the report keeps: a file of a service that did not boot is not counted', async () => {
        const h = inMemoryRunDeps({ env: new FakeEnvironmentRuntime(SCENARIOS) });
        const base = shopRunRequest();
        const req = shopRunRequest({ diff: [{ path: 'src/views/Card.vue', patch: PATCH, content: VUE }], environment: { ...base.environment, services: [{ name: 'dashboard', sourceRoots: ['src/views'] }] } });
        jest.spyOn(h.deps.agent, 'plan').mockResolvedValue({ probes: [], tests: [], claims: [], rejected: [], cannotProve: ['src/views/Card.vue: needs a login'], explored: 1, declinedCauses: [{ entryPoint: 'unmapped:src/views/Card.vue', cause: 'needs_login' }] });
        await seed(h.projection, req);
        await runRuntimeRun(req, h.deps);
        expect((await h.projection.get(req.runId))!.uncovered).toEqual([{ entryPoint: 'unmapped:src/views/Card.vue', reason: 'no_probe', noProbeCause: 'service_not_booted', notBootedService: 'dashboard' }]);
        const finished = h.logged.filter((l: any) => l.msg === 'run.finished');
        expect(finished).toHaveLength(1);
        expect(finished[0]).not.toHaveProperty('declined');
    });

    it('keeps planner_declined when the service did not boot or the port is already exposed', async () => {
        for (const bad of [{ service: 'ghost', port: 8080 }, { service: 'web', port: 3000 }]) {
            const { projection, req } = await run([{ entryPoint: 'unmapped:src/views/Card.vue', ...bad }]);
            expect((await projection.get(req.runId))!.uncovered).toEqual([{ entryPoint: 'unmapped:src/views/Card.vue', reason: 'no_probe', noProbeCause: 'planner_declined' }]);
        }
    });

    it('a page the planner declined still waits for a person: app code is never unreachable, whatever the planner said', async () => {
        const { result, published } = await run([]);
        expect(result).toMatchObject({ state: 'partly_tested', conclusion: 'action_required', title: 'Nothing tested' });
        expect(finalOnly(published).find((p) => p.kind === 'comment')!.report!.unreachableOnly).toBeUndefined();
    });

    it('a service the recipe does not expose still waits for a person: the fix is a recipe line', async () => {
        const { result, published } = await run([{ entryPoint: 'unmapped:src/views/Card.vue', service: 'dashboard', port: 8080 }]);
        expect(result).toMatchObject({ state: 'partly_tested', conclusion: 'action_required', title: 'Nothing tested' });
        expect(finalOnly(published).find((p) => p.kind === 'comment')!.report!.unreachableOnly).toBeUndefined();
    });
});

describe('what the cell reported of the Run\'s workloads', () => {
    const fixture = (rows: Array<{ signature: string; message: string }>) => {
        const h = inMemoryRunDeps();
        const req = shopRunRequest();
        const acquire = h.deps.env.acquire.bind(h.deps.env);
        jest.spyOn(h.deps.env, 'acquire').mockImplementation(async (request) => {
            const result = await acquire(request);
            if (request.ref.side === 'pr' && !('status' in result)) for (const r of rows) h.claims.workload.push({ claimId: result.claimId, ...r });
            return result;
        });
        return { ...h, req };
    };

    it('puts the workload_state rows of its claims on the Run, with the side, whatever the checks failed on', async () => {
        const token = `ghp_${'a1B2c3D4e5'.repeat(4)}`;
        const h = fixture([
            { signature: 'app:oom_killed:137:0', message: 'service app oom killed (exit code 137)\nsecond line' },
            { signature: 'cgroup:oom_kill:3', message: `the kernel OOM-killed 3 process(es) ${token}` },
        ]);
        await seed(h.projection, h.req);
        await runRuntimeRun(h.req, h.deps);
        const states = (await h.projection.get(h.req.runId))!.workloadStates;
        expect(states).toEqual([
            { side: 'pr', signature: 'app:oom_killed:137:0', message: 'service app oom killed (exit code 137) second line' },
            { side: 'pr', signature: 'cgroup:oom_kill:3', message: expect.not.stringContaining(token) },
        ]);
    });

    it('leaves the Run without the field when the cell reported nothing', async () => {
        const h = fixture([]);
        await seed(h.projection, h.req);
        await runRuntimeRun(h.req, h.deps);
        expect((await h.projection.get(h.req.runId))!.workloadStates).toBeUndefined();
    });
});

describe('changed files another environment of the repository tests', () => {
    const source = (path: string) => ({ path, patch: '@@ -1,1 +1,1 @@\n-export const a = 1;\n+export const a = 2;', content: 'export const a = 2;\n' });
    const OTHERS = [{ path: 'apps/owner/src/menu.ts', environment: 'owner' }, { path: 'apps/owner/Dockerfile', environment: 'owner' }];
    const run = async (extra: ReturnType<typeof source>[], filesOfOtherEnvironments?: typeof OTHERS) => {
        const h = inMemoryRunDeps({ env: new FakeEnvironmentRuntime(SCENARIOS) });
        const shop = shopRunRequest();
        const req = { ...shop, diff: [...shop.diff, ...extra], environment: { ...shop.environment, ...(filesOfOtherEnvironments ? { filesOfOtherEnvironments } : {}) } };
        await seed(h.projection, req);
        const result = await runRuntimeRun(req, h.deps);
        const at = (await h.projection.get(req.runId))!;
        return { result, at, report: finalOnly(h.published).find((p) => p.kind === 'comment')!.report! };
    };
    const owners = [source('apps/owner/src/menu.ts'), { path: 'apps/owner/Dockerfile', patch: '@@ -1,1 +1,1 @@\n-FROM node:22\n+FROM node:24', content: 'FROM node:24\n' }];

    it('are named with their environment and hold nothing back', async () => {
        const alone = await run([]);
        const beside = await run(owners, OTHERS);
        expect(beside.result).toMatchObject({ state: alone.result.state, conclusion: alone.result.conclusion, title: alone.result.title });
        expect(beside.at.uncoveredEntryPoints).toEqual(alone.at.uncoveredEntryPoints);
        expect(beside.at.filesOfOtherEnvironments).toEqual([OTHERS[0]]);
        expect(beside.report).toMatchObject({ filesOfOtherEnvironments: [{ environment: 'owner', files: 1 }] });
        expect(beside.report.dependencyChangeUntested).toBeUndefined();
    });

    it('count as untested where no environment has them', async () => {
        const { at, report } = await run(owners);
        expect(at.uncoveredEntryPoints).toContain('unmapped:apps/owner/src/menu.ts');
        expect(report.dependencyChangeUntested).toBe(true);
        expect(report.filesOfOtherEnvironments).toBeUndefined();
    });
});

describe('a Run whose only untested changes no request reaches (owner decision of 2026-12-17)', () => {
    const SQL = 'GRANT SELECT ON runs TO reader;\n';
    const file = (path: string, content: string) => ({ path, patch: `@@ -0,0 +1,1 @@\n+${content.trim()}`, content });
    const run = async (diff: Array<{ path: string; patch: string; content?: string; previousPath?: string }>, causes: Array<{ entryPoint: string; cause: 'no_request_reaches' | 'could_not_trace' }>) => {
        const h = inMemoryRunDeps({ env: new FakeEnvironmentRuntime(SCENARIOS) });
        const req = shopRunRequest({ diff });
        const cannotProve = diff.map((f) => `${f.path}: no request reaches it`);
        jest.spyOn(h.deps.agent, 'plan').mockResolvedValue({ probes: [], tests: [], claims: [], rejected: [], cannotProve, explored: 1, declinedCauses: causes });
        await seed(h.projection, req);
        const result = await runRuntimeRun(req, h.deps);
        return { ...h, req, result };
    };
    const reaches = (paths: string[]) => paths.map((p) => ({ entryPoint: `unmapped:${p}`, cause: 'no_request_reaches' as const }));
    const DATA_ONLY = ['scripts/runtime/reader-grants.sql', 'db/migrations/002_reader.sql', 'docs/README.md'];

    it('SQL scripts and docs the planner says no request reaches end with a neutral check that says to review them as code', async () => {
        const { projection, req, result, published } = await run(
            [file(DATA_ONLY[0], SQL), file(DATA_ONLY[1], SQL), file(DATA_ONLY[2], '# Reader role\n\nGrant the reader role.\n')],
            reaches(DATA_ONLY),
        );
        const title = 'No request reaches these changes · review them as code';
        expect(result).toMatchObject({ state: 'partly_tested', verdictState: 'partly_tested', conclusion: 'neutral', title });
        expect((await projection.get(req.runId))!.check).toEqual({ conclusion: 'neutral', title });
        // The product renders the check from the report: the worker's decision rides on it.
        expect(finalOnly(published).find((p) => p.kind === 'comment')!.report).toMatchObject({ state: 'partly_tested', unreachableOnly: true });
    });

    it('a file the plan names twice with conflicting causes still waits for a person', async () => {
        const conflicting = [...reaches([DATA_ONLY[0]]), { entryPoint: `unmapped:${DATA_ONLY[0]}`, cause: 'could_not_trace' as const }];
        const { result } = await run([file(DATA_ONLY[0], SQL)], conflicting);
        expect(result).toMatchObject({ state: 'partly_tested', conclusion: 'action_required' });
    });

    it('the same files with another cause, or none, still wait for a person', async () => {
        for (const causes of [DATA_ONLY.map((p) => ({ entryPoint: `unmapped:${p}`, cause: 'could_not_trace' as const })), []]) {
            const { result } = await run([file(DATA_ONLY[0], SQL), file(DATA_ONLY[1], SQL), file(DATA_ONLY[2], '# Reader role\n\nGrant the reader role.\n')], causes);
            expect(result).toMatchObject({ state: 'partly_tested', conclusion: 'action_required' });
        }
    });

    it.each([
        ['a Dockerfile', 'Dockerfile', 'FROM node:24-alpine\n'],
        ['a lockfile', 'pnpm-lock.yaml', "lockfileVersion: '9.0'\n"],
        ['a CI workflow', '.github/workflows/deploy.yml', 'on: push\n'],
    ])('%s riding along untested keeps the Run waiting for a person', async (_label, path, content) => {
        const { result, published } = await run([file(path, content), file(DATA_ONLY[0], SQL), file(DATA_ONLY[1], SQL)], reaches([DATA_ONLY[0], DATA_ONLY[1]]));
        expect(result).toMatchObject({ state: 'partly_tested', conclusion: 'action_required' });
        expect(finalOnly(published).find((p) => p.kind === 'comment')!.report!.unreachableOnly).toBeUndefined();
    });

    it('a declined server config or data file beside them keeps the Run waiting for a person', async () => {
        for (const extra of [file('nginx/default.conf', 'server { listen 80; }\n'), file('scripts/validation/inventory.json', '{"tables":["runs"]}\n')]) {
            const { result } = await run([extra, file(DATA_ONLY[0], SQL)], reaches([extra.path, DATA_ONLY[0]]));
            expect(result).toMatchObject({ state: 'partly_tested', conclusion: 'action_required' });
        }
    });

    it.each([
        ['renamed', { ...file(DATA_ONLY[1], SQL), previousPath: 'src/queries/002_reader.sql' }],
        ['deleted', { path: 'db/migrations/001_reader.sql', patch: '@@ -1,1 +0,0 @@\n-GRANT SELECT ON runs TO writer;' }],
        ['changed with no patch to read (too large or binary)', { path: 'db/migrations/003_reader.sql', patch: '' }],
    ])('a SQL file the PR %s beside them keeps the Run waiting for a person, even declined as unreachable', async (_label, moved) => {
        const { result, published } = await run([moved, file(DATA_ONLY[0], SQL)], reaches([moved.path, DATA_ONLY[0]]));
        expect(result).toMatchObject({ state: 'partly_tested', conclusion: 'action_required' });
        expect(finalOnly(published).find((p) => p.kind === 'comment')!.report!.unreachableOnly).toBeUndefined();
    });

    it('app source beside them keeps the Run waiting for a person, even declined as unreachable', async () => {
        const ts = ['apps/runtime/src/shared/persistence/reader-grants.ts', 'apps/runtime/src/shared/persistence/runtime-schema.ts'];
        const { result } = await run(
            [file(ts[0], 'export const READER = "reader";\n'), file(ts[1], 'export const SCHEMA = "runtime";\n'), file(DATA_ONLY[0], SQL), file(DATA_ONLY[1], SQL)],
            reaches([...ts, DATA_ONLY[0], DATA_ONLY[1]]),
        );
        expect(result).toMatchObject({ state: 'partly_tested', conclusion: 'action_required' });
    });
});
