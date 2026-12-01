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

export { NOT_CHECKED_REASON_LABEL as REASON_LABEL } from "@services/business-logic/labels";
