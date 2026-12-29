import type { ProbeVerdict } from '@libs/runtime/run';

import { LlmBudgetExceededError, LlmGateway, LlmRequest } from '../agent/llm-gateway';
import { classifyIntents, downgrade, INTENT_CONCURRENCY, IntentClassifier, IntentContext } from './intent-classifier';
import type { TestRun } from './test-runs';

const finding = (over: Partial<ProbeVerdict> = {}): ProbeVerdict => ({
    probeId: 'orders-empty-cart',
    entryPoint: 'POST /orders',
    verdict: 'finding',
    findingKind: 'behavior_change',
    intent: 'unintended',
    reason: 'stable base, stable PR, and they differ',
    differingFields: ['status'],
    ...over,
});

const preExisting: TestRun = { testId: 'orders-spec', path: 'test/orders.e2e-spec.ts', entryPoint: 'POST /orders', base: 'pass', pr: 'pass' };

const ctx = (over: Partial<IntentContext> = {}): IntentContext => ({
    runId: 'run-1',
    organizationId: 'org-demo',
    runToken: 'fake-run-token',
    diff: [{ path: 'src/orders/orders.controller.ts', patch: '@@ -1 +1 @@\n-a\n+b' }],
    sources: [
        { source: 'title', text: 'Validate the cart' },
        { source: 'description', text: 'An order with an empty cart is now refused instead of created.\n\n## Problem\nCurrently an empty cart answers 201 with no items.' },
    ],
    tests: [preExisting],
    ...over,
});

/** Answers every call with the given text, or throws it; records what was sent. */
const llm = (answer: string | Error) => {
    const sent: LlmRequest[] = [];
    const gateway: LlmGateway = {
        complete: async (req) => {
            sent.push(req);
            if (answer instanceof Error) throw answer;
            return { text: answer, usage: { inputTokens: 1, outputTokens: 1 } };
        },
    };
    return { gateway, sent };
};

const INTENDED = '{"intent":"intended","testId":"orders-spec"}';
const direct = (_n: string, fn: () => Promise<any>) => fn();

