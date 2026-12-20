import { CANNOT_PROVE_CAUSES } from '@libs/runtime/contracts/run-plan';

import { allNeedLogin, diagnoseRun, type RunDiagnosisInput } from './run-diagnosis';
import { DECLINED_CAUSE_WORDS, declinedCauseOf, noProbeWordsOf, UncoveredSchema } from './run-report';

describe('the planner\'s declined cause in the report', () => {
    it('the schema accepts each closed cause and refuses any other text', () => {
        for (const declinedCause of CANNOT_PROVE_CAUSES) expect(UncoveredSchema.safeParse({ entryPoint: 'unmapped:a.ts', reason: 'no_probe', noProbeCause: 'planner_declined', declinedCause }).success).toBe(true);
        expect(UncoveredSchema.safeParse({ entryPoint: 'unmapped:a.ts', reason: 'no_probe', noProbeCause: 'planner_declined', declinedCause: 'it needs a login' }).success).toBe(false);
    });

    it('has words for every closed cause, and keeps today\'s for no_request_reaches', () => {
        for (const c of CANNOT_PROVE_CAUSES) expect(DECLINED_CAUSE_WORDS[c]).toBeTruthy();
        expect(noProbeWordsOf({ noProbeCause: 'planner_declined', declinedCause: 'no_request_reaches' })).toBe('Kody judged that no request can reach it');
        expect(noProbeWordsOf({ noProbeCause: 'planner_declined' })).toBe('Kody could not test it');
        // The cause only speaks for planner_declined.
        expect(noProbeWordsOf({ noProbeCause: 'plan_failed', declinedCause: 'needs_login' })).toBe('Kody could not make a test plan for this Run');
    });

    it('reads the cause of an entry point; a doubt about "no request reaches" wins, as in declinedCausesOf', () => {
        const causes = [
            { entryPoint: 'a', cause: 'needs_login' as const },
            { entryPoint: 'b', cause: 'no_request_reaches' as const },
            { entryPoint: 'b', cause: 'could_not_trace' as const },
        ];
        expect(declinedCauseOf(causes, 'a')).toBe('needs_login');
        expect(declinedCauseOf(causes, 'b')).toBe('could_not_trace');
        expect(declinedCauseOf(causes, 'c')).toBeUndefined();
        expect(declinedCauseOf(undefined, 'a')).toBeUndefined();
    });
});

describe('diagnosis of a Run where nothing was tested because the planner declined for a login', () => {
    const declined = (declinedCause?: string) => ({ reason: 'no_probe', noProbeCause: 'planner_declined', ...(declinedCause ? { declinedCause } : {}) });
    const input = (uncovered: RunDiagnosisInput['uncovered']): RunDiagnosisInput => ({ state: 'partly_tested', requestedAt: '2026-01-01T00:00:00.000Z', testedEntryPoints: 0, uncovered });

    it('all needs_login: gives the login fix; a mix does not', () => {
        expect(allNeedLogin([declined('needs_login'), declined('needs_login')])).toBe(true);
        expect(allNeedLogin([declined('needs_login'), declined('needs_login'), declined('other')])).toBe(false);
        expect(allNeedLogin([])).toBe(false);
        const d = diagnoseRun(input([declined('needs_login'), declined('needs_login')]));
        expect(d.verdict).toBe('Nothing tested');
        expect(d.cause).toBe('not_authenticated');
        expect(d.fix).toContain('Test Accounts & Auth');
    });

    it('two declined for a login and one for another cause keep the generic diagnosis: there is more than one fix', () => {
        expect(diagnoseRun(input([declined('needs_login'), declined('needs_login'), declined('could_not_trace')])).cause).toBe('partly_tested');
    });

    it('keeps the generic diagnosis when the causes are mixed, absent, or something was tested', () => {
        expect(diagnoseRun(input([declined('could_not_trace'), declined('needs_login')])).cause).toBe('partly_tested');
        expect(diagnoseRun(input([declined(), declined()])).cause).toBe('partly_tested');
        expect(diagnoseRun({ ...input([declined('needs_login')]), testedEntryPoints: 2 }).cause).toBe('partly_tested');
    });
});
