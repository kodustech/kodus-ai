import type { Probe, ProbeResult } from '@libs/runtime/probe/probe.schema';

import { decideProbe, type GateDecision, type GateStep } from './gate';
import { browserStepKindsOf, changeBlocksOf, decideDescribedAcceptance, decideDescribedAdditions, decideDescribedRefusal, decideIntendedChange, decideNewQueryParam, leafSpelledByDiff } from './intended-change';
import { normalizeFields } from './probe-fields';

// A difference the PR's diff spells out is the change it means, not a
// regression; a literal the diff does not touch that changes stays one.

const IMAGE = 'img-1';
let n = 0;
const step = (side: 'base' | 'pr', round: number, fields: Record<string, string>): GateStep => ({
    stepId: `s${++n}`,
    probeId: 'p',
    side,
    round,
    executor: 'observer',
    imageId: IMAGE,
    transport: 'ok',
    vmHealth: 'ok',
    timedOut: false,
    fields,
    expectedHolds: side === 'base',
});
/** Two rounds per side with the same fields, decided by the gate first, as the replay does. */
const rounds = (base: Record<string, string>, pr: Record<string, string>) => [step('base', 1, base), step('base', 2, base), step('pr', 1, pr), step('pr', 2, pr)];
const gate = (steps: GateStep[]) => decideProbe(steps, { pinnedImageId: IMAGE }) as Extract<GateDecision, { kind: 'verdict' }>;

// demo-nextjs#2: the PR rewords one feature line of the home page.
const PAGE = 'examples/with-docker/app/page.tsx';
const PAGE_PATCH = [
    '@@ -32,7 +32,7 @@ export default function Home() {',
    '             </p>',
    '             <ul className="list-disc list-inside space-y-2 text-zinc-600">',
    '               <li>Multi-stage Docker build for optimal image size</li>',
    '-              <li>Production-ready configuration</li>',
    '+              <li>Production configuration, ready to deploy</li>',
    '               <li>Security best practices (non-root user)</li>',
    '               <li>BuildKit cache mounts for faster builds</li>',
    '             </ul>',
].join('\n');
const LIST = (line: string) =>
    ['Multi-stage Docker build for optimal image size', line, 'Security best practices (non-root user)', 'BuildKit cache mounts for faster builds'].join('\n');
const MAIN_LIST = LIST('Production-ready configuration');
const PR_LIST = LIST('Production configuration, ready to deploy');
const PAGE_STEPS = browserStepKindsOf([{ goto: '/' }, { waitFor: '#main-heading' }, { expectText: ['ul.list-disc', 'x'] }, { screenshot: 'features' }]);
const pageDiff = [{ path: PAGE, patch: PAGE_PATCH }];
/** Every file of a diff as one the probed route is declared in: the case each test is about is elsewhere. */
const filesOf = (diff: ReadonlyArray<{ path: string }>) => diff.map((f) => f.path);

