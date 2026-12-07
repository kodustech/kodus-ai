import type { NotCheckedReason } from "./types";

/**
 * Why a run checked nothing, in the words the settings card and the Cockpit
 * both show (`SkipReason` and the not-validated outcomes in
 * libs/agents/business-validation).
 */
export const NOT_CHECKED_REASON_LABEL: Record<string, string> = {
    no_reference: "no task named",
    task_required: "no task, and the repository requires one",
    too_many_references: "too many tasks named",
    no_tracker: "no task source connected",
    no_capable_tracker: "no connected tracker reads the reference",
    task_not_found: "task doesn't exist",
    tracker_unavailable: "tracker didn't answer",
    task_missing: "typo in the reference",
    task_too_thin: "task too thin to check",
    judge_failed: "the model failed",
    judge_timeout: "the model ran out of time",
    diff_unavailable: "the diff couldn't be read",
    too_large_for_model: "pull request too large for the model",
};

/** The four reasons a PR wasn't checked, as the Cockpit and the PR page name them. */
export const NOT_CHECKED_GROUP_LABEL: Record<NotCheckedReason, string> = {
    no_task: "No task referenced",
    couldnt_read: "Task couldn't be read",
    too_thin: "Task too thin to judge",
    couldnt_judge: "Couldn't judge",
};

/** A requirement's state, as every Business Logic list names it. */
export const REQUIREMENT_STATE_LABEL: Record<string, string> = {
    met: "Met",
    partial: "Partial",
    missing: "Missing",
    check_manually: "Check manually",
    not_in_task: "Not in task",
    accepted: "Accepted",
    /** A task Kody didn't check: too thin, or no answer from the model. */
    not_checked: "Not checked",
    /** A document of the task Kody didn't read, so didn't check. */
    not_read: "Not read",
};
