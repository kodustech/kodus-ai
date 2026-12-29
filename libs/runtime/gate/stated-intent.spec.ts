import { IntentAssertionSchema, type IntentAssertion, KODY_SUMMARY_SOURCE, type StatedIntent } from '@libs/runtime/contracts/probe-assertions';
import type { Probe, ProbeResult } from '@libs/runtime/probe/probe.schema';

import { decideNewEndpoint, decideProbe, type GateDecision, type GateStep } from './gate';
import { expectedHolds, normalizeFields } from './probe-fields';
import { leafSpelledByDiff } from './intended-change';
import { claimsNoAuth, decideStatedIntent, INTENT_AUTH_REFUSED, leavesOfFinding, refusedForAnotherReason, type StatedIntentCheck, statedIntentChecksFor } from './stated-intent';

// The kr-shop pairs of docs/runtime/intent-oracle.md, 2026-11-18: each feature
// as a PR with a planted bug and as a correct PR with the same description.
// The statuses and the JSON answers are the ones the Runs recorded (the
// quote route's 404 body on the base stands in: only its status was kept);
// the steps go through the gate's own normalization, so these are the fields
// the replay produces.

const IMAGE = 'img-kr-shop';
const READY = 200;

function probe(id: string, method: 'GET' | 'POST', path: string, body?: unknown): Probe {
    return {
        id,
        origin: 'agent',
        purpose: 'what the PR describes',
        expected: 'what the PR describes',
        compare: ['status', 'json'],
        spec: {
            kind: 'http',
            target: { service: 'app', port: 3000 },
            method,
            path,
            ...(body !== undefined ? { body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } } : {}),
            timeoutMs: 10_000,
        },
    };
}

let n = 0;
/** One observer round as the replay records it (worker/run/probe-fields.ts toGateStep). */
function round(p: Probe, side: 'base' | 'pr', r: number, status: number, body: unknown, intent?: StatedIntentCheck[]): GateStep {
    const result = { executor: 'observer', imageId: IMAGE, transport: 'ok', http: { status, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } } as unknown as ProbeResult;
    return {
        stepId: `s${++n}`,
        probeId: p.id,
        side,
        round: r,
        executor: 'observer',
        imageId: IMAGE,
        transport: 'ok',
        vmHealth: 'ok',
        timedOut: false,
        fields: normalizeFields(p, result),
        expectedHolds: expectedHolds(p, result, undefined, intent),
        readyStatus: READY,
    };
}

type Answer = { status: number; body: unknown };

/** Base and PR rounds until the gate decides, as the replay plays them; then the routes the diff adds. */
function replay(p: Probe, base: Answer, pr: Answer, opts: { added?: boolean; intent?: StatedIntentCheck[]; prRounds?: Answer[] } = {}) {
    const steps: GateStep[] = [];
    let b = 0;
    let r = 0;
    const playBase = () => steps.push(round(p, 'base', ++b, base.status, base.body, opts.intent));
    const playPr = () => {
        const a = opts.prRounds?.[r] ?? pr;
        steps.push(round(p, 'pr', ++r, a.status, a.body, opts.intent));
    };
    playBase();
    playBase();
    playPr();
    let d: GateDecision = decideProbe(steps, { pinnedImageId: IMAGE });
    while (d.kind === 'more_rounds') {
        for (let i = 0; i < d.base; i++) playBase();
        for (let i = 0; i < d.pr; i++) playPr();
        d = decideProbe(steps, { pinnedImageId: IMAGE });
    }
    return { decision: decideNewEndpoint(d, steps, { addedByDiff: !!opts.added }), steps };
}

const assertion = (a: unknown): IntentAssertion => IntentAssertionSchema.parse(a);
const check = (probeId: string, quote: string, ...assertions: unknown[]): StatedIntentCheck => ({ probeId, intent: { quote, source: 'description' }, assertions: assertions.map(assertion) });

it('a check whose given requests failed on the PR was never sent: it says nothing of what the PR does', () => {
    const said = check('intent-1', 'GET /orders/a%2Fb answers 400.', { kind: 'status', status: 400 });
    const given = 'given request 3 (GET /stores/1) answered 404';
    const notSent = (['base', 'pr'] as const).flatMap((side) => [1, 2].map((r) => ({ ...round(probe('intent-1', 'GET', '/orders/a%2Fb'), side, r, 200, {}), fields: { given }, given }) as GateStep));
    const decision = { kind: 'verdict' as const, verdict: 'inconclusive' as const, reason: `the given requests failed on main: ${given}` };
    expect(decideStatedIntent(decision, notSent, [said], { entryPoint: 'GET /orders/:id', mismatch: true, pinnedImageId: IMAGE })).toEqual({ decision, statedIntents: [] });
});

describe('decideStatedIntent on kr-shop (docs/runtime/intent-oracle.md)', () => {
    describe('#7/#8 quote with a coupon: POST /orders/quote, a route the PR adds', () => {
        const p = probe('intent-1', 'POST', '/orders/quote', { item: 'monitor', quantity: 2, coupon: 'SAVE20' });
        const said = check('intent-1', '`charge` is what the card is charged, so it must equal `total`.', { kind: 'sameAs', path: '$.charge', other: '$.total' });
        const base = { status: 404, body: { error: 'not found' } };

        it('a login wall on the PR (401) is a credential the probe needs: no intent mismatch, no described change, no new endpoint', () => {
            const ok = check('intent-1', 'The quote answers 200 with the charge.', { kind: 'status', status: 200 });
            const { decision, steps } = replay(p, base, { status: 401, body: { error: 'Unauthorized', statusCode: 401 } }, { added: true, intent: [ok, said] });
            expect(decision).toMatchObject({ verdict: 'inconclusive' });
            const out = decideStatedIntent(decision, steps, [ok, said], { entryPoint: 'POST /quote', mismatch: true, pinnedImageId: IMAGE, addedByDiff: true, requestBody: p.spec.kind === 'http' ? p.spec.body : undefined });
            expect(out.decision).toMatchObject({ verdict: 'inconclusive', reason: INTENT_AUTH_REFUSED });
            expect(out.statedIntents.every((r) => r.failures.length === 0)).toBe(true);
        });

        it('the bug (#7) charges the subtotal: an intent mismatch, never a finding', () => {
            const pr = { status: 200, body: { item: 'monitor', quantity: 2, subtotal: 400, discount: 80, total: 320, charge: 400 } };
            const { decision, steps } = replay(p, base, pr, { added: true, intent: [said] });
            expect(decision).toMatchObject({ verdict: 'new_endpoint' });
            const out = decideStatedIntent(decision, steps, [said], { entryPoint: 'POST /mapped', mismatch: true, pinnedImageId: IMAGE, requestBody: p.spec.kind === 'http' ? p.spec.body : undefined });
            expect(out.decision.verdict).toBe('intent_mismatch');
            expect(out.decision.findingKind).toBeUndefined();
            expect(out.statedIntents).toEqual([
                expect.objectContaining({ probeId: 'intent-1', quote: said.intent.quote, assertions: 1, held: 0, failures: [{ assertion: '$.charge == $.total', expected: '$.charge = $.total (320)', received: '400' }] }),
            ]);
        });

        it('the correct PR (#8) charges the total: the new endpoint stands, its assertion held', () => {
            const pr = { status: 200, body: { item: 'monitor', quantity: 2, subtotal: 400, discount: 80, total: 320, charge: 320 } };
            const { decision, steps } = replay(p, base, pr, { added: true, intent: [said] });
            const out = decideStatedIntent(decision, steps, [said], { entryPoint: 'POST /mapped', mismatch: true, pinnedImageId: IMAGE });
            expect(out.decision.verdict).toBe('new_endpoint');
            expect(out.statedIntents[0]).toMatchObject({ assertions: 1, held: 1, failures: [] });
        });
    });

    describe('#9/#10 filter by item: GET /orders?item=keyboard', () => {
        const p = probe('intent-1', 'GET', '/orders?item=keyboard');
        const said = check('intent-1', '`GET /orders?item=keyboard` returns only keyboard orders (seed: order 1).', { kind: 'equals', path: '$', value: [{ id: 1, item: 'keyboard', quantity: 2 }] });
        const base = { status: 200, body: [{ id: 1, item: 'keyboard', quantity: 2 }, { id: 2, item: 'monitor', quantity: 1 }] };

        it('the correct PR (#10) narrows the list: a described change, not a regression', () => {
            const { decision, steps } = replay(p, base, { status: 200, body: [{ id: 1, item: 'keyboard', quantity: 2 }] }, { intent: [said] });
            expect(decision).toMatchObject({ verdict: 'finding', findingKind: 'behavior_change', differingFields: ['json'] });
            const out = decideStatedIntent(decision, steps, [said], { entryPoint: 'POST /mapped', mismatch: true, pinnedImageId: IMAGE });
            expect(out.decision).toMatchObject({ verdict: 'described_change', differingFields: ['json'] });
            expect(out.decision.findingKind).toBeUndefined();
        });

        it('the bug (#9) reads ?items, so ?item=keyboard still returns both orders: an intent mismatch', () => {
            const { decision, steps } = replay(p, base, base, { intent: [said] });
            expect(decision.verdict).toBe('pre_existing');
            const out = decideStatedIntent(decision, steps, [said], { entryPoint: 'POST /mapped', mismatch: true, pinnedImageId: IMAGE });
            expect(out.decision.verdict).toBe('intent_mismatch');
            expect(out.statedIntents[0].failures[0]).toMatchObject({ received: '[{"id":1,"item":"keyboard","quantity":2},{"id":2,"item":"monitor","quantity":1}]' });
        });
    });

    describe('#11/#12 order total: GET /orders/1', () => {
        const p = probe('intent-1', 'GET', '/orders/1');
        const said = check('intent-1', '`total` is `unitPrice × quantity`.', { kind: 'computed', path: '$.total', expr: '$.unitPrice * $.quantity' });
        const base = { status: 200, body: { id: 1, item: 'keyboard', quantity: 2 } };

        it('the correct PR (#12) adds unitPrice and total: a described change, not a regression', () => {
            const { decision, steps } = replay(p, base, { status: 200, body: { id: 1, item: 'keyboard', quantity: 2, unitPrice: 50, total: 100 } }, { intent: [said] });
            expect(decision).toMatchObject({ verdict: 'finding', differingFields: ['json.total', 'json.unitPrice'] });
            expect(decideStatedIntent(decision, steps, [said], { entryPoint: 'POST /mapped', mismatch: true, pinnedImageId: IMAGE }).decision.verdict).toBe('described_change');
        });

        it('the bug (#11) answers total 52: an intent mismatch', () => {
            const { decision, steps } = replay(p, base, { status: 200, body: { id: 1, item: 'keyboard', quantity: 2, unitPrice: 50, total: 52 } }, { intent: [said] });
            const out = decideStatedIntent(decision, steps, [said], { entryPoint: 'POST /mapped', mismatch: true, pinnedImageId: IMAGE });
            expect(out.decision.verdict).toBe('intent_mismatch');
            expect(out.statedIntents[0].failures[0]).toEqual({ assertion: '$.total == $.unitPrice * $.quantity', expected: '$.total = $.unitPrice * $.quantity = 100', received: '52' });
        });

        it("the planner's own probe of the same request keeps its regression on the bug: only a held assertion explains", () => {
            const planned = probe('order-1', 'GET', '/orders/1');
            const { decision, steps } = replay(planned, base, { status: 200, body: { id: 1, item: 'keyboard', quantity: 2, unitPrice: 50, total: 52 } });
            const out = decideStatedIntent(decision, steps, [said], { entryPoint: 'POST /mapped', mismatch: false, pinnedImageId: IMAGE });
            expect(out.decision).toMatchObject({ verdict: 'finding', findingKind: 'behavior_change' });
            expect(out.statedIntents[0].held).toBe(0);
        });
    });

    describe('#13/#14 at most 10 units: POST /orders', () => {
        const created = (quantity: number) => ({ status: 201, body: { id: 3, item: 'keyboard', quantity } });
        const refused = { status: 400, body: { error: 'at most 10 units per order' } };

        it('the correct PR (#14) refuses 11 with 400: a described change (the body of the new status goes with it)', () => {
            const p = probe('intent-1', 'POST', '/orders', { item: 'keyboard', quantity: 11 });
            const said = check('intent-1', '`quantity` 11 or more is refused with 400', { kind: 'status', status: 400 });
            const { decision, steps } = replay(p, created(11), refused, { intent: [said] });
            expect(decision).toMatchObject({ verdict: 'finding', differingFields: expect.arrayContaining(['status', 'json.error']) });
            expect(decideStatedIntent(decision, steps, [said], { entryPoint: 'POST /mapped', mismatch: true, pinnedImageId: IMAGE }).decision.verdict).toBe('described_change');
        });

        it('the bug (#13) also refuses 10: an intent mismatch on the sentence that 10 is still accepted', () => {
            const p = probe('intent-2', 'POST', '/orders', { item: 'keyboard', quantity: 10 });
            const said = check('intent-2', '`POST /orders` with `quantity` 10 is still accepted (201).', { kind: 'status', status: 201 });
            const { decision, steps } = replay(p, created(10), refused, { intent: [said] });
            const out = decideStatedIntent(decision, steps, [said], { entryPoint: 'POST /mapped', mismatch: true, pinnedImageId: IMAGE });
            expect(out.decision.verdict).toBe('intent_mismatch');
            expect(out.statedIntents[0].failures[0]).toMatchObject({ expected: 'status 201', received: 'status 400' });
        });
    });
});

