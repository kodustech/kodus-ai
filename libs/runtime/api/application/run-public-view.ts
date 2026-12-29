import { CHECK_CONCLUSIONS, ERROR_CAUSES, type ErrorCause } from '@libs/runtime/contracts/enums';
import {
    checkConclusionFor,
    type CheckOutcome,
    type RunState,
    type RunStreamEvent,
    type RuntimeRunProjection,
    type VerdictState,
} from '@libs/runtime/run';

// Like safeFailure, public failures select text from code, never from an
// exception. Historical reason strings cannot establish a safe classification.
const ERRORED_REASON = 'Kody Runtime could not finish this run. Try Run again.';
const VERDICTS: ReadonlySet<unknown> = new Set<VerdictState>([
    'no_regressions',
    'regression',
    'partly_tested',
    'could_not_boot',
    'nothing_to_test',
]);

/**
 * One fixed sentence per cause, written here and chosen by the worker's code:
 * what the customer reads about why a Run errored. Never the Run's free text.
 */
const ERROR_CAUSE_REASON: Record<ErrorCause, string> = {
    planner_refused: "Kody's test planner refused the request. This is a Kodus-side problem; Run again, and if it repeats, contact support.",
    llm_unavailable: 'The model that plans the tests was unavailable. This is a Kodus-side problem; Run again, and if it repeats, contact support.',
    budget_exceeded: 'This Run stopped because a model budget was spent. Run again once the budget allows it.',
    provider_quota: "This Run stopped because the organization's model provider ran out of quota. Run again once the quota is back.",
    cell_lost: 'A machine was lost while this Run booted its environment. This is a Kodus-side problem; Run again, and if it repeats, contact support.',
    boot_failed: 'A machine could not boot again for this Run. Check the environment setup, then Run again.',
    no_capacity: 'Kody Runtime had no room to run this Run. This is a Kodus-side problem; Run again, and if it repeats, contact support.',
    workflow_failed: "This Run's workflow failed before it finished. This is a Kodus-side problem; Run again, and if it repeats, contact support.",
    internal: ERRORED_REASON,
};

/** The cause when it is one of the closed set; anything else (a row from an older or newer worker) reads as no cause. */
export const publicErrorCause = (cause: unknown): ErrorCause | undefined => ((ERROR_CAUSES as readonly unknown[]).includes(cause) ? (cause as ErrorCause) : undefined);

export function publicRunReason(
    state: RunState,
    reason?: string,
    errorCause?: unknown,
): string | undefined {
    if (state !== 'errored') return reason;
    const cause = publicErrorCause(errorCause);
    return cause ? ERROR_CAUSE_REASON[cause] : ERRORED_REASON;
}

/** Keep what Git was told; an internal failure changes the public title, not its recorded conclusion. */
export function publicRunCheck(
    run: Pick<RuntimeRunProjection, 'state' | 'reason' | 'check' | 'timeoutCause'>,
): CheckOutcome {
    if (run.state !== 'errored')
        return (
            run.check ??
            checkConclusionFor(run.state, undefined, run.reason, {
                ...(run.timeoutCause
                    ? { timeoutCause: run.timeoutCause }
                    : {}),
            })
        );
    const fallback = checkConclusionFor('errored');
    const conclusion = run.check?.conclusion;
    return {
        conclusion:
            conclusion && CHECK_CONCLUSIONS.includes(conclusion)
                ? conclusion
                : fallback.conclusion,
        title: fallback.title,
    };
}

/** Only the error-state boundary is narrowed; probes, blockers and evidence retain their existing contracts. */
export function publicRunEvent(event: RunStreamEvent): RunStreamEvent {
    if (event.type !== 'state' || event.data?.state !== 'errored') return event;
    const verdictState = event.data.verdictState;
    const errorCause = publicErrorCause(event.data.errorCause);
    return {
        type: 'state',
        at: event.at,
        data: {
            state: 'errored',
            reason: publicRunReason('errored', undefined, errorCause),
            ...(errorCause ? { errorCause } : {}),
            ...(VERDICTS.has(verdictState) ? { verdictState } : {}),
        },
    };
}
