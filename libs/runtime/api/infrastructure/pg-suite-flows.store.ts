import type { SqlQuery } from '@libs/runtime/run/adapters/pg-sql';
import type {
    CatalogPage,
    ProofFlow,
    ProofSpec,
    SpecEvent,
    SuiteRunHistoryItem,
} from '@libs/runtime/contracts/views/proof-flows';

const catalog = `WITH observations AS (
 SELECT repository_id,r.spec,r.status,r.recorded_at AS at FROM runtime.runtime_suite_results r
 JOIN runtime.runtime_suite_runs u USING (organization_id,suite_run_id)
 WHERE u.organization_id=$1 AND u.environment_id=$2 AND r.phase='shard'
 UNION ALL SELECT repository_id,o.spec,o.status,o.observed_at FROM runtime.runtime_suite_main_observations o
 JOIN runtime.runtime_suite_runs u USING (organization_id,suite_run_id) WHERE o.organization_id=$1 AND o.environment_id=$2 AND u.environment_id=$2
), latest AS (SELECT DISTINCT ON(repository_id,spec) * FROM observations ORDER BY repository_id,spec,at DESC,status),
quarantines AS (
 SELECT DISTINCT ON(repository_id,spec) repository_id,spec,state,reason,green_streak,verification_sha,changed_at
 FROM runtime.runtime_suite_test_quarantine
 WHERE organization_id=$1 AND environment_id=$2 AND state='quarantined' AND signature IS NOT NULL
 ORDER BY repository_id,spec,green_streak,title
),
health AS (SELECT repository_id,spec,coalesce(q.state,'active') AS state,q.reason,coalesce(s.version,0)::int AS version,
 coalesce(s.state='quarantined',false) AS "legacySpecQuarantine",
 coalesce(q.green_streak,0) AS "greenStreak",
 coalesce((SELECT recovery_target FROM runtime.runtime_suite_quarantine_policy WHERE organization_id=$1 AND environment_id=$2),3) AS "recoveryTarget",
 q.verification_sha AS "verificationSha",q.changed_at AS "changedAt",
 l.at AS "lastObservedAt",l.status AS "lastStatus" FROM
 (SELECT * FROM runtime.runtime_suite_specs WHERE organization_id=$1 AND environment_id=$2) s FULL JOIN latest l USING(repository_id,spec) LEFT JOIN quarantines q USING(repository_id,spec)),
members AS (SELECT m.*,f.name FROM runtime.runtime_suite_flow_specs m JOIN runtime.runtime_suite_flows f USING(organization_id,environment_id,flow_id)
 WHERE m.organization_id=$1 AND m.environment_id=$2)`;

