import { byTestTitle, suppressibleAssertion } from './quarantine';
import type { Classification, ClassifiedTest } from './classifier';

// The state a suite run ends in (docs/runtime/e2e-suites.md section 10.1). Pure. The rule it holds: `neutral` never means
// pass for an infrastructure red or for a run that ended errored. GitHub counts a neutral check as passing, so a run that is
// not proven green and is not a lenient-gate unknown or an empty selection fails.

/** Every reason a run can be held back, closed so later waves add rows here and nowhere else. */
export const SUITE_BLOCK_CAUSES = ['regression', 'infra_red', 'unproven_failure', 'nothing_ran'] as const;
export type SuiteBlockCause = (typeof SUITE_BLOCK_CAUSES)[number];

/**
 * The reasons a run may end neutral: the only conclusions that stay `neutral` on GitHub. `not_ready` is a configuration or
 * first-run state (no template yet, no repository known, no spec to run): not a fault of the PR and not an infra fault, so it
 * never blocks a required check. `no_host` and `list_failed` are infra faults and fail.
 */
export const SUITE_NEUTRAL_REASONS = ['no_specs_reached', 'lenient_gate', 'not_ready'] as const;
export type SuiteNeutralReason = (typeof SUITE_NEUTRAL_REASONS)[number];

export interface SuiteVerdictInput {
    quarantinedTests?: ReadonlyMap<
        string,
        ReadonlyArray<{ title: string; signature: string }>
    >;
    classification: Classification;
    /** The first pass, per spec as it ended. */
    firstPass: ReadonlyArray<{ spec: string; status: string }>;
    /** `suite.gate`: only `strict` fails an unproven red; absent or `default` is lenient. */
    gate?: 'default' | 'strict';
    /** The specs the selection chose to run, counted after selection (`none` selects 0). */
    specsPlanned: number;
    selectionMode?: 'full' | 'selected' | 'none';
    /** Specs that reported a result (passed, failed or skipped). */
    ranCount: number;
}

export interface SuiteVerdict {
    state: 'passed' | 'failed' | 'neutral';
    /** Every cause found, not only the first. */
    causes: SuiteBlockCause[];
    neutralReason?: SuiteNeutralReason;
}

/** Red classes with no proof the PR is at fault: neutral under the lenient gate, failed under the strict one. */
const UNPROVEN: ReadonlySet<ClassifiedTest['class']> = new Set(['unclassified', 'failed_unconfirmed', 'regression_unconfirmed', 'regression_probable', 'pre_existing_changed']);

/** An infrastructure red that no fresh host recovered. */
export const isInfraRed = (t: Pick<ClassifiedTest, 'class' | 'reason'>): boolean => t.class === 'unclassified' && t.reason === 'infra';

export function suiteVerdictOf(i: SuiteVerdictInput): SuiteVerdict {
    const statuses = new Map(i.firstPass.map((r) => [r.spec, r.status]));
    const known = new Map(Array.from(i.quarantinedTests ?? [], ([spec, rows]) => [spec, byTestTitle(rows)] as const));
    const tests = i.classification.tests.filter((test) =>
        !suppressibleAssertion(test, statuses.get(test.spec), known.get(test.spec)?.get(test.title)),
    );
    const causes: SuiteBlockCause[] = [];
    if (tests.some((t) => t.class === 'regression')) causes.push('regression');
    const infraTests = tests.filter(isInfraRed);
    if (infraTests.length > 0) causes.push('infra_red');
    const unproven = tests.some((t) => UNPROVEN.has(t.class) && !isInfraRed(t));
    const strict = i.gate === 'strict';
    if (unproven && strict) causes.push('unproven_failure');
    // Nothing ran and no red explains why: specs that were all not_run, timed out or over budget are unproven reds and keep the gate-dependent handling.
    if (i.ranCount === 0 && i.specsPlanned > 0 && !unproven) causes.push('nothing_ran');

    if (causes.length > 0) return { state: 'failed', causes };
    if (unproven) return { state: 'neutral', causes: [], neutralReason: 'lenient_gate' };
    if (i.selectionMode === 'none' && i.specsPlanned === 0 && tests.length === 0) return { state: 'neutral', causes: [], neutralReason: 'no_specs_reached' };
    return { state: 'passed', causes: [] };
}

/** A run that could not start: configuration and first-run states stay neutral, infra faults (`no_host`, `list_failed`) fail. */
export function neutralReasonOfUnavailable(state: string, reason: string): SuiteNeutralReason | undefined {
    return state === 'neutral' && (reason === 'template_missing' || reason === 'no_repository' || reason === 'no_specs') ? 'not_ready' : undefined;
}

/**
 * The allowed reason behind a stored `neutral` state, recomputed from what the run stored, so no column holds it: an empty
 * selection, or a classification with unproven reds under the lenient gate. Anything else is not an allowed neutral.
 */
export function neutralReasonOf(i: { state: string; classification?: Classification; gate?: 'default' | 'strict'; selectionMode?: 'full' | 'selected' | 'none' }): SuiteNeutralReason | undefined {
    if (i.state !== 'neutral') return undefined;
    if (i.selectionMode === 'none') return 'no_specs_reached';
    if (i.gate !== 'strict' && i.classification?.tests.some((t) => UNPROVEN.has(t.class) && !isInfraRed(t))) return 'lenient_gate';
    return undefined;
}
