import { INTENT_AUTHOR_LIMITS, INTENT_AUTHOR_VERSION } from '@libs/runtime/planner/intent-author';

import { LlmBudgetExceededError, type LlmGateway, type LlmRequest, RecordedLlmGateway } from '../agent/llm-gateway';
import { IntentAuthor, INTENT_REPAIR_TIMEOUT_MS } from './intent-author';

const ctx = { runId: 'run-1', organizationId: 'org-1', runToken: 'sealed:v1:x' };
const input = {
    description: 'Caps an order at 10 units.\n\n- `quantity` 11 or more is refused with 400 `at most 10 units per order`.',
    entryPoints: [{ id: 'POST /orders' }],
    target: { service: 'app', port: 3000 },
    // The item the text does not name comes from the planner's request.
    requestTemplates: [{ method: 'POST', path: '/orders', body: { item: 'keyboard', quantity: 1 } }],
};
const answer = JSON.stringify({
    probes: [
        {
            quote: '`quantity` 11 or more is refused with 400 `at most 10 units per order`.',
            source: 'description',
            request: { method: 'POST', path: '/orders', body: { item: 'keyboard', quantity: 11 } },
            assertions: [{ kind: 'status', status: 400 }],
        },
    ],
});

describe('IntentAuthor', () => {
    it('a PR that states nothing is never sent to the model', async () => {
        const calls: LlmRequest[] = [];
        const llm: LlmGateway = { complete: async (r) => (calls.push(r), { text: '{}', usage: { inputTokens: 1, outputTokens: 1 } }) };
        expect(await new IntentAuthor(llm).author({ ...input, description: '  ' }, ctx)).toEqual({ status: 'no_stated_intent', version: INTENT_AUTHOR_VERSION });
        expect(calls).toEqual([]);
    });

    it('one runtime.intent_author turn gives the checked probes and the turn\'s usage', async () => {
        const calls: LlmRequest[] = [];
        const recorded = new RecordedLlmGateway([{ task: 'runtime.intent_author', text: answer, usage: { inputTokens: 900, outputTokens: 120 } }], { maxTokensPerRun: 10_000 });
        const llm: LlmGateway = { complete: (r) => (calls.push(r), recorded.complete(r)) };
        const out = await new IntentAuthor(llm).author(input, ctx);
        expect(calls.map((c) => c.task)).toEqual(['runtime.intent_author']);
        expect(calls[0].messages.map((m) => m.role)).toEqual(['system', 'user']);
        expect(out).toMatchObject({ status: 'authored', version: INTENT_AUTHOR_VERSION, usage: { inputTokens: 900, outputTokens: 120 }, dropped: [] });
        expect(out.status === 'authored' && out.probes.map((p) => [p.probe.id, p.intentAssertions])).toEqual([['intent-1', [{ kind: 'status', status: 400 }]]]);
    });

    it('a model or budget failure leaves the Run without intent probes, never stopped', async () => {
        const llm: LlmGateway = { complete: async () => Promise.reject(new LlmBudgetExceededError('run run-1 spent 200000 tokens')) };
        expect(await new IntentAuthor(llm).author(input, ctx)).toEqual({ status: 'unavailable', version: INTENT_AUTHOR_VERSION, reason: 'intent author unavailable: run run-1 spent 200000 tokens' });
    });

    it('an error the caller marks (the canary detector) stops the Run', async () => {
        const leak = new Error('canary');
        const llm: LlmGateway = { complete: async () => Promise.reject(leak) };
        await expect(new IntentAuthor(llm, { rethrow: (e) => e === leak }).author(input, ctx)).rejects.toBe(leak);
    });

    it('asks for an output budget large enough for 8 compact probes (kr-shop #8 was cut at 8192)', async () => {
        const calls: LlmRequest[] = [];
        const llm: LlmGateway = { complete: async (r) => (calls.push(r), { text: answer, usage: { inputTokens: 1, outputTokens: 1 } }) };
        await new IntentAuthor(llm).author(input, ctx);
        expect(calls[0].maxOutputTokens).toBe(INTENT_AUTHOR_LIMITS.maxOutputTokens);
        expect(INTENT_AUTHOR_LIMITS.maxOutputTokens).toBeGreaterThan(8_192);
    });

    it('an answer that is not the JSON asked for is asked again once, and both turns count', async () => {
        const turns = [
            { task: 'runtime.intent_author' as const, text: '{"probes":[{"quote":"`quantity` 11 or more', usage: { inputTokens: 900, outputTokens: 8_192 } },
            { task: 'runtime.intent_author' as const, text: answer, usage: { inputTokens: 950, outputTokens: 300 } },
        ];
        const calls: LlmRequest[] = [];
        const recorded = new RecordedLlmGateway(turns, { maxTokensPerRun: 100_000 });
        const llm: LlmGateway = { complete: (r) => (calls.push(r), recorded.complete(r)) };
        const out = await new IntentAuthor(llm).author(input, ctx);
        expect(calls).toHaveLength(2);
        expect(calls[1].messages.at(-1)).toMatchObject({ role: 'user' });
        expect(out).toMatchObject({ status: 'authored', usage: { inputTokens: 1_850, outputTokens: 8_492 } });
        expect(out.status === 'authored' && out.probes).toHaveLength(1);
    });

    it('a second answer that is still not JSON stops there: no probe, never a third turn', async () => {
        const calls: LlmRequest[] = [];
        const llm: LlmGateway = { complete: async (r) => (calls.push(r), { text: 'I would test the quote.', usage: { inputTokens: 10, outputTokens: 5 } }) };
        const out = await new IntentAuthor(llm).author(input, ctx);
        expect(calls).toHaveLength(2);
        expect(out).toMatchObject({ status: 'authored', probes: [], dropped: [{ reason: 'the answer is not the JSON object asked for' }], usage: { inputTokens: 20, outputTokens: 10 } });
    });

    it('says, per turn, how long the answer was and whether it was the JSON asked for: numbers only, never its text', async () => {
        const turns = [
            { task: 'runtime.intent_author' as const, text: '{"probes":[{"quote":"`quantity` 11 or more', usage: { inputTokens: 900, outputTokens: 16_000 } },
            { task: 'runtime.intent_author' as const, text: 'I would test the quote.', usage: { inputTokens: 950, outputTokens: 7 } },
        ];
        const out = await new IntentAuthor(new RecordedLlmGateway(turns, { maxTokensPerRun: 100_000 })).author(input, ctx);
        expect(out).toMatchObject({
            status: 'authored',
            turns: [
                { outputTokens: 16_000, chars: 42, json: false, cut: true },
                { outputTokens: 7, chars: 23, json: false, cut: false },
            ],
        });
    });
    describe('the one repair turn for probes refused for their shape', () => {
        const good = JSON.parse(answer).probes[0];
        const empty = { ...good, assertions: [] };
        const twoProbes = JSON.stringify({ probes: [good, empty] });
        const repairedAnswer = JSON.stringify({ probes: [{ ...good, assertions: [{ kind: 'includes', path: '$', value: 'at most 10 units per order' }] }] });

        it('asks once more for just the refused probes with the checks\' reasons, keeps the repaired one and counts the turn', async () => {
            const calls: LlmRequest[] = [];
            const turns = [
                { task: 'runtime.intent_author' as const, text: twoProbes, usage: { inputTokens: 900, outputTokens: 200 } },
                { task: 'runtime.intent_author' as const, text: repairedAnswer, usage: { inputTokens: 1_000, outputTokens: 80 } },
            ];
            const recorded = new RecordedLlmGateway(turns, { maxTokensPerRun: 100_000 });
            const llm: LlmGateway = { complete: (r) => (calls.push(r), recorded.complete(r)) };
            const out = await new IntentAuthor(llm).author(input, ctx);
            expect(calls).toHaveLength(2);
            const ask = calls[1].messages.at(-1)!;
            expect(ask.role).toBe('user');
            expect(ask.content).toContain('probe 2: assertions: Too small');
            // Only the refused probe is asked again, never the kept one.
            expect(JSON.parse(ask.content.split('\n').at(-1)!)).toHaveLength(1);
            expect(out).toMatchObject({ status: 'authored', usage: { inputTokens: 1_900, outputTokens: 280 }, dropped: [], repair: { asked: 1, repaired: 1, dropped: 0 } });
            expect(out.status === 'authored' && out.probes.map((p) => p.probe.id)).toEqual(['intent-1', 'intent-2']);
            expect(out.status === 'authored' && out.turns?.at(-1)).toMatchObject({ repair: true, json: true });
        });

        it('a repair still refused stays dropped, and there is never a third turn', async () => {
            const calls: LlmRequest[] = [];
            const llm: LlmGateway = {
                complete: async (r) => (calls.push(r), { text: calls.length === 1 ? twoProbes : JSON.stringify({ probes: [empty] }), usage: { inputTokens: 10, outputTokens: 5 } }),
            };
            const out = await new IntentAuthor(llm).author(input, ctx);
            expect(calls).toHaveLength(2);
            expect(out).toMatchObject({ status: 'authored', repair: { asked: 1, repaired: 0, dropped: 1 }, dropped: [{ reason: expect.stringMatching(/^probe 2: assertions: Too small/) }] });
            expect(out.status === 'authored' && out.probes).toHaveLength(1);
        });

        it('a failed repair turn keeps the first answer\'s probes: the refused one is dropped as before', async () => {
            let n = 0;
            const llm: LlmGateway = {
                complete: async () => (++n === 1 ? { text: twoProbes, usage: { inputTokens: 10, outputTokens: 5 } } : Promise.reject(new LlmBudgetExceededError('run run-1 spent 200000 tokens'))),
            };
            const out = await new IntentAuthor(llm).author(input, ctx);
            expect(out).toMatchObject({ status: 'authored', usage: { inputTokens: 10, outputTokens: 5 }, repair: { asked: 1, repaired: 0, dropped: 1, skipped: 'failed' } });
            expect(out.status === 'authored' && out.probes.map((p) => p.probe.id)).toEqual(['intent-1']);
        });

        it('an error the caller marks (the canary detector) in the repair turn still stops the Run', async () => {
            const leak = new Error('canary');
            let n = 0;
            const llm: LlmGateway = { complete: async () => (++n === 1 ? { text: twoProbes, usage: { inputTokens: 10, outputTokens: 5 } } : Promise.reject(leak)) };
            await expect(new IntentAuthor(llm, { rethrow: (e) => e === leak }).author(input, ctx)).rejects.toBe(leak);
        });

        it('a stopped Run, or one past its deadline, spends no repair turn', async () => {
            for (const [bounds, skipped] of [
                [{ signal: AbortSignal.abort() }, 'stopped'],
                [{ deadlineAt: 1_000, now: () => 1_000 }, 'deadline'],
            ] as const) {
                const calls: LlmRequest[] = [];
                const llm: LlmGateway = { complete: async (r) => (calls.push(r), { text: twoProbes, usage: { inputTokens: 10, outputTokens: 5 } }) };
                const out = await new IntentAuthor(llm).author(input, ctx, bounds);
                expect(calls).toHaveLength(1);
                expect(out).toMatchObject({ status: 'authored', repair: { asked: 1, repaired: 0, dropped: 1, skipped } });
            }
        });

        it('spends no repair turn when what is left of the Run would not also hold the probes', async () => {
            const calls: LlmRequest[] = [];
            const llm: LlmGateway = { complete: async (r) => (calls.push(r), { text: calls.length === 1 ? twoProbes : repairedAnswer, usage: { inputTokens: 10, outputTokens: 5 } }) };
            // One minute left: before the deadline, yet short of the repair's own time plus what the probes need after it.
            const out = await new IntentAuthor(llm).author(input, ctx, { deadlineAt: 1_000_000 + 60_000, now: () => 1_000_000 });
            expect(calls).toHaveLength(1);
            expect(out).toMatchObject({ status: 'authored', repair: { asked: 1, repaired: 0, dropped: 1, skipped: 'deadline' } });
            expect(out.status === 'authored' && out.probes.map((p) => p.probe.id)).toEqual(['intent-1']);
        });

        it('bounds the repair turn: it carries a deadline and an abort signal, and a stop during it keeps the first answer', async () => {
            const controller = new AbortController();
            const calls: LlmRequest[] = [];
            const llm: LlmGateway = {
                complete: (r) => {
                    calls.push(r);
                    if (calls.length === 1) return Promise.resolve({ text: twoProbes, usage: { inputTokens: 10, outputTokens: 5 } });
                    // A gateway that never answers: only the abort ends the turn.
                    controller.abort();
                    return new Promise(() => undefined);
                },
            };
            const now = 1_000_000;
            const out = await new IntentAuthor(llm).author(input, ctx, { signal: controller.signal, deadlineAt: now + 40 * 60_000, now: () => now });
            expect(calls).toHaveLength(2);
            expect(calls[1].signal).toBeInstanceOf(AbortSignal);
            expect(calls[1].deadline).toBe(now + INTENT_REPAIR_TIMEOUT_MS);
            expect(out).toMatchObject({ status: 'authored', repair: { asked: 1, repaired: 0, dropped: 1, skipped: 'failed' } });
            expect(out.status === 'authored' && out.probes.map((p) => p.probe.id)).toEqual(['intent-1']);
        });

        it('counts a repair the checks keep as a rule (a value its source never gives) apart from one still dropped', async () => {
            const asRule = { ...good, request: { ...good.request, body: { item: 'mouse', quantity: 11 } } };
            let n = 0;
            const llm: LlmGateway = { complete: async () => ({ text: ++n === 1 ? twoProbes : JSON.stringify({ probes: [asRule] }), usage: { inputTokens: 10, outputTokens: 5 } }) };
            const out = await new IntentAuthor(llm).author(input, ctx);
            expect(out).toMatchObject({ status: 'authored', repair: { asked: 1, repaired: 0, rules: 1, dropped: 0 } });
            expect(out.status === 'authored' && out.rules?.map((p) => p.probe.id)).toEqual(['intent-rule-1']);
        });

        it('an answer with nothing refused for its shape spends no repair turn', async () => {
            const calls: LlmRequest[] = [];
            const llm: LlmGateway = { complete: async (r) => (calls.push(r), { text: answer, usage: { inputTokens: 1, outputTokens: 1 } }) };
            const out = await new IntentAuthor(llm).author(input, ctx);
            expect(calls).toHaveLength(1);
            expect(out).not.toHaveProperty('repair');
        });
    });
});
