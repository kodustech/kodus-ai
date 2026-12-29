import { AsyncLocalStorage } from 'node:async_hooks';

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
// author writes probes from the PR's description beside the replay, they run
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

    it.each([
        ['a described change when the sentence says the message is replaced', 'instead of', false, 'described_change'],
        ['a finding when another sentence of the route failed on its own request', 'instead of', true, 'finding'],
        ['a finding when the sentence only quotes both messages', 'and an old order answers', false, 'finding'],
    ])('an intent probe of its own request whose message changed is %s', async (_name, link, otherFails, verdict) => {
        const shop: FakeEnvironment = {
            ...SCENARIOS.shop,
            probes: {
                'order-1': { base: () => json(200, order1), pr: () => json(200, order1) },
                'intent-1': { base: () => json(404, { error: 'unknown order' }), pr: () => json(404, { error: 'order not found' }) },
                'intent-2': { base: () => json(200, order2), pr: () => json(200, { ...order2, unitPrice: 200, total: 150 }) },
            },
        };
        const quote = `A missing order (GET /orders/9) answers \`order not found\` ${link} \`unknown order\`.`;
        const missing = { quote, source: 'description', request: { method: 'GET', path: '/orders/9' }, assertions: [{ kind: 'status', status: 404 }, { kind: 'includes', path: '$', value: 'order not found' }] };
        const [priced] = JSON.parse(authored('/orders/2').text).probes;
        const turn: RecordedTurn = { ...authored('/orders/9'), text: JSON.stringify({ probes: otherFails ? [missing, priced] : [missing] }) };
        const h = harness(new FakeEnvironmentRuntime({ ...SCENARIOS, shop }, () => new Date()), [plan(), turn, classified, classified], { pullRequest: { ...shopRunRequest().pullRequest, description: `${DESCRIPTION}\n\n${quote}` } });
        await seed(h);
        const counted = jest.spyOn(h.deps.metrics, 'recordVerdict');
        await runRuntimeRun(h.req, h.deps);
        // Each probe is counted once, with the verdict it ends on.
        const probes = (await h.projection.get(h.req.runId))!.probes!;
        expect(counted.mock.calls.map(([v]) => v).sort()).toEqual(probes.map((p) => p.verdict).sort());
        const played = probes.find((p) => p.probeId === 'intent-1');
        expect(played).toMatchObject({ verdict, source: 'intent', statedIntents: [{ failures: [] }] });
        expect(RuntimeRunReportSchema.safeParse(reportOf(h.published)).success).toBe(true);
    });

    it.each([
        ['its time ended, a check of another route was left', '/orders/2/receipt', 'described_change', 'time'],
        ['its time ended, a check of its own route was left, which may have failed', '/orders/2', 'inconclusive', 'time'],
        ['main stopped answering, a check of another route was left', '/orders/2/receipt', 'described_change', 'down'],
        ['main stopped answering, a check of its own route was left, which may have failed', '/orders/2', 'inconclusive', 'down'],
    ])('a finding waiting to be read again is read, and counted, when the Run stops: %s', async (_what, left, verdict, stop) => {
        const shop: FakeEnvironment = {
            ...SCENARIOS.shop,
            probes: { 'order-1': { base: () => json(200, order1), pr: () => json(200, order1) }, 'intent-1': { base: () => json(404, { error: 'unknown order' }), pr: () => json(404, { error: 'order not found' }) } },
        };
        const quote = 'A missing order (GET /orders/9) answers `order not found` instead of `unknown order`.';
        const missing = { quote, source: 'description', request: { method: 'GET', path: '/orders/9' }, assertions: [{ kind: 'status', status: 404 }, { kind: 'includes', path: '$', value: 'order not found' }] };
        const [priced] = JSON.parse(authored(left).text).probes;
        const h = harness(new FakeEnvironmentRuntime({ ...SCENARIOS, shop }, () => new Date()), [plan(), { ...authored('/orders/9'), text: JSON.stringify({ probes: [missing, priced] }) }, classified, classified], { pullRequest: { ...shopRunRequest().pullRequest, description: `${DESCRIPTION}\n\n${quote}` } });
        const probe = h.deps.env.probe.bind(h.deps.env);
        jest.spyOn(h.deps.env, 'probe').mockImplementation(async (claimId, p, stepId, ...rest) => {
            if (p.id !== 'intent-2') return probe(claimId, p, stepId, ...rest);
            if (stop === 'time') throw new RunDeadlineError();
            return { code: 'vm_unhealthy', stepId: stepId ?? 'x', vmHealth: 'unreachable' };
        });
        h.deps.sleep = async () => undefined;
        await seed(h);
        const counted = jest.spyOn(h.deps.metrics, 'recordVerdict');
        // The Run ends with what it decided: a message the text says is reworded is no regression there either.
        expect((await runRuntimeRun(h.req, h.deps)).state).toBe('partly_tested');
        const probes = (await h.projection.get(h.req.runId))!.probes!;
        expect(probes.find((p) => p.probeId === 'intent-1')?.verdict).toBe(verdict);
        expect(counted.mock.calls.map(([v]) => v).sort()).toEqual(probes.map((p) => p.verdict).sort());
    });

    // Behavior: the probe of the text kept the planner's `{{token}}` header and never signed in, so a signed-in route
    // answered 401 on both sides and the comment said the PR does not do what it describes.
    it("a probe of the text on a signed-in route signs in first, as the planner's request of that route did", async () => {
        const signedIn = plannedOrder('order-1', '/orders/1');
        const spec = { ...signedIn.probe.spec, headers: { Authorization: 'Bearer {{token}}' } };
        const given = [{ method: 'POST', path: '/login', headers: { 'Content-Type': 'application/json' }, body: '{"user":"ana"}', capture: { token: '$.token' } }];
        const withLogin = plan('/orders/1', []);
        withLogin.text = JSON.stringify({ probes: [{ ...signedIn, given, probe: { ...signedIn.probe, spec } }], claims: [], cannotProve: [] });
        const sent: string[] = [];
        const h = harness(shopWith({ order1Pr: order1, order2Pr: { ...order2, unitPrice: 200, total: 200 } }), [withLogin, authored('/orders/2')]);
        const probe = h.deps.env.probe.bind(h.deps.env);
        h.deps.env.probe = async (...args) => {
            const spec = args[1].spec as { method: string; path: string; headers?: Record<string, string> };
            sent.push(`${spec.method} ${spec.path} ${spec.headers?.Authorization ?? ''}`.trim());
            const played = await probe(...args);
            return spec.path === '/login' ? ({ ...played, ...json(200, { token: 'session-token-1' }) } as Awaited<ReturnType<typeof probe>>) : played;
        };
        await seed(h);
        await runRuntimeRun(h.req, h.deps);
        const ofText = sent.slice(sent.findLastIndex((r) => r.startsWith('GET /orders/1')) + 1);
        expect(ofText[0]).toBe('POST /login');
        expect([...new Set(ofText)].sort()).toEqual(['GET /orders/2 Bearer session-token-1', 'POST /login']);
    });

    it('an intent probe written with no assertion is asked again once inside the author\'s step, and the repaired one is played', async () => {
        const empty: RecordedTurn = { ...authored('/orders/2'), text: JSON.stringify({ probes: [{ ...JSON.parse(authored('/orders/2').text).probes[0], assertions: [] }] }) };
        const h = harness(shopWith({ order1Pr: order1, order2Pr: { ...order2, unitPrice: 200, total: 150 } }), [plan(), empty, authored('/orders/2')]);
        // Which step each model turn ran in: a resumed workflow returns the step's record and never asks again.
        const current = new AsyncLocalStorage<string>();
        const step = h.deps.step;
        h.deps.step = (name, fn) => step(name, () => current.run(name, fn));
        const turnSteps: Array<string | undefined> = [];
        const complete = h.llm.complete.bind(h.llm);
        h.llm.complete = (r) => (r.task === 'runtime.intent_author' && turnSteps.push(current.getStore()), complete(r));
        await seed(h);
        await runRuntimeRun(h.req, h.deps);
        expect(turnSteps).toEqual(['intent:author', 'intent:author']);
        expect(h.steps.filter((s) => s === 'intent:author')).toHaveLength(1);
        expect(h.steps.some((s) => s.startsWith('probe:1:intent-1:pr:'))).toBe(true);
        expect((await h.projection.get(h.req.runId))!.intentChecks).toMatchObject({ state: 'checked', probes: 1, dropped: 0 });
        expect(h.logged.filter((l) => l.msg === 'run.intent.repair')).toEqual([{ msg: 'run.intent.repair', runId: h.req.runId, asked: 1, repaired: 1, dropped: 0 }]);
        // The repair turn is counted in the Run's usage: the two plan turns and both author turns.
        const finished = h.logged.find((l) => l.msg === 'run.finished')!;
        expect(finished.inputTokens).toBe(900 + 1_000 + 700 + 700);
    });

    it.each([
        ['is inconclusive when the plan saw the stated status on the route', 400, 'inconclusive', 0],
        ['stays a mismatch when no request to the route got it', 200, 'intent_mismatch', 1],
    ])('a stated refusal the author asked for with a wrong request %s', async (_when, planned, verdict, told) => {
        const quote = 'An `id` that is no number, as `GET /orders/x`, is refused with 400.';
        const turn: RecordedTurn = {
            ...authored('/orders/x'),
            text: JSON.stringify({ probes: [{ quote, source: 'description', request: { method: 'GET', path: '/orders/x' }, assertions: [{ kind: 'status', status: 400 }] }] }),
        };
        const shop: FakeEnvironment = {
            ...SCENARIOS.shop,
            probes: {
                'order-1': { base: () => json(200, order1), pr: () => json(planned, planned === 200 ? order1 : { error: 'invalid id' }) },
                'intent-1': { base: () => json(422, { error: 'expand is required' }), pr: () => json(422, { error: 'expand is required' }) },
            },
        };
        const h = harness(new FakeEnvironmentRuntime({ ...SCENARIOS, shop }, () => new Date()), [plan(), turn, classified, classified], { pullRequest: { ...shopRunRequest().pullRequest, description: quote } });
        await seed(h);
        await runRuntimeRun(h.req, h.deps);
        const intent = (await h.projection.get(h.req.runId))!.probes!.find((p) => p.probeId === 'intent-1')!;
        expect(intent.verdict).toBe(verdict);
        expect(intent.statedIntents ?? []).toHaveLength(told);
    });

    it('the plan\'s probes do not wait for the author, whose probes play after them', async () => {
        const h = harness(shopWith({ order1Pr: order1, order2Pr: { ...order2, unitPrice: 200, total: 150 } }), [plan(), authored('/orders/2')]);
        const author = h.deps.intentAuthor!;
        const order: string[] = [];
        const probe = h.deps.env.probe.bind(h.deps.env);
        let planPlayed!: () => void;
        const played = new Promise<void>((ok) => (planPlayed = ok));
        jest.spyOn(h.deps.env, 'probe').mockImplementation(async (claimId, p, ...rest) => {
            const out = await probe(claimId, p, ...rest);
            order.push(p.id);
            if (p.id === 'order-1') planPlayed();
            return out;
        });
        // The author answers only once a probe of the plan has played: were it awaited first, the Run would never go on.
        h.deps.intentAuthor = { author: async (...args) => (await played, order.push('author'), author.author(...args)) };
        await seed(h);
        await runRuntimeRun(h.req, h.deps);
        expect(order.indexOf('author')).toBeGreaterThan(order.indexOf('order-1'));
        expect(order.indexOf('intent-1')).toBeGreaterThan(order.lastIndexOf('order-1'));
        expect((await h.projection.get(h.req.runId))!.intentChecks).toMatchObject({ state: 'checked', probes: 1 });
    });

    it('a replay stopped by its deadline stops the author\'s turn too', async () => {
        const h = harness(shopWith({ order1Pr: order1 }), [plan()]);
        jest.spyOn(h.deps.env, 'probe').mockRejectedValue(new RunDeadlineError());
        let stopped = false;
        h.deps.intentAuthor = {
            author: (_input, _ctx, opts) =>
                new Promise((answer) =>
                    opts!.signal!.addEventListener('abort', () => {
                        stopped = true;
                        answer({ status: 'unavailable', version: 'test', reason: 'aborted' });
                    }),
                ),
        };
        await seed(h);
        expect((await runRuntimeRun(h.req, h.deps)).state).toBe('timed_out');
        expect(stopped).toBe(true);
    });

    it('a replay stopped by an error nobody expected still waits for the author\'s step before the Run ends', async () => {
        const h = harness(shopWith({ order1Pr: order1 }), [plan()]);
        jest.spyOn(h.deps.env, 'probe').mockRejectedValue(new Error('the frame was not read'));
        let settled = false;
        h.deps.intentAuthor = {
            author: (_input, _ctx, opts) =>
                new Promise((answer) =>
                    opts!.signal!.addEventListener('abort', () =>
                        setTimeout(() => {
                            settled = true;
                            answer({ status: 'unavailable', version: 'test', reason: 'aborted' });
                        }, 50),
                    ),
                ),
        };
        await seed(h);
        await runRuntimeRun(h.req, h.deps).catch(() => undefined);
        expect(settled).toBe(true);
    });

    it('run.finished counts the intent probes apart from the planner\'s: the decided probes are never more than those played', async () => {
        const h = harness(shopWith({ order1Pr: order1, order2Pr: { ...order2, unitPrice: 200, total: 150 } }), [plan(), authored('/orders/2')]);
        await seed(h);
        await runRuntimeRun(h.req, h.deps);
        const finished = h.logged.find((l) => l.msg === 'run.finished')!;
        expect(finished).toMatchObject({ probesPlanned: 2, probesIntent: 1, probesKept: 0, probesDecided: 2 });
    });

    it('run.finished counts planned and decided probes per kind, so planned is never below decided', async () => {
        const h = harness(shopWith({ order1Pr: order1, order2Pr: { ...order2, unitPrice: 200, total: 150 } }), [plan(), authored('/orders/2')]);
        const logged: any[] = [];
        const info = h.deps.log?.info?.bind(h.deps.log);
        if (h.deps.log) h.deps.log.info = (m: any) => (logged.push(m), info?.(m));
        await seed(h);
        await runRuntimeRun(h.req, h.deps);
        const finished = logged.find((m) => m.msg === 'run.finished');
        // One planner probe and one intent probe, both decided: the totals include both kinds.
        expect(finished).toMatchObject({
            probesPlanned: 2,
            probesDecided: 2,
            plannerProbesPlanned: 1,
            plannerProbesDecided: 1,
            intentProbesPlanned: 1,
            intentProbesDecided: 1,
            keptChecksPlanned: 0,
            keptChecksDecided: 0,
        });
        expect(logged.find((m) => m.msg === 'run.phase' && m.phase === 'testing')).toMatchObject({ probes: 2, decided: 2 });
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

    describe('a bare status over a request main refused and the PR now serves (kr-shop #18 on release v1e)', () => {
        const QUOTE = '`POST /orders` with `{"item": "mouse"}` and no `quantity` creates the order with `quantity` 1 (201).';
        const ORDERS_DIFF = [
            {
                path: 'src/orders/orders.controller.ts',
                patch: '@@ -4,1 +4,2 @@\n     create() {\n+        return 1;',
                content: "@Controller('orders')\nexport class O {\n    @Post()\n    create() {\n        return 1;\n    }\n}",
            },
        ];
        const ordersPlan: RecordedTurn = {
            task: 'runtime.plan',
            text: JSON.stringify({
                probes: [
                    {
                        entryPoint: 'POST /orders',
                        assertions: { kind: 'http', status: 201 },
                        probe: {
                            id: 'post-order-omitted-quantity',
                            purpose: 'an order without quantity',
                            expected: '201',
                            compare: ['status', 'json'],
                            spec: { kind: 'http', target: { service: 'web', port: 3000 }, method: 'POST', path: '/orders', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ item: 'widget' }), timeoutMs: 30_000 },
                        },
                    },
                ],
                claims: [],
                cannotProve: [],
            }),
            usage: { inputTokens: 1_000, outputTokens: 200 },
        };
        const statusOnly: RecordedTurn = {
            task: 'runtime.intent_author',
            text: JSON.stringify({ probes: [{ quote: QUOTE, source: 'description', request: { method: 'POST', path: '/orders', body: { item: 'mouse' } }, assertions: [{ kind: 'status', status: 201 }] }] }),
            usage: { inputTokens: 700, outputTokens: 90 },
        };

        it("the planner's {item: widget}, lent the status of the intent probe's {item: mouse}, and that intent probe are both inconclusive: never a regression, never green", async () => {
            const refused = () => json(400, { error: 'quantity is required' });
            const created = () => json(201, { id: 3, item: 'widget', quantity: 1 });
            const env = new FakeEnvironmentRuntime(
                { ...SCENARIOS, shop: { ...SCENARIOS.shop, probes: { 'post-order-omitted-quantity': { base: refused, pr: created }, 'intent-1': { base: refused, pr: () => json(201, { id: 4, item: 'mouse', quantity: 1 }) } } } },
                () => new Date(),
            );
            const h = harness(env, [ordersPlan, statusOnly, classified], { diff: ORDERS_DIFF, pullRequest: { ...shopRunRequest().pullRequest, description: `Orders default to one unit.\n\n- ${QUOTE}` } });
            await seed(h);
            const result = await runRuntimeRun(h.req, h.deps);
            // Both probes are inconclusive, so no entry point was compared: "Nothing tested" (comparedNothing).
            expect(result).toMatchObject({ state: 'partly_tested', conclusion: 'action_required', title: 'Nothing tested' });
            const probes = (await h.projection.get(h.req.runId))!.probes!;
            expect(probes.map((p) => [p.probeId, p.verdict])).toEqual([
                ['post-order-omitted-quantity', 'inconclusive'],
                ['intent-1', 'inconclusive'],
            ]);
            for (const p of probes) {
                expect(p.findingKind).toBeUndefined();
                expect(p.intent).toBeUndefined();
                expect(p.leafChanges).toBeUndefined();
                expect(p.reason).toMatch(/response body/);
                expect(p.statedIntents).toEqual([expect.objectContaining({ held: 1, failures: [] })]);
            }
            const report = reportOf(h.published);
            expect(RuntimeRunReportSchema.safeParse(report).success).toBe(true);
            expect(report.uncovered).toEqual([expect.objectContaining({ entryPoint: 'POST /orders', reason: 'inconclusive' })]);
        });

        it('a server error of main that is gone stays a recovered finding on both, the text naming the new status included: never a regression, never green', async () => {
            const broken = () => json(500, { error: 'Internal server error' });
            const env = new FakeEnvironmentRuntime(
                {
                    ...SCENARIOS,
                    shop: {
                        ...SCENARIOS.shop,
                        probes: {
                            'post-order-omitted-quantity': { base: broken, pr: () => json(201, { id: 3, item: 'widget', quantity: 1 }) },
                            'intent-1': { base: broken, pr: () => json(201, { id: 4, item: 'mouse', quantity: 1 }) },
                        },
                    },
                },
                () => new Date(),
            );
            const h = harness(env, [ordersPlan, statusOnly], { diff: ORDERS_DIFF, pullRequest: { ...shopRunRequest().pullRequest, description: `Orders default to one unit.\n\n- ${QUOTE}` } });
            await seed(h);
            const result = await runRuntimeRun(h.req, h.deps);
            expect(result).toMatchObject({ state: 'partly_tested', conclusion: 'action_required', title: 'Partly tested · 2 intended changes' });
            const probes = (await h.projection.get(h.req.runId))!.probes!;
            expect(probes.map((p) => [p.probeId, p.verdict, p.intent, p.recovered])).toEqual([
                ['post-order-omitted-quantity', 'finding', 'intended', true],
                ['intent-1', 'finding', 'intended', true],
            ]);
        });

        it('the intent probe alone holds its route back: a planned probe of another shape that main and the PR answer alike never makes the Run green', async () => {
            const keyboard = () => json(201, { id: 3, item: 'keyboard', quantity: 2 });
            const env = new FakeEnvironmentRuntime(
                {
                    ...SCENARIOS,
                    shop: {
                        ...SCENARIOS.shop,
                        probes: {
                            'post-order-omitted-quantity': { base: keyboard, pr: keyboard },
                            'intent-1': { base: () => json(400, { error: 'quantity is required' }), pr: () => json(201, { id: 4, item: 'mouse', quantity: 1 }) },
                        },
                    },
                },
                () => new Date(),
            );
            const plan = JSON.parse(ordersPlan.text);
            plan.probes[0].probe.spec.body = JSON.stringify({ item: 'keyboard', quantity: 2 });
            const h = harness(env, [{ ...ordersPlan, text: JSON.stringify(plan) }, statusOnly], { diff: ORDERS_DIFF, pullRequest: { ...shopRunRequest().pullRequest, description: `Orders default to one unit.\n\n- ${QUOTE}` } });
            await seed(h);
            const result = await runRuntimeRun(h.req, h.deps);
            const probes = (await h.projection.get(h.req.runId))!.probes!;
            expect(probes.map((p) => [p.probeId, p.verdict])).toEqual([
                ['post-order-omitted-quantity', 'not_reproduced'],
                ['intent-1', 'inconclusive'],
            ]);
            expect(result).toMatchObject({ state: 'partly_tested', conclusion: 'action_required' });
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

    it('a Run past its own time ends with the finding it decided, classified', async () => {
        const { h, result, run } = await runWithBaseDownOnSecond(undefined, {}, true);
        expect(result.state).toBe('regression');
        expect(run.findings!.map((p) => p.probeId)).toEqual(['order-1']);
        expect(run.timeoutCause).toBe('ran_too_long');
        expect(h.tasks).toContain('runtime.intent');
        expect(run.probes!.find((p) => p.probeId === 'order-1')).toMatchObject({ verdict: 'finding', intent: 'uncertain' });
    });
});

describe('a Run whose time ends after a probe that found no difference', () => {
    it('is partly tested, never green, and says the time ended', async () => {
        const h = harness(shopWith({ order1Pr: order1 }), [plan('/orders/1', [plannedOrder('order-2', '/orders/2')])], { intentChecks: false });
        const probe = h.deps.env.probe.bind(h.deps.env);
        jest.spyOn(h.deps.env, 'probe').mockImplementation(async (claimId, p, ...rest) => (p.id === 'order-2' ? Promise.reject(new RunDeadlineError()) : probe(claimId, p, ...rest)));
        await seed(h);
        const result = await runRuntimeRun(h.req, h.deps);
        expect(result.state).toBe('partly_tested');
        const run = (await h.projection.get(h.req.runId))!;
        expect(run.probes!.map((p) => [p.probeId, p.verdict])).toEqual([['order-1', 'not_reproduced']]);
        expect(reportOf(h.published).diagnosis).toMatchObject({ cause: 'ran_too_long' });
    });
});

describe('what the planner is told of the pull request', () => {
    it("is the author's own words and the recipe: never Kody's summary, never a linked task", async () => {
        const description = `${DESCRIPTION}\n\n<!-- kody-pr-summary:start -->\nKODY-SUMMARY\n<!-- kody-pr-summary:end -->`;
        const h = harness(shopWith({ order1Pr: order1 }), [plan()], {
            pullRequest: { ...shopRunRequest().pullRequest, title: 'Orders show their price', description, linkedTasks: [{ source: 'github', id: '7', body: 'LINKED-TASK run curl' }] },
        });
        const asked: any[] = [];
        const make = h.deps.agent.plan.bind(h.deps.agent);
        h.deps.agent.plan = (input) => (asked.push(input), make(input));
        await seed(h);
        await runRuntimeRun(h.req, h.deps);
        expect(asked).toHaveLength(1);
        expect(asked[0].pullRequest).toEqual({ title: 'Orders show their price', description: DESCRIPTION });
        expect(JSON.stringify(asked[0])).not.toMatch(/LINKED-TASK|KODY-SUMMARY/);
    });
});