describe('decideIntendedChange', () => {
    it("demo-nextjs#2: main's text asserted, the PR's reworded line read: the PR's intended change, with both values and the line", () => {
        const steps = rounds(
            { steps: 'ok,ok,ok,ok', 'step.2.value': MAIN_LIST, 'pixels.3': 'same' },
            { steps: 'ok,ok,fail:mismatch,fail:skipped', 'step.2.value': PR_LIST },
        );
        const decision = gate(steps);
        expect(decision).toMatchObject({ verdict: 'finding', findingKind: 'behavior_change', differingFields: ['steps', 'step.2.value'] });

        const d = decideIntendedChange(decision, steps, { diff: pageDiff, reachableFiles: [PAGE], browserStepKinds: PAGE_STEPS });

        expect(d).toMatchObject({ verdict: 'finding', findingKind: 'behavior_change', differingFields: ['steps', 'step.2.value'] });
        expect(d.intendedChange).toEqual([
            { field: 'step.2.value', base: 'Production-ready configuration', pr: 'Production configuration, ready to deploy', file: PAGE, line: 35 },
        ]);
        expect(d.reason).toBe(`changed as the PR intended: "Production-ready configuration" on main, "Production configuration, ready to deploy" on the PR, as ${PAGE}:35 changes it`);
    });

    it("the PR's new text asserted (main fails the step) is the same intended change", () => {
        const steps = rounds(
            { steps: 'ok,ok,fail:mismatch,fail:skipped', 'step.2.value': MAIN_LIST },
            { steps: 'ok,ok,ok,ok', 'step.2.value': PR_LIST, 'pixels.3': 'same' },
        );
        const d = decideIntendedChange(gate(steps), steps, { diff: pageDiff, reachableFiles: [PAGE], browserStepKinds: PAGE_STEPS });
        expect(d).toMatchObject({ verdict: 'finding', intendedChange: [{ base: 'Production-ready configuration', pr: 'Production configuration, ready to deploy', line: 35 }] });
    });

    it('a text both sides show, asserted: the steps pass, the read text and the pixels differ, and the diff explains it', () => {
        const steps = [
            step('base', 1, { steps: 'ok,ok,ok,ok', 'step.2.value': MAIN_LIST, 'pixels.3': 'same' }),
            step('base', 2, { steps: 'ok,ok,ok,ok', 'step.2.value': MAIN_LIST, 'pixels.3': 'same' }),
            step('pr', 1, { steps: 'ok,ok,ok,ok', 'step.2.value': PR_LIST, 'pixels.3': 'changed' }),
            step('pr', 2, { steps: 'ok,ok,ok,ok', 'step.2.value': PR_LIST, 'pixels.3': 'changed' }),
        ].map((s) => ({ ...s, expectedHolds: true }));
        const decision = gate(steps);
        expect(decision).toMatchObject({ verdict: 'finding', differingFields: ['step.2.value', 'pixels.3'] });
        expect(decideIntendedChange(decision, steps, { diff: pageDiff, reachableFiles: [PAGE], browserStepKinds: PAGE_STEPS }).intendedChange).toHaveLength(1);
    });

    it('a JSON field the diff renames, its value unchanged, is the intended change', () => {
        const diff = [
            {
                path: 'src/users/users.controller.ts',
                patch: ['@@ -10,4 +10,4 @@ export class UsersController {', '     return {', '       id: user.id,', '-      userName: user.name,', '+      username: user.name,', '     };'].join('\n'),
            },
        ];
        const steps = rounds({ status: '200', 'json.id': '7', 'json.userName': '"ana"' }, { status: '200', 'json.id': '7', 'json.username': '"ana"' });
        const decision = gate(steps);
        expect(decision).toMatchObject({ verdict: 'finding', differingFields: ['json.userName', 'json.username'] });

        const d = decideIntendedChange(decision, steps, { diff, reachableFiles: filesOf(diff) });

        expect(d.intendedChange).toEqual([{ field: 'json.userName', base: 'userName', pr: 'username', file: 'src/users/users.controller.ts', line: 12 }]);
    });

    it('a JSON value the diff changes is the intended change, also when the new literal holds the old one', () => {
        const diff = [{ path: 'src/orders.ts', patch: ['@@ -3,3 +3,3 @@', ' if (!items.length) {', '-  throw new BadRequestException("cart is empty");', '+  throw new BadRequestException("your cart is empty");', ' }'].join('\n') }];
        const steps = rounds({ status: '400', 'json.error': '"cart is empty"' }, { status: '400', 'json.error': '"your cart is empty"' });
        expect(decideIntendedChange(gate(steps), steps, { diff, reachableFiles: filesOf(diff) }).intendedChange).toEqual([
            { field: 'json.error', base: 'cart is empty', pr: 'your cart is empty', file: 'src/orders.ts', line: 4 },
        ]);
    });

    it('a one-word JSON value is the intended change when the changed line names its key', () => {
        const diff = [{ path: 'src/account.ts', patch: ['@@ -1,1 +1,1 @@', '-  return { state: "active" };', '+  return { state: "disabled" };'].join('\n') }];
        const steps = rounds({ 'json.state': '"active"' }, { 'json.state': '"disabled"' });
        expect(decideIntendedChange(gate(steps), steps, { diff, reachableFiles: filesOf(diff) }).intendedChange).toEqual([{ field: 'json.state', base: 'active', pr: 'disabled', file: 'src/account.ts', line: 1 }]);
    });

    describe('stays a regression', () => {
        it('a page line the diff does not touch changes', () => {
            const steps = rounds(
                { steps: 'ok,ok,ok,ok', 'step.2.value': MAIN_LIST },
                { steps: 'ok,ok,ok,ok', 'step.2.value': MAIN_LIST.replace('Security best practices (non-root user)', 'Security best practices') },
            ).map((s) => ({ ...s, expectedHolds: true }));
            const decision = gate(steps);
            expect(decideIntendedChange(decision, steps, { diff: pageDiff, reachableFiles: [PAGE], browserStepKinds: PAGE_STEPS })).toBe(decision);
        });

        it('a JSON value the diff does not touch changes, beside one it does', () => {
            const diff = [{ path: 'src/a.ts', patch: ['@@ -1,2 +1,2 @@', '-  label: "Old",', '+  label: "New",', '   total: sum(items),'].join('\n') }];
            const steps = rounds({ 'json.label': '"Old"', 'json.total': '20' }, { 'json.label': '"New"', 'json.total': '0' });
            const decision = gate(steps);
            expect(decision).toMatchObject({ verdict: 'finding', differingFields: ['json.label', 'json.total'] });
            expect(decideIntendedChange(decision, steps, { diff, reachableFiles: filesOf(diff) })).toBe(decision);
        });

        it("the diff removes main's literal but the PR answers something it does not add (shop: 400 → 500)", () => {
            const diff = [{ path: 'src/orders.ts', patch: ['@@ -8,2 +8,2 @@', '-        if (!body.items.length) throw new BadRequestException("cart is empty");', '+        return this.orders.create(body);'].join('\n') }];
            const steps = rounds({ status: '400', 'json.error': '"cart is empty"' }, { status: '500', 'json.error': '"internal"' });
            const decision = gate(steps);
            expect(decideIntendedChange(decision, steps, { diff, reachableFiles: filesOf(diff) })).toBe(decision);
        });

        it("a field compared by digest (an HTML body) is never explained", () => {
            const steps = rounds({ status: '200', json: 'not_json', 'body.sha256': 'a' }, { status: '200', json: 'not_json', 'body.sha256': 'b' });
            const decision = gate(steps);
            expect(decideIntendedChange(decision, steps, { diff: pageDiff, reachableFiles: [PAGE] })).toBe(decision);
        });

        it('a renamed key whose value changes too', () => {
            const diff = [{ path: 'u.ts', patch: ['@@ -1,1 +1,1 @@', '-  userName: user.name,', '+  username: user.login,'].join('\n') }];
            const steps = rounds({ 'json.userName': '"ana"' }, { 'json.username': '"ana-1"' });
            const decision = gate(steps);
            expect(decideIntendedChange(decision, steps, { diff, reachableFiles: filesOf(diff) })).toBe(decision);
        });

        it("main's literal is still added back by the diff (a moved line, not a change)", () => {
            const diff = [{ path: 'a.ts', patch: ['@@ -1,1 +1,2 @@', '-  status: "active",', '+  status: "active",', '+  next: "enabled",'].join('\n') }];
            const steps = rounds({ 'json.status': '"active"' }, { 'json.status': '"enabled"' });
            const decision = gate(steps);
            expect(decideIntendedChange(decision, steps, { diff, reachableFiles: filesOf(diff) })).toBe(decision);
        });

        // A literal the diff changes somewhere else is not the probed behavior: a
        // coincidental number, boolean or short word never explains a regression.
        it('a broken route (200 → 500, ok true → false) beside an unrelated config file that changes 200 → 500 and true → false', () => {
            const diff = [{ path: 'src/config.ts', patch: ['@@ -1,2 +1,2 @@', '-export const MAX_ITEMS = 200;', '-export const strict = true;', '+export const MAX_ITEMS = 500;', '+export const strict = false;'].join('\n') }];
            const steps = rounds({ status: '200', 'json.ok': 'true' }, { status: '500', 'json.ok': 'false' });
            const decision = gate(steps);
            expect(decision).toMatchObject({ verdict: 'finding', differingFields: ['status', 'json.ok'] });
            expect(decideIntendedChange(decision, steps, { diff, reachableFiles: filesOf(diff) })).toBe(decision);
        });

        it('a status code is never explained, even by a line that sets it', () => {
            const diff = [{ path: 'src/orders.ts', patch: ['@@ -1,1 +1,1 @@', '-    res.status(200).json(order);', '+    res.status(201).json(order);'].join('\n') }];
            const steps = rounds({ status: '200' }, { status: '201' });
            const decision = gate(steps);
            expect(decideIntendedChange(decision, steps, { diff, reachableFiles: filesOf(diff) })).toBe(decision);
        });

        it('a JSON number is never explained, even with its key on the line', () => {
            const diff = [{ path: 'src/cart.ts', patch: ['@@ -1,1 +1,1 @@', '-  total: 20,', '+  total: 0,'].join('\n') }];
            const steps = rounds({ 'json.total': '20' }, { 'json.total': '0' });
            const decision = gate(steps);
            expect(decideIntendedChange(decision, steps, { diff, reachableFiles: filesOf(diff) })).toBe(decision);
        });

        it('a one-word JSON value changed on a line that does not name its key', () => {
            const diff = [{ path: 'src/flags.ts', patch: ['@@ -1,1 +1,1 @@', '-const mode = "active";', '+const mode = "disabled";'].join('\n') }];
            const steps = rounds({ 'json.state': '"active"' }, { 'json.state': '"disabled"' });
            const decision = gate(steps);
            expect(decideIntendedChange(decision, steps, { diff, reachableFiles: filesOf(diff) })).toBe(decision);
        });

        it('a literal changed only in a comment', () => {
            const diff = [{ path: 'src/orders.ts', patch: ['@@ -1,1 +1,1 @@', '-  // error: "cart is empty"', '+  // error: "your cart is empty"'].join('\n') }];
            const steps = rounds({ status: '400', 'json.error': '"cart is empty"' }, { status: '400', 'json.error': '"your cart is empty"' });
            const decision = gate(steps);
            expect(decideIntendedChange(decision, steps, { diff, reachableFiles: filesOf(diff) })).toBe(decision);
        });

        it('a literal changed only in a test file or a README', () => {
            const patch = ['@@ -1,1 +1,1 @@', '-  expect(body.error).toBe("cart is empty");', '+  expect(body.error).toBe("your cart is empty");'].join('\n');
            const steps = rounds({ status: '400', 'json.error': '"cart is empty"' }, { status: '400', 'json.error': '"your cart is empty"' });
            const decision = gate(steps);
            for (const path of ['src/orders.spec.ts', 'test/orders.e2e.ts', 'src/__tests__/orders.ts', 'README.md']) {
                expect(decideIntendedChange(decision, steps, { diff: [{ path, patch }], reachableFiles: [path] })).toBe(decision);
            }
        });

        it('a page number that changes, beside a diff that changes the same number elsewhere', () => {
            const diff = [{ path: 'src/limits.ts', patch: ['@@ -1,1 +1,1 @@', '-export const PAGE = 20;', '+export const PAGE = 0;'].join('\n') }];
            const steps = rounds({ steps: 'ok,ok', 'step.1.value': 'Total: 20' }, { steps: 'ok,ok', 'step.1.value': 'Total: 0' }).map((s) => ({ ...s, expectedHolds: true }));
            const decision = gate(steps);
            expect(decision).toMatchObject({ verdict: 'finding', differingFields: ['step.1.value'] });
            expect(decideIntendedChange(decision, steps, { diff, reachableFiles: filesOf(diff) })).toBe(decision);
        });

        // v-core N2: the diff is the PR author's text. Each decoy below swaps the
        // probed JSON value where it reaches nothing the route runs.
        describe('a decoy the route never runs (v-core N2)', () => {
            const steps = rounds({ status: '200', 'json.role': '"guest"' }, { status: '200', 'json.role': '"admin"' });
            const decision = gate(steps);
            const SWAP = ['@@ -1,3 +1,3 @@', ' const user = {', '-  role: "guest",', '+  role: "admin",', ' };'].join('\n');
            const ROUTE = 'src/me.controller.ts';

            it('in a file the probed route is not declared in', () => {
                const diff = [{ path: 'src/unused.ts', patch: SWAP }];
                expect(decideIntendedChange(decision, steps, { diff, reachableFiles: [ROUTE] })).toBe(decision);
            });

            it('in a doc or a text file, with or without a route', () => {
                for (const path of ['docs/guide.md', 'notes.txt', 'docs/api.rst']) {
                    expect(decideIntendedChange(decision, steps, { diff: [{ path, patch: SWAP }], reachableFiles: [ROUTE] })).toBe(decision);
                }
            });

            it('inside a block comment whose inner lines carry no star', () => {
                const patch = ['@@ -1,5 +1,5 @@', ' /*', '-  role: "guest",', '+  role: "admin",', ' */', ' export const x = 1;'].join('\n');
                expect(decideIntendedChange(decision, steps, { diff: [{ path: ROUTE, patch }], reachableFiles: [ROUTE] })).toBe(decision);
            });

            it('inside a block comment opened above the hunk, read from the file', () => {
                const content = ['/*', 'notes', 'more notes', 'and more', '  role: "admin",', '*/', 'export const x = 1;'].join('\n');
                const patch = ['@@ -3,4 +3,4 @@', ' more notes', ' and more', '-  role: "guest",', '+  role: "admin",', ' */'].join('\n');
                expect(decideIntendedChange(decision, steps, { diff: [{ path: ROUTE, patch, content }], reachableFiles: [ROUTE] })).toBe(decision);
            });

            it('inside a Python docstring', () => {
                const patch = ['@@ -1,5 +1,5 @@', ' def me():', '     """', '-    role: "guest",', '+    role: "admin",', '     """'].join('\n');
                expect(decideIntendedChange(decision, steps, { diff: [{ path: 'app/me.py', patch }], reachableFiles: ['app/me.py'] })).toBe(decision);
            });

            it('after the comment opens on a code row', () => {
                const patch = ['@@ -1,1 +1,1 @@', '-  const x = 1; // role: "guest"', '+  const x = 1; // role: "admin"'].join('\n');
                expect(decideIntendedChange(decision, steps, { diff: [{ path: ROUTE, patch }], reachableFiles: [ROUTE] })).toBe(decision);
            });

            it('with the key only inside another string', () => {
                const patch = ['@@ -1,1 +1,1 @@', '-  log("role: guest", "guest");', '+  log("role: admin", "admin");'].join('\n');
                expect(decideIntendedChange(decision, steps, { diff: [{ path: ROUTE, patch }], reachableFiles: [ROUTE] })).toBe(decision);
            });

            it('while the same swap in the route\'s own file, as code, is the intended change', () => {
                expect(decideIntendedChange(decision, steps, { diff: [{ path: ROUTE, patch: SWAP }], reachableFiles: [ROUTE] }).intendedChange).toEqual([
                    { field: 'json.role', base: 'guest', pr: 'admin', file: ROUTE, line: 2 },
                ]);
                const python = ['@@ -1,1 +1,1 @@', '-    return {"role": "guest"}', '+    return {"role": "admin"}'].join('\n');
                expect(decideIntendedChange(decision, steps, { diff: [{ path: 'app/me.py', patch: python }], reachableFiles: ['app/me.py'] }).intendedChange).toHaveLength(1);
            });
        });

        it('a finding that is not a behavior change (the machine lost on the PR)', () => {
            const decision: GateDecision = { kind: 'verdict', verdict: 'finding', findingKind: 'pr_destabilizes_machine', reason: 'r', differingFields: ['status'], maskedFields: [] };
            expect(decideIntendedChange(decision, [], { diff: pageDiff, reachableFiles: [PAGE] })).toBe(decision);
        });
    });

    it('a change that made one side skip an asserting step after it is inconclusive, not a regression and not settled', () => {
        const kinds = browserStepKindsOf([{ goto: '/' }, { expectText: ['ul.list-disc', 'x'] }, { click: '#deploy' }, { expectText: ['#status', 'Deployed'] }]);
        const steps = rounds(
            { steps: 'ok,ok,ok,ok', 'step.1.value': MAIN_LIST, 'step.3.value': 'Deployed' },
            { steps: 'ok,fail:mismatch,fail:skipped,fail:skipped', 'step.1.value': PR_LIST },
        );
        const decision = gate(steps);
        expect(decision.verdict).toBe('finding');

        const d = decideIntendedChange(decision, steps, { diff: pageDiff, reachableFiles: [PAGE], browserStepKinds: kinds });

        expect(d).toMatchObject({ verdict: 'inconclusive', intendedChange: [{ field: 'step.1.value', line: 35 }] });
        expect(d).not.toHaveProperty('findingKind');
        expect(d.reason).toContain('skipped steps 3, 4 after it');
    });
});

