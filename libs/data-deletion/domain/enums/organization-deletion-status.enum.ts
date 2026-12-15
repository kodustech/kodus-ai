/**
 * `requested`: the intent is committed and the billing freeze is not yet
 * confirmed; the organization is still up. `pending`: fenced, waiting for the
 * runner. `running`: the runner has started its steps. `completed`: every
 * required step verified and the confirmation handled.
 */
export enum OrganizationDeletionStatus {
    REQUESTED = 'requested',
    PENDING = 'pending',
    RUNNING = 'running',
    COMPLETED = 'completed',
}
