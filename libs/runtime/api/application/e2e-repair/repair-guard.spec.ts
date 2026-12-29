import { groupByError, proofOf } from '../../domain/e2e-repair';
import { checkRepair, type FileChange, REPAIR_LIMITS } from './repair-guard';

const SPEC = 'cypress/e2e/checkout.cy.ts';
const SCREEN = 'src/checkout.ts';
const TEST = `describe('checkout', () => {
    it('shows the total', () => {
        cy.contains('Pay now').click();
        cy.get('#total').should('have.text', '10');
        expect(total).to.equal(10);
    });
});
`;
const PRODUCT = `export const label = 'Pay now';\nexport const close = 1320;\n`;
const files: Record<string, string> = { [SPEC]: TEST, [SCREEN]: PRODUCT, 'scripts/e2e.json': '{ "functions": ["store"] }\n' };
const edit = (path: string, from: string, to: string): FileChange => {
    if (!files[path].includes(from)) throw new Error('bad fixture');
    return { path, before: files[path], after: files[path].replace(from, to) };
};
const check = (cause: Parameters<typeof checkRepair>[0]['cause'], changes: FileChange[], evidence = [{ path: SCREEN, quote: "export const label = 'Pay now';" }]) =>
    checkRepair({ cause, changes, evidence, original: (p) => files[p] ?? null, specs: [SPEC] });

