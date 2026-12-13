import { type ReportPath, type RuntimeRunReport, RuntimeRunReportSchema } from '@libs/runtime/run';
import { type ReportProof, SIDE_OUTCOME_KINDS, SIDE_PAIR_RULES, type SideOutcomeKind, type SideProof, sealProbeVerdict, proved } from '@libs/runtime/run/side-outcome';

import { checkOf, isProvedFinding, regressionNotProven, renderCheckOutput, renderReportComment, runtimeLinks } from './render-runtime-comment';

// The publisher and the Runtime read one pair table (libs/runtime/run/side-outcome.ts SIDE_PAIR_RULES): a finding fails the
// check only when the proof on its path allows a regression. A path with no `proof` is a legacy one and renders as stored.
// A consistency check, not authentication (ADR-052).

const links = runtimeLinks('https://app.kodus.test/', { runId: '0b9f4c1e-8d2a-4f6b-9a3c-1e2d3f4a5b6c', repositoryId: 'repo-1' });
const side = (s: 'base' | 'pr', kind: SideOutcomeKind): SideProof => ({ side: s, kind, claimId: `c-${s}`, imageId: 'img', rounds: 2, healthyRounds: 2 });
const proofOf = (base?: SideOutcomeKind, pr?: SideOutcomeKind): ReportProof => ({ ...(base ? { base: side('base', base) } : {}), ...(pr ? { pr: side('pr', pr) } : {}) });

const finding = (proof?: ReportProof): ReportPath => ({ entryPoint: 'POST /orders', probeId: 'p1', verdict: 'finding', findingKind: 'behavior_change', intent: 'unintended', base: { status: 400 }, pr: { status: 500 }, ...(proof ? { proof } : {}) });
const pass = (proof?: ReportProof): ReportPath => ({ entryPoint: 'GET /orders', probeId: 'p2', verdict: 'not_reproduced', base: { status: 200 }, pr: { status: 200 }, ...(proof ? { proof } : {}) });

const report = (paths: ReportPath[], patch: Partial<RuntimeRunReport> = {}): RuntimeRunReport => ({
    state: 'regression',
    verdictState: 'regression',
    headSha: 'a'.repeat(40),
    requestedAt: '2026-11-28T14:00:00.000Z',
    paths,
    uncovered: [],
    blockedOutbound: [],
    ...patch,
});

describe('isProvedFinding reads the Runtime\'s pair table', () => {
    it('agrees with sealProbeVerdict on every pair of kinds', () => {
        for (const base of SIDE_OUTCOME_KINDS) {
            for (const pr of SIDE_OUTCOME_KINDS) {
                const stored = isProvedFinding(finding(proofOf(base, pr)));
                const sealed = sealProbeVerdict({ verdict: 'finding' as const, reason: 'x' }, { base: proved(side('base', base)), pr: proved(side('pr', pr)) });
                expect(stored).toBe(sealed.verdict === 'finding');
                expect(stored).toBe(SIDE_PAIR_RULES[base][pr] === 'may_regress' || SIDE_PAIR_RULES[base][pr] === 'regress_only');
            }
        }
    });

    it('a path with no proof is a legacy one: its finding counts as stored', () => {
        expect(isProvedFinding(finding())).toBe(true);
        expect(isProvedFinding(pass())).toBe(false);
    });

    it('one side missing from the proof, or a side in the other\'s place, is not a proved finding', () => {
        expect(isProvedFinding(finding({}))).toBe(false);
        expect(isProvedFinding(finding(proofOf('answered')))).toBe(false);
        expect(isProvedFinding(finding(proofOf(undefined, 'answered')))).toBe(false);
        expect(isProvedFinding(finding({ base: side('pr', 'answered'), pr: side('base', 'answered') }))).toBe(false);
    });
});

describe('the publisher over verdictState x paths x proof per side', () => {
    const proofs: Array<[string, ReportProof | undefined]> = [
        ['no proof (legacy)', undefined],
        ['empty proof', {}],
        ['base only', proofOf('answered')],
        ['pr only', proofOf(undefined, 'answered')],
        ['both answered', proofOf('answered', 'answered')],
        ['a lost machine on the PR', proofOf('answered', 'machine_lost')],
        ['a booted base and a boot that failed', proofOf('booted', 'boot_failed')],
    ];
    const states = ['regression', 'partly_tested', 'no_regressions'] as const;

    it.each(states.flatMap((state) => proofs.map(([label, proof]) => [state, label, proof] as const)))('state %s, path with %s', (state, _label, proof) => {
        const r = report([finding(proof), pass(proof)], { state, verdictState: state });
        const proven = isProvedFinding(finding(proof));
        const legacy = proof === undefined;
        const check = renderCheckOutput(r, links);
        const comment = renderReportComment(r, links);
        const failing = check.conclusion === 'failure';
        const countsRegression = /\b1 regression\b/.test(check.title) || /\b1 regression\b/.test(comment);
        // The conclusion is a failure and "regression" is counted only when a path is a finding the records back.
        expect(failing).toBe(state === 'regression' && proven);
        if (countsRegression) expect(proven).toBe(true);
        if (state === 'regression' && proven) expect(countsRegression).toBe(true);
        if (state === 'regression' && !proven) {
            expect(regressionNotProven(r)).toBe(!legacy);
        }
        expect(RuntimeRunReportSchema.safeParse(r).success).toBe(true);
    });

    it('a regression state with no proved path reads as partly tested with the org\'s partlyTestedCheck, and says not proven', () => {
        for (const partlyTestedCheck of [undefined, 'neutral', 'action_required'] as const) {
            const r = report([finding({}), pass(proofOf('answered', 'answered'))], { ...(partlyTestedCheck ? { partlyTestedCheck } : {}) });
            const out = renderCheckOutput(r, links);
            expect(out.title.startsWith('Partly tested - regression not proven')).toBe(true);
            expect(out.conclusion).toBe(partlyTestedCheck ?? 'action_required');
            expect(out.conclusion).not.toBe('failure');
            expect(checkOf(r)).toEqual({ conclusion: out.conclusion, title: out.title });
            const comment = renderReportComment(r, links);
            expect(comment).toContain('Partly tested - regression not proven');
            expect(comment).not.toMatch(/\*\*Regression\*\*|1 regression/);
        }
    });

    it('a proved finding next to an unproved one: only the proved one counts, the check stays a failure', () => {
        const r = report([finding(proofOf('answered', 'answered')), { ...finding({}), probeId: 'p3', entryPoint: 'PUT /orders' }]);
        expect(renderCheckOutput(r, links)).toMatchObject({ conclusion: 'failure', title: '1 regression' });
    });
});

describe('legacy and redrive', () => {
    it('a stored report with no proof field parses and renders as stored: a stored failure stays a failure', () => {
        const stored = report([finding(), pass()]);
        expect(RuntimeRunReportSchema.safeParse(stored).success).toBe(true);
        expect(renderCheckOutput(stored, links)).toMatchObject({ conclusion: 'failure', title: '1 regression' });
        expect(regressionNotProven(stored)).toBe(false);
        // Rendering it again, as a redrive does, gives the same words.
        expect(renderReportComment(stored, links)).toBe(renderReportComment(JSON.parse(JSON.stringify(stored)), links));
    });

    it('a report built after the seal with a regression state and no proved path is demoted', () => {
        expect(regressionNotProven(report([finding({}), pass({})]))).toBe(true);
    });

    it('a legacy report whose state says regression with no path at all is untouched', () => {
        expect(regressionNotProven(report([]))).toBe(false);
    });
});
