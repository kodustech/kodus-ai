import type { SuiteMode } from '@libs/runtime/contracts/runtime-commands';

import { degrade, settledCleanup } from '../../shared/observability/degrade';

/** What the canceller asks of the suite runs' store: the PR's runs that have not ended. */
export interface LiveSuiteRuns {
    livePullRequestRuns(organizationId: string, repositoryId: string, prNumber: number, keepHead?: string): Promise<Array<{ suiteRunId: string; mode: SuiteMode }>>;
}

/** What cancelling one run asks of the store: close the row cancelled if it is still live; true when it was live. */
export interface SuiteRunEnder {
    endRun(organizationId: string, suiteRunId: string): Promise<boolean>;
}

/** What it asks of the engine: stop the suite's workflow. */
export interface SuiteWorkflowCanceller {
    cancelSuite(suiteRunId: string): Promise<void>;
}

/**
 * A new push on a PR, or its close, cancels the PR's suites that run for another head (docs/runtime/e2e-suites.md section 11),
 * the way a newer Run supersedes an older one. A CI-mode suite is a workflow of its own: cancelling it makes the engine see the
 * cancel, stop its commands and their children, release its claims and end its demand, and close its check cancelled (a
 * cancelled suite is never a regression finding). A Run-mode suite runs inside its Run's workflow, which may already be over
 * (the Run published its verdict) or on another worker, so its Run's stop may never reach it: it is cancelled by id
 * (`cancelRun`), whose closed row the engine running it reads as a cancel (`rowEnded`) and winds down: its commands stopped,
 * its claims and demand released (dev 2026-12-07: a Run's suite held the only host after the PR moved on). One suite that
 * cannot be cancelled does not keep the others from it.
 */
export class SuiteCanceller {
    constructor(
        private readonly runs: LiveSuiteRuns,
        private readonly workflows: SuiteWorkflowCanceller,
        private readonly ender?: SuiteRunEnder,
    ) {}

    /**
     * Cancels one suite run by id, of any mode (a baseline has no PR, so only this reaches it): the workflow is stopped, which
     * makes the engine release its claims and end its demand, and the row is closed cancelled. Both are tried, neither waits on
     * the other: a row ended by hand still has its workflow stopped, and a workflow that cannot be reached still has its row closed.
     * The row first: the engine's cleanup on the cancel can write the run's end itself, which would read as "was not live".
     * True when the row was live. Called for a Run-mode suite when its PR is cancelled (`cancelPullRequest`); no route calls it
     * for a baseline yet: an operator ends a baseline through the row.
     */
    async cancelRun(input: { organizationId: string; suiteRunId: string }): Promise<boolean> {
        try {
            return (await this.ender?.endRun(input.organizationId, input.suiteRunId)) ?? false;
        } finally {
            // The row is closed either way; a workflow that could not be stopped is counted and logged (suite_cleanup), not lost.
            await settledCleanup(this.workflows.cancelSuite(input.suiteRunId), 'suite_cleanup');
        }
    }

    /** How many suites were cancelled. */
    async cancelPullRequest(input: { organizationId: string; repositoryId: string; prNumber: number; keepHead?: string }): Promise<number> {
        const live = await this.runs.livePullRequestRuns(input.organizationId, input.repositoryId, input.prNumber, input.keepHead);
        let cancelled = 0;
        for (const run of live) {
            try {
                if (run.mode === 'run') {
                    if (await this.cancelRun({ organizationId: input.organizationId, suiteRunId: run.suiteRunId })) cancelled++;
                    continue;
                }
                await this.workflows.cancelSuite(run.suiteRunId);
                cancelled++;
            } catch (error) {
                // The next cancel of this PR asks again; the suite's own lease and demand lapse on their own. Counted, not lost.
                degrade('suite_pr_cancel', error);
            }
        }
        return cancelled;
    }
}