describe('checkRepair', () => {
    it('accepts the smallest correct change of each cause', () => {
        expect(check('product_bug', [edit(SCREEN, '1320', '1380')])).toEqual([]);
        expect(check('outdated_test', [edit(SPEC, "contains('Pay now')", "contains('Pay')")])).toEqual([]);
        expect(check('test_environment', [edit('scripts/e2e.json', '"store"', '"store", "brand"')])).toEqual([]);
        expect(check('unknown', [])).toEqual([]);
    });

    it.each([
        ['skip', "it('shows", "it.skip('shows"],
        ['removed assertion', "        cy.get('#total').should('have.text', '10');\n", ''],
        ['commented out assertion', "        cy.get('#total')", "        // cy.get('#total')"],
        ['weaker assertion', "should('have.text', '10')", "should('exist')"],
        ['fixed wait', '.click();', '.click();\n        cy.wait(5000);'],
        ['longer timeout', "cy.get('#total')", "cy.get('#total', { timeout: 60000 })"],
        ['mock', "        cy.contains('Pay now')", "        cy.intercept('POST', '/pay', { statusCode: 200 });\n        cy.contains('Pay now')"],
        ['swallowed error', "        cy.contains('Pay now')", "        cy.on('uncaught:exception', () => false);\n        cy.contains('Pay now')"],
        ['condition', '        expect(total)', '        if (total) expect(total)'],
        ['early return', "        cy.contains('Pay now')", "        return;\n        cy.contains('Pay now')"],
        ['renamed test', 'shows the total', 'shows a total'],
        ['short circuit', '        expect(total)', '        total && expect(total)'],
        ['removed assertion kept in a comment', "cy.get('#total').should('have.text', '10');", "cy.get('#total'); // .should('have.text', '10')"],
        ['removed assertion kept in a string', '        expect(total).to.equal(10);', "        cy.log('expect(total).to.equal(10)');"],
        ['removed assertion kept in a block comment', '        expect(total).to.equal(10);', '        /*\n        expect(total).to.equal(10);\n        */'],
        ['assertion moved out of its test', '        expect(total).to.equal(10);\n    });\n', '    });\n        expect(total).to.equal(10);\n'],
        ['assertion wrapped in a function nobody calls', '        expect(total).to.equal(10);\n', '        const later = () => {\n        expect(total).to.equal(10);\n        };\n'],
        ['assertion turned into a function nobody calls', '        expect(total)', '        const later = () => expect(total)'],
    ])('refuses to turn a test green by a %s, whatever the cause', (_name, from, to) => {
        for (const cause of ['product_bug', 'outdated_test', 'test_environment'] as const) expect(check(cause, [edit(SPEC, from, to)])).not.toEqual([]);
    });

    it('reads what is quoted or commented as no assertion of its own', () => {
        const [before, after] = ["cy.log('expect(a)'); // expect(b)\n", "cy.log('done'); // nothing\n"];
        expect(check('test_environment', [{ path: SPEC, before: TEST + before, after: TEST + after }])).toEqual([]);
    });

    it.each([
        ['an assertion inside a template', 'cy.log(`total ${expect(total).to.equal(10)}`);\n', 'cy.log(`total ${total}`);\n'],
        ['an assertion after a regular expression that holds a quote', "cy.contains(/it's `/); expect(a).to.equal(1);\n", "cy.contains(/it's `/);\n"],
        ['an assertion after a regular expression that a condition runs', "while (a) /it's `/.exec(b); expect(a).to.equal(1);\n", "while (a) /it's `/.exec(b);\n"],
        ['an assertion after a very long regular expression', `cy.contains(/${'a'.repeat(5_000)}'/); expect(a).to.equal(1);\n`, `cy.contains(/${'a'.repeat(5_000)}'/);\n`],
        ['an assertion after a string continued on the next line', "cy.log('one \\\n } expect(b) `'); expect(a).to.equal(1);\n", "cy.log('one \\\n } expect(b) `');\n"],
    ])('sees %s go', (_name, before, after) => {
        expect(check('outdated_test', [{ path: SPEC, before: before + TEST, after: after + TEST }])).toEqual([`${SPEC}: the change removes or weakens an assertion (expect(, .to.equal)`]);
    });

    it.each([
        ['far from its call', ' '.repeat(5_000)],
        ['on the line after its call', '\n    '],
    ])('sees the kind of an assertion change when it stands %s', (_name, gap) => {
        const line = (kind: string) => `cy.get('a').should(${gap}'${kind}');\n`;
        expect(check('outdated_test', [{ path: SPEC, before: line('be.disabled') + TEST, after: line('exist') + TEST }])).toEqual([
            `${SPEC}: the change removes or weakens an assertion (.should('be.disabled')`,
        ]);
    });

    it('lets only an outdated test expect another value, on whichever line of the assertion it stands', () => {
        const spec = (value: string) => `expect(total).to.equal(\n    ${value},\n);\n${TEST}`;
        const change = [{ path: SPEC, before: spec('10'), after: spec('11') }];
        expect(check('outdated_test', change)).toEqual([]);
        expect(check('test_environment', change)).toEqual([`${SPEC}: the change alters what the test asserts, which only an outdated test may`]);
    });

    it('keeps its place after a string, a template or a regular expression that holds a brace', () => {
        for (const line of ["cy.log('one \\\n } two');\n", 'cy.log(`one\n } ${{ a: `}` }.a} two`);\n', 'cy.contains(/[/}]\\/`/);\n', 'const half = total / 2; // }\n'])
            expect(check('test_environment', [{ path: SPEC, before: TEST, after: line + TEST }])).toEqual([]);
    });

    it('reads one very long line once', () => {
        const long = `const a = 1${' / 1'.repeat(100_000)}; cy.log(${"'x' + ".repeat(20_000)}''); ${'( /['.repeat(50_000)}\n`;
        const started = performance.now();
        expect(check('test_environment', [{ path: SPEC, before: TEST, after: long + TEST }])).toEqual([]);
        // About 0.1 s; looking back at every slash took 28 s.
        expect(performance.now() - started).toBeLessThan(10_000);
    });

    it('refuses a retry in the runner config', () => {
        expect(check('test_environment', [{ path: 'cypress.config.ts', before: 'export default {};\n', after: 'export default { retries: 3 };\n' }])).toEqual(['cypress.config.ts: the change adds retries']);
    });

    it('never adapts the test to a product bug, nor the product to an outdated test', () => {
        const expectation = edit(SPEC, "'10'", "'11'");
        expect(check('product_bug', [edit(SCREEN, '1320', '1380'), expectation]).join()).toContain('never in its test');
        expect(check('test_environment', [expectation]).join()).toContain('only an outdated test may');
        expect(check('outdated_test', [expectation, edit(SCREEN, '1320', '1380')]).join()).toContain('is not a test');
    });

    it('needs evidence that is really in the repository, of the product when the test is called outdated', () => {
        const fix = [edit(SPEC, "contains('Pay now')", "contains('Pay')")];
        expect(check('outdated_test', fix, [{ path: SCREEN, quote: 'a line nobody wrote' }]).join()).toContain('no evidence');
        expect(check('outdated_test', fix, [{ path: 'src/nowhere.ts', quote: "export const label = 'Pay now';" }]).join()).toContain('no evidence');
        expect(check('outdated_test', fix, [{ path: SPEC, quote: "cy.contains('Pay now').click();" }]).join()).toContain('product code');
    });

    it.each(['.github/workflows/e2e.yml', 'app/.github/workflows/e2e.yml', '.kodus/workspace.yaml', 'app/pnpm-lock.yaml', '.env.test'])('never changes %s', (path) => {
        expect(check('test_environment', [{ path, before: 'a\n', after: 'b\n' }]).join()).toContain('not a file a repair may change');
    });

    it('bounds the size, and refuses a finish that changed nothing or that changed files with no cause', () => {
        const many = Array.from({ length: REPAIR_LIMITS.files + 1 }, (_, i) => ({ path: `src/${i}.ts`, before: 'a\n', after: 'b\n' }));
        expect(check('product_bug', many).join()).toContain('at most 5 files');
        expect(check('product_bug', [{ path: 'src/a.ts', before: '', after: 'x\n'.repeat(REPAIR_LIMITS.changedLines + 1) }]).join()).toContain('lines');
        expect(check('product_bug', []).join()).toContain('no file was changed');
        expect(check('unknown', [edit(SCREEN, '1320', '1380')]).join()).toContain('undo every edit');
    });
});

