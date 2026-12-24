import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseJUnit } from './junit';

// Invented fixture in the shape of mocha-junit-reporter (Cypress) and of the
// Playwright JUnit reporter: one failed, one skipped, one retried-then-passed.
const CYPRESS = `<?xml version="1.0" encoding="UTF-8"?>
<testsuites name="Mocha Tests" time="12.5" tests="4" failures="1">
  <testsuite name="Root Suite" timestamp="2026-01-01T00:00:00" tests="0" time="0">
  </testsuite>
  <testsuite name="Cart" timestamp="2026-01-01T00:00:00" file="cypress/e2e/cart.cy.ts" tests="3" failures="1" skipped="1" time="9.0">
    <testcase name="Cart adds an item" time="3.2" classname="adds an item"></testcase>
    <testcase name="Cart removes an item" time="4.8" classname="removes an item">
      <failure message="Timed out retrying after 4000ms: Expected to find element: &#96;.empty-cart&#96;" type="AssertionError"><![CDATA[AssertionError: Timed out retrying after 4000ms
    at Context.eval (cypress/e2e/cart.cy.ts:20:5)]]></failure>
    </testcase>
    <testcase name="Cart applies a coupon" time="0" classname="applies a coupon"><skipped/></testcase>
  </testsuite>
  <testsuite name="Login" file="cypress/e2e/login.cy.ts" tests="1" time="3.5">
    <testcase name="Login signs in" time="3.5" classname="signs in"></testcase>
  </testsuite>
</testsuites>`;

const PLAYWRIGHT = `<testsuites>
  <testsuite name="search.spec.ts" tests="2" failures="0" time="5">
    <testcase name="search › finds a product" classname="search.spec.ts" time="2.5">
      <flakyFailure message="locator timeout" type="Error"><![CDATA[Error: locator timeout
    at search.spec.ts:9:3]]></flakyFailure>
    </testcase>
    <testcase name="search › empty query" classname="search.spec.ts" time="2.5"></testcase>
  </testsuite>
  <testsuite name="checkout.spec.ts" tests="1" failures="1" time="9">
    <testcase name="checkout › pays" classname="checkout.spec.ts" time="9">
      <failure message="expected 3 got 4" type="Error">Error: expected 3 got 4</failure>
      <rerunFailure message="expected 3 got 5" type="Error">Error: expected 3 got 5</rerunFailure>
    </testcase>
  </testsuite>
</testsuites>`;

