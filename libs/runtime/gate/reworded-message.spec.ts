import { type IntentAssertion, KODY_SUMMARY_SOURCE, type StatedIntent } from '@libs/runtime/contracts/probe-assertions';
import type { Probe, ProbeResult } from '@libs/runtime/probe/probe.schema';

import { decideProbe, type GateStep } from './gate';
import { normalizeFields } from './probe-fields';
import { decideStatedIntent, statedIntentChecksFor } from './stated-intent';

// kr-shop #59: the PR rewords one error and says so ("`product <id> is not in the catalog` instead of
// `unknown product`"), and every answer that carried the new words was published as a regression.

const IMAGE = 'img';
const ENTRY = 'POST /carts/:id/items';
const SAID = 'Adding an unknown product to a cart now answers 400 with the error `product <id> is not in the catalog` instead of `unknown product`.';

const probe = (id: string, path: string, body: unknown): Probe => ({
    id,
    origin: 'agent',
    purpose: 'p',
    expected: 'e',
    compare: ['status', 'json'],
    spec: { kind: 'http', target: { service: 'app', port: 3000 }, method: 'POST', path, body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' }, timeoutMs: 10_000 },
});

type Answer = { status: number; body: unknown };

function verdictOf(o: { body: unknown; main: Answer; pr: Answer; quote?: string; message?: string; source?: StatedIntent['source']; prLater?: Answer; ownBody?: unknown; routeFailed?: boolean; twin?: boolean }) {
    const planned = probe('planned', '/carts/c-1/items', o.body);
    let n = 0;
    const round = (side: 'base' | 'pr', r: number, a: Answer): GateStep => ({
        stepId: `s${++n}`,
        probeId: planned.id,
        side,
        round: r,
        executor: 'observer',
        imageId: IMAGE,
        transport: 'ok',
        vmHealth: 'ok',
        timedOut: false,
        fields: normalizeFields(planned, { executor: 'observer', imageId: IMAGE, transport: 'ok', http: { status: a.status, headers: { 'content-type': 'application/json' }, body: JSON.stringify(a.body) } } as unknown as ProbeResult),
        readyStatus: 200,
    });
    const steps = [round('base', 1, o.main), round('base', 2, o.main), round('pr', 1, o.pr), round('pr', 2, o.prLater ?? o.pr)];
    const decision = decideProbe(steps, { pinnedImageId: IMAGE });
    if (decision.kind === 'more_rounds') throw new Error('undecided');
    const assertions: IntentAssertion[] = [
        { kind: 'status', status: 400 },
        { kind: 'includes', path: '$', value: o.message ?? 'is not in the catalog' },
    ];
    const rule = { probe: probe('intent-rule-1', '/carts/{{id}}/items', o.ownBody ?? { productId: 1, quantity: 1 }), intent: { quote: o.quote ?? SAID, source: o.source ?? ('description' as const) }, intentAssertions: assertions };
    const other = { probe: probe('intent-1', '/carts/c-2/items', { note: 'x' }), intent: { quote: 'Other.', source: 'description' as const }, intentAssertions: [{ kind: 'status', status: 201 } as IntentAssertion] };
    const twin = { ...rule, probe: { ...planned, id: 'intent-2' } };
    const { checks } = statedIntentChecksFor({ probe: planned, entryPoint: ENTRY }, [...(o.twin ? [twin] : []), ...(o.routeFailed ? [other] : [])], new Set(o.routeFailed ? ['intent-1'] : []), o.twin ? [] : [rule]);
    return decideStatedIntent(decision as never as { verdict: 'finding'; reason: string }, steps, checks, { mismatch: false, pinnedImageId: IMAGE, entryPoint: ENTRY, requestBody: planned.spec.kind === 'http' ? planned.spec.body : undefined }).decision.verdict;
}

const body = { productId: 999, quantity: 1 };
const main = { status: 400, body: { error: 'unknown product' } };
const reworded = (id: unknown) => ({ status: 400, body: { error: `product ${id} is not in the catalog` } });

describe('a message the PR rewords as its text says (kr-shop #59)', () => {
    it('is a described change: main answers the old words the sentence quotes, the PR the new ones', () => {
        expect(verdictOf({ body, main, pr: reworded(999) })).toBe('described_change');
    });

    it('whether the author asserted the whole message as written or its fixed part', () => {
        expect(verdictOf({ body, main, pr: reworded(999), message: 'product <id> is not in the catalog' })).toBe('described_change');
    });

    it('another field order of the same shape, and a message with no variable', () => {
        const quote = 'The error is now `product not found` instead of `unknown product`.';
        expect(verdictOf({ body: { quantity: 0, productId: 888 }, main, pr: { status: 400, body: { error: 'product not found' } }, quote, message: 'product not found' })).toBe('described_change');
    });

    it('on the very request the sentence names, and when the whole answer is the message', () => {
        expect(verdictOf({ body, main, pr: reworded(999), twin: true })).toBe('described_change');
        expect(verdictOf({ body, main: { status: 400, body: 'unknown product' }, pr: { status: 400, body: 'product 999 is not in the catalog' } })).toBe('described_change');
    });

    it.each([
        'The error `unknown product` is now `product not found`.',
        'Changes the error from `unknown product` to `product not found`.',
        'Changed the error `unknown product` to `product not found`.',
        'Changed `unknown product` to `product not found`.',
        'Replaced `unknown product` with `product not found`.',
        'Error text: `unknown product` → `product not found`.',
        'The error is `product not found` (was `unknown product`).',
        'O erro agora é `product not found` em vez de `unknown product`.',
        'O erro `unknown product` agora é `product not found`.',
    ])('however the sentence says one replaces the other: %s', (quote) => {
        expect(verdictOf({ body, main, pr: { status: 400, body: { error: 'product not found' } }, quote, message: 'product not found' })).toBe('described_change');
    });
});

describe('what a reworded message never explains', () => {
    it.each<[string, Parameters<typeof verdictOf>[0]]>([
        ['a variable that is not a value of the request', { body, main, pr: reworded(123) }],
        ['a variable the app could not fill', { body: { quantity: 1 }, main, pr: reworded(undefined) }],
        ['words around the message the text does not give', { body, main, pr: { status: 400, body: { error: 'product 999 is not in the catalog at /srv/app' } } }],
        ['main answering words the sentence does not quote', { body, main: { status: 400, body: { error: 'quantity must be a positive integer' } }, pr: reworded(999) }],
        ['a change the other way round', { body, main: reworded(999), pr: main }],
        ['another field that changed with it', { body, main: { status: 400, body: { error: 'unknown product', code: 1 } }, pr: { status: 400, body: { error: 'product 999 is not in the catalog', code: 2 } } }],
        ['a status that changed with it', { body, main: { status: 200, body: { error: 'unknown product', total: 1 } }, pr: { status: 500, body: { error: 'product 999 is not in the catalog', total: 1 } } }],
        ["a sentence of Kody's own summary", { body, main, pr: reworded(999), source: KODY_SUMMARY_SOURCE }],
        ['the old words being only an example value the sentence sends', { body, main: { status: 400, body: { error: 'sofa' } }, pr: reworded(999), quote: 'An item like `sofa` answers `product <id> is not in the catalog`.', ownBody: { item: 'sofa' } }],
        ['a sentence of the route that fails on its own request', { body, main, pr: reworded(999), routeFailed: true }],
        ['the same, when the sentence is about the very request played', { body, main, pr: reworded(999), routeFailed: true, twin: true }],
        ['two messages the sentence quotes for two cases, answered the wrong way round', { body, main, pr: { status: 400, body: { error: 'cart is empty' } }, quote: 'An unknown item answers `unknown product` and an empty cart answers `cart is empty`.', message: 'cart is empty' }],
        ['a replacement the sentence states of another message', { body, main, pr: { status: 400, body: { error: 'cart is empty' } }, quote: 'An unknown item answers `unknown product` and an empty cart answers `cart is empty` instead of `no items`.', message: 'cart is empty' }],
        ['a replacement that starts another clause', { body, main, pr: { status: 400, body: { error: 'cart is empty' } }, quote: 'An empty cart answers `cart is empty`, and instead of `unknown product` an unknown item answers `product not found`.', message: 'cart is empty' }],
        ['a replacement that starts another clause, in Portuguese', { body, main, pr: { status: 400, body: { error: 'cart is empty' } }, quote: 'Carrinho vazio responde `cart is empty`, e em vez de `unknown product` um item desconhecido responde `product not found`.', message: 'cart is empty' }],
        ['a sentence that quotes only the new message', { body, main, pr: reworded(999), quote: 'An unknown product answers 400 with `product <id> is not in the catalog`.' }],
    ])('%s', (_name, o) => {
        expect(verdictOf(o)).toBe('finding');
    });
});
