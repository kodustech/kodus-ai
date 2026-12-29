import type { BrowserIntent } from '@libs/runtime/contracts/browser-intent';
import type { Probe } from '@libs/runtime/probe/probe.schema';

import { decideProbe, type GateStep } from './gate';
import { browserIntentChecksFor, decideBrowserIntent, readsOfPage } from './browser-intent';

// kr-shop#50 (dev VM calibration, 2026-12-08): "The orders page shows each
// order's status." The planner's browser probe on GET / read `#orders` in its
// expectText step; the text differs between main and the PR and the gate
// called it a regression. These are the fields the replay produces for it
// (worker/run/probe-fields.ts browserFields).

const IMAGE = 'img-kr-shop';
const SENTENCE = "The orders page shows each order's status.";

const ordersProbe: Probe = {
    id: 'orders-page',
    origin: 'agent',
    purpose: "the orders page draws each order's status beside its item and quantity",
    expected: 'the orders list',
    compare: ['pixels'],
    spec: {
        kind: 'browser',
        target: { service: 'app', port: 3000 },
        steps: [{ goto: '/' }, { waitFor: '#orders' }, { expectText: ['h1', 'Orders'] }, { screenshot: 'orders' }, { expectText: ['#orders', 'keyboard'] }],
        timeoutMs: 30_000,
    },
} as Probe;

const MAIN_LIST = 'keyboard × 2\nmouse × 1';
const PR_LIST = 'keyboard × 2 · paid\nmouse × 1 · pending';

let n = 0;
const step = (side: 'base' | 'pr', round: number, fields: Record<string, string>): GateStep => ({
    stepId: `b${++n}`,
    probeId: ordersProbe.id,
    side,
    round,
    executor: 'observer',
    imageId: IMAGE,
    transport: 'ok',
    vmHealth: 'ok',
    timedOut: false,
    fields,
    expectedHolds: true,
});

const page = (list: string, heading = 'Orders', pixels = 'same') => ({ steps: 'ok,ok,ok,ok,ok', 'step.2.value': heading, 'pixels.3': pixels, 'step.4.value': list });

function sides(pr: Record<string, string>, base = page(MAIN_LIST)): GateStep[] {
    return [step('base', 1, base), step('base', 2, base), step('pr', 1, pr), step('pr', 2, pr)];
}

const statusIntent = (source: BrowserIntent['intent']['source'] = 'description'): BrowserIntent => ({
    id: 'intent-page-1',
    page: '/',
    intent: { quote: SENTENCE, source },
    assertions: [{ kind: 'eachLineIncludes', selector: '#orders', anyOf: ['pending', 'paid', 'shipped', 'delivered', 'cancelled'] }],
});

function run(steps: GateStep[], intents: BrowserIntent[]) {
    const decision = decideProbe(steps, { pinnedImageId: IMAGE });
    return { before: decision, ...decideBrowserIntent(decision, steps, ordersProbe, browserIntentChecksFor(ordersProbe, intents), { pinnedImageId: IMAGE }) };
}