describe('parseJUnit', () => {
    // Cypress 13 with its built-in junit reporter (kr-mono on dev): one file per spec, the spec path only on the empty
    // "Root Suite", and the suite that holds the tests beside it with no file. Every test read as "(unknown spec)" and
    // the whole suite as not run.
    describe('a Cypress 13 file whose spec path is only on the Root Suite', () => {
        const ROOT_ONLY = `<?xml version="1.0" encoding="UTF-8"?>
<testsuites name="Mocha Tests" time="61.5" tests="2" failures="1">
  <testsuite name="Root Suite" timestamp="2026-01-01T00:00:00" tests="0" file="cypress/e2e/orders/orders-list.spec.cy.ts" time="0.000" failures="0">
  </testsuite>
  <testsuite name="Orders list" timestamp="2026-01-01T00:00:00" tests="2" time="61.5" failures="1">
    <testcase name="Orders list shows the newest first" time="60.0" classname="shows the newest first">
      <failure message="expected 3 to equal 1" type="AssertionError"><![CDATA[AssertionError: expected 3 to equal 1]]></failure>
    </testcase>
    <testcase name="Orders list paginates" time="1.5" classname="paginates"></testcase>
  </testsuite>
</testsuites>`;

        it('gives the tests to the spec the Root Suite names', () => {
            const specs = parseJUnit(ROOT_ONLY);
            expect(specs.map((s) => [s.spec, s.status, s.tests.length])).toEqual([['cypress/e2e/orders/orders-list.spec.cy.ts', 'failed', 2]]);
        });

        it('keeps each suite on its own file when the root suites name more than one', () => {
            expect(parseJUnit(CYPRESS).map((s) => s.spec)).toEqual(['cypress/e2e/cart.cy.ts', 'cypress/e2e/login.cy.ts']);
        });
    });

    describe('a Cypress file', () => {
        const specs = parseJUnit(CYPRESS);
        const cart = specs.find((s) => s.spec === 'cypress/e2e/cart.cy.ts')!;

        it('gives one result per spec file, skipping suites that hold no test', () => {
            expect(specs.map((s) => s.spec).sort()).toEqual(['cypress/e2e/cart.cy.ts', 'cypress/e2e/login.cy.ts']);
        });
        it('marks the failed test with its error and the spec failed', () => {
            const t = cart.tests.find((x) => x.title === 'Cart removes an item')!;
            expect(t.status).toBe('failed');
            expect(t.attempts).toHaveLength(1);
            expect(t.attempts[0].status).toBe('failed');
            expect(t.attempts[0].error).toContain('Timed out retrying after 4000ms');
            expect(cart.status).toBe('failed');
        });
        it('marks a skipped test skipped and keeps its passing siblings passed', () => {
            expect(cart.tests.find((x) => x.title === 'Cart applies a coupon')!.status).toBe('skipped');
            expect(cart.tests.find((x) => x.title === 'Cart adds an item')!.status).toBe('passed');
        });
        it('reads durations in milliseconds, summed per spec', () => {
            expect(cart.tests.find((x) => x.title === 'Cart adds an item')!.attempts[0].ms).toBe(3200);
            expect(cart.durationMs).toBe(8000);
        });
        it('says passed for a spec whose tests all passed', () => {
            expect(specs.find((s) => s.spec === 'cypress/e2e/login.cy.ts')!.status).toBe('passed');
        });
    });

    describe('a Playwright file', () => {
        const specs = parseJUnit(PLAYWRIGHT);

        it('keeps a retried-then-passed test as passed with both attempts, so it is flaky in the run', () => {
            const t = specs.find((s) => s.spec === 'search.spec.ts')!.tests.find((x) => x.title === 'search › finds a product')!;
            expect(t.status).toBe('passed');
            expect(t.attempts.map((a) => a.status)).toEqual(['failed', 'passed']);
            expect(t.attempts[0].error).toContain('locator timeout');
        });
        it('keeps every attempt of a test that failed through its retries', () => {
            const t = specs.find((s) => s.spec === 'checkout.spec.ts')!.tests[0];
            expect(t.status).toBe('failed');
            expect(t.attempts.map((a) => a.status)).toEqual(['failed', 'failed']);
            expect(t.attempts[1].error).toContain('expected 3 got 5');
        });
    });

    it('takes a single testsuite as the root', () => {
        const specs = parseJUnit('<testsuite name="a.cy.ts" file="a.cy.ts"><testcase name="x" time="1"/></testsuite>');
        expect(specs).toHaveLength(1);
        expect(specs[0].tests[0].status).toBe('passed');
    });

    it('treats an error element as a failure', () => {
        const [s] = parseJUnit('<testsuite name="a.cy.ts" file="a.cy.ts"><testcase name="x" time="1"><error message="boom"/></testcase></testsuite>');
        expect(s.tests[0].status).toBe('failed');
        expect(s.tests[0].attempts[0].error).toBe('boom');
    });

    it('merges testsuites of the same spec file into one result', () => {
        const specs = parseJUnit(
            '<testsuites><testsuite name="A" file="a.cy.ts"><testcase name="A one" time="1"/></testsuite><testsuite name="B" file="a.cy.ts"><testcase name="B two" time="1"/></testsuite></testsuites>',
        );
        expect(specs).toHaveLength(1);
        expect(specs[0].tests).toHaveLength(2);
    });

    it('refuses a document that is not JUnit', () => {
        expect(() => parseJUnit('<html></html>')).toThrow(/JUnit/);
        expect(() => parseJUnit('not xml at all')).toThrow(/JUnit/);
    });
});

