import type { RequirementTopic } from "@services/business-logic/types";

export const TOPICS: Record<RequirementTopic, string> = {
    empty_and_error_states: "Empty and error states",
    permissions: "Permission checks",
    default_values: "Default values",
    validation: "Input validation",
    audit_and_logging: "Audit log entries",
    data_and_persistence: "Saving and loading data",
    notifications: "Notifications",
    ui_and_copy: "Screens and copy",
    integrations: "Integrations",
    performance: "Performance",
    other: "Other",
};

/** The run's own reasons, as the "why" line under each row names them. */
export const REASON_LABEL: Record<string, string> = {
    no_reference: "no task named",
    task_required: "no task, and the repository requires one",
    too_many_references: "too many tasks named",
    no_tracker: "no task source connected",
    no_capable_tracker: "no connected source reads that kind of task",
    task_not_found: "not found",
    tracker_unavailable: "the source didn't answer",
    task_missing: "doesn't exist",
    task_too_thin: "too thin",
    judge_failed: "model errors",
    judge_timeout: "timeouts",
    diff_unavailable: "diff not read",
    too_large_for_model: "too large for the model",
};
