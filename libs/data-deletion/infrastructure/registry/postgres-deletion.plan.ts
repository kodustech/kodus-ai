/**
 * The organization's Postgres rows, deleted leaf to root. Each statement
 * runs in batches of `BATCH` rows, each batch in its own transaction, until
 * it deletes nothing; statements marked `once` run a single time. `$1` is
 * the organization id. `postgres-deletion.plan.integration.spec.ts` fails
 * when a table is neither covered here nor declared global.
 */
import { RUNTIME_LLM_BUDGET_TABLE } from '@libs/runtime/api/infrastructure/typeorm-llm-budget.store';
import { RUNTIME_PRODUCT_ORGANIZATION_TABLES } from '@libs/runtime/api/infrastructure/typeorm-runtime-organization-purge.store';
import {
    RUNTIME_SECRET_AUDIT_TABLE,
    RUNTIME_SECRETS_TABLE,
} from '@libs/runtime/api/infrastructure/typeorm-runtime-secrets.store';

export const POSTGRES_BATCH = 5_000;

export interface PostgresDeletionStatement {
    /** The table the statement deletes from (for counts and the completeness check). */
    table: string;
    sql: string;
    once?: boolean;
    /** The rows that belong to the organization; `verify` counts them. */
    where?: string;
}

const TEAMS = `SELECT uuid FROM teams WHERE organization_id = $1`;
const TEAM_AUTOMATIONS = `SELECT uuid FROM team_automations WHERE "teamUuid" IN (${TEAMS})`;
const JOBS = `SELECT uuid FROM kodus_workflow.workflow_jobs WHERE "organizationId" = $1`;
const INTEGRATIONS = `SELECT uuid FROM integrations WHERE organization_id = $1`;

const batch = (table: string, where: string): PostgresDeletionStatement => ({
    table,
    where,
    sql: `DELETE FROM ${table} WHERE ctid IN (SELECT ctid FROM ${table} WHERE ${where} LIMIT ${POSTGRES_BATCH})`,
});

/**
 * Repository rows are shared across organizations (unique on platform and
 * external id): one goes only when no other organization lists it. AST
 * nodes and edges cascade from it.
 */
const REPOSITORIES: PostgresDeletionStatement = {
    table: 'repositories',
    once: true,
    sql: `
        WITH listed AS (
            SELECT DISTINCT i.organization_id, lower(i.platform::text) AS platform, elem->>'id' AS external_id
              FROM integration_configs ic
              JOIN integrations i ON i.uuid = ic.integration_id
             CROSS JOIN LATERAL jsonb_array_elements(
                   CASE WHEN jsonb_typeof(ic."configValue") = 'array'
                        THEN ic."configValue" ELSE '[]'::jsonb END) AS elem
             WHERE ic."configKey" = 'repositories'
        )
        DELETE FROM repositories r
         USING listed mine
         WHERE mine.organization_id = $1
           AND lower(r.platform) = mine.platform
           AND r.external_id = mine.external_id
           AND NOT EXISTS (
               SELECT 1 FROM listed other
                WHERE other.organization_id <> $1
                  AND other.platform = mine.platform
                  AND other.external_id = mine.external_id)`,
};