describe('streamed JUnit reports', () => {
    const prefix = '<testsuites tests="2"><testsuite file="a.cy.ts"><testcase name="first"/>';
    it('rejects a prefix before the runner finishes writing the failing test', () => {
        expect(() => parseJUnit(prefix)).toThrow(new Error('not a JUnit report: the text is not XML'));
        const completed = prefix + '<testcase name="second"><failure message="error"/></testcase></testsuite></testsuites>';
        expect(parseJUnit(completed)[0].status).toBe('failed');
    });

    it('rejects missing tests and missing failures under a strict gate', () => {
        for (const xml of [
            prefix + '</testsuite></testsuites>',
            '<testsuite file="a.cy.ts" failures="1"><testcase name="ok"/></testsuite>',
            '<testsuites errors="1"><testsuite file="a.cy.ts"><testcase name="ok"/></testsuite></testsuites>',
        ]) {
            expect(() => parseJUnit(xml, { strict: true })).toThrow(new Error('incomplete JUnit report'));
            expect(parseJUnit(xml)[0].status).toBe('passed');
        }
    });

    it('requires a count covering every case, at document or suite level, only under a strict gate', () => {
        const suite = '<testsuite file="a.cy.ts"><testcase name="ok"/></testsuite>';
        const counted = suite.replace('<testsuite ', '<testsuite tests="1" ');
        for (const xml of [suite, `<testsuites>${counted}${suite}</testsuites>`, `<testsuites tests="0">${suite}</testsuites>`]) {
            expect(() => parseJUnit(xml, { strict: true })).toThrow(new Error('missing or inconsistent JUnit test count'));
            expect(parseJUnit(xml)[0].status).toBe('passed');
        }
        for (const xml of [`<testsuites tests="1">${suite}</testsuites>`, `<testsuites>${counted}</testsuites>`]) {
            expect(parseJUnit(xml, { strict: true })[0].tests).toHaveLength(1);
        }
    });

    it.each([['failures', 'flakyFailure'], ['errors', 'flakyError']])('accounts for a recovered %s attempt without changing its final verdict', (header, tag) => {
        const xml = `<testsuites tests="1" ${header}="1"><testsuite file="a.cy.ts" tests="1" ${header}="1"><testcase name="retry"><${tag} message="first try"/></testcase></testsuite></testsuites>`;
        const [spec] = parseJUnit(xml, { strict: true });
        expect(spec.status).toBe('passed');
        expect(spec.tests[0].attempts.map(a => a.status)).toEqual(['failed', 'passed']);
        const retriedTwice = xml.replace('</testcase>', `<${tag} message="second try"/></testcase>`);
        expect(() => parseJUnit(retriedTwice.replace(`${header}="1"`, `${header}="2"`), { strict: true })).toThrow(new Error('incomplete JUnit report'));
    });

    it('takes a pending test Cypress counts and writes no row for, and nothing else missing', () => {
        const report = (tests: number, skipped: string, rows = '<testcase name="one"/><testcase name="two"/>') =>
            `<testsuites name="Mocha Tests" tests="${tests}" failures="0"${skipped}><testsuite name="Root Suite" tests="0" file="a.cy.ts" failures="0"></testsuite><testsuite name="owner" tests="${tests}" failures="0">${rows}</testsuite></testsuites>`;
        const [spec] = parseJUnit(report(3, ' skipped="1"'), { strict: true });
        expect(spec).toMatchObject({ spec: 'a.cy.ts', status: 'passed' });
        expect(spec.tests.map((t) => t.title)).toEqual(['one', 'two']);
        // One more missing than the header calls skipped, no skipped at all, or a skip that already has its row.
        for (const xml of [report(4, ' skipped="1"'), report(3, ''), report(3, ' skipped="1"', '<testcase name="one"/><testcase name="two"><skipped/></testcase>')]) {
            expect(() => parseJUnit(xml, { strict: true })).toThrow(new Error('incomplete JUnit report'));
        }
    });

    it.each([true, false])('takes a spec whose tests are all pending as skipped (strict %s)', (strict) => {
        const xml = '<testsuites tests="2" failures="0" skipped="2"><testsuite name="Root Suite" tests="0" file="a.cy.ts"></testsuite><testsuite name="owner" tests="2" failures="0"></testsuite></testsuites>';
        expect(parseJUnit(xml, { strict })).toEqual([{ spec: 'a.cy.ts', tests: [], status: 'skipped', durationMs: 0 }]);
        // A failure counted anywhere is not a skipped spec, listed or not.
        for (const wrong of [xml.replace('failures="0" skipped', 'failures="1" skipped'), xml.replace('failures="0" skipped', 'failures="0" errors="1" skipped'), xml.replace('tests="2" failures="0"></testsuite>', 'tests="2" failures="1"></testsuite>')]) {
            if (strict) expect(() => parseJUnit(wrong, { strict })).toThrow(new Error('incomplete JUnit report'));
            else expect(parseJUnit(wrong, { strict })).toEqual([]);
        }
        // A document just opened says nothing yet.
        expect(parseJUnit('<testsuites tests="0"><testsuite file="a.cy.ts" tests="0"/></testsuites>')).toEqual([]);
    });

    it('counts nested suites once and keeps explicit skips', () => {
        const xml = '<testsuites tests="2"><testsuite file="a.cy.ts" tests="2"><testcase name="first"/><testsuite tests="1"><testcase name="later"><skipped/></testcase></testsuite></testsuite></testsuites>';
        expect(parseJUnit(xml, { strict: true })[0].tests.map((t) => t.status)).toEqual(['passed', 'skipped']);
    });
});

