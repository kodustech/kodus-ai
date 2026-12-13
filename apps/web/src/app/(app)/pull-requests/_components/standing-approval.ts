import type { PullRequestExecution } from "@services/pull-requests/types";

/**
 * Runs that reviewed nothing: they store no approval decision, and the PR's
 * approval stands as the last review left it (the PR page's card reads it the
 * same way, from the newest run that decided).
 */
const DID_NOT_REVIEW = new Set(["skipped", "error"]);

/**
 * The approval decision the PR list shows for one PR: the newest run's own, or,
 * when that run was skipped or failed before deciding, the one it stands on.
 * A completed review without a decision, or one still running, shows none.
 *
 * @param executions the PR's runs, newest first.
 */
export function standingApprovalDecision(
    executions: readonly Pick<
        PullRequestExecution,
        "approvalDecision" | "automationExecution"
    >[],
): PullRequestExecution["approvalDecision"] {
    for (const execution of executions) {
        if (execution.approvalDecision) return execution.approvalDecision;
        const status = execution.automationExecution?.status;
        if (!status || !DID_NOT_REVIEW.has(status)) return undefined;
    }
    return undefined;
}