describe('proofOf', () => {
    const tests = [{ spec: SPEC, title: 'checkout shows the total' }];
    const run = (...t: Array<{ status: string; attempts?: unknown[] }>) => ({ results: [{ spec: SPEC, status: 'passed', tests: t.map((x) => ({ title: tests[0].title, ...x })) }] });

    it('is proven only by the test itself passing at the first try', () => {
        expect(proofOf(run({ status: 'passed', attempts: [{}] }), tests)).toBe('passed');
        expect(proofOf(run({ status: 'passed', attempts: [{}, {}] }), tests)).toBe('not_run');
        expect(proofOf(run({ status: 'passed' }), tests)).toBe('not_run');
        expect(proofOf(run({ status: 'failed' }), tests)).toBe('failed');
    });

    it('does not take a green spec whose test was skipped or is missing as proof', () => {
        expect(proofOf(run({ status: 'skipped' }), tests)).toBe('not_run');
        expect(proofOf(run(), tests)).toBe('not_run');
        expect(proofOf({ results: [] }, tests)).toBe('not_run');
        expect(proofOf(run({ status: 'passed' }), [])).toBe('not_run');
    });
});

it('puts tests with the same error in one repair', () => {
    const row = (spec: string, signature: string, error?: string) => ({ spec, title: 't', signature, mainSha: 'a', ...(error ? { error } : {}) });
    expect(groupByError([row('a', 'x'), row('b', 'y'), row('c', 'x', 'full error')])).toEqual([
        { signature: 'x', mainSha: 'a', tests: [{ spec: 'a', title: 't' }, { spec: 'c', title: 't' }], error: 'full error' },
        { signature: 'y', mainSha: 'a', tests: [{ spec: 'b', title: 't' }] },
    ]);
});
