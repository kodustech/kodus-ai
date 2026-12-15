/**
 * Every Mongo collection that holds organization data, with the path of its
 * organization id. The deletion's `mongo` step and `verify` step walk this
 * list; `mongo-deletion.registry.spec.ts` fails when a collection with an
 * organization id is missing from it.
 */
export interface MongoDeletionTarget {
    collection: string;
    path: string;
    /** Time-series collections are deleted by filter, not by `_id`. */
    timeSeries?: boolean;
}

export const MONGO_DELETION_REGISTRY: ReadonlyArray<MongoDeletionTarget> = [
    { collection: 'pullRequests', path: 'organizationId' },
    { collection: 'pullRequestMessages', path: 'organizationId' },
    { collection: 'codeReviewFeedback', path: 'organizationId' },
    { collection: 'kodyRules', path: 'organizationId' },
    { collection: 'issues', path: 'organizationId' },
    { collection: 'customAgentRuns', path: 'organizationId' },
    { collection: 'customAgentTryRuns', path: 'organizationId' },
    { collection: 'businessValidationRuns', path: 'organizationId' },
    { collection: 'codeReviewSettingsLog', path: 'organizationId' },
    { collection: 'kodus-agent-sessions', path: 'sessionData.organizationId' },
    { collection: 'interaction', path: 'organizationId' },
    { collection: 'kodus_credit_charges', path: 'organizationId' },
    { collection: 'kodus_credit_sweep_state', path: 'organizationId' },
    { collection: 'cliSessionCaptures', path: 'organizationId' },
    { collection: 'codeAreaHistoryPrs', path: 'organizationId' },
    { collection: 'codeAreaHistorySync', path: 'organizationId' },
    { collection: 'codeAreaRiskMaps', path: 'organizationId' },
    { collection: 'sandbox_leases', path: 'organizationId' },
    { collection: 'security_scans', path: 'organizationId' },
    { collection: 'security_scan_coverage', path: 'organizationId' },
    { collection: 'security_scan_schedules', path: 'organizationId' },
    {
        collection: 'observability_telemetry',
        path: 'attributes.organizationId',
    },
    {
        collection: 'observability_logs_ts',
        path: 'metadata.organizationId',
        timeSeries: true,
    },
];

/** Collections with no organization data, or only for minutes. */
export const MONGO_GLOBAL_COLLECTIONS: ReadonlyArray<string> = [
    'documentationSearchCache',
    'featured_public_reviews',
    'observability_metrics',
    // The deployment's sandbox slots, and the reviews waiting for one: a
    // ticket names its PR and is swept 10 minutes after its last heartbeat.
    'sandbox_capacity',
    'sandbox_capacity_tickets',
];

/** Keyed by user id, not organization: deleted by the organization's users. */
export const MONGO_USER_KEYED_COLLECTIONS: ReadonlyArray<{
    collection: string;
    path: string;
}> = [{ collection: 'ruleLikes', path: 'userId' }];