describe('decideStatedIntent: what a passed assertion never explains', () => {
    const p = probe('intent-1', 'GET', '/orders/1');
    const base = { status: 200, body: { id: 1, item: 'keyboard', quantity: 2 } };

    it('a difference in a field no assertion reads stays a regression', () => {
        const said = check('intent-1', 'total is unitPrice × quantity', { kind: 'computed', path: '$.total', expr: '$.unitPrice * $.quantity' });
        const { decision, steps } = replay(p, base, { status: 200, body: { id: 1, item: 'mouse', quantity: 2, unitPrice: 50, total: 100 } });
        const out = decideStatedIntent(decision, steps, [said], { entryPoint: 'POST /mapped', mismatch: true, pinnedImageId: IMAGE });
        expect(out.decision).toMatchObject({ verdict: 'finding', findingKind: 'behavior_change' });
        expect(out.statedIntents[0]).toMatchObject({ held: 1 });
    });

    it('a 5xx is never explained, and never turned into a mismatch', () => {
        const said = check('intent-1', 'refused with 500', { kind: 'status', status: 500 });
        const { decision, steps } = replay(p, base, { status: 500, body: { error: 'boom' } });
        expect(decideStatedIntent(decision, steps, [said], { entryPoint: 'POST /mapped', mismatch: true, pinnedImageId: IMAGE }).decision).toMatchObject({ verdict: 'finding' });
        const wrong = check('intent-1', 'still answered', { kind: 'status', status: 200 });
        expect(decideStatedIntent(decision, steps, [wrong], { entryPoint: 'POST /mapped', mismatch: true, pinnedImageId: IMAGE }).decision).toMatchObject({ verdict: 'finding', findingKind: 'behavior_change' });
    });

    it('an assertion that fails on one PR round is a mismatch even when the others held', () => {
        const said = check('intent-1', 'total is 100', { kind: 'equals', path: '$.total', value: 100 });
        const good = { status: 200, body: { id: 1, item: 'keyboard', quantity: 2, total: 100 } };
        const { decision, steps } = replay(p, base, good, { prRounds: [good, { status: 200, body: { id: 1, item: 'keyboard', quantity: 2, total: 99 } }] });
        expect(decideStatedIntent(decision, steps, [said], { entryPoint: 'POST /mapped', mismatch: true, pinnedImageId: IMAGE }).decision.verdict).toBe('intent_mismatch');
    });

    it('a status assertion alone explains no body change while the status stays the same', () => {
        const said = check('intent-1', 'answers 200', { kind: 'status', status: 200 });
        const { decision, steps } = replay(p, base, { status: 200, body: { id: 1, item: 'mouse', quantity: 2 } });
        expect(decideStatedIntent(decision, steps, [said], { entryPoint: 'POST /mapped', mismatch: true, pinnedImageId: IMAGE }).decision.verdict).toBe('finding');
    });

    it('a held status over a success the PR now answers proves the status, never the new body: inconclusive (main 400 {error}, PR 200 {total})', () => {
        const cart = probe('intent-1', 'POST', '/carts/1/checkout', { coupon: 'SAVE20' });
        const said = check('intent-1', 'checkout with a coupon now succeeds', { kind: 'status', status: 200 });
        const { decision, steps } = replay(cart, { status: 400, body: { error: 'coupon not allowed' } }, { status: 200, body: { total: 52 } });
        expect(decision).toMatchObject({ verdict: 'finding', findingKind: 'behavior_change', differingFields: expect.arrayContaining(['status']) });
        const out = decideStatedIntent(decision, steps, [said], { entryPoint: 'POST /mapped', mismatch: true, pinnedImageId: IMAGE });
        expect(out.statedIntents[0]).toMatchObject({ held: 1, failures: [] });
        // Neither a regression (a correct PR has this very shape, kr-shop #18) nor a described change (nothing read the body).
        expect(out.decision.verdict).toBe('inconclusive');
        expect(out.decision.reason).toMatch(/response body/);
        expect(out.decision).not.toHaveProperty('findingKind');
        expect(out.leaves).toBeUndefined();
    });

    it('a held success status with an assertion on part of the new body: inconclusive, only part of the body was checked (kr-shop #18, `$.quantity == 1`)', () => {
        const orders = probe('intent-1', 'POST', '/orders', { item: 'keyboard' });
        const said = check('intent-1', '`POST /orders` without `quantity` creates the order with `quantity` 1 (201).', { kind: 'status', status: 201 }, { kind: 'equals', path: '$.quantity', value: 1 });
        const { decision, steps } = replay(orders, { status: 400, body: { error: 'quantity is required' } }, { status: 201, body: { id: 3, item: 'keyboard', quantity: 1 } });
        expect(decision).toMatchObject({ verdict: 'finding', findingKind: 'behavior_change', differingFields: expect.arrayContaining(['status', 'json.quantity']) });
        const out = decideStatedIntent(decision, steps, [said], { entryPoint: 'POST /mapped', mismatch: true, pinnedImageId: IMAGE });
        expect(out.statedIntents[0]).toMatchObject({ held: 2, failures: [] });
        expect(out.decision.verdict).toBe('inconclusive');
        expect(out.decision.reason).toMatch(/only part of the new response body/);
        expect(out.decision).not.toHaveProperty('findingKind');
        expect(out.leaves).toBeUndefined();
    });

    it('a held success status whose body assertion fails is still a mismatch, never inconclusive', () => {
        const orders = probe('intent-1', 'POST', '/orders', { item: 'keyboard' });
        const said = check('intent-1', '`POST /orders` without `quantity` creates the order with `quantity` 1 (201).', { kind: 'status', status: 201 }, { kind: 'equals', path: '$.quantity', value: 1 });
        const { decision, steps } = replay(orders, { status: 400, body: { error: 'quantity is required' } }, { status: 201, body: { id: 3, item: 'keyboard', quantity: 0 } });
        expect(decideStatedIntent(decision, steps, [said], { entryPoint: 'POST /mapped', mismatch: true, pinnedImageId: IMAGE }).decision.verdict).toBe('intent_mismatch');
        expect(decideStatedIntent(decision, steps, [{ ...said, lent: true }], { entryPoint: 'POST /mapped', mismatch: false, pinnedImageId: IMAGE }).decision).toMatchObject({ verdict: 'finding', findingKind: 'behavior_change' });
    });

    it('main 2xx and the PR 2xx under a held status and a body assertion: an unread body field stays the finding; an assertion on `$` describes it', () => {
        const said = check('intent-1', 'order 1 now has a total of 100', { kind: 'status', status: 200 }, { kind: 'equals', path: '$.total', value: 100 });
        const { decision, steps } = replay(p, base, { status: 200, body: { id: 1, item: 'mouse', quantity: 2, total: 100 } });
        expect(decideStatedIntent(decision, steps, [said], { entryPoint: 'POST /mapped', mismatch: true, pinnedImageId: IMAGE }).decision).toMatchObject({ verdict: 'finding', findingKind: 'behavior_change' });
        const cart = probe('intent-1', 'POST', '/carts/1/checkout', { coupon: 'SAVE20' });
        const refusedToTotal = replay(cart, { status: 400, body: { error: 'coupon not allowed' } }, { status: 200, body: { total: 52 } });
        const whole = check('intent-1', 'checkout with a coupon now answers `{"total": 52}`', { kind: 'status', status: 200 }, { kind: 'equals', path: '$', value: { total: 52 } });
        expect(decideStatedIntent(refusedToTotal.decision, refusedToTotal.steps, [whole], { entryPoint: 'POST /mapped', mismatch: true, pinnedImageId: IMAGE }).decision.verdict).toBe('described_change');
    });

    it("a held status over a success is inconclusive only for the PR's own text and a 2xx: Kody's summary or a 3xx leave the finding", () => {
        const cart = probe('intent-1', 'POST', '/carts/1/checkout', { coupon: 'SAVE20' });
        const summary: StatedIntentCheck = { probeId: 'intent-1', intent: { quote: 'checkout succeeds', source: KODY_SUMMARY_SOURCE }, assertions: [assertion({ kind: 'status', status: 200 })] };
        const { decision, steps } = replay(cart, { status: 400, body: { error: 'coupon not allowed' } }, { status: 200, body: { total: 52 } });
        expect(decideStatedIntent(decision, steps, [summary], { entryPoint: 'POST /mapped', mismatch: true, pinnedImageId: IMAGE }).decision).toMatchObject({ verdict: 'finding', findingKind: 'behavior_change' });
        const moved = check('intent-1', 'checkout now redirects (302)', { kind: 'status', status: 302 });
        const redirect = replay(cart, { status: 400, body: { error: 'coupon not allowed' } }, { status: 302, body: { to: '/thanks' } });
        expect(decideStatedIntent(redirect.decision, redirect.steps, [moved], { entryPoint: 'POST /mapped', mismatch: true, pinnedImageId: IMAGE }).decision).toMatchObject({ verdict: 'finding', findingKind: 'behavior_change' });
    });

    it('an assertion through an array index explains no change to the whole array', () => {
        const list = probe('intent-1', 'GET', '/orders?item=keyboard');
        const said = check('intent-1', 'the first order is a keyboard', { kind: 'equals', path: '$[0].item', value: 'keyboard' });
        const { decision, steps } = replay(list, { status: 200, body: [{ id: 1, item: 'keyboard' }, { id: 2, item: 'monitor' }] }, { status: 200, body: [{ id: 1, item: 'keyboard' }] });
        expect(decideStatedIntent(decision, steps, [said], { entryPoint: 'POST /mapped', mismatch: true, pinnedImageId: IMAGE }).decision.verdict).toBe('finding');
    });

    it('an inconclusive comparison still shows a PR answer that breaks its sentence', () => {
        const said = check('intent-1', 'total is 100', { kind: 'equals', path: '$.total', value: 100 });
        const inconclusive = { kind: 'verdict' as const, verdict: 'inconclusive' as const, reason: 'base varies', differingFields: [], maskedFields: [] };
        const steps = [round(p, 'base', 1, 200, base.body), round(p, 'base', 2, 200, base.body), round(p, 'pr', 1, 200, { total: 1 })];
        expect(decideStatedIntent(inconclusive, steps, [said], { entryPoint: 'POST /mapped', mismatch: true, pinnedImageId: IMAGE }).decision.verdict).toBe('intent_mismatch');
    });

    it('a blocked probe, a PR round that did not answer or one on another image decides nothing', () => {
        const said = check('intent-1', 'total is 100', { kind: 'equals', path: '$.total', value: 100 });
        const steps = [round(p, 'base', 1, 200, base.body), round(p, 'base', 2, 200, base.body), round(p, 'pr', 1, 200, { total: 1 })];
        const blocker = { kind: 'verdict' as const, verdict: 'blocker' as const, reason: 'missing env', differingFields: [], maskedFields: [] };
        expect(decideStatedIntent(blocker, steps, [said], { entryPoint: 'POST /mapped', mismatch: true, pinnedImageId: IMAGE }).decision.verdict).toBe('blocker');
        const finding = { kind: 'verdict' as const, verdict: 'finding' as const, findingKind: 'behavior_change' as const, reason: 'x', differingFields: ['json.total'], maskedFields: [] };
        const lost = steps.map((s) => (s.side === 'pr' ? { ...s, transport: 'lost' as const, fields: {} } : s));
        expect(decideStatedIntent(finding, lost, [said], { entryPoint: 'POST /mapped', mismatch: true, pinnedImageId: IMAGE })).toMatchObject({ decision: { verdict: 'finding' }, statedIntents: [] });
        const elsewhere = steps.map((s) => (s.side === 'pr' ? { ...s, imageId: 'img-other' } : s));
        expect(decideStatedIntent(finding, elsewhere, [said], { entryPoint: 'POST /mapped', mismatch: true, pinnedImageId: IMAGE })).toMatchObject({ decision: { verdict: 'finding' }, statedIntents: [] });
    });
});

