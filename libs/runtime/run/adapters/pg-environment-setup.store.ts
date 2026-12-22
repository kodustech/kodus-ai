import type { EnvironmentSetupProgress, EnvironmentSetupRecord, EnvironmentSetupState } from '../environment-setup';
import { DocumentTable, jsonb } from './pg-document';
import type { SqlQuery } from './pg-sql';

// The latest setup of each environment (runtime.runtime_environment_setups,
// docs §8): the runtime-worker's setup workflow writes it; the API reads it
// with the read-only role for Environment Health and the expose list of a
// "Run again" (ADR-025).

export const RUNTIME_ENVIRONMENT_SETUPS_TABLE = 'runtime.runtime_environment_setups';

/** What the reads filter on, as columns; everything else of the record (steps, recipe, learn, progress…) is `record`. */
export const SETUP_COLUMNS = new DocumentTable<EnvironmentSetupRecord>(
    [
        ['environmentId', 'environment_id', 'text'],
        ['organizationId', 'organization_id', 'text'],
        ['repositoryId', 'repository_id', 'text'],
        ['key', 'setup_key', 'text'],
        ['state', 'state', 'text'],
        ['imageId', 'image_id', 'text'],
        ['requestedAt', 'requested_at', 'timestamptz'],
        ['updatedAt', 'updated_at', 'timestamptz'],
        ['finishedAt', 'finished_at', 'timestamptz'],
    ],
    'record',
);

const SETUP_FIELDS = SETUP_COLUMNS.specs.map(([, c]) => c);

/** The record a save writes: a setup saving its own row again keeps the `yieldedRequestedAt` another one left there. */
const KEEPING_YIELDED = `EXCLUDED.record || CASE WHEN ${RUNTIME_ENVIRONMENT_SETUPS_TABLE}.setup_key = EXCLUDED.setup_key AND ${RUNTIME_ENVIRONMENT_SETUPS_TABLE}.record ? 'yieldedRequestedAt'
                 THEN jsonb_build_object('yieldedRequestedAt', ${RUNTIME_ENVIRONMENT_SETUPS_TABLE}.record->'yieldedRequestedAt') ELSE '{}'::jsonb END`;

/** Reads of the setups; the API is handed only these. */
export class PgEnvironmentSetupReads {
    constructor(protected readonly db: SqlQuery) {}

    /** The setup of an environment; with an org, a setup of another org reads as absent. */
    async get(environmentId: string, organizationId?: string): Promise<EnvironmentSetupRecord | null> {
        const res = await this.db.query(
            `SELECT ${SETUP_COLUMNS.selectList} FROM ${RUNTIME_ENVIRONMENT_SETUPS_TABLE} WHERE environment_id = $1${organizationId ? ' AND organization_id = $2' : ''}`,
            organizationId ? [environmentId, organizationId] : [environmentId],
        );
        return res.rows[0] ? SETUP_COLUMNS.read(res.rows[0]) : null;
    }

    async getRevision(environmentId: string, organizationId: string, key: string): Promise<EnvironmentSetupRecord | null> {
        const res = await this.db.query('SELECT record FROM runtime.runtime_environment_serving_revisions WHERE environment_id=$1 AND organization_id=$2 AND setup_key=$3', [environmentId, organizationId, key]);
        return res.rows[0] ? SETUP_COLUMNS.read(res.rows[0].record as Record<string,unknown>) : null;
    }

    /** The state of each of these environments of one org, in one query. */
    async states(organizationId: string, environmentIds: string[], timeoutMs?: number): Promise<Map<string, EnvironmentSetupState>> {
        if (!organizationId || environmentIds.length === 0) return new Map();
        const res = await this.db.query(
            `SELECT environment_id, state FROM ${RUNTIME_ENVIRONMENT_SETUPS_TABLE} WHERE organization_id = $1 AND environment_id = ANY($2::text[])`,
            [organizationId, environmentIds],
            timeoutMs ? { timeoutMs } : undefined,
        );
        return new Map(res.rows.map((r) => [String(r.environment_id), r.state as EnvironmentSetupState]));
    }
}

/** How a save treats the row it would replace (PgEnvironmentSetupStore.save). */
export interface SetupSaveOptions {
    /**
     * Writes nothing while the row holds another setup (another key) still `setting_up`: a setup that waited past its
     * limit for that one (`setup:turn_timeout`) must not replace its record, or that setup's own end (an `active` one
     * included, and its serving revision) would be dropped as older, and the sweep would no longer see it running.
     * Once this setup ended, that row keeps the time of its request (`yieldedRequestedAt`): the one trace that it did.
     */
    yieldToRunning?: boolean;
}

/**
 * The runtime-worker's store: one row per environment, replaced by each save of its latest setup. A save of a setup
 * requested before the one the row holds is dropped: two setups of one environment that raced must not leave the
 * older one's record last, which the product reads as a setup still running (push-setup.ts isSetupInFlight).
 */
