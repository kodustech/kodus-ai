import type { Classification, ClassifiedTest } from './classifier';
import { neutralReasonOf, suiteVerdictOf, type SuiteVerdictInput } from './verdict';

// The state a classified suite run ends in. `neutral` never means pass for an infra red or an errored run.

const t = (cls: ClassifiedTest['class'], over: Partial<ClassifiedTest> = {}, spec = 'a.cy.ts'): ClassifiedTest => ({ spec, title: `${spec} works`, class: cls, blocks: cls === 'regression', finding: cls === 'regression', baseDrift: 0, ...over });
const cls = (...tests: ClassifiedTest[]): Classification => ({ tests, massFailure: false, requestTemplateBuild: false });
const input = (tests: ClassifiedTest[], over: Partial<SuiteVerdictInput> = {}): SuiteVerdictInput => ({
    classification: cls(...tests),
    firstPass: [{ spec: 'a.cy.ts', status: 'failed', errorSignature: 'socket hang up' }],
    specsPlanned: 3,
    selectionMode: 'full',
    ranCount: 3,
    ...over,
});

describe('suiteVerdictOf', () => {
    it.each(['default', 'strict', undefined] as const)('a red that is only unrecovered infra fails (gate %s)', (gate) => {
        const v = suiteVerdictOf(input([t('unclassified', { reason: 'infra' })], { gate }));
        expect(v).toEqual({ state: 'failed', causes: ['infra_red'] });
    });

    it('a regression fails and every cause is collected, not only the first', () => {
        const v = suiteVerdictOf(input([t('regression', {}, 'r.cy.ts'), t('unclassified', { reason: 'infra' })], { gate: 'strict', ranCount: 0 }));
        expect(v.state).toBe('failed');
        expect(v.causes).toEqual(['regression', 'infra_red', 'nothing_ran']);
    });

    it('pre_existing_changed is neutral under the lenient gate and failed under strict (it used to pass)', () => {
        expect(suiteVerdictOf(input([t('pre_existing_changed')]))).toEqual({ state: 'neutral', causes: [], neutralReason: 'lenient_gate' });
        expect(suiteVerdictOf(input([t('pre_existing_changed')], { gate: 'strict' }))).toMatchObject({ state: 'failed', causes: ['unproven_failure'] });
    });

    it.each(['unclassified', 'failed_unconfirmed', 'regression_unconfirmed', 'regression_probable'] as const)('%s stays gate-dependent as before', (c) => {
        expect(suiteVerdictOf(input([t(c, c === 'unclassified' ? { reason: 'timeout' } : {})])).state).toBe('neutral');
        expect(suiteVerdictOf(input([t(c, c === 'unclassified' ? { reason: 'timeout' } : {})], { gate: 'strict' })).state).toBe('failed');
    });

    it.each(['mass_failure', 'not_run', 'timeout', 'budget'] as const)('unclassified reason %s keeps the gate-dependent handling', (reason) => {
        expect(suiteVerdictOf(input([t('unclassified', { reason })])).state).toBe('neutral');
        expect(suiteVerdictOf(input([t('unclassified', { reason })], { gate: 'strict' })).state).toBe('failed');
    });

    it('flaky, pre_existing and infra recovered on a fresh host still pass', () => {
        expect(suiteVerdictOf(input([t('flaky'), t('pre_existing', {}, 'b.cy.ts'), t('infra', {}, 'c.cy.ts')]))).toEqual({ state: 'passed', causes: [] });
        expect(suiteVerdictOf(input([t('flaky')], { gate: 'strict' })).state).toBe('passed');
    });

    it('nothing ran while specs were planned fails; an empty classification does not make that a pass', () => {
        expect(suiteVerdictOf(input([], { ranCount: 0 }))).toEqual({ state: 'failed', causes: ['nothing_ran'] });
    });

    it.each(['not_run', 'timeout', 'budget'] as const)('every spec %s (ranCount 0) keeps the gate-dependent handling, not nothing_ran', (reason) => {
        const reds = [t('unclassified', { reason })];
        expect(suiteVerdictOf(input(reds, { ranCount: 0 }))).toEqual({ state: 'neutral', causes: [], neutralReason: 'lenient_gate' });
        expect(suiteVerdictOf(input(reds, { ranCount: 0, gate: 'strict' }))).toEqual({ state: 'failed', causes: ['unproven_failure'] });
    });

    it('an empty selection with nothing red is neutral no_specs_reached, the only unconditional neutral', () => {
        const none = input([], { specsPlanned: 0, selectionMode: 'none', ranCount: 0 });
        expect(suiteVerdictOf(none)).toEqual({ state: 'neutral', causes: [], neutralReason: 'no_specs_reached' });
        expect(suiteVerdictOf({ ...none, gate: 'strict' }).state).toBe('neutral');
    });

    it('a green run of the whole suite passes', () => {
        expect(suiteVerdictOf(input([])).state).toBe('passed');
    });
});

