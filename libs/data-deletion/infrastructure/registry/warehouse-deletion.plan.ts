/**
 * The analytics warehouse tables that hold an organization's rows, with the
 * column that names it. `warehouse.step.integration.spec.ts` runs every
 * warehouse migration and fails when a table is neither listed here nor
 * declared global.
 */
export interface WarehouseDeletionTable {
    table: string;
    column: string;
}

export const WAREHOUSE_DELETION_TABLES: ReadonlyArray<WarehouseDeletionTable> =
    [
        { table: 'pull_requests_opt', column: 'organizationId' },
        { table: 'pull_request_types', column: 'organizationId' },
        { table: 'suggestions_mv', column: 'organizationId' },
        { table: 'suggestion_feedback', column: 'organizationId' },
        { table: 'commits_view', column: 'organizationId' },
        { table: 'review_operational_executions', column: 'organizationId' },
        { table: 'ingestion_errors', column: 'organizationId' },
        { table: 'ingestion_runs', column: 'organizationId' },
    ];

/**
 * Warehouse tables with no organization data: the ingestion's own
 * bookkeeping. A backfill checkpoint's params may name the organization it
 * was run for, by id only.
 */
export const WAREHOUSE_GLOBAL_TABLES: ReadonlyArray<string> = [
    'migrations',
    'watermarks',
    'backfill_progress',
];
