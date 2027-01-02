import { servingSetup } from '@libs/runtime/run/environment-setup';
import type { Lesson } from '@libs/runtime/blockers/lessons';
import { PgLessonReads } from '@libs/runtime/blockers/pg-lesson.store';
import { MAX_RUN_LIST_LIMIT, type EnvironmentSetupRecord, type RunKey, type RunListFilter, type RunReadOptions, type RunScope, type RuntimeRunProjection } from '@libs/runtime/run';
import { PgEnvironmentSetupReads, RUNTIME_ENVIRONMENT_SETUPS_TABLE } from '@libs/runtime/run/adapters/pg-environment-setup.store';
import { PgTemplateSetupStore } from '@libs/runtime/run/adapters/pg-template-setup.store';
import { templateSetupKey } from '@libs/runtime/placement/candidate-pools';
import { checkReadOptions, PgRunProjectionStore, RUN_COLUMNS, RUNTIME_RUNS_TABLE } from '@libs/runtime/run/adapters/pg-run-projection.store';
import type { SqlQuery } from '@libs/runtime/run/adapters/pg-sql';

import { pickEach } from './pg-pull-request-runs.reader';

import type {
    EnvironmentSetupStatus,
    RunReportEachFields,
    RunSummaryReader,
    RuntimeBuildStateEvictionReader,
    RuntimeTemplateReader,
    RuntimeEnvironmentReader,
    RuntimeEnvironmentRef,
    RuntimeEnvironmentSetupReader,
    RuntimeLessonReader,
} from '../domain/ports';

/**
 * Read-only view of runtime.runtime_runs. The runtime-worker writes the
 * projection; the API only reads it (ADR-025): this class has no write method
 * at all, and its database is the read-only one (RuntimeReadDb).
 */
export class ReadOnlyRunProjectionStore implements RunSummaryReader {
    private readonly store: PgRunProjectionStore;

    constructor(private readonly db: SqlQuery) {
        this.store = new PgRunProjectionStore(db);
    }