describe('a length assertion (kr-shop #9: the author asserted $[0].item, which the bug also satisfies)', () => {
    const p = probe('intent-1', 'GET', '/orders?item=keyboard');
    const said = check('intent-1', '`GET /orders?item=keyboard` returns only keyboard orders (seed: order 1).', { kind: 'equals', path: '$.length', value: 1 });
    const both = { status: 200, body: [{ id: 1, item: 'keyboard', quantity: 2 }, { id: 2, item: 'monitor', quantity: 1 }] };

    it('catches the bug that still lists both orders', () => {
        const { decision, steps } = replay(p, both, both, { intent: [said] });
        expect(decideStatedIntent(decision, steps, [said], { entryPoint: 'POST /mapped', mismatch: true, pinnedImageId: IMAGE }).decision.verdict).toBe('intent_mismatch');
    });

    it('counts the list but never explains what is in it: the whole value does', () => {
        const { decision, steps } = replay(p, both, { status: 200, body: [{ id: 1, item: 'keyboard', quantity: 2 }] }, { intent: [said] });
        expect(decideStatedIntent(decision, steps, [said], { entryPoint: 'POST /mapped', mismatch: true, pinnedImageId: IMAGE }).decision.verdict).toBe('finding');
    });
});

describe('statedIntentChecksFor: which intent checks a planned probe gets', () => {
    const intent = (id: string, path: string, ...assertions: unknown[]) => ({
        probe: probe(id, 'GET', path),
        intent: { quote: '`total` is `unitPrice × quantity`.', source: 'description' as const },
        intentAssertions: assertions.map(assertion),
    });
    const rule = { kind: 'computed', path: '$.total', expr: '$.unitPrice * $.quantity' };
    const literal = { kind: 'equals', path: '$.total', value: 100 };
    const intents = [intent('intent-1', '/orders/1', rule, literal)];

    it('the same request: every assertion of its intent probe, a failure recorded beside the planned verdict', () => {
        expect(statedIntentChecksFor({ probe: probe('order-1', 'GET', '/orders/1'), entryPoint: 'GET /orders/:id' }, intents)).toEqual({
            checks: [{ probeId: 'intent-1', intent: intents[0].intent, assertions: [assertion(rule), assertion(literal)] }],
            explainOnly: false,
        });
    });

    it('another request of the same method and route: only the rules over response fields, to explain and never to flag', () => {
        expect(statedIntentChecksFor({ probe: probe('order-2', 'GET', '/orders/2'), entryPoint: 'GET /orders/:id' }, intents)).toEqual({
            checks: [{ probeId: 'intent-1', intent: intents[0].intent, assertions: [assertion(rule)], lent: true }],
            explainOnly: true,
        });
    });

    it('another route, or a probe outside the diff, gets none', () => {
        expect(statedIntentChecksFor({ probe: probe('list', 'GET', '/orders'), entryPoint: 'GET /orders' }, intents).checks).toEqual([]);
        expect(statedIntentChecksFor({ probe: probe('order-2', 'GET', '/orders/2'), entryPoint: 'unmapped' }, intents).checks).toEqual([]);
        expect(statedIntentChecksFor({ probe: probe('order-2', 'DELETE' as 'GET', '/orders/2'), entryPoint: 'DELETE /orders/:id' }, intents).checks).toEqual([]);
    });

    it("explains order 2's planned difference with the rule written for order 1 (kr-shop #12)", () => {
        const planned = probe('order-2', 'GET', '/orders/2');
        const { checks } = statedIntentChecksFor({ probe: planned, entryPoint: 'GET /orders/:id' }, intents);
        const { decision, steps } = replay(planned, { status: 200, body: { id: 2, item: 'monitor', quantity: 1 } }, { status: 200, body: { id: 2, item: 'monitor', quantity: 1, unitPrice: 200, total: 200 } });
        expect(decideStatedIntent(decision, steps, checks, { entryPoint: 'POST /mapped', mismatch: false, pinnedImageId: IMAGE }).decision.verdict).toBe('described_change');
    });

    it("keeps the route's rules when an intent probe of its own request reads only part of the difference (kr-shop #12, release v1f)", () => {
        const price = { quote: "`GET /orders/:id` also returns the order's price.", source: 'description' as const };
        const ownPrice = { probe: probe('intent-price', 'GET', '/orders/2'), intent: price, intentAssertions: [assertion({ kind: 'equals', path: '$.unitPrice', value: 200 })] };
        const planned = probe('order-2', 'GET', '/orders/2');
        const { checks, explainOnly } = statedIntentChecksFor({ probe: planned, entryPoint: 'GET /orders/:id' }, [ownPrice, ...intents]);
        expect(explainOnly).toBe(false);
        expect(checks.map((c) => [c.probeId, c.assertions.length])).toEqual([
            ['intent-price', 1],
            ['intent-1', 1],
        ]);
        const { decision, steps } = replay(planned, { status: 200, body: { id: 2, item: 'monitor', quantity: 1 } }, { status: 200, body: { id: 2, item: 'monitor', quantity: 1, unitPrice: 200, total: 200 } });
        expect(decideStatedIntent(decision, steps, checks, { entryPoint: 'POST /mapped', mismatch: false, pinnedImageId: IMAGE }).decision.verdict).toBe('described_change');
    });
});

describe('every and includes (kr-shop #10 and #13 on release v1d)', () => {
    const p = probe('p-orders-filter', 'GET', '/orders?item=keyboard');
    const QUOTE = '`GET /orders?item=keyboard` returns only keyboard orders (seed: order 1).';
    const keyboard = { id: 1, item: 'keyboard', quantity: 2 };
    const base = { status: 200, body: [keyboard, { id: 2, item: 'monitor', quantity: 1 }] };
    const correct = { status: 200, body: [keyboard] };
    const every = { kind: 'every', path: '$[*].item', value: 'keyboard' };
    const length = { kind: 'equals', path: '$.length', value: 1 };

    it("#10's planned probe: every and length both held, so the narrowed list is a described change", () => {
        const said = check('intent-1', QUOTE, { kind: 'status', status: 200 }, length, every);
        const { decision, steps } = replay(p, base, correct);
        expect(decideStatedIntent(decision, steps, [said], { entryPoint: 'POST /mapped', mismatch: false, pinnedImageId: IMAGE }).decision.verdict).toBe('described_change');
    });

    it('every alone explains the list when the sentence says only, and not otherwise', () => {
        const { decision, steps } = replay(p, base, correct);
        expect(decideStatedIntent(decision, steps, [check('intent-1', QUOTE, every)], { entryPoint: 'POST /mapped', mismatch: false, pinnedImageId: IMAGE }).decision.verdict).toBe('described_change');
        expect(decideStatedIntent(decision, steps, [check('intent-1', 'GET /orders?item=keyboard lists keyboard orders.', every)], { entryPoint: 'POST /mapped', mismatch: false, pinnedImageId: IMAGE }).decision.verdict).toBe('finding');
    });

    it('#9: the bug still lists the monitor, so every fails: an intent mismatch', () => {
        const said = check('intent-1', QUOTE, length, every);
        const { decision, steps } = replay(probe('intent-1', 'GET', '/orders?item=keyboard'), base, base, { intent: [said] });
        expect(decideStatedIntent(decision, steps, [said], { entryPoint: 'POST /mapped', mismatch: true, pinnedImageId: IMAGE }).decision.verdict).toBe('intent_mismatch');
    });

    it('#13/#14: the quoted message held with includes, so the correct PR is not flagged; includes alone explains no body', () => {
        const post = probe('intent-2', 'POST', '/orders', { item: 'keyboard', quantity: 11 });
        const said = check('intent-2', '`quantity` 11 or more is refused with 400 `at most 10 units per order`.', { kind: 'includes', path: '$', value: 'at most 10 units per order' });
        const refused = { status: 400, body: { error: 'at most 10 units per order' } };
        const { decision, steps } = replay(post, { status: 201, body: { id: 3, item: 'keyboard', quantity: 11 } }, refused, { intent: [said] });
        expect(decideStatedIntent(decision, steps, [said], { entryPoint: 'POST /mapped', mismatch: true, pinnedImageId: IMAGE }).decision.verdict).toBe('finding');
        const withStatus = check('intent-2', said.intent.quote, { kind: 'status', status: 400 }, { kind: 'includes', path: '$', value: 'at most 10 units per order' });
        expect(decideStatedIntent(decision, steps, [withStatus], { entryPoint: 'POST /mapped', mismatch: true, pinnedImageId: IMAGE }).decision.verdict).toBe('described_change');
    });
});

describe('a described change is always one of the diff\'s entry points', () => {
    it('a held assertion on a request no entry point backs (unmapped) never makes a described change', () => {
        const p = probe('intent-2', 'GET', '/things/1');
        // The status and the whole body: a bare status (or part of the body) over a success is inconclusive (unprovenSuccess).
        const said = check('intent-2', '`GET /things/:id` answers the thing with its `name`.', { kind: 'status', status: 200 }, { kind: 'equals', path: '$', value: { name: 'a' } });
        const { decision, steps } = replay(p, { status: 404, body: { error: 'not found' } }, { status: 200, body: { name: 'a' } }, { intent: [said] });
        expect(decision).toMatchObject({ verdict: 'finding', findingKind: 'behavior_change' });
        const mapped = decideStatedIntent(decision, steps, [said], { mismatch: true, pinnedImageId: IMAGE, entryPoint: 'GET /things/:id' });
        expect(mapped.decision.verdict).toBe('described_change');
        const unmapped = decideStatedIntent(decision, steps, [said], { mismatch: true, pinnedImageId: IMAGE, entryPoint: 'unmapped' });
        expect(unmapped.decision.verdict).toBe('finding');
        expect(unmapped.statedIntents[0]).toMatchObject({ held: 2, failures: [] });
    });
});

