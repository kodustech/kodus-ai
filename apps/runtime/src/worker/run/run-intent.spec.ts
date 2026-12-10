import { FakeEnvironmentRuntime, type FakeEnvironment } from '@libs/runtime/environment';
import { pullRequestRunView } from '@libs/runtime/api/domain/pull-request-runs';
import { RuntimeRunReportSchema } from '@libs/runtime/run/run-report';

import { shopRunRequest } from '../../e2e/fixtures';
import { SCENARIOS } from '../../fake-cell/scenarios';
import shopTurns from '../agent/fixtures/shop-orders.json';
import type { RecordedTurn } from '../agent/llm-gateway';
import { RunDeadlineError } from './replay';
import { runRuntimeRun } from './run-orchestrator';
import { inMemoryRunDeps } from './testing';

// The intent oracle in a Run (docs/runtime/intent-oracle.md): the intent
// author writes probes from the PR's description before the replay, they run
// on base and PR through the same gate as the plan's, and what they find
// never fails the check on its own.

const json = (status: number, body: unknown) => ({ http: { status, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } });
const order1 = { id: 1, item: 'keyboard', quantity: 2 };
const order2 = { id: 2, item: 'monitor', quantity: 1 };

/** kr-shop #11/#12 on the fake cell: GET /orders/1 and /orders/2 gain unitPrice and total on the PR. */
function shopWith(answers: { order1Pr: unknown; order2Pr?: unknown }): FakeEnvironmentRuntime {
    const shop: FakeEnvironment = {
        ...SCENARIOS.shop,
        probes: {
            'order-1': { base: () => json(200, order1), pr: () => json(200, answers.order1Pr) },
            'order-2': { base: () => json(200, order2), pr: () => json(200, answers.order2Pr ?? order2) },
            'intent-1': { base: () => json(200, order2), pr: () => json(200, answers.order2Pr ?? order2) },
        },
    };
    return new FakeEnvironmentRuntime({ ...SCENARIOS, shop }, () => new Date());
}

const DIFF = [
    {
        path: 'src/orders/orders.controller.ts',
        patch: '@@ -4,1 +4,2 @@\n     one() {\n+        return 1;',
        content: "@Controller('orders')\nexport class A {\n    @Get(':id')\n    one() {\n        return 1;\n    }\n}",
    },
];
const DESCRIPTION = "`GET /orders/:id` also returns the order's price.\n\n- `unitPrice` comes from the price list (`keyboard` 50, `monitor` 200).\n- `total` is `unitPrice × quantity`.";

const plannedOrder = (id: string, path: string) => ({
    entryPoint: 'GET /orders/:id',
    assertions: { kind: 'http', status: 200 },
    probe: { id, purpose: id, expected: '200', compare: ['status', 'json'], spec: { kind: 'http', target: { service: 'web', port: 3000 }, method: 'GET', path, timeoutMs: 30_000 } },
});
const plan = (path = '/orders/1', more: Array<ReturnType<typeof plannedOrder>> = []): RecordedTurn => ({
    task: 'runtime.plan',
    text: JSON.stringify({
        probes: [plannedOrder('order-1', path), ...more],
        claims: [],
        cannotProve: [],
    }),
    usage: { inputTokens: 1_000, outputTokens: 200 },
});
const authored = (path: string, expr = '$.unitPrice * $.quantity'): RecordedTurn => ({
    task: 'runtime.intent_author',
    text: JSON.stringify({
        probes: [{ quote: '`total` is `unitPrice × quantity`.', source: 'description', request: { method: 'GET', path }, assertions: [{ kind: 'computed', path: '$.total', expr }] }],
    }),
    usage: { inputTokens: 700, outputTokens: 90 },
});
const classified: RecordedTurn = { task: 'runtime.intent', text: '{"intent":"unintended"}', usage: { inputTokens: 600, outputTokens: 10 } };