    async get(runId: string, scope?: RunScope, options?: RunReadOptions) {
        if (!options) return this.store.get(runId, scope);
        checkReadOptions(options);
        // The server cancels the query past the timeout (statement_timeout); this bounds the wait for a
        // connection too, and a caller that gave up never starts its query (PgSql checks the signal).
        const controller = new AbortController();
        const abort = () => controller.abort(new Error('Projection read aborted'));
        options.signal?.addEventListener('abort', abort, { once: true });
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            return await new Promise<RuntimeRunProjection | null>((resolve, reject) => {
                controller.signal.addEventListener('abort', () => reject(new Error('Projection read aborted')), { once: true });
                timer = setTimeout(abort, options.timeoutMs);
                this.store.get(runId, scope, { ...options, signal: controller.signal }).then(resolve, reject);
            });
        } finally {
            if (timer) clearTimeout(timer);
            options.signal?.removeEventListener('abort', abort);
        }
    }

    findLive(key: RunKey) {
        return this.store.findLive(key);
    }

    list(filter: RunListFilter) {
        return this.store.list(filter);
    }

    listLive(organizationId?: string) {
        return this.store.listLive(organizationId);
    }

    /** get() with only `reportFields` of the report: what an access check reads (the stream asks it on every long-poll). */
    async getSummary(runId: string, scope: RunScope, reportFields: readonly string[]): Promise<RuntimeRunProjection | null> {
        const columns = RUN_COLUMNS.specs.map(([, c]) => c).join(', ');
        const res = await this.db.query(
            `SELECT ${columns}, (SELECT jsonb_object_agg(k, report->k) FROM unnest($3::text[]) AS k WHERE report ? k) AS report
             FROM ${RUNTIME_RUNS_TABLE} WHERE run_id = $1 AND organization_id = $2`,
            [runId, scope.organizationId, [...reportFields]],
        );
        return res.rows[0] ? RUN_COLUMNS.read(res.rows[0]) : null;
    }

    /**
     * list() with only `reportFields` of each report: Postgres still reads
     * the report, but only those keys reach the API to be parsed (WP10).
     * `eachFields` adds, of each object of those report arrays, only the keys
     * named (the list's tested count reads entryPoint and verdict).
     */
    async listSummaries(filter: RunListFilter, reportFields: readonly string[], eachFields: RunReportEachFields = {}): Promise<RuntimeRunProjection[]> {
        const where = ['organization_id = $1'];
        const values: unknown[] = [filter.organizationId];
        const param = (value: unknown) => {
            values.push(value);
            return '$' + values.length;
        };
        if (filter.repositoryId) where.push(`repository_id = ${param(filter.repositoryId)}`);
        else if (filter.repositoryIds) where.push(`repository_id = ANY(${param(filter.repositoryIds)}::text[])`);
        if (filter.prNumber !== undefined) where.push(`pr_number = ${param(filter.prNumber)}`);
        if (filter.environmentId) where.push(`environment_id = ${param(filter.environmentId)}`);
        if (filter.requestedSince) where.push(`requested_at >= ${param(filter.requestedSince)}::timestamptz`);
        if (filter.trigger) where.push(`trigger = ${param(filter.trigger)}`);
        if (filter.exceptStates) where.push(`state <> ALL(${param(filter.exceptStates)}::text[])`);
        const fields = param([...reportFields]);
        const limit = param(Math.min(filter.limit ?? 50, MAX_RUN_LIST_LIMIT));
        const columns = RUN_COLUMNS.specs.map(([, c]) => c).join(', ');
        const picked = Object.entries(eachFields).filter(([, keys]) => keys?.length);
        const named = `(SELECT jsonb_object_agg(k, report->k) FROM unnest(${fields}::text[]) AS k WHERE report ? k)`;
        const report = picked.length
            ? // NULL when neither the named fields nor the arrays are there, as without eachFields.
              `NULLIF(COALESCE(${named}, '{}'::jsonb) || jsonb_strip_nulls(jsonb_build_object(${picked.map(([array, keys]) => `'${eachName(array)}', ${pickEach(`report->'${eachName(array)}'`, keys!.map(eachName))}`).join(', ')})), '{}'::jsonb)`
            : named;
        const res = await this.db.query(
            `SELECT ${columns}, ${report} AS report
             FROM ${RUNTIME_RUNS_TABLE} WHERE ${where.join(' AND ')}
             ORDER BY requested_at DESC NULLS LAST LIMIT ${limit}`,
            values,
        );
        return res.rows.map((r) => RUN_COLUMNS.read(r));
    }
}

/** A report key written into the SQL text (pickEach): code chooses it, and anything but a plain name is refused. */
const eachName = (name: string): string => {
    if (!/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(name)) throw new Error('report key must be a plain name');
    return name;
};

/** runtime.runtime_environment_setups, written by the runtime-worker's setup workflow; read by org and environment. */
export class PgEnvironmentSetupReader implements RuntimeEnvironmentSetupReader {
    private readonly reads: PgEnvironmentSetupReads;

    constructor(private readonly db: SqlQuery) {
        this.reads = new PgEnvironmentSetupReads(db);
    }

    get(organizationId: string, environmentId: string): Promise<EnvironmentSetupRecord | null> {
        return this.reads.get(environmentId, organizationId);
    }

    /** Read only (`get`): the worker alone writes runtime_template_setups. */
    async template(organizationId: string, environmentId: string, setupKey: string): Promise<EnvironmentSetupRecord | null> {
        if (!templateSetupKey(organizationId, setupKey)) return null;
        const record = await new PgTemplateSetupStore(this.db).get(setupKey, organizationId);
        return record?.environmentId === environmentId ? record : null;
    }

    // A preview's activity names no environment in what this role may read, so one of the organization counts for all of its environments.
    async usedSince(organizationId: string, environmentId: string, since: Date): Promise<boolean> {
        const res = await this.db.query(
            `SELECT EXISTS (SELECT 1 FROM runtime.runtime_runs WHERE organization_id = $1 AND environment_id = $2 AND requested_at > $3)
                 OR EXISTS (SELECT 1 FROM runtime.runtime_suite_runs WHERE organization_id = $1 AND environment_id = $2 AND mode <> 'baseline' AND requested_at > $3)
                 OR EXISTS (SELECT 1 FROM runtime.runtime_preview_audit WHERE org_id = $1 AND at > $3 AND action IN ('session_opened', 'started', 'woken')) AS used`,
            [organizationId, environmentId, since],
        );
        return (res.rows as Array<{ used: boolean }>)[0]?.used === true;
    }