describe('a 401/403 the check does not state is the app asking for a credential, never a mismatch', () => {
    const quote = 'A request without `accountId` answers 400.';
    const events = () => probe('intent-1', 'POST', '/things/events/changed', { name: 'a' });

    it('a status 400 check answered 401 on a route this PR adds (main 404) is not tested', () => {
        const p = events();
        const said = check('intent-1', quote, { kind: 'status', status: 400 });
        const { decision, steps } = replay(p, { status: 404, body: { error: 'not found' } }, { status: 401, body: { message: 'Missing signature' } }, { added: true, intent: [said] });
        // A route the diff adds that refuses every round with 401 is a login wall, not new behavior (decideNewEndpoint).
        expect(decision.verdict).toBe('inconclusive');
        const out = decideStatedIntent(decision, steps, [said], { entryPoint: 'POST /mapped', mismatch: true, pinnedImageId: IMAGE, addedByDiff: true });
        // Neither a mismatch nor a regression: the request tested nothing of what the text describes.
        expect(out.decision).toMatchObject({ verdict: 'inconclusive', reason: INTENT_AUTH_REFUSED });
        expect(out.statedIntents[0]).toMatchObject({ assertions: 1, held: 0, inconclusive: 1, authBlocked: 1, failures: [] });
    });

    it('main reached the handler (any status but 401/403, and 404/405 on a route the diff adds): a PR 401 stays a regression', () => {
        const p = events();
        const said = check('intent-1', quote, { kind: 'status', status: 400 });
        const refusal = { message: 'Missing signature' };
        const verdictOn = (mainStatus: number, added = false) => {
            const mainBody = mainStatus === 401 || mainStatus === 403 || added ? refusal : { ok: mainStatus < 300 };
            const { decision, steps } = replay(p, { status: mainStatus, body: mainBody }, { status: mainStatus === 403 ? 403 : 401, body: refusal }, { added, intent: [said] });
            return decideStatedIntent(decision, steps, [said], { entryPoint: 'POST /mapped', mismatch: true, pinnedImageId: IMAGE, addedByDiff: added }).decision;
        };
        for (const reached of [200, 400, 404, 405, 409, 422]) expect([reached, verdictOn(reached)]).toMatchObject([reached, { verdict: 'finding', findingKind: 'behavior_change' }]);
        for (const refused of [401, 403]) expect([refused, verdictOn(refused).verdict]).toEqual([refused, 'inconclusive']);
        expect(verdictOn(404, true).verdict).toBe('inconclusive');
        expect(verdictOn(405, true).verdict).toBe('inconclusive');
    });

    it('a gate finding is never turned into not tested by a 401/403, even where main did not reach the handler', () => {
        const p = events();
        const said = check('intent-1', quote, { kind: 'status', status: 400 });
        // main 403, PR 401: the status changed; main 401 and PR 401 with another body: the body changed.
        for (const [main, pr] of [
            [{ status: 403, body: { message: 'Forbidden' } }, { status: 401, body: { message: 'Forbidden' } }],
            [{ status: 401, body: { message: 'Unauthorized' } }, { status: 401, body: { error: 'missing token' } }],
        ]) {
            const { decision, steps } = replay(p, main, pr, { intent: [said] });
            expect(decision).toMatchObject({ verdict: 'finding', findingKind: 'behavior_change' });
            const out = decideStatedIntent(decision, steps, [said], { entryPoint: 'POST /mapped', mismatch: true, pinnedImageId: IMAGE });
            expect(out.decision).toMatchObject({ verdict: 'finding', findingKind: 'behavior_change' });
        }
    });

    it('a 2xx claim answered 401 where main answered 400 (it reached the handler) fails: an auth change, never not tested', () => {
        const p = events();
        const said = check('intent-1', '`POST /things/events/changed` records the change.', { kind: 'status', status: 201 });
        const { decision, steps } = replay(p, { status: 400, body: { error: 'accountId is required' } }, { status: 401, body: { message: 'Unauthorized' } }, { intent: [said] });
        const out = decideStatedIntent(decision, steps, [said], { entryPoint: 'POST /mapped', mismatch: true, pinnedImageId: IMAGE });
        expect(out.decision.verdict).toBe('intent_mismatch');
        expect(out.statedIntents[0]).toMatchObject({ failures: [{ expected: 'status 201', received: 'status 401' }] });
        expect(out.statedIntents[0].authBlocked).toBeUndefined();
    });

    it('a check asserting a 2xx and a field, answered 401 on both sides, is not tested, never a mismatch', () => {
        const p = probe('intent-1', 'GET', '/things/totals');
        const said = check('intent-1', '`GET /things/totals` lists each thing with its `total`.', { kind: 'status', status: 200 }, { kind: 'every', path: '$[*].total', value: 3 });
        const { decision, steps } = replay(p, { status: 401, body: { message: 'Unauthorized' } }, { status: 401, body: { message: 'Unauthorized' } }, { intent: [said] });
        expect(decision.verdict).toBe('inconclusive');
        const out = decideStatedIntent(decision, steps, [said], { entryPoint: 'GET /things/totals', mismatch: true, pinnedImageId: IMAGE });
        expect(out.decision).toMatchObject({ verdict: 'inconclusive', reason: INTENT_AUTH_REFUSED });
        expect(out.statedIntents[0]).toMatchObject({ assertions: 2, held: 0, inconclusive: 2, authBlocked: 2, failures: [] });
    });

    it('the same 2xx claim sent with a declared role and still answered 401 is a mismatch, not untested', () => {
        const p = probe('intent-1', 'GET', '/things/totals');
        const said = check('intent-1', '`GET /things/totals` lists each thing with its `total`.', { kind: 'status', status: 200 }, { kind: 'every', path: '$[*].total', value: 3 });
        const { decision, steps } = replay(p, { status: 401, body: { message: 'Unauthorized' } }, { status: 401, body: { message: 'Unauthorized' } }, { intent: [said] });
        const out = decideStatedIntent(decision, steps, [said], { entryPoint: 'GET /things/totals', mismatch: true, pinnedImageId: IMAGE, credentialed: true });
        expect(out.decision.verdict).toBe('intent_mismatch');
        expect(out.statedIntents[0]).toMatchObject({ failures: [{ expected: 'status 200', received: 'status 401' }] });
        expect(out.statedIntents[0].authBlocked).toBeUndefined();
    });

    it('a claim that the request needs no login, answered 401, contradicts the claim: a mismatch', () => {
        const p = probe('intent-1', 'GET', '/things/public');
        const said = check('intent-1', '`GET /things/public` no longer requires a login.', { kind: 'status', status: 200 });
        const { decision, steps } = replay(p, { status: 401, body: {} }, { status: 401, body: {} }, { intent: [said] });
        const out = decideStatedIntent(decision, steps, [said], { entryPoint: 'GET /things/public', mismatch: true, pinnedImageId: IMAGE });
        expect(out.decision.verdict).toBe('intent_mismatch');
        expect(out.statedIntents[0]).toMatchObject({ failures: [{ expected: 'status 200', received: 'status 401' }] });
        expect(out.statedIntents[0].authBlocked).toBeUndefined();
    });

    it('a claim that needs a login (signed-in users, a valid token), answered 401 on both sides, is not tested', () => {
        const p = probe('intent-1', 'GET', '/things/totals');
        for (const q of [
            'Signed-in users see their `total` on `GET /things/totals`.',
            'With a valid token, `GET /things/totals` answers 200.',
            'Unauthenticated requests are refused with 401; signed-in users get 200 with `items`.',
        ]) {
            const said = check('intent-1', q, { kind: 'status', status: 200 });
            const { decision, steps } = replay(p, { status: 401, body: {} }, { status: 401, body: {} }, { intent: [said] });
            const out = decideStatedIntent(decision, steps, [said], { entryPoint: 'GET /things/totals', mismatch: true, pinnedImageId: IMAGE });
            expect([q, out.decision.verdict]).toEqual([q, 'inconclusive']);
        }
    });

    it('reads which sentences say a request needs no authentication', () => {
        for (const q of [
            '`GET /things/public` no longer requires a login.',
            'The catalog is now public.',
            'Anonymous visitors can read `GET /things`.',
            'An unauthenticated `GET /things` answers 200.',
            '`GET /things` works without credentials.',
            'Anyone can call it without a token.',
            '`GET /things` no longer requires authentication.',
        ])
            expect([q, claimsNoAuth(q)]).toEqual([q, true]);
        for (const q of [
            'Signed-in users see their `total`.',
            'With a valid token, `GET /x` answers 200.',
            '`POST /login` returns a session.',
            '`GET /things` lists each thing with its `total`.',
            'Unauthenticated requests are refused with 401; signed-in users get 200 with `items`.',
            'Anonymous requests answer 403.',
        ])
            expect([q, claimsNoAuth(q)]).toEqual([q, false]);
    });

    it('a 2xx claim answered 401 where main answered 2xx still fails, and the regression stands', () => {
        const p = probe('intent-1', 'GET', '/things/totals');
        const said = check('intent-1', '`GET /things/totals` lists each thing with its `total`.', { kind: 'status', status: 200 }, { kind: 'every', path: '$[*].total', value: 3 });
        const { decision, steps } = replay(p, { status: 200, body: [{ total: 3 }] }, { status: 401, body: { message: 'Unauthorized' } }, { intent: [said] });
        expect(decision).toMatchObject({ verdict: 'finding', findingKind: 'behavior_change' });
        const out = decideStatedIntent(decision, steps, [said], { entryPoint: 'GET /things/totals', mismatch: true, pinnedImageId: IMAGE });
        expect(out.decision.verdict).toBe('intent_mismatch');
        expect(out.statedIntents[0]).toMatchObject({ failures: [{ expected: 'status 200', received: 'status 401' }] });
        expect(out.statedIntents[0].authBlocked).toBeUndefined();
    });

    it('a check that states the refusal itself (401) still fails on another answer', () => {
        const p = events();
        const said = check('intent-1', 'An unsigned request answers 401.', { kind: 'status', status: 401 });
        const { decision, steps } = replay(p, { status: 401, body: {} }, { status: 200, body: { ok: true } }, { intent: [said] });
        const out = decideStatedIntent(decision, steps, [said], { entryPoint: 'POST /mapped', mismatch: true, pinnedImageId: IMAGE });
        expect(out.statedIntents[0]).toMatchObject({ held: 0, failures: [{ expected: 'status 401', received: 'status 200' }] });
    });
});