describe('neutralReasonOf', () => {
    it('is recomputed from the stored selection, classification and gate; absent when the neutral is not an allowed one', () => {
        expect(neutralReasonOf({ state: 'neutral', selectionMode: 'none' })).toBe('no_specs_reached');
        expect(neutralReasonOf({ state: 'neutral', classification: cls(t('failed_unconfirmed')), selectionMode: 'full' })).toBe('lenient_gate');
        expect(neutralReasonOf({ state: 'neutral', classification: cls(t('failed_unconfirmed')), gate: 'strict', selectionMode: 'full' })).toBeUndefined();
        expect(neutralReasonOf({ state: 'neutral', selectionMode: 'full' })).toBeUndefined();
        expect(neutralReasonOf({ state: 'passed', selectionMode: 'none' })).toBeUndefined();
    });
});

it.each(['strict', 'default'] as const)(
    'suppresses only quarantined assertion failures under %s',
    (gate) => {
        const options = {
            gate,
            quarantinedTests: new Map([
                ['a.cy.ts', [{ title: 'a.cy.ts works', signature: 'known' }]],
            ]),
        };
        expect(
            suiteVerdictOf(
                input(
                    [
                        t('flaky', { prSignature: 'known' }),
                        t('failed_unconfirmed', { prSignature: 'known' }),
                    ],
                    options,
                ),
            ).state,
        ).toBe('passed');
        expect(
            suiteVerdictOf(input([t('regression', {}, 'b')], options)).causes,
        ).toEqual(['regression']);
        expect(
            suiteVerdictOf(
                input([t('unclassified', { reason: 'infra' })], options),
            ).causes,
        ).toEqual(['infra_red']);
        expect(
            suiteVerdictOf(input([], { ...options, ranCount: 0 })).causes,
        ).toEqual(['nothing_ran']);
    },
);

describe('test and signature scoped quarantine', () => {
    const known = new Map([
        [
            'checkout.cy.ts',
            [{ title: 'coupon', signature: 'AssertionError: coupon expired' }],
        ],
    ]);
    const firstPass = [{ spec: 'checkout.cy.ts', status: 'failed' }];
    const red = (
        title: string,
        signature: string,
        over: Partial<ClassifiedTest> = {},
    ) =>
        t(
            'regression',
            { title, prSignature: signature, ...over },
            'checkout.cy.ts',
        );
    it('blocks confirmed regressions even when a known signature matches', () => {
        const v = suiteVerdictOf(
            input([red('coupon', 'AssertionError: coupon expired')], {
                quarantinedTests: known,
                firstPass,
                gate: 'strict',
            }),
        );
        expect(v).toEqual({ state: 'failed', causes: ['regression'] });
        expect(
            suiteVerdictOf(
                input(
                    [
                        red('coupon', 'AssertionError: coupon expired'),
                        red('payment', 'AssertionError: payment declined'),
                    ],
                    { quarantinedTests: known, firstPass, gate: 'strict' },
                ),
            ).causes,
        ).toContain('regression');
    });
    it('blocks a different signature on the same test and refuses missing identity', () => {
        for (const candidate of [
            red('coupon', 'AssertionError: payment declined'),
            red('coupon', ''),
            red('', 'AssertionError: coupon expired'),
        ])
            expect(
                suiteVerdictOf(
                    input([candidate], {
                        quarantinedTests: known,
                        firstPass,
                        gate: 'strict',
                    }),
                ).state,
            ).toBe('failed');
    });
    it('never hides infra, timeout, or a test that did not run', () => {
        for (const candidate of [
            t(
                'unclassified',
                {
                    title: 'coupon',
                    reason: 'infra',
                    prSignature: 'AssertionError: coupon expired',
                },
                'checkout.cy.ts',
            ),
            t(
                'unclassified',
                {
                    title: 'coupon',
                    reason: 'timeout',
                    prSignature: 'AssertionError: coupon expired',
                },
                'checkout.cy.ts',
            ),
            t(
                'unclassified',
                {
                    title: 'coupon',
                    reason: 'not_run',
                    prSignature: 'AssertionError: coupon expired',
                },
                'checkout.cy.ts',
            ),
            red('coupon', 'AssertionError: coupon expired', { timedOut: true }),
        ])
            expect(
                suiteVerdictOf(
                    input([candidate], {
                        quarantinedTests: known,
                        firstPass,
                        gate: 'strict',
                    }),
                ).state,
            ).toBe('failed');
    });
    it('does not interpret a legacy spec quarantine as a test exception', () => {
        const legacy = {
            ...input([red('coupon', 'AssertionError: coupon expired')], { firstPass, gate: 'strict' }),
            quarantinedSpecs: new Set(['checkout.cy.ts']),
        };
        expect(suiteVerdictOf(legacy).state).toBe('failed');
    });
});