    /**
     * The typed columns only, the progress time of a setup still running and the
     * request that yielded to it: the rest of the record (steps, recipe, learn) is not read, so a screen can poll this
     * while a setup runs.
     */
    async statuses(organizationId: string, environmentIds: readonly string[]): Promise<EnvironmentSetupStatus[]> {
        const ids = [...new Set(environmentIds)];
        if (!organizationId || !ids.length) return [];
        const res = await this.db.query(
            `SELECT environment_id, state, requested_at, updated_at, record->>'yieldedRequestedAt' AS yielded_requested_at,
                    CASE WHEN state = 'setting_up' THEN record->'progress'->>'updatedAt' END AS progress_at
             FROM ${RUNTIME_ENVIRONMENT_SETUPS_TABLE} WHERE organization_id = $1 AND environment_id = ANY($2::text[])`,
            [organizationId, ids],
        );
        return (res.rows as Array<{ environment_id: string; state: string; requested_at: string | Date; updated_at: string | Date; yielded_requested_at: string | null; progress_at: string | null }>).map((r) => ({
            environmentId: String(r.environment_id),
            state: r.state as EnvironmentSetupStatus['state'],
            requestedAt: new Date(r.requested_at).toISOString(),
            updatedAt: new Date(r.updated_at).toISOString(),
            ...(r.yielded_requested_at ? { yieldedRequestedAt: r.yielded_requested_at } : {}),
            ...(r.progress_at ? { progressAt: r.progress_at } : {}),
        }));
    }
}

/** runtime.runtime_build_state_evictions, written by the hub from the cells' heartbeats; read by org and environment. */
export class PgBuildStateEvictionReader implements RuntimeBuildStateEvictionReader {
    constructor(private readonly db: SqlQuery) {}

    async evictions(organizationId: string, environmentId: string): Promise<Array<{ cellId: string; evictedAt: string; freeBytes?: number; floorBytes?: number }>> {
        const res = await this.db.query(
            `SELECT cell_id, evicted_at, free_bytes, floor_bytes FROM runtime.runtime_build_state_evictions WHERE org_id = $1 AND environment_id = $2 ORDER BY evicted_at DESC LIMIT 16`,
            [organizationId, environmentId],
        );
        return (res.rows as Array<{ cell_id: string; evicted_at: string | Date; free_bytes: string | number | null; floor_bytes: string | number | null }>).map((r) => ({
            cellId: r.cell_id,
            evictedAt: new Date(r.evicted_at).toISOString(),
            ...(r.floor_bytes ? { freeBytes: Number(r.free_bytes ?? 0), floorBytes: Number(r.floor_bytes) } : {}),
        }));
    }
}

/** runtime.runtime_env_templates, written by runtime-fleet: the environment's newest ready template, across its pools. */
export class PgTemplateReader implements RuntimeTemplateReader {
    constructor(private readonly db: SqlQuery) {}

    async readyFor(organizationId: string, environmentId: string): Promise<{ mainSha?: string; builtAt: string; commitsBehind: number } | null> {
        const res = await this.db.query(
            `SELECT main_sha, main_commits_behind, ready_at FROM runtime.runtime_env_templates WHERE org_id = $1 AND environment_id = $2 AND state = 'ready' AND ready_at IS NOT NULL ORDER BY ready_at DESC LIMIT 1`,
            [organizationId, environmentId],
        );
        const r = res.rows[0] as { main_sha: string | null; main_commits_behind: number | string | null; ready_at: string | Date } | undefined;
        return r ? { ...(r.main_sha ? { mainSha: r.main_sha } : {}), builtAt: new Date(r.ready_at).toISOString(), commitsBehind: Number(r.main_commits_behind ?? 0) } : null;
    }