function harness(env: FakeEnvironmentRuntime, turns: RecordedTurn[], over: Parameters<typeof shopRunRequest>[0] = {}) {
    const h = inMemoryRunDeps({ env, turns: [shopTurns[0] as RecordedTurn, ...turns] });
    const req = shopRunRequest({ diff: DIFF, ...over, pullRequest: { ...shopRunRequest().pullRequest, description: DESCRIPTION, ...(over.pullRequest ?? {}) } });
    const steps: string[] = [];
    const step = h.deps.step;
    h.deps.step = (name, fn) => (steps.push(name), step(name, fn));
    const tasks: string[] = [];
    const complete = h.llm.complete.bind(h.llm);
    h.llm.complete = (r) => (tasks.push(r.task), complete(r));
    return { ...h, req, steps, tasks };
}

const seed = (h: ReturnType<typeof harness>) =>
    h.projection.upsert(h.req.runId, {
        attempt: h.req.attempt,
        correlationId: h.req.correlationId,
        organizationId: h.req.organizationId,
        teamId: h.req.teamId,
        repositoryId: h.req.repository.id,
        repositoryName: h.req.repository.name,
        prNumber: h.req.pullRequest.number,
        headSha: h.req.pullRequest.headSha,
        baseSha: h.req.pullRequest.baseSha,
        environmentId: h.req.environment.environmentId,
        imageId: h.req.environment.imageId,
        state: 'queued',
        requestedAt: h.req.requestedAt,
    });

const reportOf = (published: any[]) => published.filter((p) => p.kind === 'comment' && !p.progress).at(-1)?.report;