it('distinguishes two assertions with the same Playwright JUnit message', () => {
    // Playwright 1.60 JUnit reporter, Chrome, same test, different failing locator.
    const xml = (name: string) => readFileSync(join(__dirname, 'fixtures', 'playwright-' + name + '.xml'), 'utf8');
    const signature = (input: string) => parseJUnit(input)[0].errorSignature;
    // Pin the persisted identities: changing them requires a quarantine rollout plan.
    expect(signature(xml('total'))).toBe('[pw:relative:cnohdndcapolimcajpjddilgocolhedd] Error: expect(locator).toHaveText(expected) failed');
    expect(signature(xml('tax'))).toBe('[pw:relative:gohkggjejbpmmbgdndidfikpjdgpefkj] Error: expect(locator).toHaveText(expected) failed');
    const moved = xml('total').replace('.js:2:1 ›', '.js:142:1 ›').replace('> 4 |', '> 144 |');
    expect(signature(moved)).toEqual(signature(xml('total')));
    expect(signature(xml('total').replace('> 4 |', '> 5 |'))).not.toEqual(signature(xml('total')));
    expect(signature(xml('total'))).not.toEqual(signature(xml('tax')));
    const inline = ['cart-paid', 'order-sent'].map(name => signature(xml(name)));
    expect(inline).toEqual([
        '[pw:relative:eamcgiokimleejimmpdejdcadkhioekn] Error: expect(received).toBe(expected) // Object.is equality',
        '[pw:relative:aibnmbgbakojoljbdenghpmdnhcanlnb] Error: expect(received).toBe(expected) // Object.is equality',
    ]);
    expect(signature(xml('total').replace(/message="[^"]+"/, 'message="assertions.spec.js:2:1 checkout"')))
        .toEqual(signature(xml('total')));
});

it.each(['retry', 'soft'])('rejects combined Playwright %s failures before truncation', name => {
    const xml = readFileSync(join(__dirname, 'fixtures', 'playwright-' + name + '.xml'), 'utf8');
    const padded = xml.replace('Call log:', 'x'.repeat(5000));
    expect(parseJUnit(padded)[0].tests[0]).toMatchObject({ status: 'failed', quarantineIneligible: true });
});

it.each(['error', 'rerunError', 'flakyError'])('keeps %s visible but ineligible for quarantine', tag => {
    const failure = tag === 'rerunError' ? '<failure message="initial"/>' : '';
    const xml = `<testsuite name="cart.spec.js" tests="1"><testcase name="cart">${failure}<${tag} type="TimeoutError" message="page.goto: Timeout"/></testcase></testsuite>`;
    const test = parseJUnit(xml)[0].tests[0];
    expect(test.quarantineIneligible).toBe(true);
    const timeout = { status: 'failed', ms: 0, error: 'page.goto: Timeout' };
    expect(test.attempts).toEqual({
        error: [timeout],
        rerunError: [{ status: 'failed', ms: 0, error: 'initial' }, timeout],
        flakyError: [timeout, { status: 'passed', ms: 0 }],
    }[tag]);
});

it.each([199, 3999])('preserves Unicode at the signature and report boundaries (%i)', length => {
    const prefix = 'x'.repeat(length);
    const xml = `<testsuite name="cart.spec.js"><testcase name="cart"><failure message="${prefix}😀"/></testcase></testsuite>`;
    const result = parseJUnit(xml)[0];
    expect(result.errorSignature).toBe(prefix.slice(0, 200));
    expect(result.tests[0].attempts[0].error).toBe(length === 199 ? prefix + '😀' : prefix);
});