export class PgEnvironmentSetupStore extends PgEnvironmentSetupReads {
    async save(record: EnvironmentSetupRecord, opts: SetupSaveOptions = {}): Promise<void> {
        const split = SETUP_COLUMNS.split({ ...record } as Record<string, unknown>);
        // A whole record: the columns it leaves out are cleared, as Mongo's replaceOne did.
        const values = SETUP_FIELDS.map((c) => {
            const i = split.columns.indexOf(c);
            return i < 0 ? null : split.values[i];
        });
        const columns = [...SETUP_FIELDS, 'record'];
        await this.db.query(
            `WITH saved AS (INSERT INTO ${RUNTIME_ENVIRONMENT_SETUPS_TABLE} (${columns.join(', ')})
             VALUES (${columns.map((c, i) => (c === 'record' ? `$${i + 1}::jsonb` : `$${i + 1}`)).join(', ')})
             ON CONFLICT (environment_id) DO UPDATE SET ${columns.filter((c) => c !== 'environment_id').map((c) => (c === 'record' ? `record = ${KEEPING_YIELDED}` : `${c} = EXCLUDED.${c}`)).join(', ')}
             WHERE (${RUNTIME_ENVIRONMENT_SETUPS_TABLE}.requested_at IS NULL OR EXCLUDED.requested_at IS NULL OR EXCLUDED.requested_at >= ${RUNTIME_ENVIRONMENT_SETUPS_TABLE}.requested_at)${
                 opts.yieldToRunning ? ` AND NOT (${RUNTIME_ENVIRONMENT_SETUPS_TABLE}.state = 'setting_up' AND ${RUNTIME_ENVIRONMENT_SETUPS_TABLE}.setup_key IS DISTINCT FROM EXCLUDED.setup_key)` : ''
             }
             RETURNING *)
             INSERT INTO runtime.runtime_environment_serving_revisions
                 SELECT organization_id, environment_id, setup_key, to_jsonb(saved) FROM saved WHERE state='active'
                 ON CONFLICT DO NOTHING`,
            [...values, jsonb(split.rest)],
        );
        // Ended without the row (another key still holds it, running or ended since the save above): say so there.
        if (opts.yieldToRunning && record.state !== 'setting_up') {
            await this.db.query(
                `UPDATE ${RUNTIME_ENVIRONMENT_SETUPS_TABLE} SET record = jsonb_set(record, '{yieldedRequestedAt}', to_jsonb($4::text))
                 WHERE environment_id = $1 AND organization_id = $2 AND setup_key IS DISTINCT FROM $3 AND requested_at < $4::text::timestamptz
                   AND (record->>'yieldedRequestedAt' IS NULL OR (record->>'yieldedRequestedAt')::timestamptz < $4::text::timestamptz)`,
                [record.environmentId, record.organizationId, record.key, record.requestedAt],
            );
        }
    }

    /** The setups still running, oldest update first (the worker's setup sweep). */
    async running(limit: number): Promise<EnvironmentSetupRecord[]> {
        const res = await this.db.query(
            `SELECT ${SETUP_COLUMNS.selectList} FROM ${RUNTIME_ENVIRONMENT_SETUPS_TABLE} WHERE state = 'setting_up' ORDER BY updated_at ASC NULLS FIRST LIMIT $1`,
            [limit],
        );
        return res.rows.map((r) => SETUP_COLUMNS.read(r));
    }

    /**
     * Ends a setup whose workflow no longer runs: the whole record, only while the row still holds that setup (key)
     * running, so it never writes over one its workflow ended meanwhile or a newer setup. Never `active`: a record
     * ended this way is never a serving revision. The progress is the row's own: one saved after the sweep read the
     * record is kept. True when it wrote.
     */
    async endRunning(record: EnvironmentSetupRecord): Promise<boolean> {
        if (record.state === 'setting_up' || record.state === 'active') throw new Error('endRunning writes a setup that ended blocked');
        const split = SETUP_COLUMNS.split({ ...record } as Record<string, unknown>);
        const values = SETUP_FIELDS.map((c) => {
            const i = split.columns.indexOf(c);
            return i < 0 ? null : split.values[i];
        });
        const at = (c: string) => `$${SETUP_FIELDS.indexOf(c) + 1}`;
        const set = SETUP_FIELDS.filter((c) => c !== 'environment_id' && c !== 'setup_key');
        const res = await this.db.query(
            `UPDATE ${RUNTIME_ENVIRONMENT_SETUPS_TABLE} SET ${set.map((c) => `${c} = ${at(c)}`).join(', ')}, record = $${SETUP_FIELDS.length + 1}::jsonb || CASE WHEN record ? 'progress' THEN jsonb_build_object('progress', record->'progress') ELSE '{}'::jsonb END || CASE WHEN record ? 'yieldedRequestedAt' THEN jsonb_build_object('yieldedRequestedAt', record->'yieldedRequestedAt') ELSE '{}'::jsonb END
             WHERE environment_id = ${at('environment_id')} AND setup_key = ${at('setup_key')} AND state = 'setting_up'`,
            [...values, jsonb(split.rest)],
        );
        return (res.rowCount ?? 0) > 0;
    }

    /** Only the setup still running: a late poll never writes over a finished one. */
    async saveProgress(environmentId: string, key: string, progress: EnvironmentSetupProgress): Promise<void> {
        await this.db.query(
            `UPDATE ${RUNTIME_ENVIRONMENT_SETUPS_TABLE} SET record = jsonb_set(record, '{progress}', $3::jsonb)
             WHERE environment_id = $1 AND setup_key = $2 AND state = 'setting_up'`,
            [environmentId, key, jsonb(progress)],
        );
    }
}
