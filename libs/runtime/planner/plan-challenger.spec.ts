import type { AgentRunner } from '@libs/agent-harness/domain/contracts/agent.contract';
import { PLAN_CHALLENGE_LIMITS, planChallengePrompt, planGapsOf } from './plan-challenger';
import { planTests, SUBMIT_PLAN_TOOL, testPlannerSystemPrompt } from './test-planner.agent';

const RUN = '11111111-1111-4111-8111-111111111111';
const http = (id: string, path = '/orders') => ({
    entryPoint: 'GET /orders',
    probe: { id, purpose: 'lists the orders', expected: 'the orders', compare: ['status', 'json'], spec: { kind: 'http', target: { service: 'app', port: 3000 }, method: 'GET', path, timeoutMs: 30_000 } },
});
const GAP = { probeId: 'orders', risk: 'the list is empty on both sides', scenario: 'create a cancelled order first, then list' };
const repo = { list: async () => [], read: async () => null, exists: async () => false } as any;
const step = (content: string) => ({ index: 0, message: { role: 'assistant', content }, usage: { inputTokens: 1_000, outputTokens: 100 } });

/** The planner submits `plans` in order and stops when one is accepted; the second reader answers `says` (an Error: its turn fails). */
async function play(plans: unknown[], says: string | Error, over: { live?: boolean; maxTokensPerRun?: number } = {}) {
    const outputs: string[] = [];
    const asked: string[] = [];
    const events: any[] = [];
    const runner = {
        run: async (spec: any, input: any) => {
            if (spec.id.endsWith('-challenger')) {
                asked.push(input.prompt);
                if (says instanceof Error) throw says;
                return { status: 'completed', steps: [step(says)], usage: { inputTokens: 1_000, outputTokens: 100 }, trace: [] };
            }
            const submit = spec.tools.list().find((t: any) => t.name === SUBMIT_PLAN_TOOL);
            // As the harness runs a step: every policy first (the stop policy decides whether the second reader fits).
            for (const policy of spec.policies) policy.prepareStep?.({ stepNumber: 0, maxSteps: spec.maxSteps, steps: [], messages: [] });
            for (const plan of plans) {
                const out = await submit.execute(plan, {});
                outputs.push(out.output);
                if (!out.isError) break;
            }
            return { status: 'completed', steps: [step('')], usage: { inputTokens: 5_000, outputTokens: 500 }, trace: [] };
        },
    } as unknown as AgentRunner;
    const live = over.live === false ? {} : { live: { exec: async () => [], rehearse: async () => [{ probeId: 'orders', request: 'GET /orders', status: 200, bodyStart: '[]', doubts: [] }], ...(over.maxTokensPerRun ? { maxTokensPerRun: over.maxTokensPerRun } : {}) } as any };
    const answer = await planTests(
        { runner, base: repo, head: repo, ...live },
        { runId: RUN, organizationId: 'org-a', repositoryName: 'r', baseSha: 'a'.repeat(40), onTool: (e) => events.push(e), request: { runId: RUN, round: 0, entryPoints: [{ id: 'GET /orders', kind: 'http_route' }], changedPaths: ['src/a.ts'], diff: '+ filter', targets: [{ service: 'app', port: 3000, kind: 'http' }], execLeft: 0, observations: [] } as any },
    );
    return { answer, outputs, asked, events, ids: answer.status === 'planned' ? answer.plan.probes.map((p) => p.probe.id) : [] };
}