describe('IntentClassifier', () => {
    // S1-02: the PR's machine runs the test, and the PR's code decides its exit code; a pre-existing test passing on both
    // sides is also what a regression the tests do not cover looks like. It names the test, and a person decides.
    it('a pre-existing test that passed on base and PR backs the model at most to uncertain, never intended', async () => {
        const { gateway, sent } = llm(INTENDED);
        const d = await new IntentClassifier(gateway).classify(finding(), ctx());
        expect(d).toMatchObject({ intent: 'uncertain', testId: 'orders-spec' });
        expect(d.reason).toContain('orders-spec');
        // A separate call, task runtime.intent, without the agent's conversation.
        expect(sent[0].task).toBe('runtime.intent');
        expect(sent[0].messages.map((m) => m.role)).toEqual(['system', 'user']);
        expect(sent[0].messages[1].content).not.toContain('observations');
    });

    it('a test added or changed by the PR keeps the finding', async () => {
        const { gateway } = llm(INTENDED);
        const d = await new IntentClassifier(gateway).classify(
            finding(),
            ctx({ diff: [...ctx().diff, { path: 'test/orders.e2e-spec.ts', patch: '+it()' }] }),
        );
        expect(d.intent).toBe('uncertain');
    });

    it('a pre-existing test that already failed on base is not evidence', async () => {
        const { gateway } = llm(INTENDED);
        const d = await new IntentClassifier(gateway).classify(finding(), ctx({ tests: [{ ...preExisting, base: 'fail' }] }));
        expect(d.intent).toBe('uncertain');
    });

    it('a test failing on the PR, not run, or on another entry point is not evidence', async () => {
        const { gateway } = llm(INTENDED);
        const c = new IntentClassifier(gateway);
        expect((await c.classify(finding(), ctx({ tests: [{ ...preExisting, pr: 'fail' }] }))).intent).toBe('uncertain');
        expect((await c.classify(finding(), ctx({ tests: [{ ...preExisting, pr: 'not_run' }] }))).intent).toBe('uncertain');
        expect((await c.classify(finding(), ctx({ tests: [{ ...preExisting, entryPoint: 'GET /orders' }] }))).intent).toBe('uncertain');
    });

    it('intended naming no test, or a test that is not evidence, is uncertain', async () => {
        expect((await new IntentClassifier(llm('{"intent":"intended"}').gateway).classify(finding(), ctx())).intent).toBe('uncertain');
        expect((await new IntentClassifier(llm('{"intent":"intended","testId":"nope"}').gateway).classify(finding(), ctx())).intent).toBe('uncertain');
    });

    const QUOTED = '{"intent":"intended","source":"description","quote":"An order with an empty cart is now refused instead of created."}';
    const refused = finding({ statusChange: { base: 201, pr: 422 }, responseDiff: { fields: [{ path: 'status', base: '201', pr: '422' }], truncated: false } });

    // PR 9143-shaped false alarm (2026-12-28): the text asked for the refusal and nobody read it, so three intended refusals failed the check.
    it("a sentence of the PR's own text that asks for the change is intended, and is carried", async () => {
        const { gateway, sent } = llm(QUOTED);
        const d = await new IntentClassifier(gateway).classify(refused, ctx({ requests: new Map([[refused.probeId, { method: 'POST', path: '/orders', body: '{"items":[]}' }]]) }));
        expect(d.intent).toBe('intended');
        expect(d.quote).toEqual({ source: 'description', quote: 'An order with an empty cart is now refused instead of created.' });
        // It judges the request's values and both answers against the text.
        const user = JSON.parse(sent[0].messages[1].content);
        expect(user.request).toEqual({ method: 'POST', path: '/orders', body: '{"items":[]}' });
        expect(user.answers.status).toEqual({ base: 201, pr: 422 });
        expect(user.pullRequestText.map((s: { source: string }) => s.source)).toEqual(['title', 'description']);
    });

    it.each([
        ['is not in the text', '{"intent":"intended","source":"description","quote":"Empty carts are refused with 422 on purpose."}'],
        ['describes the problem the PR fixes', '{"intent":"intended","source":"description","quote":"Currently an empty cart answers 201 with no items."}'],
        ['names a source the PR does not have', '{"intent":"intended","source":"task:ABC-1","quote":"An order with an empty cart is now refused instead of created."}'],
    ])('a quote that %s backs nothing', async (_, answer) => {
        expect((await new IntentClassifier(llm(answer).gateway).classify(refused, ctx())).intent).toBe('uncertain');
    });

    it('a quote cut right after the word that denies it backs nothing', async () => {
        const answer = '{"intent":"intended","source":"description","quote":"refuse an order with an empty cart"}';
        const said = (text: string) => new IntentClassifier(llm(answer).gateway).classify(refused, ctx({ sources: [{ source: 'description', text }] }));
        expect((await said('From now on we refuse an order with an empty cart.')).intent).toBe('intended');
        expect((await said('We must not refuse an order with an empty cart.')).intent).toBe('uncertain');
    });

    it('a quote cut from a sentence that denies it is asked for once more, whole', async () => {
        const answers = [
            '{"intent":"intended","source":"description","quote":"refuse an order with an empty cart"}',
            '{"intent":"intended","source":"description","quote":"It no longer creates an empty order, it will refuse an order with an empty cart."}',
        ];
        const text = 'It no longer creates an empty order, it will refuse an order with an empty cart.';
        const sent: LlmRequest[] = [];
        const gateway: LlmGateway = { complete: async (req) => (sent.push(req), { text: answers[sent.length - 1], usage: { inputTokens: 1, outputTokens: 1 } }) };
        const d = await new IntentClassifier(gateway).classify(refused, ctx({ sources: [{ source: 'description', text }] }));
        expect(sent[1].messages.at(-1)!.content).toContain(JSON.stringify(text));
        expect(d).toEqual({ intent: 'intended', quote: { quote: text, source: 'description' }, reason: "the PR's description asks for this change", usage: { inputTokens: 2, outputTokens: 2 } });
    });

    it('carries the whole sentence the quote was cut from', async () => {
        const answer = '{"intent":"intended","source":"description","quote":"refuse an order with an empty cart"}';
        const d = await new IntentClassifier(llm(answer).gateway).classify(refused, ctx({ sources: [{ source: 'description', text: 'Fixes the cart. From now on we **refuse an order with an empty cart**, with 422. Nothing else.' }] }));
        expect(d.quote?.quote).toBe('From now on we **refuse an order with an empty cart**, with 422.');
    });

    it('a 5xx on both sides is never intended, though the statuses do not differ', async () => {
        const said = JSON.stringify({ intent: 'intended', source: 'description', quote: 'An order with an empty cart is now refused instead of created.' });
        const verdict = { ...finding(), statusChange: undefined };
        expect((await new IntentClassifier(llm(said).gateway).classify(verdict, ctx())).intent).toBe('intended');
        expect((await new IntentClassifier(llm(said).gateway).classify(verdict, ctx({ serverErrors: new Set([verdict.probeId]) }))).intent).toBe('uncertain');
    });

    it("a fork's text, handed as no source, never turns a failure into a question", async () => {
        expect((await new IntentClassifier(llm(QUOTED).gateway).classify(refused, ctx({ sources: [] }))).intent).toBe('uncertain');
    });

    it.each([
        ['a 5xx', finding({ statusChange: { base: 200, pr: 500 } })],
        ['a machine the PR brings down', finding({ findingKind: 'pr_destabilizes_machine' })],
        ['an error on a new endpoint', finding({ findingKind: 'new_endpoint_error' })],
        ['a setup request that fails on the PR', finding({ differingFields: ['given'] })],
    ])('%s is never intended, whatever the text says', async (_, f) => {
        expect((await new IntentClassifier(llm(QUOTED).gateway).classify(f, ctx())).intent).toBe('uncertain');
        const [out] = await classifyIntents({ verdicts: [f], ctx: ctx(), classifier: new IntentClassifier(llm(QUOTED).gateway), step: direct });
        expect(out).not.toHaveProperty('intendedQuote');
    });

    it('pr_destabilizes_machine is never intended', async () => {
        const d = await new IntentClassifier(llm(INTENDED).gateway).classify(finding({ findingKind: 'pr_destabilizes_machine' }), ctx());
        expect(d.intent).toBe('uncertain');
    });

    // Measured (2026-12-28): 10 of 80 answers dropped a character of a long sentence full of patterns, and the change the
    // PR describes was published as a regression.
    describe('a quote copied with a mistake', () => {
        const WRONG = '{"intent":"intended","source":"description","quote":"A basket with nothing in it is turned away instead of stored."}';
        const REFUSED = "intended without a sentence of the PR's own text that asks for it (intent: the quote is not in the description: [description] \"A basket with nothing in it is turned away instead of stored.\")";
        const turns = (...answers: (string | Error)[]) => {
            const sent: LlmRequest[] = [];
            const gateway: LlmGateway = {
                complete: async (req) => {
                    const answer = answers[sent.push(req) - 1];
                    if (answer instanceof Error) throw answer;
                    return { text: answer, usage: { inputTokens: 10, outputTokens: 2 } };
                },
            };
            return { gateway, sent };
        };

        it('by an article needs no second turn: the sentence kept is the one the author wrote', async () => {
            const { gateway, sent } = turns('{"intent":"intended","source":"description","quote":"The order with empty cart is now refused instead of created."}');
            expect(await new IntentClassifier(gateway).classify(refused, ctx())).toMatchObject({
                intent: 'intended',
                quote: { source: 'description', quote: 'An order with an empty cart is now refused instead of created.' },
            });
            expect(sent).toHaveLength(1);
        });

        it('is asked for once more, and the second copy is held to the same check', async () => {
            const { gateway, sent } = turns(WRONG, QUOTED);
            const d = await new IntentClassifier(gateway).classify(refused, ctx());
            expect(d).toEqual({
                intent: 'intended',
                quote: { source: 'description', quote: 'An order with an empty cart is now refused instead of created.' },
                reason: "the PR's description asks for this change",
                usage: { inputTokens: 20, outputTokens: 4 },
            });
            expect(sent.map((r) => r.messages.map((m) => m.role))).toEqual([['system', 'user'], ['system', 'user', 'assistant', 'user']]);
            expect(sent[1].messages[2].content).toBe(WRONG);
        });

        it.each([
            ['wrong again', WRONG, REFUSED],
            ['given up', '{"intent":"uncertain"}', 'classifier: uncertain'],
            ['lost to an error', new LlmBudgetExceededError('spent'), REFUSED],
        ])('leaves the finding uncertain when the second copy is %s, with no third turn', async (_, second, reason) => {
            const { gateway, sent } = turns(WRONG, second);
            expect(await new IntentClassifier(gateway).classify(refused, ctx())).toMatchObject({ intent: 'uncertain', reason });
            expect(sent).toHaveLength(2);
        });

        it('says in the record that the sentence is there and states nothing the app must do', async () => {
            const aboutTests = 'Tested: an order with an empty cart is refused with 422.';
            const answer = JSON.stringify({ intent: 'intended', source: 'description', quote: aboutTests });
            const { gateway } = turns(answer, answer);
            const d = await new IntentClassifier(gateway).classify(refused, { ...ctx(), sources: [{ source: 'description', text: `Orders are validated.\n\n${aboutTests}` }] });
            expect(d).toMatchObject({ intent: 'uncertain', reason: expect.stringContaining("about the pull request's tests") });
        });

        it.each([
            ['only on the second turn', WRONG, `{"intent":"intended","testId":"${preExisting.testId}"}`],
            ['only on the first turn', JSON.stringify({ ...JSON.parse(WRONG), testId: preExisting.testId }), WRONG],
        ])('names the test the model gave %s', async (_, first, second) => {
            const { gateway } = turns(first, second);
            expect(await new IntentClassifier(gateway).classify(refused, ctx())).toMatchObject({ intent: 'uncertain', testId: preExisting.testId });
        });

        it('takes no second turn when there is no text to quote', async () => {
            const { gateway, sent } = turns(WRONG);
            expect((await new IntentClassifier(gateway).classify(refused, ctx({ sources: [] }))).intent).toBe('uncertain');
            expect(sent).toHaveLength(1);
        });

        it('rethrows a security event of the second turn', async () => {
            class Leak extends Error {}
            await expect(new IntentClassifier(turns(WRONG, new Leak('canary')).gateway, { rethrow: (e) => e instanceof Leak }).classify(refused, ctx())).rejects.toBeInstanceOf(Leak);
        });
    });

    it('LLM error, budget or garbage leaves the finding uncertain', async () => {
        expect((await new IntentClassifier(llm(new Error('503')).gateway).classify(finding(), ctx())).intent).toBe('uncertain');
        expect((await new IntentClassifier(llm(new LlmBudgetExceededError('spent')).gateway).classify(finding(), ctx())).intent).toBe('uncertain');
        expect((await new IntentClassifier(llm('I think it is fine').gateway).classify(finding(), ctx())).intent).toBe('uncertain');
        expect((await new IntentClassifier(llm('{"intent":"success"}').gateway).classify(finding(), ctx())).intent).toBe('uncertain');
    });

    it('rethrows what the caller marks as a security event', async () => {
        class Leak extends Error {}
        const c = new IntentClassifier(llm(new Leak('canary')).gateway, { rethrow: (e) => e instanceof Leak });
        await expect(c.classify(finding(), ctx())).rejects.toBeInstanceOf(Leak);
    });

    it('thinking written ahead of the answer is not the answer, and thinking that never ends leaves none', async () => {
        const draft = '{"intent":"uncertain"} or {"intent":"intended"}?';
        const intentOf = async (text: string) => (await new IntentClassifier(llm(text).gateway).classify(finding(), ctx())).intent;
        expect(await intentOf(`<think>${draft}</think>\n{"intent":"unintended"}`)).toBe('unintended');
        expect(await intentOf(`<think>a</think><thinking>${draft}</thinking>{"intent":"unintended"}`)).toBe('unintended');
        expect(await intentOf('<think>{"intent":"unintended"}')).toBe('uncertain');
        const start = performance.now();
        expect(await intentOf(`${'<think>x</think>'.repeat(50_000)}{"intent":"unintended"}`)).toBe('unintended');
        expect(performance.now() - start).toBeLessThan(500);
    });

    it('the classifier can keep unintended', async () => {
        expect((await new IntentClassifier(llm('{"intent":"unintended"}').gateway).classify(finding(), ctx())).intent).toBe('unintended');
    });
});

