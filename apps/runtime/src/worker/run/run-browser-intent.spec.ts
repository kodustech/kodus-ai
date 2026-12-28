import { FakeEnvironmentRuntime, type FakeEnvironment } from '@libs/runtime/environment';

import { shopRunRequest } from '../../e2e/fixtures';
import { SCENARIOS } from '../../fake-cell/scenarios';
import shopTurns from '../agent/fixtures/shop-orders.json';
import type { RecordedTurn } from '../agent/llm-gateway';
import { runRuntimeRun } from './run-orchestrator';
import { inMemoryRunDeps } from './testing';

// Browser intent checks in a Run (docs/runtime/intent-oracle.md "Browser
// intent checks"), kr-shop #50 on the dev VM: "The orders page shows each
// order's status." The planner's browser probe on `/` reads `#orders`, which
// differs between main and the PR; the description's page check makes it a
// described change, and only that.

const SENTENCE = "The orders page shows each order's status.";
const MAIN_LIST = 'keyboard × 2\nmonitor × 1';
const PR_LIST = 'keyboard × 2 · paid\nmonitor × 1 · pending';

const DIFF = [
    {
        path: 'public/app.js',
        patch: "@@ -4,1 +4,2 @@\n     row(o) {\n+        return o.status;",
        content: "export function row(o) {\n    return o.status;\n}",
    },
];

const browserAnswer = (list: string, heading = 'Orders') => ({
    browser: {
        network: [],
        console: [],
        steps: [
            { index: 0, kind: 'goto', ok: true, startMs: 0, endMs: 100 },
            { index: 1, kind: 'expectText', ok: true, startMs: 100, endMs: 120, value: heading },
            { index: 2, kind: 'expectText', ok: true, startMs: 120, endMs: 140, value: list },
        ],
    },
});

function shopWith(pr: { list: string; heading?: string }): FakeEnvironmentRuntime {
    const shop: FakeEnvironment = {
        ...SCENARIOS.shop,
        probes: { 'orders-page': { base: () => browserAnswer(MAIN_LIST) as any, pr: () => browserAnswer(pr.list, pr.heading) as any } },
    };
    return new FakeEnvironmentRuntime({ ...SCENARIOS, shop }, () => new Date());
}

const plan: RecordedTurn = {
    task: 'runtime.plan',
    text: JSON.stringify({
        probes: [
            {
                entryPoint: 'unmapped',
                probe: {
                    id: 'orders-page',
                    purpose: "the orders page draws each order's status beside its item and quantity",
                    expected: 'the orders list',
                    compare: ['pixels'],
                    spec: { kind: 'browser', steps: [{ goto: '/' }, { expectText: ['h1', 'Orders'] }, { expectText: ['#orders', 'keyboard'] }], viewport: { width: 1280, height: 720 }, timeoutMs: 30_000 },
                },
            },
        ],
        claims: [],
        cannotProve: [],
    }),
    usage: { inputTokens: 1_000, outputTokens: 200 },
};
const authored = (source = 'description'): RecordedTurn => ({
    task: 'runtime.intent_author',
    text: JSON.stringify({ probes: [], pages: [{ quote: SENTENCE, source, page: '/', assertions: [{ kind: 'eachLineIncludes', selector: '#orders', anyOf: ['pending', 'paid', 'shipped'] }] }] }),
    usage: { inputTokens: 700, outputTokens: 90 },
});
const classified: RecordedTurn = { task: 'runtime.intent', text: '{"intent":"unintended"}', usage: { inputTokens: 600, outputTokens: 10 } };

async function runWith(env: FakeEnvironmentRuntime, turns: RecordedTurn[], description = `Adds a status to the orders list.\n\n${SENTENCE}`) {
    const h = inMemoryRunDeps({ env, turns: [shopTurns[0] as RecordedTurn, ...turns] });
    const req = shopRunRequest({ diff: DIFF, pullRequest: { ...shopRunRequest().pullRequest, description } });
    const inputs: string[] = [];
    const complete = h.llm.complete.bind(h.llm);
    h.llm.complete = (r) => (r.task === 'runtime.intent_author' && inputs.push(r.messages[1].content), complete(r));
    await h.projection.upsert(req.runId, {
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
    const result = await runRuntimeRun(req, h.deps);
    const probe = (await h.projection.get(req.runId))!.probes!.find((p) => p.probeId === 'orders-page')!;
    return { result, probe, inputs };
}

describe('browser intent checks in a Run', () => {
    it("kr-shop #50: the orders list the description says shows a status, and nothing else, differs: a described change", async () => {
        const { probe, inputs } = await runWith(shopWith({ list: PR_LIST }), [plan, authored(), classified]);
        expect(inputs[0]).toContain('"pageTemplates":[{"page":"/","selectors":["h1","#orders"]}]');
        expect(probe).toMatchObject({ verdict: 'described_change', statedIntents: [{ probeId: 'intent-page-1', quote: SENTENCE, source: 'description', held: 1, failures: [] }] });
    });

    it('the heading changed too, which the sentence does not describe: it stays a regression', async () => {
        const { probe } = await runWith(shopWith({ list: PR_LIST, heading: 'My orders' }), [plan, authored(), classified]);
        expect(probe.verdict).toBe('finding');
    });

    it('the PR page shows no status: a regression, and the report says the PR does not do what it says', async () => {
        const { probe, result } = await runWith(shopWith({ list: 'keyboard × 2 ·\nmonitor × 1 ·' }), [plan, authored(), classified]);
        expect(probe.verdict).toBe('finding');
        expect(result).toMatchObject({ state: 'regression', title: '1 regression · 1 not what the PR describes' });
        expect(probe.statedIntents).toEqual([expect.objectContaining({ quote: SENTENCE, request: 'page /', failures: [expect.objectContaining({ received: 'keyboard × 2 ·' })] })]);
    });

    it("kr-shop #52: the description has only Kody's summary: every difference stays a regression", async () => {
        const summary = `<!-- kody-pr-summary:start -->\n${SENTENCE}\n<!-- kody-pr-summary:end -->`;
        const { probe } = await runWith(shopWith({ list: PR_LIST }), [plan, authored('kody-summary'), classified], summary);
        expect(probe.verdict).toBe('finding');
        expect(probe.statedIntents).toBeUndefined();
    });
});