describe('what cannot be evaluated is never a mismatch (kr-shop #8 on release v1e)', () => {
    const quote = '`total` is the subtotal minus the discount, and `charge` is what the card is charged, so it must equal `total`.';
    const refusedBody = { error: 'quantity must be a whole number' };

    it('a field assertion on an answer the app refused (4xx) is inconclusive when the probe asserts no status', () => {
        const p = probe('intent-2', 'POST', '/orders/quote', { item: 'mouse', quantity: 1.5 });
        const said = check('intent-2', quote, { kind: 'computed', path: '$.subtotal', expr: '25 * $request.quantity' });
        const { decision, steps } = replay(p, { status: 404, body: { error: 'not found' } }, { status: 400, body: refusedBody }, { added: true, intent: [said] });
        expect(decision.verdict).toBe('new_endpoint');
        const out = decideStatedIntent(decision, steps, [said], { entryPoint: 'POST /mapped', mismatch: true, pinnedImageId: IMAGE, requestBody: p.spec.kind === 'http' ? p.spec.body : undefined });
        expect(out.decision.verdict).toBe('new_endpoint');
        expect(out.statedIntents[0]).toMatchObject({ assertions: 1, held: 0, inconclusive: 1, failures: [] });
    });

    it('with a 2xx status asserted, the status is what fails', () => {
        const p = probe('intent-2', 'POST', '/orders/quote', { item: 'mouse', quantity: 1.5 });
        const said = check('intent-2', quote, { kind: 'status', status: 200 }, { kind: 'computed', path: '$.subtotal', expr: '25 * $request.quantity' });
        const { decision, steps } = replay(p, { status: 404, body: { error: 'not found' } }, { status: 400, body: refusedBody }, { added: true, intent: [said] });
        const out = decideStatedIntent(decision, steps, [said], { entryPoint: 'POST /mapped', mismatch: true, pinnedImageId: IMAGE });
        expect(out.decision.verdict).toBe('intent_mismatch');
        expect(out.statedIntents[0].failures).toEqual([{ assertion: 'status == 200', expected: 'status 200', received: 'status 400' }]);
    });

    it('an expression with an absent operand on a 2xx neither flags nor explains', () => {
        const p = probe('intent-1', 'POST', '/orders/quote', { item: 'monitor', quantity: 2, coupon: 'SAVE20' });
        const said = check('intent-1', quote, { kind: 'computed', path: '$.subtotal', expr: '$.unitPrice * $request.quantity' });
        const pr = { status: 200, body: { item: 'monitor', quantity: 2, subtotal: 400, discount: 80, total: 320, charge: 320 } };
        const { decision, steps } = replay(p, { status: 404, body: { error: 'not found' } }, pr, { added: true, intent: [said] });
        const out = decideStatedIntent(decision, steps, [said], { entryPoint: 'POST /mapped', mismatch: true, pinnedImageId: IMAGE });
        expect(out.decision.verdict).toBe('new_endpoint');
        expect(out.statedIntents[0]).toMatchObject({ held: 0, inconclusive: 1, failures: [] });
    });
});

describe('a held status explains a planned probe of the same request shape (kr-shop #18 on release v1e)', () => {
    const quote = '`POST /orders` without `quantity` creates the order with quantity 1.';
    const intents = [
        {
            probe: probe('intent-1', 'POST', '/orders', { item: 'mouse' }),
            intent: { quote, source: 'description' as const },
            intentAssertions: [assertion({ kind: 'status', status: 201 }), assertion({ kind: 'equals', path: '$.quantity', value: 1 }), assertion({ kind: 'equals', path: '$.item', value: 'mouse' })],
        },
    ];

    it("the planner's post-order-omitted-quantity, same keys and other values, gets the status only: inconclusive, never a regression and never described", () => {
        const planned = probe('post-order-omitted-quantity', 'POST', '/orders', { item: 'widget' });
        const { checks, explainOnly } = statedIntentChecksFor({ probe: planned, entryPoint: 'POST /orders' }, intents);
        expect(explainOnly).toBe(true);
        expect(checks.map((c) => c.assertions)).toEqual([[assertion({ kind: 'status', status: 201 })]]);
        const { decision, steps } = replay(planned, { status: 400, body: { error: 'quantity is required' } }, { status: 201, body: { id: 3, item: 'widget', quantity: 1 } });
        expect(decision.verdict).toBe('finding');
        // A bare status over a 2xx is the same shape as a regression (main 400 {error}, PR 200 {total: 52}): the body is not proven either way.
        const out = decideStatedIntent(decision, steps, checks, { entryPoint: 'POST /mapped', mismatch: false, pinnedImageId: IMAGE });
        expect(out.decision.verdict).toBe('inconclusive');
        expect(out.decision.reason).toMatch(/response body/);
        expect(out.decision).not.toHaveProperty('findingKind');
    });

    it('main failing the same request with a 5xx keeps the finding: the text naming the new status takes nothing from an error that is gone', () => {
        const planned = probe('post-order-omitted-quantity', 'POST', '/orders', { item: 'widget' });
        const { checks } = statedIntentChecksFor({ probe: planned, entryPoint: 'POST /orders' }, intents);
        const { decision, steps } = replay(planned, { status: 500, body: { error: 'Internal server error' } }, { status: 201, body: { id: 3, item: 'widget', quantity: 1 } });
        const out = decideStatedIntent(decision, steps, checks, { entryPoint: 'POST /mapped', mismatch: false, pinnedImageId: IMAGE });
        expect(decision).toMatchObject({ verdict: 'finding', findingKind: 'behavior_change' });
        expect(out.decision).toEqual(decision);
    });

    it('another key set, another query or another route gets nothing', () => {
        for (const planned of [
            { probe: probe('p', 'POST', '/orders', { item: 'widget', quantity: 2 }), entryPoint: 'POST /orders' },
            { probe: probe('p', 'POST', '/orders?dry=1', { item: 'widget' }), entryPoint: 'POST /orders' },
            { probe: probe('p', 'POST', '/orders/quote', { item: 'widget' }), entryPoint: 'POST /orders/quote' },
        ]) {
            expect(statedIntentChecksFor(planned, intents).checks).toEqual([]);
        }
    });
});

describe('a status the text gives for one value only (kr-shop #44 on release v1f)', () => {
    const intents = [
        {
            probe: probe('intent-1', 'POST', '/orders', { item: 'sofa', quantity: 1 }),
            intent: { quote: '- An unknown item like `sofa` is refused with 400 `unknown item`.', source: 'description' as const },
            intentAssertions: [assertion({ kind: 'status', status: 400 }), assertion({ kind: 'includes', path: '$', value: 'unknown item' })],
        },
        {
            probe: probe('intent-2', 'POST', '/orders', { item: 'keyboard', quantity: 2 }),
            intent: { quote: '- `keyboard` is still accepted (201).', source: 'description' as const },
            intentAssertions: [assertion({ kind: 'status', status: 201 })],
        },
    ];

    // Release v1l: the planner's `laptop` got the very refusal the text gives `sofa`, and stayed a regression.
    const laptop = probe('unknown-item-rejected', 'POST', '/orders', { item: 'laptop', quantity: 1 });
    const decide = (planned: typeof laptop, base: unknown, pr: unknown, failed?: ReadonlySet<string>) => {
        const { checks } = statedIntentChecksFor({ probe: planned, entryPoint: 'POST /orders' }, intents, failed);
        const { decision, steps } = replay(planned, base, pr);
        expect(decision).toMatchObject({ verdict: 'finding', findingKind: 'behavior_change' });
        return decideStatedIntent(decision, steps, checks, { entryPoint: 'POST /mapped', mismatch: false, pinnedImageId: IMAGE }).decision.verdict;
    };
    const accepted = (item: string) => ({ status: 201, body: { id: 3, item, quantity: 1 } });

    it('two statuses for the same request shape: the refusal with its quoted message explains another value refused with that message', () => {
        expect(decide(laptop, accepted('laptop'), { status: 400, body: { error: 'unknown item' } })).toBe('described_change');
    });

    it('a refusal with another message, or a status the text gives with no message, explains nothing', () => {
        expect(decide(laptop, accepted('laptop'), { status: 400, body: { error: 'quantity is required' } })).toBe('finding');
        expect(decide(laptop, { status: 400, body: { error: 'unknown item' } }, accepted('laptop'))).toBe('finding');
    });

    it('a sentence of the route that fails on its own request lends nothing: a PR that refuses `keyboard` stays a regression', () => {
        const keyboardOther = probe('known-item-order', 'POST', '/orders', { item: 'keyboard', quantity: 1 });
        expect(decide(keyboardOther, accepted('keyboard'), { status: 400, body: { error: 'unknown item' } }, new Set(['intent-2']))).toBe('finding');
        expect(decide(laptop, accepted('laptop'), { status: 400, body: { error: 'unknown item' } }, new Set(['intent-2']))).toBe('finding');
    });

    it('the intent probe of its own request still gives its status', () => {
        const planned = probe('known-item-order', 'POST', '/orders', { item: 'keyboard', quantity: 2 });
        const { checks, explainOnly } = statedIntentChecksFor({ probe: planned, entryPoint: 'POST /orders' }, intents);
        expect(explainOnly).toBe(false);
        expect(checks.map((c) => [c.probeId, c.assertions])).toEqual([['intent-2', [assertion({ kind: 'status', status: 201 })]]]);
    });
});

describe('a list the PR reorders as its text says (kr-shop #40 on release v1f)', () => {
    const quote = 'With the seed, `GET /orders?sort=desc` returns order 2 first, then order 1.';
    const keyboard = { id: 1, item: 'keyboard', quantity: 2 };
    const monitor = { id: 2, item: 'monitor', quantity: 1 };
    const mouse = { id: 3, item: 'mouse', quantity: 5 };
    const planned = probe('orders-desc', 'GET', '/orders?sort=desc');
    const check = (...assertions: unknown[]): StatedIntentCheck[] => [{ probeId: 'intent-1', intent: { quote, source: 'description' }, assertions: assertions.map(assertion) }];
    const byPosition = check({ kind: 'equals', path: '$.length', value: 2 }, { kind: 'equals', path: '$[0].id', value: 2 }, { kind: 'equals', path: '$[1].id', value: 1 });
    const verdictOf = (base: unknown[], pr: unknown[], checks: StatedIntentCheck[]) => {
        const { decision, steps } = replay(planned, { status: 200, body: base }, { status: 200, body: pr });
        expect(decision).toMatchObject({ verdict: 'finding', findingKind: 'behavior_change' });
        return decideStatedIntent(decision, steps, checks, { entryPoint: 'POST /mapped', mismatch: false, pinnedImageId: IMAGE }).decision.verdict;
    };

    it("main's orders in the order every position of the text states: described", () => {
        expect(verdictOf([keyboard, monitor], [monitor, keyboard], byPosition)).toBe('described_change');
    });

    it('the order by a field that tells every element apart: described; with a tie, or a changed element, a finding', () => {
        const by = check({ kind: 'sorted', path: '$[*].quantity', order: 'asc' });
        expect(verdictOf([keyboard, monitor, mouse], [monitor, keyboard, mouse], by)).toBe('described_change');
        expect(verdictOf([mouse, keyboard, { ...monitor, quantity: 2 }], [{ ...monitor, quantity: 2 }, keyboard, mouse], by)).toBe('finding');
        expect(verdictOf([keyboard, monitor], [{ ...monitor, item: 'sofa' }, keyboard], by)).toBe('finding');
    });

    it('two spellings of one instant are a tie of a stated date order: a finding', () => {
        const by = check({ kind: 'sorted', path: '$[*].at', order: 'asc' });
        const early = { ...keyboard, at: '2026-12-02T08:00:00Z' };
        const same = { ...monitor, at: '2026-12-02T10:00:00+02:00' };
        const first = { ...mouse, at: '2026-12-02T07:00:00Z' };
        const later = { ...monitor, at: '2026-12-02T09:00:00Z' };
        expect(verdictOf([first, same, early], [first, early, same], by)).toBe('finding');
        expect(verdictOf([first, later, early], [first, early, later], by)).toBe('described_change');
    });

    it('an element the PR changes, or a position no assertion states, stays a finding', () => {
        expect(verdictOf([keyboard, monitor], [{ ...monitor, quantity: 9 }, keyboard], check({ kind: 'equals', path: '$[0].id', value: 2 }, { kind: 'equals', path: '$[1].id', value: 1 }))).toBe('finding');
        expect(verdictOf([keyboard, monitor, mouse], [monitor, keyboard, mouse], check({ kind: 'equals', path: '$[0].id', value: 2 }, { kind: 'equals', path: '$[1].id', value: 1 }))).toBe('finding');
        expect(verdictOf([keyboard, monitor, mouse], [monitor, keyboard], byPosition)).toBe('finding');
    });
});

