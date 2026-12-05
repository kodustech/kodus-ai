import type { Pool, PoolClient } from 'pg';
import {
    transitionQuarantine,
    type QuarantineObservation,
} from '@libs/runtime/suite';

interface CurrentQuarantine {
    spec: string;
    version: string;
    reason: string | null;
    expected: string[];
    failing: string[];
}
interface Environment {
    organizationId: string;
    environmentId: string;
}
interface Repository extends Environment {
    repositoryId: string;
}
interface Member {
    repositoryId: string;
    spec: string;
    mappedSha?: string;
}

const env = (s: Environment) => [s.organizationId, s.environmentId];
const scoped = 'organization_id=$1 AND environment_id=$2';
const specScope = scoped + ' AND repository_id=$3 AND spec=$4';

export class PgSuiteQuarantine {
    constructor(private readonly pool: Pool) {}

    private async transaction<T>(
        work: (db: PoolClient) => Promise<T>,
    ): Promise<T> {
        const db = await this.pool.connect();
        try {
            await db.query('BEGIN');
            const result = await work(db);
            await db.query('COMMIT');
            return result;
        } catch (error) {
            await db.query('ROLLBACK');
            throw error;
        } finally {
            db.release();
        }
    }

    async registerSpecs(s: Repository, specs: readonly string[]) {
        await this.pool.query(
            `INSERT INTO runtime.runtime_suite_specs (organization_id,environment_id,repository_id,spec)
            SELECT $1,$2,$3,spec FROM unnest($4::text[]) spec ORDER BY spec ON CONFLICT DO NOTHING`,
            [...env(s), s.repositoryId, specs],
        );
    }

    async syncCatalog(s: Repository, catalog: { specs: string[]; sha?: string; flows: Array<{ name: string; description?: string; specs: string[] }> }) {
        await this.transaction(async db => {
            await db.query('LOCK TABLE runtime.runtime_suite_flows IN SHARE ROW EXCLUSIVE MODE');
            await db.query(`INSERT INTO runtime.runtime_suite_specs (organization_id,environment_id,repository_id,spec)
                SELECT $1,$2,$3,spec FROM unnest($4::text[]) spec ORDER BY spec ON CONFLICT DO NOTHING`,
                [...env(s), s.repositoryId, catalog.specs]);
            for (const flow of catalog.flows) {
                const args = [...env(s), flow.name];
                const existing = await db.query(`SELECT flow_id FROM runtime.runtime_suite_flows WHERE ${scoped}
                    AND lower(name)=lower($3) ORDER BY flow_id LIMIT 1`, args);
                const row = existing.rows[0] ?? (await db.query(`INSERT INTO runtime.runtime_suite_flows
                    (organization_id, environment_id, flow_id, name, description) VALUES ($1,$2,gen_random_uuid(),$3,$4)
                    RETURNING flow_id`, [...args, flow.description ?? ''])).rows[0];
                const mappings = await db.query(`INSERT INTO runtime.runtime_suite_flow_specs
                    (organization_id,environment_id,flow_id,repository_id,spec,mapped_sha)
                    SELECT $1,$2,$3,$4,spec,$6 FROM unnest($5::text[]) spec ON CONFLICT DO NOTHING`,
                    [...env(s), row.flow_id, s.repositoryId, flow.specs, catalog.sha ?? null]);
                if (mappings.rowCount) await db.query(`UPDATE runtime.runtime_suite_flows SET version=version+1,updated_at=now()
                    WHERE ${scoped} AND flow_id=$3`, [...env(s), row.flow_id]);
            }
        });
    }

    async listSpecs(s: Environment) {
        return (
            await this.pool.query(
                `SELECT * FROM runtime.runtime_suite_specs WHERE ${scoped} ORDER BY repository_id,spec`,
                env(s),
            )
        ).rows;
    }