    /** A failed row that reached the limit (`retries_stopped:<n>:<reason>`, count above 0: an explicit retry resets it). The newest of the environment's pools. */
    async stoppedFor(organizationId: string, environmentId: string): Promise<{ failures: number; reason: string; stoppedAt: string } | null> {
        const res = await this.db.query(
            `SELECT consecutive_failures, failure, updated_at FROM runtime.runtime_env_templates WHERE org_id = $1 AND environment_id = $2 AND state = 'failed' AND consecutive_failures > 0 AND failure LIKE 'retries_stopped:%' ORDER BY updated_at DESC LIMIT 1`,
            [organizationId, environmentId],
        );
        const r = res.rows[0] as { consecutive_failures: number | string; failure: string; updated_at: string | Date } | undefined;
        if (!r) return null;
        // `retries_stopped:<n>:<its own failure>`: the reason is what follows the count.
        const reason = r.failure.split(':').slice(2).join(':');
        return { failures: Number(r.consecutive_failures), reason, stoppedAt: new Date(r.updated_at).toISOString() };
    }

    /**
     * The environment's newest failed template build while it has no ready template on any pool: every Run boots from the cell
     * base until one is built. A stopped row is stoppedFor's; the fleet's `@template` mark is left out of the reason.
     */
    async failedFor(organizationId: string, environmentId: string): Promise<{ reason: string; failedAt: string } | null> {
        const res = await this.db.query(
            `SELECT failure, updated_at FROM runtime.runtime_env_templates t
              WHERE t.org_id = $1 AND t.environment_id = $2 AND t.state = 'failed' AND COALESCE(t.failure, '') NOT LIKE 'retries_stopped:%'
                AND NOT EXISTS (SELECT 1 FROM runtime.runtime_env_templates r WHERE r.org_id = t.org_id AND r.environment_id = t.environment_id AND r.state = 'ready')
              ORDER BY t.updated_at DESC LIMIT 1`,
            [organizationId, environmentId],
        );
        const r = res.rows[0] as { failure: string | null; updated_at: string | Date } | undefined;
        if (!r) return null;
        return { reason: (r.failure ?? '').replace(/@template$/, ''), failedAt: new Date(r.updated_at).toISOString() };
    }
}

/** runtime.runtime_lessons: the org's active lessons, the most recent first. */
export class PgLessonReader implements RuntimeLessonReader {
    private readonly reads: PgLessonReads;

    constructor(db: SqlQuery) {
        this.reads = new PgLessonReads(db);
    }

    listByOrganization(organizationId: string): Promise<Lesson[]> {
        return this.reads.listByOrganization(organizationId);
    }
}

/**
 * The environment's image and exposed services: the setup's record first
 * (an environment can be set up before its first Run), the newest Run that
 * used it otherwise (environments that predate the setup records).
 */
export class ProjectionEnvironmentReader implements RuntimeEnvironmentReader {
    private readonly setups: PgEnvironmentSetupReader;

    constructor(private readonly db: SqlQuery) {
        this.setups = new PgEnvironmentSetupReader(db);
    }

    async get(organizationId: string, environmentId: string): Promise<RuntimeEnvironmentRef | null> {
        const setup = await this.setups.get(organizationId, environmentId);
        const res = await this.db.query(
            `SELECT team_id, repository_id, image_id FROM ${RUNTIME_RUNS_TABLE}
             WHERE environment_id = $1 AND organization_id = $2 ORDER BY requested_at DESC NULLS LAST LIMIT 1`,
            [environmentId, organizationId],
        );
        const run = res.rows[0] as { team_id: string | null; repository_id: string | null; image_id: string | null } | undefined;
        const serving = servingSetup(setup);
        const ready = serving && serving.state === 'active' ? serving : null;
        if (!run && !ready) return null;
        const imageId = ready?.imageId ?? run?.image_id ?? undefined;
        const expose = ready?.expose ?? setup?.expose;
        return {
            environmentId,
            organizationId,
            teamId: run?.team_id ?? '',
            repositoryId: run?.repository_id ?? setup?.repositoryId ?? '',
            ...(ready?.key ? { setupKey: ready.key } : {}),
            ...(ready?.key && ready.configurationRevision !== undefined ? { configurationRevision: ready.configurationRevision } : {}),
            // Only a setup that recorded its commit or recipe names one: an empty object would stop the suite falling back to the stored setup.
            ...(ready?.key && (ready.sha || ready.recipe) ? { servingRecipe: { sha: ready.sha, recipe: ready.recipe } } : {}),
            ...(imageId ? { imageId } : {}),
            ...(expose?.length ? { expose } : {}),
            ...(ready?.services?.length ? { services: ready.services } : {}),
        };
    }
}
