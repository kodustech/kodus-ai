import type { Verdict } from '@libs/runtime/contracts/enums';

// How many of the PR's entry points a Run compared, and the words for a
// partly tested Run that compared none. One rule for the PR's check (the
// runtime-worker's and the product's), the pull requests list, the Runs list
// and the Run page. Pure: apps/web imports it.

/** The verdicts that compared both versions; inconclusive, blocker and intent_mismatch did not. */
const COMPARED: ReadonlySet<string> = new Set<Verdict>(['finding', 'new_endpoint', 'described_change', 'not_reproduced', 'pre_existing']);
/** The coverage id of a probe that reached none of the diff's entry points (entry-points/coverage.ts). */
const OUTSIDE_DIFF = 'unmapped';

/**
 * How many of the PR's entry points a probe compared on both versions: the Run page's tested count
 * (apps/web run-paths testedCount). A probe outside the PR's paths covers none.
 */
export function testedEntryPointCount(probes: ReadonlyArray<{ entryPoint: string; verdict: Verdict | string }>): number {
    return new Set(probes.filter((p) => p.entryPoint !== OUTSIDE_DIFF && COMPARED.has(p.verdict)).map((p) => p.entryPoint)).size;
}

/** What a partly tested Run that compared none of the PR's entry points is called, in place of "Partly tested". */
export const NOTHING_TESTED_LABEL = 'Nothing tested';

/** A partly tested Run that compared none of the PR's entry points (testedEntryPointCount 0). An unknown count is not 0. */
export const comparedNothing = (state: string, tested: number | undefined): boolean => state === 'partly_tested' && tested === 0;

/** The title of a Run held only by changes no request reaches (`unreachableOnly`). The comment and the check name them in the list kept below. */
export const UNREACHABLE_ONLY_TITLE = 'No request reaches these changes · review them as code';

/** What a Run is called when it tested everything and only changes that read as intended are left for a person to confirm. */
export const TO_CONFIRM_LABEL = 'Changes to confirm';

/** Its check's title: nothing was left untested, so it never says "Partly tested". */
export const toConfirmTitle = (changes: number): string => `Tested · ${changes} change${changes === 1 ? '' : 's'} to confirm`;
const TO_CONFIRM_TITLE = /^Tested · \d+ changes? to confirm/;

/** Whether a Run's check is the "changes to confirm" outcome, read from the check as isUnreachableOnlyCheck is; the state stays partly_tested. */
export const isToConfirmCheck = (state: string, check: { conclusion: string; title: string } | null | undefined): boolean => state === 'partly_tested' && !!check && TO_CONFIRM_TITLE.test(check.title);

/** What a Run whose check is the "review as code" outcome is called, in place of "Partly tested" or "Nothing tested". */
export const REVIEW_AS_CODE_LABEL = 'Review as code';

/**
 * Whether a Run's check is the "review as code" outcome: partly tested, neutral, titled UNREACHABLE_ONLY_TITLE. Read
 * from the check, not the gate's flag, so every view (chips, diagnosis) says what the check says; the state stays
 * partly_tested.
 */
export const isUnreachableOnlyCheck = (state: string, check: { conclusion: string; title: string } | null | undefined): boolean =>
    state === 'partly_tested' && check?.conclusion === 'neutral' && check.title.startsWith(UNREACHABLE_ONLY_TITLE);