    async quarantined(s: Repository): Promise<Map<string, CurrentQuarantine>> {
        const rows = await this.pool.query(
            `SELECT s.spec,s.version,s.reason,
            COALESCE(NULLIF(trigger.evidence->'expectedTitles','[]'::jsonb), inventory.titles,'[]') AS expected,
            COALESCE(trigger.evidence->'failingTitles','[]') AS failing
            FROM runtime.runtime_suite_specs s LEFT JOIN LATERAL (
                SELECT evidence FROM runtime.runtime_suite_spec_events e
                WHERE (e.organization_id,e.environment_id,e.repository_id,e.spec)=(s.organization_id,s.environment_id,s.repository_id,s.spec)
                AND from_state='active' AND to_state='quarantined' ORDER BY created_at DESC LIMIT 1
            ) trigger ON true
            LEFT JOIN LATERAL (
                SELECT jsonb_path_query_array(o.tests,'$[*].title') AS titles
                FROM runtime.runtime_suite_main_observations o JOIN runtime.runtime_suite_runs u USING (organization_id,suite_run_id)
                WHERE o.organization_id=s.organization_id AND o.environment_id=s.environment_id AND u.repository_id=s.repository_id
                  AND o.spec=s.spec AND jsonb_array_length(o.tests)>0 AND o.status='passed'
                ORDER BY o.observed_at DESC LIMIT 1
            ) inventory ON true WHERE ${scoped} AND repository_id=$3 AND state='quarantined'`,
            [...env(s), s.repositoryId],
        );
        return new Map(
            (rows.rows as CurrentQuarantine[]).map((r) => [r.spec, r]),
        );
    }

    async listSpecEvents(s: Repository, spec: string) {
        return (
            await this.pool.query(
                `SELECT * FROM runtime.runtime_suite_spec_events WHERE ${specScope} ORDER BY created_at DESC,event_key`,
                [...env(s), s.repositoryId, spec],
            )
        ).rows;
    }