// A checkout PR (shaped like kr-shop #50, synthetic): the basket's view gains three fields and the purchases'
// queries select a new column. The diff spells each added key, so the additions are the PR's change; a removed
// field, a changed value, a status or a key the diff never spells stays a regression.
const BASKET = 'src/routes/basket.js';
const BASKET_PATCH = [
    '@@ -10,4 +10,12 @@',
    '-function view(id, lines) {',
    '-    return { id, lines, totalCents: totalCents(lines) };',
    '+function view(id, basket) {',
    '+    const total = totalCents(basket.lines);',
    '+    const discount = discountCents(basket.voucher, total);',
    '+    return {',
    '+        id,',
    '+        lines: basket.lines,',
    '+        totalCents: total,',
    '+        voucher: basket.voucher ? basket.voucher.code : null,',
    '+        discountCents: discount,',
    '+        payableCents: total - discount,',
    '+    };',
    ' }',
    '@@ -30,2 +38,3 @@',
    '-    res.status(201).json(view(req.params.id, lines));',
    "+    if (quantity > left(baskets, productId)) return res.status(409).json({ error: 'not enough stock' });",
    '+    res.status(201).json(view(req.params.id, basket));',
].join('\n');
const PURCHASES = 'src/routes/purchases.js';
const PURCHASES_PATCH = [
    '@@ -5,2 +5,3 @@',
    "-    const { rows } = await pool.query('SELECT id, item, quantity FROM purchases ORDER BY id');",
    '+    const { stage } = req.query;',
    "+    const { rows } = await pool.query('SELECT id, item, quantity, stage FROM purchases ORDER BY id');",
    '     res.json(rows);',
    '@@ -12,1 +13,1 @@',
    "-    const { rows } = await pool.query('SELECT id, item, quantity FROM purchases WHERE id = $1', [id]);",
    "+    const { rows } = await pool.query('SELECT id, item, quantity, stage FROM purchases WHERE id = $1', [id]);",
].join('\n');
const checkoutDiff = [
    { path: BASKET, patch: BASKET_PATCH },
    { path: PURCHASES, patch: PURCHASES_PATCH },
];
const BASKET_MAIN = { status: '201', 'json.id': '"b1"', 'json.lines': '[]', 'json.totalCents': '0' };
const BASKET_PR = { ...BASKET_MAIN, 'json.voucher': 'null', 'json.discountCents': '0', 'json.payableCents': '0' };
const LIST_MAIN = JSON.stringify([
    { id: 1, item: 'lamp', quantity: 1 },
    { id: 2, item: 'desk', quantity: 2 },
]);
const LIST_PR = JSON.stringify([
    { id: 1, item: 'lamp', quantity: 1, stage: 'placed' },
    { id: 2, item: 'desk', quantity: 2, stage: 'placed' },
]);