describe('the second reader of a live plan', () => {
    it('sends its questions back once, and the plan submitted after them stands', async () => {
        const r = await play([{ probes: [http('orders')] }, { probes: [http('orders'), http('cancelled', '/orders?status=cancelled')] }], JSON.stringify({ gaps: [GAP] }));
        expect(r.outputs[0]).toContain('create a cancelled order first');
        expect(r.outputs[1]).toBe('Accepted.');
        expect(r.ids).toEqual(['orders', 'cancelled']);
        expect(r.asked).toHaveLength(1);
        expect(r.asked[0]).toContain('"bodyStart":"[]"');
        // Its turn is paid by the same Run, so it is counted with the planner's.
        expect(r.answer.usage).toEqual({ inputTokens: 6_000, outputTokens: 600 });
    });

    it('never costs the plan it questioned: a refused try after it leaves the one before standing', async () => {
        const broken = { probes: [{ ...http('orders'), probe: { id: 'x' } }] };
        const r = await play([{ probes: [http('orders')] }, broken, broken, broken], JSON.stringify({ gaps: [GAP] }));
        expect(r.ids).toEqual(['orders']);
        expect(r.answer).toMatchObject({ status: 'planned', rejected: [] });
    });

    it.each([
        ['finds no gap', '{"gaps":[]}', undefined],
        ['answers prose', 'The plan looks fine to me.', 'not_json'],
        ['answers broken JSON', '{"gaps": nope}', 'not_json'],
        ['answers JSON with no list', '{"ok":true}', 'no_gaps_list'],
        ['fails', new Error('model down'), 'turn_failed'],
    ])('accepts the plan as it is when the reader %s, and the trace says which', async (_, says, reason) => {
        const r = await play([{ probes: [http('orders')] }], says as string | Error);
        expect(r.outputs).toEqual(['Accepted.']);
        const told = r.events.find((e) => e.tool === 'challenge_plan');
        expect(told).toMatchObject({ isError: reason !== undefined });
        expect(told.reason).toBe(reason);
        // The cause is a closed word, never what the model or its provider said.
        expect(JSON.stringify(told)).not.toContain('model down');
    });

    it('is not asked without a live machine, for a plan with no probe, or with no room left to fix one', async () => {
        const gaps = JSON.stringify({ gaps: [GAP] });
        expect((await play([{ probes: [http('orders')] }], gaps, { live: false })).asked).toEqual([]);
        // No room by the stop policy's projection of the turn and the fix after it (challengeRoom): skipped, and told.
        // 2k is under the reader's reply alone (CHALLENGE_REPLY_TOKENS): no turn of it fits.
        const tight = await play([{ probes: [http('orders')] }], gaps, { maxTokensPerRun: 2_000 });
        expect(tight.asked).toEqual([]);
        expect(tight.events.filter((e) => e.tool === 'challenge_plan')).toEqual([expect.objectContaining({ isError: false, reason: 'no_room' })]);
        const none = { probes: [], cannotProve: ['GET /orders: only a job'], cannotProveCauses: [{ entryPoint: 'GET /orders', cause: 'job_only' }] };
        expect((await play([none, none], gaps)).asked).toEqual([]);
    });
});

describe('planGapsOf', () => {
    it('keeps only gaps with a scenario, drops an unknown probe id and caps the list', () => {
        const many = Array.from({ length: 6 }, () => ({ ...GAP, probeId: 'other' }));
        expect(planGapsOf(`\`\`\`json\n${JSON.stringify({ gaps: [{ risk: 'more coverage' }, GAP] })}\n\`\`\``, ['orders'])).toEqual([GAP]);
        const kept = planGapsOf(JSON.stringify({ gaps: many }), ['orders'])!;
        expect(kept).toHaveLength(PLAN_CHALLENGE_LIMITS.gaps);
        expect(kept[0]).not.toHaveProperty('probeId');
        expect(planGapsOf('{"gaps": nope}', [])).toBeUndefined();
        // Reasoning written in the text is no answer: closed, what comes after it is read; never closed, nothing is.
        const draft = JSON.stringify({ gaps: [{ risk: 'a draft', scenario: 'dropped' }] });
        expect(planGapsOf(`<think>${draft}</think>${JSON.stringify({ gaps: [GAP] })}`, ['orders'])).toEqual([GAP]);
        expect(planGapsOf(`<think>${draft}`, ['orders'])).toBeUndefined();
        expect(planGapsOf(`<thinking>${draft}</thinking>`, ['orders'])).toBeUndefined();
        expect(planGapsOf('null', [])).toBeUndefined();
    });
});

it('masks a token of the diff before the second reader sees it', () => {
    const token = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789';
    expect(planChallengePrompt({ diff: `+ key = "${token}"`, changedPaths: ['a'] }, { probes: [], cannotProve: [] }, [])).not.toContain(token);
});

it('asks the risk questions in every mode', () => {
    for (const mode of ['rounds', 'live', 'secret'] as const) expect(testPlannerSystemPrompt(['src/a.ts'], mode)).toContain('which inputs did the old one catch that the new one does not');
});