    async observe(
        s: Repository & { prNumber?: number },
        spec: string,
        key: string,
        observation: QuarantineObservation,
    ) {
        return this.transaction(async (db) => {
            const args = [...env(s), s.repositoryId, spec];
            await db.query(
                'INSERT INTO runtime.runtime_suite_specs (organization_id,environment_id,repository_id,spec) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING',
                args,
            );
            const {
                rows: [row],
            } = await db.query(
                `SELECT * FROM runtime.runtime_suite_specs WHERE ${specScope} FOR UPDATE`,
                args,
            );
            if (
                (
                    await db.query(
                        `SELECT 1 FROM runtime.runtime_suite_spec_events WHERE ${specScope} AND event_key=$5`,
                        [...args, key],
                    )
                ).rowCount
            )
                return;
            let o = observation;
            if (o.kind !== 'manual') {
                const head =
                    o.kind === 'classification'
                        ? await db.query(
                              'SELECT head_sha AS sha FROM runtime.runtime_pr_fences WHERE organization_id=$1 AND repository_id=$2 AND pr_number=$3 FOR SHARE',
                              [s.organizationId, s.repositoryId, s.prNumber],
                          )
                        : await db.query(
                              `SELECT CASE WHEN repository_id=$3 THEN record->>'sha' ELSE (SELECT r->>'sha' FROM jsonb_array_elements(record->'workspace') r WHERE r->>'repositoryId'=$3 LIMIT 1) END AS sha FROM runtime.runtime_environment_setups WHERE ${scoped} FOR SHARE`,
                              [...env(s), s.repositoryId],
                          );
                if (head.rows.length && !head.rows[0].sha) return;
                o = { ...o, currentSha: head.rows[0]?.sha ?? null };
            }
            // CI-only suites have no Run admission fence. Order their observed PR heads by request time.
            if (o.kind === 'classification' && s.prNumber !== undefined) {
                const latest = await db.query(`SELECT pr_sha FROM runtime.runtime_suite_runs WHERE ${scoped} AND repository_id=$3 AND pr_number=$4 ORDER BY requested_at DESC LIMIT 1`, [...env(s),s.repositoryId,s.prNumber]);
                if (latest.rows.length && latest.rows[0].pr_sha !== o.sha) return;
                if (!o.currentSha && latest.rows.length) o = {...o,currentSha:latest.rows[0].pr_sha};
            }
            const next = transitionQuarantine(
                {
                    state: row.state,
                    version: Number(row.version),
                    reason: row.reason,
                    greenStreak: row.green_streak,
                    verificationSha: row.verification_sha,
                    changedAt: row.changed_at.getTime(),
                },
                o,
            );
            if (!next) return;
            let evidence: object = o;
            if (o.kind === 'manual' && next.state === 'quarantined') {
                const latest = await db.query(`SELECT r.tests FROM runtime.runtime_suite_results r JOIN runtime.runtime_suite_runs u USING (organization_id,suite_run_id)
                    WHERE u.organization_id=$1 AND u.environment_id=$2 AND u.repository_id=$3 AND r.spec=$4 AND r.phase='shard' AND jsonb_array_length(r.tests)>0
                    ORDER BY r.recorded_at DESC LIMIT 1`, args);
                const tests: Array<{title:string;status:string}> = latest.rows[0]?.tests ?? [];
                evidence = {...o,expectedTitles:tests.map(t => t.title),failingTitles:tests.filter(t => t.status==='failed').map(t => t.title)};
            }
            await db.query(
                `INSERT INTO runtime.runtime_suite_spec_events
                (organization_id,environment_id,repository_id,spec,event_key,actor,reason,from_state,to_state,suite_run_id,sha,evidence)
                VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
                [
                    ...args,
                    key,
                    o.kind === 'manual' ? o.actor : 'runtime',
                    next.reason,
                    row.state,
                    next.state,
                    o.kind === 'manual' ? null : o.runId,
                    o.kind === 'manual' ? null : o.sha,
                    evidence,
                ],
            );
            await db.query(
                `UPDATE runtime.runtime_suite_specs SET state=$5,version=$6,reason=$7,green_streak=$8,verification_sha=$9,changed_at=$10 WHERE ${specScope}`,
                [
                    ...args,
                    next.state,
                    next.version,
                    next.reason,
                    next.greenStreak,
                    next.verificationSha,
                    new Date(next.changedAt),
                ],
            );
        });
    }

    async toggle(
        s: Repository,
        spec: string,
        requestId: string,
        input: Omit<
            Extract<QuarantineObservation, { kind: 'manual' }>,
            'kind' | 'observedAt'
        >,
    ) {
        return this.observe(s, spec, 'manual:' + requestId, {
            ...input,
            kind: 'manual',
            observedAt: Date.now(),
        });
    }

    async listFlows(s: Environment) {
        return (
            await this.pool.query(
                `SELECT f.*,COALESCE((SELECT jsonb_agg(jsonb_build_object('repositoryId',m.repository_id,'spec',m.spec,'mappedSha',m.mapped_sha) ORDER BY m.repository_id,m.spec)
            FROM runtime.runtime_suite_flow_specs m WHERE (m.organization_id,m.environment_id,m.flow_id)=(f.organization_id,f.environment_id,f.flow_id)), '[]') AS specs
            FROM runtime.runtime_suite_flows f WHERE ${scoped} ORDER BY name,flow_id`,
                env(s),
            )
        ).rows;
    }
    async createFlow(s: Environment, name: string, description = '', flowId?: string) {
        return (
            await this.pool.query(
                'INSERT INTO runtime.runtime_suite_flows (organization_id,environment_id,flow_id,name,description) VALUES ($1,$2,COALESCE($5::uuid,gen_random_uuid()),$3,$4) ON CONFLICT DO NOTHING RETURNING *',
                [...env(s), name, description,flowId],
            )
        ).rows[0];
    }
    async updateFlow(
        s: Environment,
        id: string,
        version: number,
        name: string,
        description: string,
    ) {
        return (
            await this.pool.query(
                `UPDATE runtime.runtime_suite_flows SET name=$5,description=$6,version=version+1,updated_at=now() WHERE ${scoped} AND flow_id=$3 AND version=$4 RETURNING *`,
                [...env(s), id, version, name, description],
            )
        ).rows[0];
    }
    async deleteFlow(s: Environment, id: string, version: number) {
        return (
            (
                await this.pool.query(
                    `DELETE FROM runtime.runtime_suite_flows WHERE ${scoped} AND flow_id=$3 AND version=$4`,
                    [...env(s), id, version],
                )
            ).rowCount === 1
        );
    }
    async setFlowSpecs(
        s: Environment,
        id: string,
        version: number,
        members: readonly Member[],
    ) {
        return this.transaction(async (db) => {
            const args = [...env(s), id];
            const updated = await db.query(
                `UPDATE runtime.runtime_suite_flows SET version=version+1,updated_at=now() WHERE ${scoped} AND flow_id=$3 AND version=$4 RETURNING version`,
                [...args, version],
            );
            if (!updated.rowCount) throw new Error('Flow version conflict');
            await db.query(
                `DELETE FROM runtime.runtime_suite_flow_specs WHERE ${scoped} AND flow_id=$3`,
                args,
            );
            for (const m of [...members].sort((a,b) => a.repositoryId.localeCompare(b.repositoryId) || a.spec.localeCompare(b.spec))) {
                await db.query(
                    'INSERT INTO runtime.runtime_suite_specs (organization_id,environment_id,repository_id,spec) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING',
                    [...env(s), m.repositoryId, m.spec],
                );
                await db.query(
                    'INSERT INTO runtime.runtime_suite_flow_specs (organization_id,environment_id,flow_id,repository_id,spec,mapped_sha) VALUES ($1,$2,$3,$4,$5,$6)',
                    [...args, m.repositoryId, m.spec, m.mappedSha ?? null],
                );
            }
            return Number(updated.rows[0].version);
        });
    }
}