describe('browser intent checks', () => {
    it("kr-shop#50: the only differing step is the orders list the sentence describes, and each PR row shows a status: a described change", () => {
        const { before, decision, statedIntents } = run(sides(page(PR_LIST, 'Orders', 'changed')), [statusIntent()]);
        expect(before).toMatchObject({ verdict: 'finding', findingKind: 'behavior_change' });
        expect(decision.verdict).toBe('described_change');
        expect(statedIntents).toEqual([expect.objectContaining({ probeId: 'intent-page-1', quote: SENTENCE, source: 'description', assertions: 1, held: 1, failures: [] })]);
    });

    it('the same PR with another differing step on the page the sentence does not describe (the heading): it stays a regression', () => {
        const { before, decision, statedIntents } = run(sides(page(PR_LIST, 'My orders')), [statusIntent()]);
        expect(decision).toEqual(before);
        expect(decision.verdict).toBe('finding');
        expect(statedIntents[0]).toMatchObject({ held: 1, failures: [] });
    });

    it("kr-shop#52: a sentence of Kody's own summary never explains a difference", () => {
        const { before, decision } = run(sides(page(PR_LIST)), [statusIntent('kody-summary')]);
        expect(decision).toEqual(before);
        expect(decision.verdict).toBe('finding');
    });

    it('the PR page does not show a status: the finding stays, and the failed assertion is recorded (not what the PR describes)', () => {
        const { before, decision, statedIntents } = run(sides(page('keyboard × 2 ·\nmouse × 1')), [statusIntent()]);
        expect(decision).toEqual(before);
        expect(statedIntents).toEqual([
            expect.objectContaining({ quote: SENTENCE, held: 0, failures: [expect.objectContaining({ assertion: expect.stringContaining('#orders'), received: 'keyboard × 2 ·' })] }),
        ]);
    });

    it('a pixel difference alone is never made intended', () => {
        const { before, decision } = run(sides(page(MAIN_LIST, 'Orders', 'changed')), [statusIntent()]);
        expect(decision).toEqual(before);
        expect(decision.verdict).not.toBe('described_change');
    });

    it('a step the assertion reads inside the selector (`#orders li` under `#orders`) is covered; a class selector lends no descendant', () => {
        const nested = { ...ordersProbe, spec: { ...ordersProbe.spec, steps: [{ goto: '/' }, { expectText: ['#orders li', 'keyboard'] }] } } as Probe;
        const at = (list: string) => ({ steps: 'ok,ok', 'step.1.value': list });
        const steps = sides(at(PR_LIST), at(MAIN_LIST));
        const d = decideProbe(steps, { pinnedImageId: IMAGE });
        const check = (selector: string): BrowserIntent => ({ ...statusIntent(), assertions: [{ kind: 'textIncludes', selector, value: 'paid' }] });
        expect(decideBrowserIntent(d, steps, nested, browserIntentChecksFor(nested, [check('#orders')]), { pinnedImageId: IMAGE }).decision).toEqual(d);
        const same = (selector: string): BrowserIntent => ({ ...statusIntent(), assertions: [{ kind: 'textIncludes', selector, value: 'paid' }] });
        const withOrders = { ...nested, spec: { ...nested.spec, steps: [{ goto: '/' }, { expectText: ['#orders', 'keyboard'] }, { expectText: ['#orders li', 'keyboard'] }] } } as Probe;
        const both = (list: string) => ({ steps: 'ok,ok,ok', 'step.1.value': list, 'step.2.value': list.split('\n')[0] });
        const s2 = sides(both(PR_LIST), both(MAIN_LIST));
        const d2 = decideProbe(s2, { pinnedImageId: IMAGE });
        expect(decideBrowserIntent(d2, s2, withOrders, browserIntentChecksFor(withOrders, [same('#orders')]), { pinnedImageId: IMAGE }).decision.verdict).toBe('described_change');
        const byClass = { ...withOrders, spec: { ...withOrders.spec, steps: [{ goto: '/' }, { expectText: ['.orders', 'keyboard'] }, { expectText: ['.orders li', 'keyboard'] }] } } as Probe;
        expect(decideBrowserIntent(d2, s2, byClass, browserIntentChecksFor(byClass, [same('.orders')]), { pinnedImageId: IMAGE }).decision.verdict).toBe('finding');
    });

    it('main stopped at the described step and the PR passed the steps after it: covered; the PR skipping a later step is not', () => {
        const base = { steps: 'ok,ok,ok,ok,fail:mismatch', 'step.2.value': 'Orders', 'step.4.value': MAIN_LIST };
        const pr = { steps: 'ok,ok,ok,ok,ok', 'step.2.value': 'Orders', 'step.4.value': PR_LIST };
        const intent: BrowserIntent = { ...statusIntent(), assertions: [{ kind: 'textIncludes', selector: '#orders', value: 'paid' }] };
        const probe = { ...ordersProbe, spec: { ...ordersProbe.spec, steps: [...(ordersProbe.spec as { steps: unknown[] }).steps, { expectText: ['footer', 'kr-shop'] }] } } as Probe;
        const covered = sides({ ...pr, steps: `${pr.steps},ok`, 'step.5.value': 'kr-shop' }, { ...base, steps: `${base.steps},fail:skipped` });
        const d = decideProbe(covered, { pinnedImageId: IMAGE });
        expect(d).toMatchObject({ verdict: 'finding', findingKind: 'behavior_change' });
        expect(decideBrowserIntent(d, covered, probe, browserIntentChecksFor(probe, [intent]), { pinnedImageId: IMAGE }).decision.verdict).toBe('described_change');
        const prSkipped = sides({ ...pr, steps: 'ok,ok,ok,ok,fail:mismatch,fail:skipped' }, { ...base, steps: 'ok,ok,ok,ok,ok,ok', 'step.5.value': 'kr-shop' });
        const d2 = decideProbe(prSkipped, { pinnedImageId: IMAGE });
        expect(d2.verdict).toBe('finding');
        expect(decideBrowserIntent(d2, prSkipped, probe, browserIntentChecksFor(probe, [intent]), { pinnedImageId: IMAGE }).decision).toEqual(d2);
    });

    it('a check is read only on a planned browser probe of its page', () => {
        expect(browserIntentChecksFor(ordersProbe, [{ ...statusIntent(), page: '/orders' }])).toEqual([]);
        expect(browserIntentChecksFor(ordersProbe, [{ ...statusIntent(), page: '/?tab=all' }])).toHaveLength(1);
    });

    describe('a label the page does not show as text', () => {
        const label = (value: string): BrowserIntent => ({ ...statusIntent(), assertions: [{ kind: 'textIncludes', selector: '#orders', value }] });
        const read = (list: string, files: { patch: string }[]) => {
            const steps = sides(page(list));
            const checks = browserIntentChecksFor(ordersProbe, [label('Orders by status')]);
            const [r] = decideBrowserIntent(decideProbe(steps, { pinnedImageId: IMAGE }), steps, ordersProbe, checks, { pinnedImageId: IMAGE, files }).statedIntents;
            return { failures: r.failures.length, inconclusive: r.inconclusive };
        };

        it.each([
            ['+    label="Orders by status"', { failures: 0, inconclusive: 1 }],
            ["+  <ul aria-label={'Orders by status'}>", { failures: 0, inconclusive: 1 }],
            ['+  <h2>Orders by status</h2>', { failures: 1, inconclusive: 0 }],
            ["+  const title = 'Orders by status';", { failures: 1, inconclusive: 0 }],
            ['+    label="Orders by status"\n+  <h2>Orders by status</h2>', { failures: 1, inconclusive: 0 }],
            ['-    label="Orders by status"', { failures: 1, inconclusive: 0 }],
            ['-  <h2>Orders by status</h2>\n+    label="Orders by status"', { failures: 1, inconclusive: 0 }],
            ['+  // aria-label="Orders by status"', { failures: 1, inconclusive: 0 }],
            ['+  <!-- Orders by status -->\n+    label="Orders by status"', { failures: 0, inconclusive: 1 }],
            [`+  <p title="Orders by status">${'x'.repeat(2_000)}</p>`, { failures: 1, inconclusive: 0 }],
        ])('the diff has %j', (patch, expected) => {
            expect(read(PR_LIST, [{ patch }])).toEqual(expected);
        });

        // Seen live: "Show remaining actions, renewal and charges together", and the page writes "105 actions left".
        it.each([
            ['Show orders by status and their totals together.', "+  title: 'Status'", { failures: 0, inconclusive: 1 }],
            ['Show orders by status and their totals together.', "+  title: 'Orders By Status'", { failures: 0, inconclusive: 1 }],
            // Seen live: Slack's text has the words as the description does, the page's new section starts with a capital, and the check read the section next to it.
            ['Show orders by status in a section of their own.', "+  title: 'Orders by status: open and done'\n+  slack(`(orders by status: ${n})`)", { failures: 0, inconclusive: 1 }],
            ['Show orders by status and their totals together.', "+  title: 'orders by status'", { failures: 1, inconclusive: 0 }],
            ['Show orders by status and their totals together.', "-  title: 'Orders by status'\n+  title: 'orders by status'", { failures: 1, inconclusive: 0 }],
            // Main wrote these words and the PR takes them away: another line with a capital does not explain the page without them.
            ['Show orders by status and their totals together.', "-  title: 'orders by status'\n+  slack('Orders by status')", { failures: 1, inconclusive: 0 }],
            ['Show orders by status and their totals together.', `+  title: 'Orders by status'\n+${'x'.repeat(2_000)} Orders by status`, { failures: 1, inconclusive: 0 }],
            ['Rename the list to "orders by status".', "+  title: 'Orders by status'", { failures: 1, inconclusive: 0 }],
            ['Show orders by status and their totals together.', '+  // orders by status', { failures: 1, inconclusive: 0 }],
            ['Rename the list to "Orders by status".', "+  title: 'Status'", { failures: 1, inconclusive: 0 }],
            ['The list is now **Orders by status**, sorted.', "+  title: 'Status'", { failures: 1, inconclusive: 0 }],
        ])('the sentence %j over a diff with %j', (quote, patch, expected) => {
            const steps = sides(page(PR_LIST));
            const check: BrowserIntent = { ...label('orders by status'), intent: { quote, source: 'description' } };
            const [r] = decideBrowserIntent(decideProbe(steps, { pinnedImageId: IMAGE }), steps, ordersProbe, [check], { pinnedImageId: IMAGE, files: [{ patch }] }).statedIntents;
            expect({ failures: r.failures.length, inconclusive: r.inconclusive }).toEqual(expected);
        });

        // Seen live (2026-12-29): the new sentence was in the dialog's text, which another check read; the author looked for it in
        // the analysis panel, and three checks counted as "not what the PR describes".
        describe('may be in another part of the page', () => {
            const dialog = { ...ordersProbe, id: 'dialog', spec: { kind: 'browser', steps: [{ goto: '/?tab=paid' }, { expectText: ['[role=dialog]', 'Total'] }], timeoutMs: 30_000 } } as Probe;
            const both = (base: string, pr: string, probe = dialog) => {
                const own = sides(page(PR_LIST));
                const other = (side: 'base' | 'pr', round: number, text: string) => ({ ...step(side, round, { steps: 'ok,ok', 'step.1.value': text }), probeId: probe.id });
                const all = [...own, other('base', 1, base), other('base', 2, base), other('pr', 1, pr), other('pr', 2, pr)];
                const reads = readsOfPage(ordersProbe, [ordersProbe, probe], all, IMAGE);
                const [r] = decideBrowserIntent(decideProbe(own, { pinnedImageId: IMAGE }), own, ordersProbe, [label('Paid with a card')], { pinnedImageId: IMAGE, reads }).statedIntents;
                return { failures: r.failures.length, inconclusive: r.inconclusive };
            };

            it('that the PR added it to', () => expect(both('Total', 'Total\nPaid with a card')).toEqual({ failures: 0, inconclusive: 1 }));

            it('but not when main already showed it there, may have, or no other part has it', () => {
                expect(both('Total\nPaid with a card', 'Total\nPaid with a card')).toEqual({ failures: 1, inconclusive: 0 });
                expect(both('x'.repeat(512), 'Total\nPaid with a card')).toEqual({ failures: 1, inconclusive: 0 });
                expect(both('Total', 'Total')).toEqual({ failures: 1, inconclusive: 0 });
            });

            it('nor when it is on another page', () => {
                const elsewhere = { ...dialog, spec: { ...dialog.spec, steps: [{ goto: '/help' }, { expectText: ['main', 'Total'] }] } } as Probe;
                expect(both('Total', 'Total\nPaid with a card', elsewhere)).toEqual({ failures: 1, inconclusive: 0 });
            });

            it('nor when the check had left for another page by then', () => {
                const walks = { ...dialog, spec: { ...dialog.spec, steps: [{ goto: '/' }, { goto: '/help' }, { expectText: ['main', 'Total'] }] } } as Probe;
                const at = (side: 'base' | 'pr', round: number, text: string) => ({ ...step(side, round, { steps: 'ok,ok,ok', 'step.2.value': text }), probeId: walks.id });
                expect(readsOfPage(ordersProbe, [walks], [at('base', 1, 'Total'), at('pr', 1, 'Paid with a card')], IMAGE)).toEqual([]);
            });
        });

        it('may come after the point where the cell cut the text', () => {
            expect(read('ã'.repeat(256), [])).toEqual({ failures: 0, inconclusive: 1 });
            expect(read('ã'.repeat(200), [])).toEqual({ failures: 1, inconclusive: 0 });
        });
    });

    // Seen live (2026-12-29): "in the list: At the counter, Table 7" was asked of the list's heading and of each price.
    describe('every line of a list', () => {
        const list = (where: string) => `LAUNCHED NOW\nBA001\nGil · ${where}\n$ 7.70\nTo charge at the desk`;
        const read = (base: string, pr: string) => {
            const steps = sides(page(pr), page(base));
            const check: BrowserIntent = { ...statusIntent(), assertions: [{ kind: 'eachLineIncludes', selector: '#orders', anyOf: ['At the counter', 'Table 7'] }] };
            const [r] = decideBrowserIntent(decideProbe(steps, { pinnedImageId: IMAGE }), steps, ordersProbe, [check], { pinnedImageId: IMAGE }).statedIntents;
            return { failures: r.failures.length, inconclusive: r.inconclusive };
        };

        it('says nothing when each row takes several lines and one of them holds the words', () => {
            expect(read(list('Takeaway'), list('At the counter'))).toEqual({ failures: 0, inconclusive: 1 });
            expect(read(list('At the counter'), list('At the counter'))).toEqual({ failures: 0, inconclusive: 1 });
        });

        it.each([
            ['no line holds them', list('Takeaway'), list('Delivery')],
            ['a line the PR changed lacks them', list('Takeaway'), `${list('At the counter')}\nBA002\nAna · Delivery`],
            ['one of two rows lacks them', 'Gil\nAna', 'Gil · Table 7\nAna'],
            ['two of three rows of one line lack them', 'Gil\nAna\nEva 2nd', 'Gil · Table 7\nAna\nEva 2nd'],
        ])('still fails when %s', (_, base, pr) => expect(read(base, pr)).toEqual({ failures: 1, inconclusive: 0 }));
    });
});
