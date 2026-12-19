import { type Classification, type ClassifiedTest, isPlatformNotRunCause, NOT_RUN_CAUSE_PHRASE } from '@libs/runtime/suite';

import type { ProbeVerdict } from './run-state';

// The suite's part of a Run's verdict (docs/runtime/e2e-suites.md section 10.2). Pure: the classification in, findings and
// counts out; `decideRunVerdict` reads them.

const REASON_MAX = 200;

/** Failures that are neither confirmed regressions nor ruled out as someone else's fault: the Run cannot call itself green. */
const UNDECIDED: ReadonlySet<string> = new Set(['unclassified', 'failed_unconfirmed', 'regression_unconfirmed', 'regression_probable']);

/** Each regression is a finding of kind `e2e_regression`; flaky, pre-existing and the rest are the report's "E2E suite" section only. */
export function suiteFindingsOf(classification: Classification | undefined): ProbeVerdict[] {
    return (classification?.tests ?? [])
        .filter((t) => t.class === 'regression')
        .map((t) => ({
            probeId: `suite:${t.spec}:${t.title}`,
            entryPoint: t.spec,
            exercised: `${t.spec} › ${t.title}`.slice(0, REASON_MAX),
            verdict: 'finding' as const,
            findingKind: 'e2e_regression' as const,
            reason: `failed on the PR twice and passed on main${t.prSignature ? `: ${t.prSignature}` : ''}`.slice(0, REASON_MAX),
        }));
}

/** A spec no shard ran: no test of it failed, so it is not a failure left undecided. */
const isNotRun = (t: Pick<ClassifiedTest, 'class' | 'reason'>) => t.class === 'unclassified' && t.reason === 'not_run';

export const suiteUnclassifiedCount = (classification: Classification | undefined): number => (classification?.tests ?? []).filter((t) => UNDECIDED.has(t.class) && !isNotRun(t)).length;

/** The specs that never ran: counted apart from the failures. */
export const suiteNotRunCount = (classification: Classification | undefined): number => (classification?.tests ?? []).filter(isNotRun).length;

/** What a suite stage ended as, as far as the Run's verdict reads it. */
export interface SuiteStageResult {
    /** `off`: the environment has no suite to run. `unavailable`: it could not start. */
    status: 'ran' | 'unavailable' | 'off';
    /** Why it could not start (the engine's words: no_host, list_failed...), or `stage_failed` when the stage threw. */
    reason?: string;
    /** The suite run's state when it ran. */
    state?: 'passed' | 'failed' | 'neutral' | 'timed_out' | 'cancelled' | 'errored';
    classification?: Classification;
    /** A canary was found in an artifact the suite kept: the Run halts as it does for a canary anywhere else. */
    leaked?: boolean;
}

/** The suite's part of the verdict: findings, the failures left undecided, and whether the suite did not run or finish. */
/** Why a suite could not start, in the check's words: the engine's reason, never free text. */
const NOT_RUN_WORDS: Record<string, string> = {
    no_host: 'no suite host came up',
    list_failed: 'its specs could not be listed',
    no_repository: 'the repository is unknown',
    no_specs: 'no spec matches its glob',
    template_missing: 'the environment has no template yet',
    stage_failed: 'it failed to start',
};

export function suiteVerdictParts(r: SuiteStageResult | undefined): { findings: ProbeVerdict[]; unclassified: number; notRun: boolean; notRunWhy?: string; specsNotRun?: number; specsNotRunWhy?: string; specsNotRunPlatform?: true } {
    if (!r || r.status === 'off') return { findings: [], unclassified: 0, notRun: false };
    if (r.status === 'unavailable') {
        const why = r.reason ? NOT_RUN_WORDS[r.reason] : undefined;
        return { findings: [], unclassified: 0, notRun: true, ...(why ? { notRunWhy: why } : {}) };
    }
    // A run that timed out, was cancelled or errored never reached its classification: what it did not decide is not "tested".
    const finished = r.state === 'passed' || r.state === 'failed' || r.state === 'neutral';
    const specsNotRun = suiteNotRunCount(r.classification);
    const codes = (r.classification?.tests ?? []).filter(isNotRun).map((t) => t.causeCode);
    const code = codes.find((c) => c !== undefined);
    // The platform's only when every spec that did not run says so: one unknown cause keeps the org's conclusion.
    const platform = specsNotRun > 0 && codes.every((c) => isPlatformNotRunCause(c));
    return {
        findings: suiteFindingsOf(r.classification),
        unclassified: suiteUnclassifiedCount(r.classification),
        notRun: !finished,
        ...(specsNotRun > 0 ? { specsNotRun, ...(code ? { specsNotRunWhy: NOT_RUN_CAUSE_PHRASE[code] } : {}), ...(platform ? { specsNotRunPlatform: true as const } : {}) } : {}),
    };
}
