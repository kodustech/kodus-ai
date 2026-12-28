import type { FindingKind, Verdict } from './gate';

// The gate and a model judge, together (docs/runtime/intent-oracle.md "The judge"). The judge reads one measured
// difference and says whether the PR means it. It never decides alone: it cannot fail a check the gate did not flag,
// and it cannot clear one the gate did. Where the two disagree, the author is asked.

export const INTENT_JUDGMENTS = ['intended', 'unintended', 'uncertain'] as const;
export type IntentJudgment = (typeof INTENT_JUDGMENTS)[number];

/** `fails`: the check fails. `asks`: a question to the PR's author, never green. `as_is`: the gate's verdict stands alone. */
export type JudgedOutcome = 'fails' | 'asks' | 'as_is';

/** `prServerError`: the PR answered 5xx on some round. The gate files that under `behavior_change` too, so the caller must say it. */
type Judged = { verdict: Verdict; findingKind?: FindingKind; intendedChange?: unknown; differingFields?: readonly string[]; prServerError: boolean };

/**
 * Whether a verdict goes to the judge: a behavior that changed, or a sentence of the PR's text that fails. A 5xx, a
 * lost machine, a given request that fails or an error on a new endpoint is a failure whatever the PR says, and a change the diff already spells
 * out is not a failure.
 */
export const goesToJudge = (d: Judged): boolean =>
    !d.prServerError && (d.verdict === 'intent_mismatch' || (d.verdict === 'finding' && d.findingKind === 'behavior_change' && !d.intendedChange && !d.differingFields?.includes('given')));

/** The outcome of a verdict once the judge answered; no judgment (an error, a spent budget) leaves it as the gate decided. */
export function outcomeWithJudge(d: Judged, judgment: IntentJudgment | undefined): JudgedOutcome {
    if (!judgment || !goesToJudge(d)) return 'as_is';
    return judgment === 'unintended' ? 'fails' : 'asks';
}