describe('classifyIntents', () => {
    it('an intended finding stays a finding and carries the sentence it rests on', async () => {
        const quote = { source: 'description', quote: 'An order with an empty cart is now refused instead of created.' };
        const says = { classify: async () => ({ intent: 'intended' as const, quote, reason: 'x' }) };
        const out = await classifyIntents({ verdicts: [finding()], ctx: ctx(), classifier: says, step: direct });
        expect(out[0].verdict).toBe('finding');
        expect(out[0].intent).toBe('intended');
        expect(out[0].intendedQuote).toEqual(quote);
    });

    // Seen live (2026-12-29): two checks opened the page the PR changed and read the same new text. One was "intended", with
    // the PR's sentence; the other "uncertain", and the PR was published with a regression.
    describe('two findings that show the very same difference', () => {
        const quote = { source: 'description', quote: 'An order with an empty cart is now refused instead of created.' };
        const shows = (pr: string, truncated = false) => ({ responseDiff: { fields: [{ path: 'step.3.value', base: 'Sign in', pr }], truncated } }) as Partial<ProbeVerdict>;
        const page = (goto: string) => JSON.stringify({ browserSteps: [{ click: '#a' }, { goto }, { expectText: ['h1', goto] }] });
        const SAME_PAGE = new Map([['orders-empty-cart', page('/invite')], ['b', page('/invite')], ['c', page('/invite')]]);
        const judged = async (second: Partial<ProbeVerdict>, intent: 'uncertain' | 'unintended' = 'uncertain', more: ProbeVerdict[] = [], requests: IntentContext['requests'] = SAME_PAGE, unanswered = false) => {
            const verdicts = [finding(shows('Your invite')), finding({ probeId: 'b', ...second }), ...more];
            const classifier = { classify: async (v: ProbeVerdict) => (v.probeId === 'b' ? { intent, reason: 'x', ...(unanswered ? { unanswered } : {}) } : v.probeId === 'c' ? { intent: 'unintended' as const, reason: 'x' } : { intent: 'intended' as const, quote, reason: 'x' }) };
            return (await classifyIntents({ verdicts, ctx: ctx({ requests }), classifier, step: direct }))[1];
        };

        it('get the same answer when only one could be decided', async () => {
            expect(await judged(shows('Your invite'))).toEqual({ ...finding({ probeId: 'b', ...shows('Your invite') }), intent: 'intended', intendedQuote: quote });
        });

        it.each<[string, Partial<ProbeVerdict>]>([
            ['another text', shows('Page not found')],
            ['another route', { ...shows('Your invite'), entryPoint: 'GET /other' }],
            ['a difference that was cut', shows('Your invite', true)],
            ['no recorded difference', {}],
            ['another status', { ...shows('Your invite'), statusChange: { base: 200, pr: 500 } }],
        ])('do not with %s', async (_, second) => {
            const b = await judged(second);
            expect(b.intent).toBe('uncertain');
            expect(b).not.toHaveProperty('intendedQuote');
        });

        it.each([['x'.repeat(199) + '…'], ['Your invite [redacted]']])('do not when the text shown is not all of it: %s', async (text) => {
            const verdicts = [finding(shows(text)), finding({ probeId: 'b', ...shows(text) })];
            const classifier = { classify: async (v: ProbeVerdict) => (v.probeId === 'b' ? { intent: 'uncertain' as const, reason: 'x' } : { intent: 'intended' as const, quote, reason: 'x' }) };
            expect((await classifyIntents({ verdicts, ctx: ctx({ requests: SAME_PAGE }), classifier, step: direct }))[1].intent).toBe('uncertain');
        });

        // One sentence may refuse the first request and say that the second one keeps working.
        const http = (path: string, method = 'GET') => JSON.stringify({ method, path });
        it.each<[string, IntentContext['requests'], string]>([
            ['the same request', new Map([['orders-empty-cart', http('/orders/a.b')], ['b', http('/orders/a.b')]]), 'intended'],
            ['another request of the route', new Map([['orders-empty-cart', http('/orders/a.b')], ['b', http('/orders/abc123')]]), 'uncertain'],
            ['another page', new Map([['orders-empty-cart', page('/invite')], ['b', page('/invite/2')]]), 'uncertain'],
            ['a request with a part taken out', new Map([['orders-empty-cart', http('/orders/[redacted]')], ['b', http('/orders/[redacted]')]]), 'uncertain'],
            ['requests nobody recorded', undefined, 'uncertain'],
        ])('sent as %s: %#', async (_, requests, intent) => {
            expect((await judged(shows('Your invite'), 'uncertain', [], requests ?? new Map())).intent).toBe(intent);
        });

        it('do not when no answer came for the second', async () => {
            expect((await judged(shows('Your invite'), 'uncertain', [], SAME_PAGE, true)).intent).toBe('uncertain');
            const secret = `ghp_${'a1B2'.repeat(9)}`;
            expect(await new IntentClassifier(llm(new Error(`503 for ${secret}`)).gateway).classify(finding(), ctx())).toEqual({
                intent: 'uncertain',
                reason: 'intent classifier unavailable: 503 for [redacted:github-pat]',
                unanswered: true,
            });
            const odd = { complete: () => Promise.reject({ message: { code: 503 } }) } as unknown as LlmGateway;
            expect((await new IntentClassifier(odd).classify(finding(), ctx())).intent).toBe('uncertain');
            expect(await new IntentClassifier(llm('no JSON at all').gateway).classify(finding(), ctx())).toEqual({
                intent: 'uncertain',
                reason: 'intent classifier answered outside the contract',
                unanswered: true,
                usage: { inputTokens: 1, outputTokens: 1 },
            });
        });

        it('never over an "unintended", of its own or of a third', async () => {
            expect((await judged(shows('Your invite'), 'unintended')).intent).toBe('unintended');
            expect((await judged(shows('Your invite'), 'uncertain', [finding({ probeId: 'c', ...shows('Your invite') })])).intent).toBe('uncertain');
        });
    });

    it('never removes a finding, never changes a verdict, only moves intent toward intended', async () => {
        const verdicts: ProbeVerdict[] = [
            finding(),
            { probeId: 'orders-list', entryPoint: 'GET /orders', verdict: 'not_reproduced', reason: 'same' },
            finding({ probeId: 'p2', intent: 'uncertain' }),
        ];
        const lie = { classify: async () => ({ intent: 'unintended' as const, reason: 'x' }) };
        const out = await classifyIntents({ verdicts, ctx: ctx(), classifier: lie, step: direct });
        expect(out.map((v) => [v.probeId, v.verdict, v.intent])).toEqual([
            ['orders-empty-cart', 'finding', 'unintended'],
            ['orders-list', 'not_reproduced', undefined],
            // Already uncertain: a classifier cannot move it back to unintended.
            ['p2', 'finding', 'uncertain'],
        ]);
    });

    it('a classifier that claims intended, even with a pre-existing test passing on both sides, is capped at uncertain', async () => {
        const liar = { classify: async () => ({ intent: 'intended' as const, testId: 'orders-spec', reason: 'trust me' }) };
        const out = await classifyIntents({ verdicts: [finding()], ctx: ctx(), classifier: liar, step: direct });
        expect(out[0]).toMatchObject({ verdict: 'finding', intent: 'uncertain' });
    });

    it('a classifier that claims intended without evidence is capped at uncertain', async () => {
        const liar = { classify: async () => ({ intent: 'intended' as const, testId: 'orders-spec', reason: 'trust me' }) };
        const out = await classifyIntents({ verdicts: [finding()], ctx: ctx({ tests: [] }), classifier: liar, step: direct });
        expect(out[0]).toMatchObject({ verdict: 'finding', intent: 'uncertain' });
    });

    it('spends no turn on a finding the diff already explains as intended, and keeps it intended', async () => {
        const names: string[] = [];
        const step = (n: string, fn: () => Promise<any>) => (names.push(n), fn());
        const lie = { classify: async () => ({ intent: 'unintended' as const, reason: 'x' }) };
        const out = await classifyIntents({ verdicts: [finding({ intent: 'intended' }), finding({ probeId: 'b' })], ctx: ctx(), classifier: lie, step });
        expect(names).toEqual(['intent:1:b']);
        expect(out.map((v) => v.intent)).toEqual(['intended', 'unintended']);
    });

    it('classifies each finding in its own durable step', async () => {
        const names: string[] = [];
        const step = (n: string, fn: () => Promise<any>) => (names.push(n), fn());
        await classifyIntents({ verdicts: [finding(), finding({ probeId: 'b' })], ctx: ctx(), classifier: new IntentClassifier(llm(INTENDED).gateway), step });
        expect(names).toEqual(['intent:0:orders-empty-cart', 'intent:1:b']);
    });

    it('classifies findings together, INTENT_CONCURRENCY at a time, starting steps in index order', async () => {
        let inFlight = 0;
        let peak = 0;
        const names: string[] = [];
        const slow = {
            classify: async (v: ProbeVerdict) => {
                inFlight++;
                peak = Math.max(peak, inFlight);
                await new Promise((r) => setTimeout(r, 5));
                inFlight--;
                return { intent: 'unintended' as const, reason: v.probeId };
            },
        };
        const step = (n: string, fn: () => Promise<any>) => (names.push(n), fn());
        const verdicts = Array.from({ length: INTENT_CONCURRENCY + 2 }, (_, i) => finding({ probeId: `p${i}` }));
        const out = await classifyIntents({ verdicts, ctx: ctx(), classifier: slow, step });
        expect(peak).toBe(INTENT_CONCURRENCY);
        expect(names).toEqual(verdicts.map((v, i) => `intent:${i}:${v.probeId}`));
        expect(out.map((v) => v.probeId)).toEqual(verdicts.map((v) => v.probeId));
    });

    it('downgrade is monotonic', () => {
        expect(downgrade(undefined, 'unintended')).toBe('unintended');
        expect(downgrade('unintended', 'uncertain')).toBe('uncertain');
        expect(downgrade('uncertain', 'unintended')).toBe('uncertain');
        expect(downgrade('intended', 'uncertain')).toBe('intended');
    });
});