describe('intent probes in a Run (docs/runtime/intent-oracle.md)', () => {
    it('an intent probe whose request answers another status on the PR carries the status change, and an equal status carries none', async () => {
        const shop: FakeEnvironment = {
            ...SCENARIOS.shop,
            probes: {
                'order-1': { base: () => json(200, order1), pr: () => json(200, order1) },
                'intent-1': { base: () => json(200, order2), pr: () => json(500, { error: 'internal' }) },
            },
        };
        const h = harness(new FakeEnvironmentRuntime({ ...SCENARIOS, shop }, () => new Date()), [plan(), authored('/orders/2')]);
        await seed(h);
        await runRuntimeRun(h.req, h.deps);
        const probes = (await h.projection.get(h.req.runId))!.probes!;
        const intent = probes.find((p) => p.probeId === 'intent-1')!;
        expect(intent.statusChange).toEqual({ base: 200, pr: 500 });
        expect(pullRequestRunView({ ...(await h.projection.get(h.req.runId))!, findings: [{ ...intent, verdict: 'finding', intent: 'unintended' }] } as any).firstRegression).toMatchObject({ status: { base: 200, pr: 500 } });

        const same = harness(shopWith({ order1Pr: order1, order2Pr: { ...order2, unitPrice: 200, total: 150 } }), [plan(), authored('/orders/2')]);
        await seed(same);
        await runRuntimeRun(same.req, same.deps);
        expect((await same.projection.get(same.req.runId))!.probes!.find((p) => p.probeId === 'intent-1')).not.toHaveProperty('statusChange');
    });

    it("an intent probe of its own request runs on both sides as its own steps, and its mismatch never fails the check (kr-shop #11)", async () => {
        const h = harness(shopWith({ order1Pr: order1, order2Pr: { ...order2, unitPrice: 200, total: 150 } }), [plan(), authored('/orders/2')]);
        await seed(h);
        const result = await runRuntimeRun(h.req, h.deps);
        expect(result).toMatchObject({ state: 'no_regressions', conclusion: 'success', title: 'No regressions in what was tested · 1 not what the PR describes' });
        expect(h.steps.filter((s) => s === 'intent:author')).toHaveLength(1);
        // After the plan's one probe: index 1, both sides, as many rounds as the gate asked.
        expect(h.steps.filter((s) => s.startsWith('probe:1:intent-1:base:'))).toEqual(['probe:1:intent-1:base:1', 'probe:1:intent-1:base:2']);
        expect(h.steps.some((s) => s.startsWith('probe:1:intent-1:pr:'))).toBe(true);
        expect(h.tasks.filter((t) => t === 'runtime.intent_author')).toHaveLength(1);
        const probes = (await h.projection.get(h.req.runId))!.probes!;
        expect(probes.find((p) => p.probeId === 'intent-1')).toMatchObject({
            verdict: 'intent_mismatch',
            source: 'intent',
            statedIntents: [{ probeId: 'intent-1', quote: '`total` is `unitPrice × quantity`.', source: 'description', request: 'GET /orders/2', assertions: 1, held: 0, failures: [{ expected: '$.total = $.unitPrice * $.quantity = 200', received: '150' }] }],
        });
        expect(reportOf(h.published).intent).toMatchObject({
            state: 'checked',
            assertions: 1,
            held: 0,
            mismatches: [{ probeId: 'intent-1', request: 'GET /orders/2', quote: '`total` is `unitPrice × quantity`.', source: 'description', assertion: '$.total == $.unitPrice * $.quantity', expected: '$.total = $.unitPrice * $.quantity = 200', received: '150' }],
            described: [],
        });
        expect((await h.projection.get(h.req.runId))!.intentChecks).toMatchObject({ state: 'checked', probes: 1, dropped: 0 });
        expect(RuntimeRunReportSchema.safeParse(reportOf(h.published)).success).toBe(true);
    });

    it("an intent probe of the planner's request explains its difference: a described change, no second replay (kr-shop #12)", async () => {
        const h = harness(shopWith({ order1Pr: { ...order1, unitPrice: 50, total: 100 } }), [plan(), authored('/orders/1')]);
        await seed(h);
        const result = await runRuntimeRun(h.req, h.deps);
        expect(result).toMatchObject({ state: 'no_regressions', conclusion: 'success', title: 'No regressions in what was tested · 1 described change' });
        expect(h.steps.some((s) => s.includes(':intent-1:'))).toBe(false);
        expect(h.tasks).not.toContain('runtime.intent');
        const probes = (await h.projection.get(h.req.runId))!.probes!;
        expect(probes.map((p) => [p.probeId, p.verdict])).toEqual([['order-1', 'described_change']]);
        expect(reportOf(h.published).intent).toMatchObject({ state: 'checked', assertions: 1, held: 1, mismatches: [], described: [{ probeId: 'order-1', quote: '`total` is `unitPrice × quantity`.' }] });
    });

    it("the same request with the bug keeps the planner's regression and records the mismatch beside it (kr-shop #11)", async () => {
        const h = harness(shopWith({ order1Pr: { ...order1, unitPrice: 50, total: 52 } }), [plan(), authored('/orders/1'), classified]);
        await seed(h);
        const result = await runRuntimeRun(h.req, h.deps);
        expect(result).toMatchObject({ state: 'regression', conclusion: 'failure', title: '1 regression · 1 not what the PR describes' });
        const [p] = (await h.projection.get(h.req.runId))!.probes!;
        expect(p).toMatchObject({ probeId: 'order-1', verdict: 'finding', statedIntents: [{ held: 0, failures: [{ received: '52' }] }] });
    });

    it("a rule over response fields written for order 1 explains order 2's planned difference too (kr-shop #12)", async () => {
        const priced = (o: typeof order1, unitPrice: number) => ({ ...o, unitPrice, total: unitPrice * o.quantity });
        const h = harness(shopWith({ order1Pr: priced(order1, 50), order2Pr: priced(order2, 200) }), [plan('/orders/1', [plannedOrder('order-2', '/orders/2')]), authored('/orders/1')]);
        await seed(h);
        const result = await runRuntimeRun(h.req, h.deps);
        expect(result).toMatchObject({ state: 'no_regressions', conclusion: 'success', title: 'No regressions in what was tested · 2 described changes' });
        const probes = (await h.projection.get(h.req.runId))!.probes!;
        expect(probes.map((p) => [p.probeId, p.verdict])).toEqual([['order-1', 'described_change'], ['order-2', 'described_change']]);
    });

    it('a rule copied from one example never flags another request of the route: it only fails to explain it', async () => {
        const priced = (o: typeof order1, unitPrice: number) => ({ ...o, unitPrice, total: unitPrice * o.quantity });
        const h = harness(shopWith({ order1Pr: priced(order1, 50), order2Pr: priced(order2, 200) }), [plan('/orders/1', [plannedOrder('order-2', '/orders/2')]), authored('/orders/1', '$.unitPrice * 2'), classified]);
        await seed(h);
        const result = await runRuntimeRun(h.req, h.deps);
        expect(result).toMatchObject({ state: 'regression', title: '1 regression · 1 described change' });
        const [first, second] = (await h.projection.get(h.req.runId))!.probes!;
        expect(first).toMatchObject({ probeId: 'order-1', verdict: 'described_change' });
        expect(second).toMatchObject({ probeId: 'order-2', verdict: 'finding' });
        expect(second.statedIntents).toBeUndefined();
    });

    it("hands the author the planner's requests to the diff's routes as templates, never what the planner expected (kr-shop #7)", async () => {
        const h = harness(shopWith({ order1Pr: order1 }), [plan(), authored('/orders/2')]);
        const author = h.deps.intentAuthor!;
        const inputs: any[] = [];
        h.deps.intentAuthor = { author: (input, ctx) => (inputs.push(input), author.author(input, ctx)) };
        await seed(h);
        await runRuntimeRun(h.req, h.deps);
        expect(inputs[0].requestTemplates).toEqual([{ method: 'GET', path: '/orders/1' }]);
        expect(inputs[0]).not.toHaveProperty('diff');
    });

    describe('a sentence whose request needs a cart made first is a rule only (kr-shop #50)', () => {
        const STOCK = 'Stock: products carry `stock`; adding more than what is left answers 409 with `available`.';
        const CART_DIFF = [
            {
                path: 'src/carts/carts.controller.ts',
                patch: '@@ -4,1 +4,2 @@\n     add() {\n+        return 1;',
                content: "@Controller('carts')\nexport class C {\n    @Post(':id/items')\n    add() {\n        return 1;\n    }\n}",
            },
        ];
        const cartProbe = (id: string, cartId: number, quantity: number) => ({
            entryPoint: 'POST /carts/:id/items',
            assertions: { kind: 'http', status: 201 },
            probe: {
                id,
                purpose: id,
                expected: '201',
                compare: ['status', 'json'],
                spec: { kind: 'http', target: { service: 'web', port: 3000 }, method: 'POST', path: `/carts/${cartId}/items`, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ productId: 1, quantity }), timeoutMs: 30_000 },
            },
        });
        const cartPlan = (probes: Array<ReturnType<typeof cartProbe>>): RecordedTurn => ({
            task: 'runtime.plan',
            text: JSON.stringify({ probes, claims: [], cannotProve: [] }),
            usage: { inputTokens: 1_000, outputTokens: 200 },
        });
        const stockAuthored: RecordedTurn = {
            task: 'runtime.intent_author',
            text: JSON.stringify({
                probes: [{ quote: STOCK, source: 'description', request: { method: 'POST', path: '/carts/{{cart_id}}/items', body: { productId: 1, quantity: 50 } }, assertions: [{ kind: 'status', status: 409 }] }],
            }),
            usage: { inputTokens: 700, outputTokens: 90 },
        };
        const cartEnv = (probes: FakeEnvironment['probes']) => new FakeEnvironmentRuntime({ ...SCENARIOS, shop: { ...SCENARIOS.shop, probes } }, () => new Date());
        const cartHarness = (env: FakeEnvironmentRuntime, turns: RecordedTurn[], description: string) => {
            const h = harness(env, turns, { diff: CART_DIFF, pullRequest: { ...shopRunRequest().pullRequest, description } });
            const info = h.deps.log?.info?.bind(h.deps.log);
            const logged: any[] = [];
            if (h.deps.log) h.deps.log.info = (m: any) => (logged.push(m), info?.(m));
            return { ...h, logged };
        };

        it("never played, it lends its 409 to the planner's cart-stock-limit: 201 on main, 409 with `available` on the PR is a described change", async () => {
            const h = cartHarness(
                cartEnv({ 'cart-stock-limit': { base: () => json(201, { id: 7, items: [{ productId: 1, quantity: 50 }] }), pr: () => json(409, { error: 'not enough stock', available: 3 }) } }),
                [cartPlan([cartProbe('cart-stock-limit', 7, 50)]), stockAuthored],
                `Adds stock to the shop.\n\n- ${STOCK}`,
            );
            await seed(h);
            const result = await runRuntimeRun(h.req, h.deps);
            expect(result).toMatchObject({ state: 'no_regressions', conclusion: 'success', title: 'No regressions in what was tested · 1 described change' });
            expect(h.steps.some((s) => s.includes('intent-rule-1') || s.includes(':intent-1:'))).toBe(false);
            expect(h.steps).not.toContain('phase:intent_probes');
            const run = (await h.projection.get(h.req.runId))!;
            expect(run.probes!.map((p) => [p.probeId, p.verdict])).toEqual([['cart-stock-limit', 'described_change']]);
            expect(run.probes![0].statedIntents).toEqual([expect.objectContaining({ probeId: 'intent-rule-1', quote: STOCK, held: 1, failures: [], ruleOnly: true })]);
            expect(run.intentChecks).toMatchObject({ state: 'checked', probes: 0, dropped: 1 });
            expect(h.logged.find((m) => m.msg === 'run.intent.authored')).toMatchObject({ probes: 0, rules: 1, dropped: 1 });
            const report = reportOf(h.published);
            expect(report.intent).toMatchObject({ state: 'checked', assertions: 0, held: 0, mismatches: [], described: [{ probeId: 'cart-stock-limit', quote: STOCK, source: 'description', entryPoint: 'POST /carts/:id/items' }] });
            expect(RuntimeRunReportSchema.safeParse(report).success).toBe(true);
        });

        it('a pure refactor that answers 400 where main answered 404 on a missing cart keeps its regression (kr-shop #51)', async () => {
            const h = cartHarness(
                cartEnv({ 'cart-missing-bad-quantity': { base: () => json(404, { error: 'cart not found' }), pr: () => json(400, { error: 'quantity must be positive' }) } }),
                [cartPlan([cartProbe('cart-missing-bad-quantity', 999, 0)]), stockAuthored, classified],
                `Pure refactor, no behavior change intended. Every endpoint should answer exactly what it answered before.\n\n- ${STOCK}`,
            );
            await seed(h);
            const result = await runRuntimeRun(h.req, h.deps);
            expect(result).toMatchObject({ state: 'regression', conclusion: 'failure' });
            const [p] = (await h.projection.get(h.req.runId))!.probes!;
            expect(p).toMatchObject({ probeId: 'cart-missing-bad-quantity', verdict: 'finding' });
            expect(p.statedIntents).toBeUndefined();
            expect(reportOf(h.published).intent).toMatchObject({ assertions: 0, held: 0, mismatches: [], described: [] });
        });
    });

    it('an org that turned intent checks off spends no turn on them', async () => {
        const h = harness(shopWith({ order1Pr: order1 }), [plan(), authored('/orders/2')], { intentChecks: false });
        await seed(h);
        await runRuntimeRun(h.req, h.deps);
        expect(h.tasks).not.toContain('runtime.intent_author');
        expect(h.steps).not.toContain('intent:author');
        expect((await h.projection.get(h.req.runId))!.intentChecks).toEqual({ state: 'off', probes: 0, dropped: 0 });
        expect(reportOf(h.published).intent).toMatchObject({ state: 'off' });
    });

    it('a PR that describes nothing spends no turn and says only the base comparison ran', async () => {
        const h = harness(shopWith({ order1Pr: order1 }), [plan()], { pullRequest: { ...shopRunRequest().pullRequest, description: '' } });
        await seed(h);
        const result = await runRuntimeRun(h.req, h.deps);
        expect(result.state).toBe('no_regressions');
        expect(h.tasks).not.toContain('runtime.intent_author');
        expect(reportOf(h.published).intent).toEqual({ state: 'no_stated_intent', assertions: 0, held: 0, mismatches: [], described: [] });
    });
});