describe('decideIntendedChange: fields the diff adds (kr-shop #50 shape)', () => {
    it('explains the fields a response gains when the diff names each key where a key goes', () => {
        const steps = rounds(BASKET_MAIN, BASKET_PR);
        const decision = gate(steps);
        expect(decision).toMatchObject({ verdict: 'finding', differingFields: ['json.voucher', 'json.discountCents', 'json.payableCents'] });

        const d = decideIntendedChange(decision, steps, { diff: checkoutDiff, reachableFiles: [BASKET] });

        expect(d.intendedChange).toEqual([
            { field: 'json.voucher', base: '', pr: 'voucher', file: BASKET, line: 17 },
            { field: 'json.discountCents', base: '', pr: 'discountCents', file: BASKET, line: 18 },
            { field: 'json.payableCents', base: '', pr: 'payableCents', file: BASKET, line: 19 },
        ]);
        expect(d.reason).toBe('changed as the PR intended: "voucher" added on the PR, as src/routes/basket.js:17 adds it (and 2 more)');
    });

    it('explains a column a query starts selecting, as a scalar field and as a leaf of each element of a list', () => {
        const one = rounds({ status: '200', 'json.id': '1' }, { status: '200', 'json.id': '1', 'json.stage': '"placed"' });
        expect(decideIntendedChange(gate(one), one, { diff: checkoutDiff, reachableFiles: [PURCHASES] }).intendedChange).toEqual([
            { field: 'json.stage', base: '', pr: 'stage', file: PURCHASES, line: 6 },
        ]);

        const list = rounds({ status: '200', json: LIST_MAIN }, { status: '200', json: LIST_PR });
        expect(decideIntendedChange(gate(list), list, { diff: checkoutDiff, reachableFiles: [PURCHASES] }).intendedChange).toEqual([
            { field: 'json[0].stage', base: '', pr: 'stage', file: PURCHASES, line: 6 },
            { field: 'json[1].stage', base: '', pr: 'stage', file: PURCHASES, line: 6 },
        ]);
    });

    describe('stays a regression', () => {
        const unexplained = (base: Record<string, string>, pr: Record<string, string>, diff = checkoutDiff, reachableFiles = [BASKET, PURCHASES]) => {
            const steps = rounds(base, pr);
            const decision = gate(steps);
            expect(decision).toMatchObject({ verdict: 'finding', findingKind: 'behavior_change' });
            expect(decideIntendedChange(decision, steps, { diff, reachableFiles })).toBe(decision);
        };

        it('a field the PR removes, next to the ones it adds', () => {
            const { 'json.totalCents': _gone, ...pr } = BASKET_PR;
            unexplained(BASKET_MAIN, pr);
        });

        it('a changed value of a field main had, next to the ones it adds', () => {
            unexplained(BASKET_MAIN, { ...BASKET_PR, 'json.totalCents': '90' });
        });

        it('a status the PR changes, even with a row that sets it and a key it adds', () => {
            unexplained({ status: '201', 'json.lines': '[]' }, { status: '409', 'json.lines': '[]', 'json.error': '"not enough stock"' });
        });

        it('an added field whose key the diff never spells', () => {
            unexplained(BASKET_MAIN, { ...BASKET_PR, 'json.internalNote': '"x"' });
        });

        it('an added key the diff only calls (`left(...)`), never names as a key or a column', () => {
            unexplained(BASKET_MAIN, { ...BASKET_MAIN, 'json.left': '3' });
        });

        it("an added key that shows only as a word of a new message ('not enough stock')", () => {
            unexplained(BASKET_MAIN, { ...BASKET_MAIN, 'json.stock': '0' });
        });

        it('an added key spelled only in a file the probed route is not declared in', () => {
            unexplained(BASKET_MAIN, BASKET_PR, checkoutDiff, [PURCHASES]);
        });

        it('an added key the diff also removes (a moved line)', () => {
            const moved = [{ path: BASKET, patch: ['@@ -1,1 +1,1 @@', '-    voucher: basket.voucher,', '+    voucher: basket.voucher || null,'].join('\n') }];
            unexplained(BASKET_MAIN, { ...BASKET_MAIN, 'json.voucher': 'null' }, moved, [BASKET]);
        });

        it('an element a list gains, even when its keys are ones the diff spells', () => {
            const more = JSON.stringify([...JSON.parse(LIST_PR), { id: 3, item: 'chair', quantity: 1, stage: 'placed' }]);
            unexplained({ status: '200', json: LIST_MAIN }, { status: '200', json: more });
        });

        it('a changed value inside a list element, next to a column the diff adds', () => {
            const changed = JSON.stringify([
                { id: 1, item: 'lamp', quantity: 5, stage: 'placed' },
                { id: 2, item: 'desk', quantity: 2, stage: 'placed' },
            ]);
            unexplained({ status: '200', json: LIST_MAIN }, { status: '200', json: changed });
        });
    });

    it('a leaf the diff adds is spelled for the leaf split of a finding; a removed or index-only leaf is not', () => {
        const spelled = leafSpelledByDiff({ diff: checkoutDiff, reachableFiles: [PURCHASES] });
        expect(spelled({ path: '[0].stage', kind: 'added', pr: '"placed"' })).toBe(true);
        expect(spelled({ path: '[0].stage', kind: 'removed', base: '"placed"' })).toBe(false);
        expect(spelled({ path: '[2]', kind: 'added', pr: '{}' })).toBe(false);
        expect(spelled({ path: '[0].note', kind: 'added', pr: '"x"' })).toBe(false);
    });
});