describe("a rule lent from another value's example never flags (kr-shop #16 on release v1h)", () => {
    const own = {
        probe: probe('intent-2', 'POST', '/orders/bulk-quote', { item: 'keyboard', quantity: 10 }),
        intent: { quote: '10 keyboards → subtotal 500, discount 25, total 475.', source: 'description' as const },
        intentAssertions: [assertion({ kind: 'equals', path: '$.total', value: 475 })],
    };
    const nine = {
        probe: probe('intent-3', 'POST', '/orders/bulk-quote', { item: 'keyboard', quantity: 9 }),
        intent: { quote: '9 keyboards → subtotal 450, no discount, total 450.', source: 'description' as const },
        intentAssertions: [assertion({ kind: 'sameAs', path: '$.total', other: '$.subtotal' })],
    };

    it("the 9-keyboard example's total == subtotal fails on 10 keyboards and is no mismatch there", () => {
        const planned = probe('bulk-discount', 'POST', '/orders/bulk-quote', { item: 'keyboard', quantity: 10 });
        const { checks } = statedIntentChecksFor({ probe: planned, entryPoint: 'POST /orders/bulk-quote' }, [own, nine]);
        const { decision, steps } = replay(planned, { status: 404, body: { error: 'not found' } }, { status: 200, body: { item: 'keyboard', quantity: 10, subtotal: 500, discount: 25, total: 475 } }, { added: true });
        const out = decideStatedIntent(decision, steps, checks, { entryPoint: 'POST /mapped', mismatch: false, pinnedImageId: IMAGE });
        expect(out.statedIntents.map((r) => [r.probeId, r.failures.length])).toEqual([['intent-2', 0]]);
    });
});

describe('described and undescribed leaves of one array field (an association file, appIDs and paths)', () => {
    const p = probe('intent-1', 'GET', '/.well-known/association');
    const entry = (appIDs: string[], paths: string[]) => ({ status: 200, body: { applinks: { apps: [], details: [{ appIDs, paths }] } } });
    const base = entry(['TEAM.app.one'], ['/share/*']);
    const said = check('intent-1', 'the association lists the new app id', { kind: 'equals', path: '$.applinks.details[0].appIDs', value: ['TEAM.app.two'] });
    const run = (pr: ReturnType<typeof entry>, checks: StatedIntentCheck[] = [said]) => {
        const { decision, steps } = replay(p, base, pr);
        expect(decision).toMatchObject({ verdict: 'finding', findingKind: 'behavior_change', differingFields: ['json.applinks.details'] });
        return decideStatedIntent(decision, steps, checks, { entryPoint: 'POST /mapped', mismatch: true, pinnedImageId: IMAGE });
    };

    it('the description reads appIDs and the PR also changed a path: the finding stays and names the path as undescribed', () => {
        const out = run(entry(['TEAM.app.two'], ['/shares/*']));
        expect(out.decision).toMatchObject({ verdict: 'finding', findingKind: 'behavior_change' });
        expect(out.leaves?.undescribed).toEqual([{ path: 'applinks.details[0].paths[0]', kind: 'changed', base: '"/share/*"', pr: '"/shares/*"' }]);
        expect(out.leaves?.described.map((l) => l.path)).toEqual(['applinks.details[0].appIDs[0]']);
        expect(out.leaves?.mentions).toEqual(['applinks.details[0].appIDs']);
    });

    it('only the leaf the description reads changed: a described change, though the field is a whole array', () => {
        const out = run(entry(['TEAM.app.two'], ['/share/*']));
        expect(out.decision.verdict).toBe('described_change');
    });

    it('a path is read by whole segments: appIDs does not describe appIDsExtra', () => {
        const { decision, steps } = replay(p, { status: 200, body: { details: [{ appIDs: 'b', appIDsExtra: 'a' }] } }, { status: 200, body: { details: [{ appIDs: 'b', appIDsExtra: 'b' }] } });
        const reads = check('intent-1', 'appIDs', { kind: 'equals', path: '$.details[0].appIDs', value: 'b' });
        const out = decideStatedIntent(decision, steps, [reads], { entryPoint: 'POST /mapped', mismatch: true, pinnedImageId: IMAGE });
        expect(out.decision.verdict).toBe('finding');
        expect(out.leaves?.undescribed.map((l) => l.path)).toEqual(['details[0].appIDsExtra']);
    });

    it('a leaf under a field the base varied on is not walked', () => {
        const wobble = (n: string, v: string) => ({ status: 200, body: { details: [{ nonce: n, paths: [v] }] } });
        const { steps } = replay(p, wobble('n1', '/share/*'), wobble('n1', '/shares/*'));
        const stepsWithVariance = steps.map((s) => (s.side === 'base' && s.round === 2 ? { ...s, fields: { ...s.fields, 'json.details': JSON.stringify([{ nonce: 'n2', paths: ['/share/*'] }]) } } : s));
        const finding = { kind: 'verdict' as const, verdict: 'finding' as const, findingKind: 'behavior_change' as const, reason: 'x', differingFields: ['json.details'], maskedFields: [] };
        const set = leavesOfFinding(finding, stepsWithVariance);
        expect(set?.undescribed.map((l) => l.path)).toEqual(['details[0].paths[0]']);
    });

    it('without any stated intent the finding still names its leaves, all undescribed', () => {
        const { decision, steps } = replay(p, base, entry(['TEAM.app.one'], ['/shares/*']));
        const set = leavesOfFinding(decision as never, steps);
        expect(set?.undescribed.map((l) => l.path)).toEqual(['applinks.details[0].paths[0]']);
        expect(set?.described).toEqual([]);
        expect(set?.mentions).toEqual([]);
    });

    it('each described leaf says what described it: the description', () => {
        const out = run(entry(['TEAM.app.two'], ['/shares/*']));
        expect(out.leaves?.described).toEqual([{ path: 'applinks.details[0].appIDs[0]', kind: 'changed', base: '"TEAM.app.one"', pr: '"TEAM.app.two"', by: 'description' }]);
        expect(out.leaves?.undescribed.every((l) => l.by === undefined)).toBe(true);
    });

    describe('the diff-spelled string rule, per leaf', () => {
        // The association file's JSON in the diff: appIDs and paths both change in it.
        const patch = ['@@ -1,6 +1,6 @@', ' {', '-  "appIDs": ["TEAM.app.one"],', '-  "paths": ["/share/*"]', '+  "appIDs": ["TEAM.app.two"],', '+  "paths": ["/shares/*"]', ' }'].join('\n');
        const spelled = leafSpelledByDiff({ diff: [{ path: 'public/association.json', patch }], reachableFiles: ['public/association.json'] });
        const changed = () => replay(p, base, entry(['TEAM.app.two'], ['/shares/*']));

        it('with no stated intent, a leaf the diff spells as a string swap is described by the diff', () => {
            const { decision, steps } = changed();
            const set = leavesOfFinding(decision as never, steps, undefined, spelled);
            expect(set?.undescribed).toEqual([]);
            expect(set?.described.map((l) => [l.path, l.by])).toEqual([
                ['applinks.details[0].appIDs[0]', 'diff'],
                ['applinks.details[0].paths[0]', 'diff'],
            ]);
        });

        it('a leaf the diff does not spell stays undescribed', () => {
            const { decision, steps } = changed();
            const onlyAppIds = leafSpelledByDiff({ diff: [{ path: 'public/association.json', patch: patch.replace(/.*paths.*\n?/g, '') }], reachableFiles: ['public/association.json'] });
            const set = leavesOfFinding(decision as never, steps, undefined, onlyAppIds);
            expect(set?.undescribed.map((l) => l.path)).toEqual(['applinks.details[0].paths[0]']);
            expect(set?.described.map((l) => l.path)).toEqual(['applinks.details[0].appIDs[0]']);
        });

        it('a file the route does not reach describes nothing', () => {
            const { decision, steps } = changed();
            const other = leafSpelledByDiff({ diff: [{ path: 'public/association.json', patch }], reachableFiles: ['elsewhere.json'] });
            expect(leavesOfFinding(decision as never, steps, undefined, other)?.described).toEqual([]);
        });

        it('when the description names appIDs, the diff does not describe the sibling path: the typo stays the finding', () => {
            const out = decideStatedIntent(changed().decision, changed().steps, [said], { entryPoint: 'POST /mapped', mismatch: true, pinnedImageId: IMAGE, spelled });
            expect(out.decision.verdict).toBe('finding');
            expect(out.leaves?.undescribed.map((l) => l.path)).toEqual(['applinks.details[0].paths[0]']);
            expect(out.leaves?.described.map((l) => [l.path, l.by])).toEqual([['applinks.details[0].appIDs[0]', 'description']]);
        });
    });

    it('a finding whose fields are scalars has no leaves: its field-level line stands', () => {
        const { decision, steps } = replay(probe('p', 'GET', '/x'), { status: 200, body: { name: 'a' } }, { status: 200, body: { name: 'b' } });
        expect(leavesOfFinding(decision as never, steps)).toBeUndefined();
    });
});

describe("a sentence of Kody's own summary (used when the PR body held nothing else)", () => {
    const p = probe('intent-1', 'GET', '/orders?item=keyboard');
    const summary = (assertions: unknown[]): StatedIntentCheck => ({ probeId: 'intent-1', intent: { quote: '`GET /orders?item=keyboard` returns only keyboard orders.', source: 'kody-summary' }, assertions: assertions.map(assertion) });
    const base = { status: 200, body: [{ id: 1, item: 'keyboard', quantity: 2 }, { id: 2, item: 'monitor', quantity: 1 }] };
    const narrowed = { status: 200, body: [{ id: 1, item: 'keyboard', quantity: 2 }] };

    // Behavior: the summary is written from the diff, so a difference it spells out is still a finding, never "described by the PR".
    it('never explains a difference from main: the finding stands even though its assertion held', () => {
        const said = summary([{ kind: 'equals', path: '$', value: narrowed.body }]);
        const { decision, steps } = replay(p, base, narrowed, { intent: [said] });
        const out = decideStatedIntent(decision, steps, [said], { entryPoint: 'POST /mapped', mismatch: true, pinnedImageId: IMAGE });
        expect(out.decision).toMatchObject({ verdict: 'finding', findingKind: 'behavior_change' });
        expect(out.statedIntents[0]).toMatchObject({ source: 'kody-summary', held: 1, failures: [] });
    });

    // Behavior: the same sentence from the author's description does explain it (the existing rule is unchanged).
    it('the same sentence from the description still explains it', () => {
        const said = check('intent-1', '`GET /orders?item=keyboard` returns only keyboard orders.', { kind: 'equals', path: '$', value: narrowed.body });
        const { decision, steps } = replay(p, base, narrowed, { intent: [said] });
        expect(decideStatedIntent(decision, steps, [said], { entryPoint: 'POST /mapped', mismatch: true, pinnedImageId: IMAGE }).decision.verdict).toBe('described_change');
    });

    // Behavior: a summary sentence the PR does not keep is still reported as a mismatch, labelled with its source.
    it('can still report a mismatch, labelled as the summary', () => {
        const said = summary([{ kind: 'equals', path: '$', value: narrowed.body }]);
        const { decision, steps } = replay(p, base, base, { intent: [said] });
        const out = decideStatedIntent(decision, steps, [said], { entryPoint: 'POST /mapped', mismatch: true, pinnedImageId: IMAGE });
        expect(out.decision.verdict).toBe('intent_mismatch');
        expect(out.statedIntents[0].source).toBe('kody-summary');
    });
});