/** Users are erased one by one through `eraseUserRows`, between these two halves. */
export const POSTGRES_DELETION_BEFORE_USERS: ReadonlyArray<PostgresDeletionStatement> =
    [
        batch(
            'code_review_execution',
            `automation_execution_id IN (SELECT uuid FROM automation_execution WHERE team_automation_id IN (${TEAM_AUTOMATIONS}))`,
        ),
        batch(
            'automation_execution',
            `team_automation_id IN (${TEAM_AUTOMATIONS})`,
        ),
        batch('team_automations', `"teamUuid" IN (${TEAMS})`),
        batch('kodus_workflow.inbox_messages', `job_id IN (${JOBS})`),
        batch('kodus_workflow.outbox_messages', `job_id IN (${JOBS})`),
        // Attempts cascade from their job.
        batch('kodus_workflow.workflow_jobs', `"organizationId" = $1`),
        batch(
            'kodus_workflow.human_review_labels',
            `target->'organizationAndTeamData'->>'organizationId' = $1::text`,
        ),
        REPOSITORIES,
        batch(
            'integration_configs',
            `integration_id IN (${INTEGRATIONS}) OR team_id IN (${TEAMS})`,
        ),
        // user_connection_access cascades from its integration.
        batch('integrations', `organization_id = $1`),
        batch('auth_integrations', `organization_id = $1`),
        batch(
            'parameters_writing_guidelines_backup',
            `uuid IN (SELECT uuid FROM parameters WHERE team_id IN (${TEAMS}))`,
        ),
        batch('parameters', `team_id IN (${TEAMS})`),
        batch('team_cli_key', `team_id IN (${TEAMS})`),
        batch('team_member', `organization_id = $1 OR team_id IN (${TEAMS})`),
        // user_notifications cascade from their delivery.
        batch('notification_deliveries', `organization_id = $1`),
        batch('notification_routing_rules', `organization_id = $1`),
        batch('sso_test_session', `organization_id = $1`),
        batch('sso_config', `organization_id = $1`),
        batch('cli_devices', `organization_id = $1`),
        batch('organization_parameters', `organization_id = $1`),
        batch('suggestion_embedded', `organization_id = $1`),
        batch('session_events', `organization_id = $1`),
        batch(
            'context_references',
            `scope->'identifiers'->>'organizationId' = $1::text OR scope->'identifiers'->>'tenantId' = $1::text`,
        ),
    ];

export const POSTGRES_DELETION_AFTER_USERS: ReadonlyArray<PostgresDeletionStatement> =
    [
        batch('teams', `organization_id = $1`),
        {
            table: 'organizations',
            where: 'uuid = $1',
            sql: `DELETE FROM organizations WHERE uuid = $1`,
            once: true,
        },
    ];

/**
 * The Kody Runtime's product tables. The runtime step deletes them
 * (PurgeRuntimeOrganizationUseCase) before this plan runs: the purge reads
 * the organization's secret ids from them to delete the secrets from
 * OpenBao. An environment's children cascade from it. `where` counts what
 * is left; the per-PR and per-day LLM counters carry the organization id in
 * their key.
 */
export const POSTGRES_RUNTIME_TABLES: ReadonlyArray<{
    table: string;
    where: string;
}> = [
    ...[
        ...RUNTIME_PRODUCT_ORGANIZATION_TABLES,
        RUNTIME_SECRETS_TABLE,
        RUNTIME_SECRET_AUDIT_TABLE,
        'runtime_environment_variables',
        'runtime_environment_auth_accounts',
        'runtime_environment_configuration_revisions',
        'runtime_environment_configuration_audit',
    ].map((table) => ({ table, where: 'organization_id = $1' })),
    {
        table: RUNTIME_LLM_BUDGET_TABLE,
        where: `starts_with(key, 'pr/' || $1 || '/') OR starts_with(key, 'org-day/' || $1 || '/')`,
    },
];

/** Tables that hold no organization data, or that the deletion keeps. */
export const POSTGRES_GLOBAL_TABLES: ReadonlyArray<string> = [
    'migrations',
    'typeorm_metadata',
    'global_parameters',
    'automation',
    'kodus_workflow.distributed_locks',
    // A 60-minute event bus, swept by its own TTL.
    'kodus_cross_process_events',
    // The deletion's own receipt and recipient.
    'organization_deletions',
    'organization_deletion_recipients',
    // Cascade from their repository, kept while another organization lists it.
    'ast_nodes',
    'ast_edges',
    // Cascade from their job.
    'kodus_workflow.workflow_job_attempts',
    // Kody Runtime receipts keyed by a hash that names no organization,
    // swept when they expire (30 days at most; RETENTION_DISCLOSURE).
    'runtime_model_turn_receipts',
    'runtime_recipe_author_receipts',
    'runtime_setup_call_counts',
];

/** The user-owned tables `eraseUserRows` deletes. */
export const POSTGRES_USER_TABLES: ReadonlyArray<string> = [
    'users',
    'auth',
    'profiles',
    'profile_configs',
    'permissions',
    'cli_auth_sessions',
    'user_notifications',
    'user_connection_access',
];