// A query parameter main never reads: main answers the request as if the
// parameter were absent. A PR that starts reading it, and refuses a value it
// does not take, adds behavior; it breaks nothing a caller relied on.
describe('decideNewQueryParam: a query parameter the diff introduces and the description names', () => {
    const LISTINGS = 'src/routes/listings.js';
    const contentOf = (rows: string[]) => rows.join('\n');
    const ROUTE_ROWS = [
        "const { Router } = require('express');",
        "const db = require('../db');",
        '',
        'const router = Router();',
        "const KINDS = ['new', 'used'];",
        '',
        "router.get('/listings', async (req, res) => {",
        '    const { kind } = req.query;',
        "    if (kind !== undefined && !KINDS.includes(kind)) return res.status(400).json({ error: `kind must be one of ${KINDS.join(', ')}` });",
        "    const { rows } = await db.query('SELECT id, title FROM listings ORDER BY id');",
        '    res.json(rows);',
        '});',
        '',
        'module.exports = router;',
    ];
    const PATCH = [
        '@@ -4,6 +4,9 @@',
        ' const router = Router();',
        "+const KINDS = ['new', 'used'];",
        ' ',
        "-router.get('/listings', async (_req, res) => {",
        "+router.get('/listings', async (req, res) => {",
        '+    const { kind } = req.query;',
        "+    if (kind !== undefined && !KINDS.includes(kind)) return res.status(400).json({ error: `kind must be one of ${KINDS.join(', ')}` });",
        "     const { rows } = await db.query('SELECT id, title FROM listings ORDER BY id');",
        '     res.json(rows);',
        ' });',
    ].join('\n');
    const DIFF = [{ path: LISTINGS, patch: PATCH, content: contentOf(ROUTE_ROWS) }];
    const DESCRIPTION = 'Listings by kind: `GET /listings?kind=` filters the list.';
    const MAIN = { status: '200', json: '[{"id":1,"title":"lamp"},{"id":2,"title":"desk"}]' };
    const REFUSED = { status: '400', 'json.error': '"kind must be one of new, used"' };
    const decide = (
        pr: Record<string, string> = REFUSED,
        opts: Partial<Parameters<typeof decideNewQueryParam>[2]> = {},
        base: Record<string, string> = MAIN,
    ) => {
        const steps = rounds(base, pr);
        const decision = gate(steps);
        expect(decision).toMatchObject({ verdict: 'finding', findingKind: 'behavior_change' });
        return { decision, d: decideNewQueryParam(decision, steps, { diff: DIFF, reachableFiles: [LISTINGS], request: '/listings?kind=refurbished', description: DESCRIPTION, ...opts }) };
    };

    it('main answers as if the parameter were absent, the PR refuses a value it does not take: the change the PR means, with the row that reads it', () => {
        const { d } = decide();
        expect(d.verdict).toBe('finding');
        expect(d.intendedChange).toEqual([{ field: 'status', base: '200', pr: '400', file: LISTINGS, line: 8 }]);
        expect(d.reason).toBe('main ignores the query parameter "kind" and the PR, which reads it at src/routes/listings.js:8 and describes it, refuses this value (400): new behavior, not a regression');
    });

    it('a percent-encoded parameter name is read as its name, and a malformed escape beside it is skipped, never thrown', () => {
        expect(decide(REFUSED, { request: '/listings?%6Bind=refurbished' }).d.verdict).toBe('finding');
        expect(decide(REFUSED, { request: '/listings?%6Bind=refurbished' }).d.intendedChange).toHaveLength(1);
        const { d } = decide(REFUSED, { request: '/listings?%E0%A4%A=1&kind=refurbished&%ZZ=2' });
        expect(d.intendedChange).toHaveLength(1);
    });

    it('a 422 refusal and a parameter among others the PR also introduces', () => {
        const { d } = decide({ ...REFUSED, status: '422' }, { request: '/listings?kind=refurbished&utm=x' });
        expect(d.intendedChange).toEqual([{ field: 'status', base: '200', pr: '422', file: LISTINGS, line: 8 }]);
    });

    describe('stays a regression', () => {
        const unchanged = (...args: Parameters<typeof decide>) => {
            const { decision, d } = decide(...args);
            expect(d).toBe(decision);
        };

        it('the description never names the parameter as a query', () => {
            unchanged(REFUSED, { description: 'Listings can be filtered by kind.' });
            unchanged(REFUSED, { description: undefined });
        });

        it('the file content did not come with the diff: what main reads outside the hunk is unknown', () => {
            unchanged(REFUSED, { diff: [{ path: LISTINGS, patch: PATCH }] });
        });

        it('main already reads the parameter on a row the diff keeps', () => {
            const patch = [
                '@@ -7,4 +7,5 @@',
                " router.get('/listings', async (req, res) => {",
                '     const { kind } = req.query;',
                "+    if (kind !== undefined && !KINDS.includes(kind)) return res.status(400).json({ error: `kind must be one of ${KINDS.join(', ')}` });",
                "     const { rows } = await db.query('SELECT id, title FROM listings ORDER BY id');",
            ].join('\n');
            unchanged(REFUSED, { diff: [{ path: LISTINGS, patch, content: contentOf(ROUTE_ROWS) }] });
        });

        it('main read the parameter on a row the diff rewrites (a moved read)', () => {
            const patch = PATCH.replace("-router.get('/listings', async (_req, res) => {", "-router.get('/listings', async (_req, res) => {\n-    const kind = req.query.kind;");
            unchanged(REFUSED, { diff: [{ path: LISTINGS, patch, content: contentOf(ROUTE_ROWS) }] });
        });

        it('main hands the whole query to code the diff does not show', () => {
            const rows = [...ROUTE_ROWS];
            rows[9] = '    const rows = await listings.find(req.query);';
            const patch = PATCH.replace("     const { rows } = await db.query('SELECT id, title FROM listings ORDER BY id');", '     const rows = await listings.find(req.query);');
            unchanged(REFUSED, { diff: [{ path: LISTINGS, patch, content: contentOf(rows) }] });
        });

        it('the PR answers the request instead of refusing it (another list, or a 5xx)', () => {
            unchanged({ status: '200', json: '[{"id":2,"title":"desk"}]' });
            unchanged({ status: '500', 'json.error': '"boom"' });
            unchanged({ status: '404', 'json.error': '"not found"' });
        });

        it('main did not answer the request with a 2xx', () => {
            unchanged(REFUSED, {}, { status: '401', 'json.error': '"login"' });
        });

        it('the request carries no query, or only a parameter the diff does not introduce', () => {
            unchanged(REFUSED, { request: '/listings' });
            unchanged(REFUSED, { request: '/listings?page=2', description: `${DESCRIPTION} \`?page=\` too.` });
        });

        it('the read is in a file the probed route is not declared in, or only in a comment', () => {
            unchanged(REFUSED, { reachableFiles: ['src/routes/other.js'] });
            const rows = ROUTE_ROWS.map((r) => (r === '    const { kind } = req.query;' ? '    // const { kind } = req.query;' : r));
            const patch = PATCH.replace('+    const { kind } = req.query;', '+    // const { kind } = req.query;');
            unchanged(REFUSED, { diff: [{ path: LISTINGS, patch, content: contentOf(rows) }] });
        });
    });
});