describe('a rule-only intent: a quoted sentence whose request needs data made first (kr-shop #50)', () => {
    // The author wrote the stock sentence for `POST /carts/{{cart_id}}/items`: a cart must exist first, which an intent
    // probe cannot make, so it is never played. Its assertions are lent to the planner's probes of that route.
    const STOCK = 'Stock: products carry `stock`; adding more than what is left answers 409 with `available`.';
    const ruleOnly = (path: string, body: unknown, quote: string, ...assertions: unknown[]) => ({
        probe: probe('intent-rule-1', path.startsWith('/orders') ? 'GET' : 'POST', path, body),
        intent: { quote, source: 'description' } as StatedIntent,
        intentAssertions: assertions.map(assertion),
    });
    const stock = ruleOnly('/carts/{{cart_id}}/items', { productId: 1, quantity: 5 }, STOCK, { kind: 'status', status: 409 });
    const cartStockLimit = probe('cart-stock-limit', 'POST', '/carts/7/items', { productId: 1, quantity: 50 });
    const decideWith = (planned: Probe, entryPoint: string, rules: ReturnType<typeof ruleOnly>[], base: Answer, pr: Answer) => {
        const { checks, explainOnly } = statedIntentChecksFor({ probe: planned, entryPoint }, [], new Set(), rules);
        const { decision, steps } = replay(planned, base, pr);
        return { explainOnly, checks, before: decision, ...decideStatedIntent(decision, steps, checks, { entryPoint: 'POST /mapped', mismatch: false, pinnedImageId: IMAGE }) };
    };

    it("lends its status to the planner's probe of the same route and request shape: 201 → 409 with `available` is a described change", () => {
        const out = decideWith(cartStockLimit, 'POST /carts/:id/items', [stock], { status: 201, body: { id: 7, items: [{ productId: 1, quantity: 50 }] } }, { status: 409, body: { error: 'not enough stock', available: 3 } });
        expect(out.explainOnly).toBe(true);
        expect(out.checks).toEqual([{ probeId: 'intent-rule-1', intent: { quote: STOCK, source: 'description' }, assertions: [assertion({ kind: 'status', status: 409 })], lent: true, ruleOnly: true }]);
        expect(out.before).toMatchObject({ verdict: 'finding', findingKind: 'behavior_change' });
        expect(out.decision.verdict).toBe('described_change');
        expect(out.statedIntents).toEqual([expect.objectContaining({ probeId: 'intent-rule-1', quote: STOCK, held: 1, failures: [], ruleOnly: true })]);
    });

    it('its `{{cart_id}}` segment stands for one path parameter: it matches `POST /carts/:id/items`, never a literal segment or another depth', () => {
        expect(statedIntentChecksFor({ probe: cartStockLimit, entryPoint: 'POST /carts/:id/items' }, [], new Set(), [stock]).checks).toHaveLength(1);
        expect(statedIntentChecksFor({ probe: cartStockLimit, entryPoint: 'POST /carts/{cartId}/items' }, [], new Set(), [stock]).checks).toHaveLength(1);
        const mine = probe('cart-mine', 'POST', '/carts/mine/items', { productId: 1, quantity: 50 });
        expect(statedIntentChecksFor({ probe: mine, entryPoint: 'POST /carts/mine/items' }, [], new Set(), [stock]).checks).toEqual([]);
        const deeper = probe('cart-item', 'POST', '/carts/7/items/1', { productId: 1, quantity: 50 });
        expect(statedIntentChecksFor({ probe: deeper, entryPoint: 'POST /carts/:id/items/:itemId' }, [], new Set(), [stock]).checks).toEqual([]);
    });

    it('a rule-only intent is never a twin: on the very request it was written for, it only explains and a failure is never recorded', () => {
        const same = ruleOnly('/carts/7/items', { productId: 1, quantity: 50 }, STOCK, { kind: 'status', status: 409 });
        const out = decideWith(cartStockLimit, 'POST /carts/:id/items', [same], { status: 201, body: { id: 7 } }, { status: 201, body: { id: 7, quantity: 51 } });
        expect(out.explainOnly).toBe(true);
        expect(out.decision).toMatchObject({ verdict: 'finding', findingKind: 'behavior_change' });
        expect(out.statedIntents).toEqual([]);
    });

    it("a rule-only intent of Kody's own summary explains nothing", () => {
        const summary = { ...stock, intent: { quote: STOCK, source: 'kody-summary' } as StatedIntent };
        const out = decideWith(cartStockLimit, 'POST /carts/:id/items', [summary], { status: 201, body: { id: 7 } }, { status: 409, body: { error: 'not enough stock', available: 3 } });
        expect(out.decision).toMatchObject({ verdict: 'finding', findingKind: 'behavior_change' });
    });

    it('never over a 5xx', () => {
        const any = ruleOnly('/carts/{{cart_id}}/items', { productId: 1, quantity: 5 }, STOCK, { kind: 'status', status: 500 });
        const out = decideWith(cartStockLimit, 'POST /carts/:id/items', [any], { status: 201, body: { id: 7 } }, { status: 500, body: { error: 'boom' } });
        expect(out.decision.verdict).toBe('finding');
    });

    it('a bare status lends nothing when the text gives the request shape several statuses', () => {
        const accepted = ruleOnly('/carts/{{cart_id}}/items', { productId: 1, quantity: 1 }, 'Adding what is in stock still answers 201.', { kind: 'status', status: 201 });
        const out = decideWith(cartStockLimit, 'POST /carts/:id/items', [stock, accepted], { status: 201, body: { id: 7 } }, { status: 409, body: { error: 'not enough stock', available: 3 } });
        expect(out.checks).toEqual([]);
        expect(out.decision.verdict).toBe('finding');
    });

    describe('a pure refactor keeps its regressions (kr-shop #51: "Every endpoint should answer exactly what it answered before")', () => {
        const REFACTOR = 'Pure refactor, no behavior change intended. Every endpoint should answer exactly what it answered before.';

        it('`POST /carts/:id/items` with a bad quantity on a missing cart, 404 → 400, stays a regression whatever rule-only intent the route has', () => {
            const badQuantity = probe('cart-missing-bad-quantity', 'POST', '/carts/999/items', { productId: 1, quantity: 0 });
            const rules = [
                stock,
                ruleOnly('/carts/{{cart_id}}/items', { productId: 1, quantity: 0 }, REFACTOR, { kind: 'status', status: 404 }),
                ruleOnly('/carts/{{cart_id}}/items', { productId: 1, quantity: 0 }, REFACTOR, { kind: 'includes', path: '$', value: 'cart not found' }),
            ];
            const out = decideWith(badQuantity, 'POST /carts/:id/items', rules, { status: 404, body: { error: 'cart not found' } }, { status: 400, body: { error: 'quantity must be positive' } });
            expect(out.before).toMatchObject({ verdict: 'finding', findingKind: 'behavior_change' });
            expect(out.decision).toMatchObject({ verdict: 'finding', findingKind: 'behavior_change' });
            expect(out.statedIntents).toEqual([]);
            // The stock sentence alone is lent its 409, which does not hold on the 400: dropped, the regression stands.
            const alone = decideWith(badQuantity, 'POST /carts/:id/items', [stock], { status: 404, body: { error: 'cart not found' } }, { status: 400, body: { error: 'quantity must be positive' } });
            expect(alone.checks).toHaveLength(1);
            expect(alone.decision).toMatchObject({ verdict: 'finding', findingKind: 'behavior_change' });
            expect(alone.statedIntents).toEqual([]);
        });

        it('`GET /orders/:id` of a missing order, 404 → 200, stays a regression: a held rule over the answer never reads the status', () => {
            const missing = probe('order-missing', 'GET', '/orders/999');
            const rules = [
                ruleOnly('/orders/{{order_id}}', undefined, REFACTOR, { kind: 'status', status: 404 }),
                ruleOnly('/orders/{{order_id}}', undefined, '`total` is `unitPrice × quantity`.', { kind: 'computed', path: '$.total', expr: '$.unitPrice * $.quantity' }),
            ];
            const out = decideWith(missing, 'GET /orders/:id', rules, { status: 404, body: { error: 'order not found' } }, { status: 200, body: { id: 999, unitPrice: 0, quantity: 0, total: 0 } });
            expect(out.before).toMatchObject({ verdict: 'finding', findingKind: 'behavior_change' });
            expect(out.decision).toMatchObject({ verdict: 'finding', findingKind: 'behavior_change' });
        });
    });
});

describe('decideStatedIntent: a request nothing answers on either side', () => {
    // Seen live 2026-12-28: a pull request's text says a card answers 200, the check asked for its route through an
    // environment whose stand-in does not serve it, and both sides answered the same 404: published as "not what the PR describes".
    const p = probe('intent-1', 'GET', '/till/history');
    const answered = (side: 'base' | 'pr', r: number, status: number, body: string): GateStep => {
        const result = { executor: 'observer', imageId: IMAGE, transport: 'ok', http: { status, headers: { 'content-type': 'application/json' }, body } } as unknown as ProbeResult;
        return { stepId: `nf${++n}`, probeId: p.id, side, round: r, executor: 'observer', imageId: IMAGE, transport: 'ok', vmHealth: 'ok', timedOut: false, fields: normalizeFields(p, result), readyStatus: READY };
    };
    const NOTHING = '{"error":"nothing answers GET /till/history here"}';
    const said = check('intent-1', 'The card answers 200.', { kind: 'status', status: 200 });
    const same = { verdict: 'not_reproduced' as const, reason: 'same on both sides' };
    const decide = (steps: GateStep[], entryPoint = 'unmapped') => decideStatedIntent(same, steps, [said], { entryPoint, mismatch: true, pinnedImageId: IMAGE });

    it.each([404, 405])('is no intent mismatch when both sides give the same %i on a request no entry point of the diff backs', (status) => {
        const out = decide([answered('base', 1, status, NOTHING), answered('base', 2, status, NOTHING), answered('pr', 1, status, NOTHING)]);
        expect(out.decision.verdict).toBe('not_reproduced');
        expect(out.statedIntents).toEqual([{ probeId: 'intent-1', source: 'description', quote: 'The card answers 200.', assertions: 1, rounds: 1, held: 0, failures: [], inconclusive: 1 }]);
    });

    it('a round of main that lost its machine cancels nothing, and alone proves nothing', () => {
        const lost = { ...answered('base', 2, 404, NOTHING), vmHealth: 'lost' as const, fields: {} } as GateStep;
        expect(decide([answered('base', 1, 404, NOTHING), lost, answered('pr', 1, 404, NOTHING)]).decision.verdict).toBe('not_reproduced');
        expect(decide([lost, answered('pr', 1, 404, NOTHING)]).decision.verdict).toBe('intent_mismatch');
    });

    it('still decides on a route the diff changes', () => {
        const out = decide([answered('base', 1, 404, NOTHING), answered('base', 2, 404, NOTHING), answered('pr', 1, 404, NOTHING)], 'GET /till/history');
        expect(out.decision.verdict).toBe('intent_mismatch');
    });

    it.each([
        ['main answered it', 200, '{"rows":[]}'],
        ['main refused it with another body', 404, '{"error":"no such store"}'],
    ])('still decides when %s', (_name, status, body) => {
        const out = decide([answered('base', 1, status, body), answered('base', 2, status, body), answered('pr', 1, 404, NOTHING)]);
        expect(out.decision.verdict).toBe('intent_mismatch');
    });

    it('still decides when both sides fail alike with another status', () => {
        const out = decide([answered('base', 1, 400, NOTHING), answered('base', 2, 400, NOTHING), answered('pr', 1, 400, NOTHING)]);
        expect(out.decision.verdict).toBe('intent_mismatch');
    });
});

