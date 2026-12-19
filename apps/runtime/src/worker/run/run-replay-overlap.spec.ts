import { FakeEnvironmentRuntime, type FakeEnvironment } from '@libs/runtime/environment';

import { shopRunRequest } from '../../e2e/fixtures';
import { SCENARIOS } from '../../fake-cell/scenarios';
import shopTurns from '../agent/fixtures/shop-orders.json';
import type { RecordedTurn } from '../agent/llm-gateway';
import { runRuntimeRun } from './run-orchestrator';
import { inMemoryRunDeps } from './testing';

// A Run's planned probes on base and PR: while one probe's gate asks one side
// again, the other side starts the next probe's rounds instead of waiting
// (replay.ts replaySequence). Each probe keeps its own rounds and verdict.

const json = (status: number, body: unknown) => ({ http: { status, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } });
const order1 = { id: 1, item: 'keyboard', quantity: 2 };
const order2 = { id: 2, item: 'monitor', quantity: 1 };

const plannedOrder = (id: string, path: string) => ({
    entryPoint: 'GET /orders/:id',
    assertions: { kind: 'http', status: 200 },
    probe: { id, purpose: id, expected: '200', compare: ['status', 'json'], spec: { kind: 'http', target: { service: 'web', port: 3000 }, method: 'GET', path, timeoutMs: 30_000 } },
});
const plan: RecordedTurn = {
    task: 'runtime.plan',
    text: JSON.stringify({ probes: [plannedOrder('order-1', '/orders/1'), plannedOrder('order-2', '/orders/2')], claims: [], cannotProve: [] }),
    usage: { inputTokens: 1_000, outputTokens: 200 },
};
const classified: RecordedTurn = { task: 'runtime.intent', text: '{"intent":"unintended"}', usage: { inputTokens: 600, outputTokens: 10 } };

/** Both orders gain a field on the PR: each probe is a finding after base twice and the PR twice. */
function shopWithTotals(delay?: { side: 'base' | 'pr'; ms: number }): FakeEnvironmentRuntime {
    const shop: FakeEnvironment = {
        ...SCENARIOS.shop,
        probes: {
            'order-1': { base: () => json(200, order1), pr: () => json(200, { ...order1, total: 100 }) },
            'order-2': { base: () => json(200, order2), pr: () => json(200, { ...order2, total: 200 }) },
        },
    };
    const env = new FakeEnvironmentRuntime({ ...SCENARIOS, shop }, () => new Date());
    if (delay) {
        const sideOf = new Map<string, string>();
        const acquire = env.acquire.bind(env);
        env.acquire = async (request, ...rest) => {
            const out = await acquire(request, ...rest);
            if ('claimId' in out) sideOf.set(out.claimId, request.ref.side);
            return out;
        };
        const reset = env.reset.bind(env);
        env.reset = async (claimId, ...rest) => {
            if (sideOf.get(claimId) === delay.side) await new Promise((r) => setTimeout(r, delay.ms));
            return reset(claimId, ...rest);
        };
    }
    return env;
}

describe("a Run's probes replayed side by side", () => {
    it('re-executed from its checkpoints, asks the same steps in the same order and runs none again, whichever side is slower', async () => {
        const order = async (slow: 'base' | 'pr') => {
            const h = inMemoryRunDeps({ env: shopWithTotals({ side: slow, ms: 5 }), turns: [shopTurns[0] as RecordedTurn, plan, classified, classified] });
            const req = shopRunRequest({ intentChecks: false });
            // As DBOS records a step: its output, or the error it threw (replayed as thrown).
            const recorded = new Map<string, { out: unknown } | { error: unknown }>();
            const step = h.deps.step;
            let asked: string[] = [];
            let ran = 0;
            h.deps.step = async (name, fn) => {
                asked.push(name);
                const seen = recorded.get(name);
                if (seen) {
                    if ('error' in seen) throw seen.error;
                    return structuredClone(seen.out) as never;
                }
                ran++;
                try {
                    const out = await step(name, fn);
                    recorded.set(name, { out: structuredClone(out) });
                    return out;
                } catch (error) {
                    recorded.set(name, { error });
                    throw error;
                }
            };
            const first = await runRuntimeRun(req, h.deps);
            const firstIds = asked;
            asked = [];
            ran = 0;
            const again = await runRuntimeRun(req, h.deps);
            expect(again.state).toBe(first.state);
            expect(asked).toEqual(firstIds);
            expect(ran).toBe(0);
            return firstIds.filter((n) => n.startsWith('probe:'));
        };
        expect(await order('base')).toEqual(await order('pr'));
    });

    it('starts the next probe on the base while the PR repeats a difference, and decides each probe on its own rounds', async () => {
        const h = inMemoryRunDeps({ env: shopWithTotals(), turns: [shopTurns[0] as RecordedTurn, plan, classified, classified] });
        const req = shopRunRequest({ intentChecks: false });
        const rounds: string[] = [];
        let active = 0;
        let waves = 0;
        const step = h.deps.step;
        h.deps.step = (name, fn) => {
            if (!name.startsWith('probe:')) return step(name, fn);
            rounds.push(name);
            if (active++ === 0) waves++;
            return step(name, fn).finally(() => active--);
        };
        const result = await runRuntimeRun(req, h.deps);

        expect(result.state).toBe('regression');
        // One probe after the other took six rounds of wall time: base and PR, base alone, PR alone, twice.
        expect(rounds).toEqual([
            'probe:0:order-1:base:1',
            'probe:0:order-1:pr:1',
            'probe:0:order-1:base:2',
            'probe:1:order-2:pr:1',
            'probe:1:order-2:base:1',
            'probe:0:order-1:pr:2',
            'probe:1:order-2:base:2',
            'probe:1:order-2:pr:2',
        ]);
        expect(waves).toBe(5);
        const probes = (await h.projection.get(req.runId))!.probes!;
        for (const id of ['order-1', 'order-2']) {
            const p = probes.find((x) => x.probeId === id)!;
            expect(p.verdict).toBe('finding');
            expect(p.baseStepIds).toHaveLength(2);
            expect(p.prStepIds).toHaveLength(2);
        }
    });
});