describe('changeBlocksOf', () => {
    it('pairs the removed and added rows between context rows, with the PR line of each added row', () => {
        expect(changeBlocksOf(pageDiff)).toEqual([
            { file: PAGE, removed: ['              <li>Production-ready configuration</li>'], added: [{ text: '              <li>Production configuration, ready to deploy</li>', line: 35 }] },
        ]);
    });

    it('a removed row that starts with dashes is a removed row, and a pure addition is no block', () => {
        const patch = ['@@ -1,2 +1,3 @@', '--- old flag', '+-- new flag', ' x', '+added'].join('\n');
        expect(changeBlocksOf([{ path: 'flags.txt', patch }])).toEqual([{ file: 'flags.txt', removed: ['-- old flag'], added: [{ text: '-- new flag', line: 1 }] }]);
    });

    it('comment rows, test files and project documents make no block; the line numbers after a comment row stay right', () => {
        const sql = ['@@ -1,2 +1,3 @@', '--- old comment', '+-- new comment', ' x', '+added'].join('\n');
        expect(changeBlocksOf([{ path: 'q.sql', patch: sql }])).toEqual([]);
        const ts = ['@@ -1,2 +1,3 @@', '-  label: "Old name",', '+  // renamed', '+  label: "New name",'].join('\n');
        expect(changeBlocksOf([{ path: 'src/a.ts', patch: ts }])).toEqual([{ file: 'src/a.ts', removed: ['  label: "Old name",'], added: [{ text: '  label: "New name",', line: 2 }] }]);
        expect(changeBlocksOf([{ path: 'src/a.spec.ts', patch: ts }, { path: 'CHANGELOG.md', patch: ts }])).toEqual([]);
    });
});