export class PgSuiteFlowsStore {
    constructor(private readonly db: SqlQuery) {}
    async flowVersion(
        org: string,
        env: string,
        id: string,
    ): Promise<number | null> {
        const { rows } = await this.db.query(
            'SELECT version::int FROM runtime.runtime_suite_flows WHERE organization_id=$1 AND environment_id=$2 AND flow_id=$3',
            [org, env, id],
        );
        return rows[0]?.version ?? null;
    }
    async specVersion(
        org: string,
        env: string,
        repo: string,
        spec: string,
        requestId: string,
    ): Promise<{ version: number; replayed: boolean }> {
        const { rows } = await this.db.query(
            `SELECT coalesce((SELECT version::int FROM runtime.runtime_suite_specs WHERE organization_id=$1 AND environment_id=$2 AND repository_id=$3 AND spec=$4),0) AS version,
   EXISTS(SELECT 1 FROM runtime.runtime_suite_spec_events WHERE organization_id=$1 AND environment_id=$2 AND repository_id=$3 AND spec=$4 AND event_key=$5) AS replayed`,
            [org, env, repo, spec, 'manual:' + requestId],
        );
        return rows[0];
    }
    async testVersion(
        org: string,
        env: string,
        repo: string,
        spec: string,
        title: string,
        requestId: string,
        kind: 'manual' | 'policy',
    ) {
        const { rows } = await this.db.query(
            `SELECT coalesce((SELECT version::int FROM runtime.runtime_suite_test_quarantine
            WHERE organization_id=$1 AND environment_id=$2 AND repository_id=$3 AND spec=$4 AND title=$5),0) AS version,
            EXISTS(SELECT 1 FROM runtime.runtime_suite_test_quarantine_events WHERE organization_id=$1
            AND environment_id=$2 AND repository_id=$3 AND spec=$4 AND title=$5 AND event_key=$6) AS replayed`,
            [org, env, repo, spec, title, kind + ':' + requestId],
        );
        return rows[0] as { version: number; replayed: boolean };
    }
    async quarantinePolicy(org: string, env: string, requestId?: string) {
        const { rows } = await this.db.query(
            `SELECT coalesce((SELECT auto_entry FROM runtime.runtime_suite_quarantine_policy
            WHERE organization_id=$1 AND environment_id=$2),true) AS "autoEntry",
            coalesce((SELECT recovery_target FROM runtime.runtime_suite_quarantine_policy
            WHERE organization_id=$1 AND environment_id=$2),3) AS "recoveryTarget",
            coalesce((SELECT entry_flaky_count FROM runtime.runtime_suite_quarantine_policy
            WHERE organization_id=$1 AND environment_id=$2),1) AS "entryFlakyCount",
            coalesce((SELECT version::int FROM runtime.runtime_suite_quarantine_policy
            WHERE organization_id=$1 AND environment_id=$2),0) AS version,
            EXISTS(SELECT 1 FROM runtime.runtime_suite_quarantine_policy_events WHERE organization_id=$1
            AND environment_id=$2 AND event_key='policy:' || $3::text) AS replayed`,
            [org, env, requestId ?? ''],
        );
        return rows[0] as {
            autoEntry: boolean;
            recoveryTarget: number;
            entryFlakyCount: number;
            version: number;
            replayed: boolean;
        };
    }
    async summary(org: string, env: string) {
        const { rows } = await this.db.query(
            catalog +
                ` SELECT count(*)::int AS "totalSpecs",count(*) FILTER(WHERE state='quarantined')::int AS "quarantinedCount",
  count(*) FILTER(WHERE NOT EXISTS(SELECT 1 FROM members m WHERE (m.repository_id,m.spec)=(h.repository_id,h.spec)))::int AS "unmappedCount"
  FROM health h`,
            [org, env],
        );
        return rows[0] as {
            totalSpecs: number;
            quarantinedCount: number;
            unmappedCount: number;
        };
    }
    private async page<T>(
        sql: string,
        args: unknown[],
        limit: number,
        offset: number,
        order: string,
    ): Promise<CatalogPage<T>> {
        const { rows } = await this.db.query(
            `${sql} SELECT (SELECT count(*)::int FROM entries) AS total,
   coalesce((SELECT jsonb_agg(to_jsonb(p) ORDER BY ${order}) FROM (SELECT * FROM entries ORDER BY ${order} LIMIT $${args.length + 1} OFFSET $${args.length + 2}) p),'[]') AS items`,
            [...args, limit, offset],
        );
        return rows[0];
    }
    specs(org: string, env: string, limit: number, offset: number) {
        return this.page<ProofSpec>(
            catalog +
                `,entries AS (SELECT repository_id AS "repositoryId",spec,state,reason,version,"legacySpecQuarantine","greenStreak","recoveryTarget","verificationSha","changedAt","lastObservedAt","lastStatus",
  coalesce((SELECT jsonb_agg(jsonb_build_object('title',q.title,'state',q.state,'signature',q.signature,
    'policy',q.policy,'reason',q.reason,'version',q.version,'greenStreak',q.green_streak) ORDER BY q.title)
    FROM runtime.runtime_suite_test_quarantine q WHERE q.organization_id=$1 AND q.environment_id=$2
    AND q.repository_id=h.repository_id AND q.spec=h.spec),'[]') AS tests,
  coalesce((SELECT jsonb_agg(jsonb_build_object('flowId',flow_id,'name',name) ORDER BY name,flow_id) FROM members m WHERE (m.repository_id,m.spec)=(h.repository_id,h.spec)),'[]') AS flows FROM health h)`,
            [org, env],
            limit,
            offset,
            '"repositoryId",spec',
        );
    }
    flows(org: string, env: string, limit: number, offset: number) {
        return this.page<ProofFlow>(
            catalog +
                `,entries AS (SELECT flow_id AS "flowId",name,description,version::int,updated_at AS "updatedAt",stats.specs,stats.health
  FROM runtime.runtime_suite_flows f CROSS JOIN LATERAL (SELECT coalesce(jsonb_agg(jsonb_build_object('repositoryId',repository_id,'spec',spec,'mappedSha',mapped_sha) ORDER BY repository_id,spec),'[]') AS specs,
  jsonb_build_object('totalSpecs',count(*),'quarantinedCount',count(*) FILTER(WHERE state='quarantined'),'activeCount',count(*) FILTER(WHERE state='active' AND "lastObservedAt" IS NOT NULL),
  'unknownCount',count(*) FILTER(WHERE state='active' AND "lastObservedAt" IS NULL),'lastObservedAt',max("lastObservedAt")) AS health FROM members m JOIN health USING(repository_id,spec) WHERE m.flow_id=f.flow_id) stats
  WHERE f.organization_id=$1 AND f.environment_id=$2)`,
            [org, env],
            limit,
            offset,
            'name,"flowId"',
        );
    }
    events(
        org: string,
        env: string,
        repo: string,
        spec: string,
        limit: number,
        offset: number,
    ) {
        return this.page<SpecEvent>(
            `WITH entries AS (
  SELECT event_key AS "eventKey",NULL::text AS title,actor,reason,from_state AS "fromState",to_state AS "toState",suite_run_id AS "suiteRunId",sha,evidence,created_at AS "createdAt"
  FROM runtime.runtime_suite_spec_events WHERE organization_id=$1 AND environment_id=$2 AND repository_id=$3 AND spec=$4
  UNION ALL
  SELECT event_key,title,actor,reason,from_state,to_state,suite_run_id,sha,evidence,created_at
  FROM runtime.runtime_suite_test_quarantine_events WHERE organization_id=$1 AND environment_id=$2 AND repository_id=$3 AND spec=$4)`,
            [org, env, repo, spec],
            limit,
            offset,
            '"createdAt" DESC,"eventKey",title',
        );
    }
    runs(
        org: string,
        env: string,
        limit: number,
        offset: number,
        mode?: string,
    ) {
        return this.page<SuiteRunHistoryItem>(
            `WITH entries AS (
  SELECT r.suite_run_id AS "suiteRunId", r.mode, r.state, r.main_sha AS "mainSha",
    r.pr_number AS "prNumber", r.pr_sha AS "prSha", r.requested_at AS "requestedAt", r.finished_at AS "finishedAt",
    coalesce(res.passed, 0)::int AS passed, coalesce(res.failed, 0)::int AS failed,
    coalesce(res.not_run, 0)::int AS "notRun", coalesce(sh.shards, 0)::int AS shards
  FROM runtime.runtime_suite_runs r
  LEFT JOIN LATERAL (
    SELECT count(*) FILTER (WHERE status = 'passed') AS passed,
      count(*) FILTER (WHERE status = 'failed') AS failed,
      count(*) FILTER (WHERE status IN ('not_run', 'infra')) AS not_run
    FROM runtime.runtime_suite_results
    WHERE suite_run_id = r.suite_run_id AND phase = 'shard'
  ) res ON true
  LEFT JOIN LATERAL (
    SELECT count(*) AS shards FROM runtime.runtime_suite_shards WHERE suite_run_id = r.suite_run_id
  ) sh ON true
  WHERE r.organization_id = $1 AND r.environment_id = $2 AND r.selection->'benchmark' IS NULL AND ($3::text IS NULL OR r.mode = $3)
)`,
            [org, env, mode ?? null],
            limit,
            offset,
            '"requestedAt" DESC,"suiteRunId"',
        );
    }
}