describe('decideStatedIntent: an HTML page answered where the text names an API route', () => {
    // A single-page app's static server answers its index.html for any path. A probe of `GET /till/history`
    // sent to it gets that page, 200 on both sides, main and the PR differing only in the bundle's hash. A sentence
    // that says the route answers 401 is then neither held nor failed: the request never reached that route.
    const page = (bundle: string) => `<!doctype html><html><head><script type="module" crossorigin src="/assets/index.${bundle}.js"></script></head><body><div id="app"></div></body></html>`;
    const p = probe('intent-1', 'GET', '/till/history');
    const htmlRound = (side: 'base' | 'pr', r: number, bundle: string): GateStep => {
        const result = { executor: 'observer', imageId: IMAGE, transport: 'ok', http: { status: 200, headers: { 'content-type': 'text/html' }, body: page(bundle) } } as unknown as ProbeResult;
        return { stepId: `h${++n}`, probeId: p.id, side, round: r, executor: 'observer', imageId: IMAGE, transport: 'ok', vmHealth: 'ok', timedOut: false, fields: normalizeFields(p, result), readyStatus: READY };
    };
    const steps = [htmlRound('base', 1, 'ad2027a1'), htmlRound('base', 2, 'ad2027a1'), htmlRound('pr', 1, 'ed95d1f4')];
    const said = check('intent-1', '`GET /till/history` responde 401 e o modal fica no erro.', { kind: 'status', status: 401 });
    const decision = { verdict: 'not_reproduced' as const, reason: 'same on both sides' };

    it('is no intent mismatch on a request no entry point of the diff backs', () => {
        const out = decideStatedIntent(decision, steps, [said], { entryPoint: 'unmapped', mismatch: true, pinnedImageId: IMAGE });
        expect(out.decision.verdict).toBe('not_reproduced');
        expect(out.statedIntents).toEqual([expect.objectContaining({ assertions: 1, held: 0, inconclusive: 1, failures: [] })]);
    });

    it('still decides when only the PR answers a page (main answered JSON)', () => {
        const json = (r: number): GateStep => {
            const result = { executor: 'observer', imageId: IMAGE, transport: 'ok', http: { status: 401, headers: { 'content-type': 'application/json' }, body: '{"error":"unauthorized"}' } } as unknown as ProbeResult;
            return { stepId: `j${++n}`, probeId: p.id, side: 'base', round: r, executor: 'observer', imageId: IMAGE, transport: 'ok', vmHealth: 'ok', timedOut: false, fields: normalizeFields(p, result), readyStatus: READY };
        };
        const out = decideStatedIntent(decision, [json(1), json(2), htmlRound('pr', 1, 'ed95d1f4')], [said], { entryPoint: 'unmapped', mismatch: true, pinnedImageId: IMAGE });
        expect(out.decision.verdict).toBe('intent_mismatch');
    });

    it('still decides on a route of the diff that serves the page itself', () => {
        const out = decideStatedIntent(decision, steps, [said], { entryPoint: 'GET /till/history', mismatch: true, pinnedImageId: IMAGE });
        expect(out.decision.verdict).toBe('intent_mismatch');
    });

    // Seen live: the diff changes the API's route, and the environment serves only the app's pages: `POST .../rule-requests`
    // answered the app's index on both sides, published as "not what the PR describes".
    it('is not decided on a route of the diff when the text reads a field of its JSON answer', () => {
        const field = check('intent-1', 'O status `applied` passa a sair de pedidos novos.', { kind: 'equals', path: '$.status', value: 'applied' });
        const on = (of: GateStep[], c = field) => decideStatedIntent(decision, of, [c], { entryPoint: 'GET /till/history', mismatch: true, pinnedImageId: IMAGE });
        const out = on(steps);
        expect(out.decision).toMatchObject({ verdict: 'inconclusive', reason: expect.stringContaining('not served in this environment') });
        expect(out.statedIntents).toEqual([expect.objectContaining({ held: 0, inconclusive: 1, failures: [] })]);
        // What the page itself says is still read on it.
        expect(on(steps, check('intent-1', 'The page says `Till closed`.', { kind: 'includes', path: '$', value: 'Till closed' })).decision.verdict).toBe('intent_mismatch');
        // Main served the route: a page the PR alone answers is its own.
        const json = { ...steps[0], fields: normalizeFields(p, { executor: 'observer', imageId: IMAGE, transport: 'ok', http: { status: 200, headers: { 'content-type': 'application/json' }, body: '{"status":"waiting"}' } } as unknown as ProbeResult) };
        expect(on([json, { ...json, stepId: 'other', round: 2 }, steps[2]]).decision.verdict).toBe('intent_mismatch');
    });

    // Every page below answers a request no entry point of the diff backs, on both sides, through the real gate: the
    // page server's answer, whatever the PR did to that page, decides no claim about the API route the text names
    // (review of #3187). Telling a changed view from a changed fallback page would need another signal (the diff
    // touching a view on that path), which the gate does not have: a server-rendered view the PR changed, reached by
    // a route the diff does not map, is not decided either.
    const pageReplay = (base: (r: number) => { status?: number; body: string }, pr: (r: number) => { status?: number; body: string }) => {
        const at = (side: 'base' | 'pr', r: number, a: { status?: number; body: string }): GateStep => {
            const result = { executor: 'observer', imageId: IMAGE, transport: 'ok', http: { status: a.status ?? 200, headers: { 'content-type': 'text/html' }, body: a.body } } as unknown as ProbeResult;
            return { stepId: `pg${++n}`, probeId: p.id, side, round: r, executor: 'observer', imageId: IMAGE, transport: 'ok', vmHealth: 'ok', timedOut: false, fields: normalizeFields(p, result), expectedHolds: expectedHolds(p, result, undefined, [said]), readyStatus: READY };
        };
        const steps: GateStep[] = [];
        let b = 0;
        let r = 0;
        const playBase = () => steps.push(at('base', ++b, base(b)));
        const playPr = () => steps.push(at('pr', ++r, pr(r)));
        playBase();
        playBase();
        playPr();
        let d: GateDecision = decideProbe(steps, { pinnedImageId: IMAGE });
        while (d.kind === 'more_rounds') {
            for (let i = 0; i < d.base; i++) playBase();
            for (let i = 0; i < d.pr; i++) playPr();
            d = decideProbe(steps, { pinnedImageId: IMAGE });
        }
        const gated = decideNewEndpoint(d, steps, { addedByDiff: false });
        return { gated, out: decideStatedIntent(gated, steps, [said], { entryPoint: 'unmapped', mismatch: true, pinnedImageId: IMAGE }) };
    };
    const spa = (head = '<title>Till</title>', extra = '') => `<!doctype html><html><head>${head}<script type="module" crossorigin src="/assets/index.ad2027a1.js"></script>${extra}</head><body><div id="app"></div></body></html>`;

    it.each([
        ['the PR adds a modulepreload link to the index', () => ({ body: spa() }), () => ({ body: spa(undefined, '<link rel="modulepreload" crossorigin href="/assets/vendor.c0ffee12.js">') }), 'pre_existing'],
        ['the PR adds a stylesheet to the index', () => ({ body: spa() }), () => ({ body: spa(undefined, '<link rel="stylesheet" href="/assets/vendor.c0ffee12.css">') }), 'finding'],
        [
            "the PR changed an SSR 404 page's layout",
            () => ({ status: 404, body: '<!doctype html><html><head><title>Not found</title></head><body><main><h1>Not found</h1></main></body></html>' }),
            () => ({ status: 404, body: '<!doctype html><html><head><title>Not found</title></head><body><div class="shell"><nav><a href="/">Home</a></nav><main><h1>Not found</h1></main></div></body></html>' }),
            'finding',
        ],
        [
            'the page carries per-request text, the same code on both sides',
            (r: number) => ({ body: `<!doctype html><html><head><title>Till</title></head><body><main><p>Request ${(r * 7919).toString(36)}</p></main></body></html>` }),
            (r: number) => ({ body: `<!doctype html><html><head><title>Till</title></head><body><main><p>Request ${(r * 104729).toString(36)}</p></main></body></html>` }),
            'pre_existing',
        ],
        ['the PR edits only the index title', () => ({ body: spa() }), () => ({ body: spa('<title>Till POS</title>') }), 'finding'],
        ['main and the PR differ only in the bundle hash', () => ({ body: spa() }), () => ({ body: spa().replace('ad2027a1', 'ed95d1f4') }), 'pre_existing'],
    ] as const)('is no intent mismatch when %s: the gate\'s verdict stands', (_what, base, pr, verdict) => {
        // The rounds carry the claim's expectation, as an intent probe's do (it fails on both sides: 200, not 401).
        const { gated, out } = pageReplay(base, pr);
        expect(gated.verdict).toBe(verdict);
        expect(out.decision.verdict).toBe(verdict);
        expect(out.statedIntents.every((s) => s.failures.length === 0)).toBe(true);
    });
});

// Seen live (2026-12-28): the text gave `GET /menu` a 400 for a bad id. The planner's requests got it; the author's sent both ids at once, or left a
// field out, and were refused with 422 on main and on the PR alike: four "not what the PR describes" on a PR that does what it says.
describe('refusedForAnotherReason', () => {
    const p = probe('intent-1', 'GET', '/menu?storeId=..&slug=..');
    const steps = (base: number, pr: number, more: GateStep[] = []) => [round(p, 'base', 1, base, {}), round(p, 'base', 2, base, {}), round(p, 'pr', 1, pr, {}), ...more];
    const says = (status: number, over = {}): IntentAssertion[] => [{ kind: 'status', status, ...over }];
    const HELD = [{ base: 502, pr: 400 }];

    it('a request both sides refuse alike proves nothing once the route gave the stated status to another one', () => {
        expect(refusedForAnotherReason(says(400), steps(422, 422), HELD)).toBe('both sides refused this request with 422, for something else in it; another request to this route got the 400 the text describes');
    });

    it.each<[string, IntentAssertion[], GateStep[], Array<{ base: number; pr: number }>]>([
        ['no other request got it', says(400), steps(422, 422), []],
        ['main gave it to the other request too', says(400), steps(422, 422), [{ base: 400, pr: 400 }]],
        ['the sides answered differently', says(400), steps(502, 422), HELD],
        ['the PR let the request through', says(400), steps(200, 200), HELD],
        ['a round answered another status', says(400), steps(422, 422, [round(p, 'pr', 2, 500, {})]), HELD],
        ['the text also states what the answer holds', [...says(400), { kind: 'includes', path: '$.error', value: 'bad id' } as IntentAssertion], steps(422, 422), HELD],
        ['the text states a success', says(201), steps(422, 422), [{ base: 404, pr: 201 }]],
    ])('stays a mismatch when %s', (_when, assertions, played, onRoute) => {
        expect(refusedForAnotherReason(assertions, played, onRoute)).toBeUndefined();
    });
});