describe('an HTTP probe of an HTML page: compared by its visible text and its markup (planner-eval.md option C)', () => {
    const probe = {
        id: 'home',
        origin: 'agent',
        purpose: 'p',
        expected: '200',
        compare: ['status'],
        spec: { kind: 'http', target: { service: 'app', port: 3000 }, method: 'GET', path: '/' },
    } as Probe;
    /** demo-nextjs's home page under `next dev`: chunk names carry the build's hashes, an inline script the request's id. */
    const page = (line: string, opts: { build?: string; requestId?: string; listClass?: string } = {}) => {
        const build = opts.build ?? 'd4005f96';
        const chunks = [`app_layout_tsx_${build}._.js`, `app_page_tsx_${build}._.js`, `62cdd_next_dist_client_components_builtin_global-error_${build}.js`];
        return [
            '<!DOCTYPE html><html lang="en"><head><meta charSet="utf-8"/>',
            ...(build === 'd4005f96' ? chunks : [...chunks].reverse()).map((c) => `<script src="/_next/static/chunks/${c}" async=""></script>`),
            '<title>Next.js Docker Example</title></head><body><main><h1>Next.js Docker Example</h1>',
            `<ul class="${opts.listClass ?? 'list-disc list-inside space-y-2 text-zinc-600'}">`,
            '<li>Multi-stage Docker build for optimal image size</li>',
            `<li>${line}</li>`,
            '<li>Security best practices (non-root user)</li><li>BuildKit cache mounts for faster builds</li></ul></main>',
            `<script>self.__next_r="${opts.requestId ?? 'r1'}"</script></body></html>`,
        ].join('');
    };
    /** A round that answered 200 as the probe expects, with the fields production derives from the page. */
    const answered = (side: 'base' | 'pr', round: number, body: string): GateStep => ({
        ...step(
            side,
            round,
            normalizeFields(probe, {
                stepId: '00000000-0000-4000-8000-000000000001',
                executor: 'observer',
                imageId: IMAGE,
                http: { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' }, body },
                transport: 'ok',
            } as ProbeResult),
        ),
        expectedHolds: true,
    });
    const MAIN = 'Production-ready configuration';
    const PR = 'Production configuration, ready to deploy';

    it("demo-nextjs#2 over HTTP: the reworded line the diff spells out is the PR's intended change, on another build and other requests", () => {
        const steps = [
            answered('base', 1, page(MAIN, { requestId: 'a' })),
            answered('base', 2, page(MAIN, { requestId: 'b' })),
            answered('pr', 1, page(PR, { build: '0c0ffee1', requestId: 'c' })),
            answered('pr', 2, page(PR, { build: '0c0ffee1', requestId: 'd' })),
        ];
        const decision = gate(steps);
        expect(decision).toMatchObject({ verdict: 'finding', findingKind: 'behavior_change', differingFields: ['html.text'] });

        const d = decideIntendedChange(decision, steps, { diff: pageDiff, reachableFiles: [PAGE] });

        expect(d.intendedChange).toEqual([{ field: 'html.text', base: MAIN, pr: PR, file: PAGE, line: 35 }]);
        expect(d.reason).toContain('changed as the PR intended');
    });

    it('a markup-only change (the list loses its classes) is a finding the diff cannot explain', () => {
        const classPatch = [
            '@@ -31,3 +31,3 @@',
            '             </p>',
            '-            <ul className="list-disc list-inside space-y-2 text-zinc-600">',
            '+            <ul className="list-none">',
            `               <li>Multi-stage Docker build for optimal image size</li>`,
        ].join('\n');
        const steps = [
            answered('base', 1, page(MAIN)),
            answered('base', 2, page(MAIN)),
            answered('pr', 1, page(MAIN, { listClass: 'list-none' })),
            answered('pr', 2, page(MAIN, { listClass: 'list-none' })),
        ];
        const decision = gate(steps);
        expect(decision).toMatchObject({ verdict: 'finding', findingKind: 'behavior_change', differingFields: ['html.markup.sha256'] });

        const d = decideIntendedChange(decision, steps, { diff: [{ path: PAGE, patch: classPatch }], reachableFiles: [PAGE] });

        expect(d).toBe(decision);
        expect(d.intendedChange).toBeUndefined();
    });

    it('a reworded line together with markup the diff also changes stays a finding: the skeleton is never explained', () => {
        const steps = [
            answered('base', 1, page(MAIN)),
            answered('base', 2, page(MAIN)),
            answered('pr', 1, page(PR, { listClass: 'list-none' })),
            answered('pr', 2, page(PR, { listClass: 'list-none' })),
        ];
        const decision = gate(steps);
        expect(decision).toMatchObject({ verdict: 'finding', differingFields: ['html.text', 'html.markup.sha256'] });
        expect(decideIntendedChange(decision, steps, { diff: pageDiff, reachableFiles: [PAGE] }).intendedChange).toBeUndefined();
    });

    it('demo-nextjs#3: the same page on another build (chunk hashes and order) and other requests is no finding', () => {
        const steps = [
            answered('base', 1, page(MAIN)),
            answered('base', 2, page(MAIN)),
            answered('pr', 1, page(MAIN, { build: '0c0ffee1', requestId: 'x' })),
            answered('pr', 2, page(MAIN, { build: '0c0ffee1', requestId: 'y' })),
        ];
        expect(gate(steps)).toMatchObject({ verdict: 'not_reproduced', differingFields: [] });
    });
});

describe('decideDescribedRefusal: a refusal the diff adds and the description names', () => {
    const ROUTE = 'src/routes/booking.js';
    const PATCH = [
        '@@ -10,6 +10,7 @@',
        "     if (!shows.some((s) => s.id === showId)) return res.status(400).json({ error: 'unknown show' });",
        "     if (!Number.isInteger(seats) || seats < 1) return res.status(400).json({ error: 'seats must be a positive integer' });",
        "+    if (seats > left(showId)) return res.status(409).json({ error: 'not enough seats', left: left(showId) });",
        '     const booking = book(showId, seats);',
        '     res.status(201).json(booking);',
        ' });',
    ].join('\n');
    const DIFF = [{ path: ROUTE, patch: PATCH }];
    const DESCRIPTION = 'Seats: booking more than what is left answers 409 with `left`.';
    // Main does not know the show the PR added, so it refuses it differently: the PR's answer is its new refusal.
    const MAIN = { status: '400', 'json.error': '"unknown show"' };
    const REFUSED = { status: '409', 'json.error': '"not enough seats"', 'json.left': '0' };
    const decide = (pr: Record<string, string> = REFUSED, opts: Partial<Parameters<typeof decideDescribedRefusal>[2]> = {}, base: Record<string, string> = MAIN) => {
        const steps = rounds(base, pr);
        const decision = gate(steps);
        expect(decision).toMatchObject({ verdict: 'finding', findingKind: 'behavior_change' });
        return { decision, d: decideDescribedRefusal(decision, steps, { diff: DIFF, reachableFiles: [ROUTE], description: DESCRIPTION, ...opts }) };
    };

    it('the PR answers the refusal an added row spells and the description names: the change the PR means, with that row', () => {
        const { d } = decide();
        expect(d.verdict).toBe('finding');
        expect(d.intendedChange).toEqual([{ field: 'status', base: '400', pr: '409', file: ROUTE, line: 12 }]);
        expect(d.reason).toBe('the PR answers 409 as src/routes/booking.js:12 adds it and its description states: a described refusal, not a regression');
    });

    it('the description may quote the message instead of a key', () => {
        const { d } = decide(REFUSED, { description: 'Booking past the limit answers 409 "not enough seats".' });
        expect(d.intendedChange).toEqual([{ field: 'status', base: '400', pr: '409', file: ROUTE, line: 12 }]);
    });

    describe('stays a regression', () => {
        const unchanged = (...args: Parameters<typeof decide>) => {
            const { decision, d } = decide(...args);
            expect(d).toBe(decision);
        };

        it('the description never names the status, or names it with nothing of the answer', () => {
            unchanged(REFUSED, { description: 'Booking past the limit is refused with `left`.' });
            unchanged(REFUSED, { description: 'Booking past the limit answers 409.' });
            unchanged(REFUSED, { description: undefined });
            unchanged(REFUSED, { description: 'Booking past the limit answers 4090 with `left`.' });
        });

        it('the added row answers another message, or another status', () => {
            unchanged({ ...REFUSED, 'json.error': '"sold out"' });
            unchanged({ ...REFUSED, status: '422' }, { description: 'Booking past the limit answers 422 with `left`.' });
        });

        it('a field of the answer the added row does not name', () => {
            unchanged({ ...REFUSED, 'json.retry': '"later"' });
        });

        it('a 5xx or a 2xx is never a described refusal', () => {
            unchanged({ status: '500', 'json.error': '"not enough seats"', 'json.left': '0' }, { description: 'Booking past the limit answers 500 with `left`.' });
            unchanged({ status: '201', 'json.id': '"b1"' }, { description: 'Booking answers 201 with `id`.' });
        });

        it('the row is in a file the route is not declared in, or a test file', () => {
            unchanged(REFUSED, { reachableFiles: [] });
            unchanged(REFUSED, { diff: [{ path: 'test/booking.spec.js', patch: PATCH }], reachableFiles: ['test/booking.spec.js'] });
        });

        it('main answered 2xx: the PR now refuses a request main served', () => {
            unchanged(REFUSED, {}, { status: '201', 'json.id': '"b1"' });
        });
    });
});

describe('decideDescribedAdditions: an answer that only gains what the diff adds and the description names', () => {
    const DATA = 'src/data/shows.js';
    const PATCH = [
        '@@ -1,5 +1,7 @@',
        ' module.exports = [',
        "-    { id: 1, name: 'jazz', priceCents: 4500 },",
        "-    { id: 2, name: 'rock', priceCents: 1900 },",
        "+    { id: 1, name: 'jazz', priceCents: 4500, seats: 40 },",
        "+    { id: 2, name: 'rock', priceCents: 1900, seats: 8 },",
        "+    { id: 3, name: 'opera', priceCents: 6900, seats: 15 },",
        "+    { id: 4, name: 'ballet', priceCents: 8900, seats: 0 },",
        ' ];',
    ].join('\n');
    const DIFF = [{ path: DATA, patch: PATCH }];
    const DESCRIPTION = 'Seats: shows carry `seats`. Two new shows (opera, ballet with no seats left).';
    const MAIN = { status: '200', json: '[{"id":1,"name":"jazz","priceCents":4500},{"id":2,"name":"rock","priceCents":1900}]' };
    const GAINED =
        '[{"id":1,"name":"jazz","priceCents":4500,"seats":40},{"id":2,"name":"rock","priceCents":1900,"seats":8},{"id":3,"name":"opera","priceCents":6900,"seats":15},{"id":4,"name":"ballet","priceCents":8900,"seats":0}]';
    const decide = (prJson: string = GAINED, opts: Partial<Parameters<typeof decideDescribedAdditions>[2]> = {}, base: Record<string, string> = MAIN) => {
        const steps = rounds(base, { status: '200', json: prJson });
        const decision = gate(steps);
        expect(decision).toMatchObject({ verdict: 'finding', findingKind: 'behavior_change' });
        return { decision, d: decideDescribedAdditions(decision, steps, { diff: DIFF, description: DESCRIPTION, ...opts }) };
    };

    it('each element gains a key the description names and the diff adds, and the list gains elements both name: the change the PR means', () => {
        const { d } = decide();
        expect(d.verdict).toBe('finding');
        expect(d.intendedChange).toEqual([
            { field: 'json[0].seats', base: '', pr: 'seats', file: DATA, line: 2 },
            { field: 'json[1].seats', base: '', pr: 'seats', file: DATA, line: 3 },
            { field: 'json[2]', base: '', pr: 'opera', file: DATA, line: 4 },
            { field: 'json[3]', base: '', pr: 'ballet', file: DATA, line: 5 },
        ]);
        expect(d.reason).toBe('the PR only adds to the answer what its diff adds and its description names ("seats" at src/data/shows.js:2, and 3 more): a described addition, not a regression');
    });

    describe('stays a regression', () => {
        const unchanged = (...args: Parameters<typeof decide>) => {
            const { decision, d } = decide(...args);
            expect(d).toBe(decision);
        };

        it('a value main had changes or goes away', () => {
            unchanged(GAINED.replace('"priceCents":4500', '"priceCents":4600'));
            unchanged(GAINED.replace('{"id":2,"name":"rock","priceCents":1900,"seats":8},', ''));
        });

        it('the description does not name the added key, or the new elements', () => {
            unchanged(GAINED, { description: 'Seats: shows carry seats. Two new shows (opera, ballet).' });
            unchanged(GAINED, { description: 'Seats: shows carry `seats`. Two new shows.' });
            unchanged(GAINED, { description: undefined });
        });

        it('a new element with a key no element of main has and the description does not name', () => {
            unchanged(GAINED.replace('"name":"ballet"', '"name":"ballet","hidden":true'));
        });

        it('the diff does not add what the answer gains, or only a test file does', () => {
            unchanged(GAINED, { diff: [] });
            unchanged(GAINED, { diff: [{ path: 'test/fixtures/shows.js', patch: PATCH }] });
        });

        it('a status that changes too', () => {
            const steps = rounds(MAIN, { status: '206', json: GAINED });
            const decision = gate(steps);
            expect(decideDescribedAdditions(decision, steps, { diff: DIFF, description: DESCRIPTION })).toBe(decision);
        });
    });
});

describe('decideDescribedAcceptance: a request main refused that the PR serves, as its description says', () => {
    // An invoice module the route only calls: the boundary of one key moves from 1 to 0.
    const MODULE = 'invoice.js';
    const PATCH = [
        '@@ -8,7 +8,7 @@ function previewTotal(items) {',
        '     for (const [i, item] of items.entries()) {',
        '         const { price, quantity } = item ?? {};',
        "-        if (!Number.isInteger(quantity) || quantity < 1) throw new InvoiceError(`items[${i}].quantity must be an integer >= 1`);",
        "+        if (!Number.isInteger(quantity) || quantity < 0) throw new InvoiceError(`items[${i}].quantity must be an integer >= 0`);",
        '         cents += Math.round(price * 100) * quantity;',
        '     }',
    ].join('\n');
    const TEST_PATCH = ['@@ -8,3 +8,3 @@', "-    assert.throws(() => previewTotal([{ price: 5, quantity: 0 }]));", "+    assert.equal(previewTotal([{ price: 5, quantity: 0 }]), 0);"].join('\n');
    const DIFF = [{ path: MODULE, patch: PATCH }];
    const DESCRIPTION = 'feat(invoice): accept quantity 0 lines\nLets `POST /invoices/preview` take lines with `quantity: 0` (counted as 0) instead of answering 400.';
    const BODY = JSON.stringify({ items: [{ price: 5, quantity: 0 }, { price: 1, quantity: 2 }] });
    const MAIN = { status: '400', 'json.error': '"items[0].quantity must be an integer >= 1"' };
    const SERVED = { status: '200', 'json.total': '2' };
    const decide = (pr: Record<string, string> = SERVED, opts: Partial<Parameters<typeof decideDescribedAcceptance>[2]> = {}, base: Record<string, string> = MAIN) => {
        const steps = rounds(base, pr);
        const decision = gate(steps);
        expect(decision).toMatchObject({ verdict: 'finding', findingKind: 'behavior_change' });
        return { decision, d: decideDescribedAcceptance(decision, steps, { diff: DIFF, description: DESCRIPTION, request: { path: '/invoices/preview', body: BODY }, ...opts }) };
    };

    it('main answered 400, the PR 200 for the `quantity: 0` the description names, and the diff moves that check to 0: the change the PR means, with the row', () => {
        const { d } = decide();
        expect(d).toMatchObject({ verdict: 'finding', findingKind: 'behavior_change' });
        expect(d.intendedChange).toEqual([{ field: 'status', base: '400', pr: '200', file: MODULE, line: 10 }]);
        expect(d.reason).toContain('described acceptance');
    });

    it('a value the description names in a query parameter counts too', () => {
        const steps = rounds({ status: '400', 'json.error': '"limit must be >= 1"' }, { status: '200', 'json.items': '[]' });
        const decision = gate(steps);
        const diff = [{ path: 'src/list.js', patch: ['@@ -3,1 +3,1 @@', "-  if (limit < 1) return bad('limit must be >= 1');", "+  if (limit < 0) return bad('limit must be >= 0');"].join('\n') }];
        const d = decideDescribedAcceptance(decision, steps, { diff, description: 'Accept `limit=0` instead of answering 400', request: { path: '/items?limit=0' } });
        expect(d.intendedChange?.[0]).toMatchObject({ field: 'status', base: '400', pr: '200', file: 'src/list.js' });
    });

    it('keeps the finding when the request carries another value of the key than the description names', () => {
        const { decision, d } = decide(SERVED, { request: { path: '/invoices/preview', body: JSON.stringify({ items: [{ price: 5, quantity: -1 }] }) } });
        expect(d).toBe(decision);
    });

    it('keeps the finding when the description does not name the status main answered', () => {
        const { decision, d } = decide(SERVED, { description: 'Lets the preview take lines with `quantity: 0`.' });
        expect(d).toBe(decision);
    });

    it('keeps the finding when the value is not in backticks as `key: value`', () => {
        const { decision, d } = decide(SERVED, { description: 'Lets the preview take lines with quantity 0 instead of answering 400.' });
        expect(d).toBe(decision);
    });

    it('keeps the finding when the diff does not move the check on that key (another key changed, or only a test)', () => {
        const other = [{ path: MODULE, patch: PATCH.replace(/quantity < 1/, 'qty < 1').replace(/quantity < 0/, 'qty < 0').replace(/\.quantity must/g, '.qty must') }];
        expect(decide(SERVED, { diff: [{ path: 'test/invoice.test.js', patch: TEST_PATCH }] }).d.intendedChange).toBeUndefined();
        const { decision, d } = decide(SERVED, { diff: other });
        expect(d.intendedChange === undefined || d === decision).toBe(true);
    });

    it('keeps the finding when the PR answers a 5xx or another 4xx, or main served the request', () => {
        expect(decide({ status: '500', 'json.error': '"boom"' }).d.intendedChange).toBeUndefined();
        expect(decide({ status: '422', 'json.error': '"no"' }).d.intendedChange).toBeUndefined();
        expect(decide(SERVED, {}, { status: '201', 'json.total': '0' }).d.intendedChange).toBeUndefined();
    });

    it('keeps the finding when a field other than the status and its body differs', () => {
        const steps = rounds({ ...MAIN, 'pixels.1': 'same' }, { ...SERVED, 'pixels.1': 'changed' });
        const decision = gate(steps);
        if (decision.verdict !== 'finding') return;
        expect(decideDescribedAcceptance(decision, steps, { diff: DIFF, description: DESCRIPTION, request: { body: BODY } }).intendedChange).toBeUndefined();
    });
});