describe('a side that stops answering after a probe already made a finding', () => {
    const exited = { name: 'web', state: 'exited', exitCode: 137, logTail: ['Killed'] };
    const uncertain: RecordedTurn = { task: 'runtime.intent', text: '{"intent":"uncertain"}', usage: { inputTokens: 600, outputTokens: 10 } };

    // order-1 differs on the PR (a finding); main never answers order-2: the replay stops there.
    async function runWithBaseDownOnSecond(order1Pr: unknown = { ...order1, unitPrice: 50, total: 52 }, over: Parameters<typeof shopRunRequest>[0] = {}, pastDeadline = false) {
        const env = shopWith({ order1Pr });
        const h = harness(env, [plan('/orders/1', [plannedOrder('order-2', '/orders/2')]), uncertain], { intentChecks: false, ...over });
        const sideOf = new Map<string, string>();
        const acquire = h.deps.env.acquire.bind(h.deps.env);
        jest.spyOn(h.deps.env, 'acquire').mockImplementation(async (request) => {
            const result = await acquire(request);
            if ('claimId' in result) sideOf.set(result.claimId, request.ref.side);
            return result;
        });
        const probe = h.deps.env.probe.bind(h.deps.env);
        jest.spyOn(h.deps.env, 'probe').mockImplementation(async (claimId, p, stepId, ...rest) =>
            p.id === 'order-2' && sideOf.get(claimId) === 'base' ? pastDeadline
                    ? Promise.reject(new RunDeadlineError())
                    : { code: 'vm_unhealthy' as const, stepId: stepId ?? 'x', vmHealth: 'unreachable' as const, services: [exited] }
                : probe(claimId, p, stepId, ...rest),
        );
        h.deps.sleep = async () => undefined;
        await seed(h);
        const result = await runRuntimeRun(h.req, h.deps);
        return { h, result, run: (await h.projection.get(h.req.runId))! };
    }

    it('still classifies the finding decided before the cutoff, so it does not keep its default unintended', async () => {
        const { h, result, run } = await runWithBaseDownOnSecond();
        expect(h.tasks).toContain('runtime.intent');
        expect(result.state).toBe('regression');
        expect(run.probes!.find((p) => p.probeId === 'order-1')).toMatchObject({ verdict: 'finding', intent: 'uncertain' });
    });

    it('a probe both sides answered the same before the cutoff still settles its entry point, and the Run is never green', async () => {
        const { result, run } = await runWithBaseDownOnSecond(order1);
        expect(result.state).toBe('partly_tested');
        expect(run.reason).toContain('did not answer again');
        expect(run.uncovered ?? []).toEqual([]);
    });

    it('a Run past its own time carries the findings decided so far, classified', async () => {
        const { h, result, run } = await runWithBaseDownOnSecond(undefined, {}, true);
        expect(result.state).toBe('timed_out');
        expect(run.timeoutCause).toBe('ran_too_long');
        expect(h.tasks).toContain('runtime.intent');
        expect(run.probes!.find((p) => p.probeId === 'order-1')).toMatchObject({ verdict: 'finding', intent: 'uncertain' });
    });
});
