import type { SqlQuery } from '@libs/runtime/run/adapters/pg-sql';

import type { E2eRepairReader, FailingMainTest, RepairSuiteResult } from '../domain/e2e-repair';

/** What Kody's repair reads of the e2e suite's tables, through RuntimeReadDb (read-only). Every read names the organization. */
export class PgE2eRepairReader implements E2eRepairReader {
    constructor(private readonly db: SqlQuery) {}

    /**
     * From main's own observations, not from the quarantine: only a flaky test enters that one by itself, and a flaky test is
     * not what this repairs. Two runs in a row with the same error, and no pass of the spec on that commit, tell the two apart.
     */
    async failingOnMain(organizationId: string, environmentId: string, repositoryId: string, limit: number): Promise<FailingMainTest[]> {
        const { rows } = await this.db.query(
            `WITH seen AS (
               SELECT o.spec, o.status, o.main_sha, o.suite_run_id, o.tests, o.observed_at, r.mode,
                      row_number() OVER (PARTITION BY o.spec ORDER BY o.observed_at DESC, o.id DESC) AS n
                 FROM runtime.runtime_suite_main_observations o
                 JOIN runtime.runtime_suite_runs r ON r.suite_run_id = o.suite_run_id AND r.organization_id = o.organization_id
                WHERE o.organization_id = $1 AND o.environment_id = $2 AND r.repository_id = $3 AND r.selection->'benchmark' IS NULL),
             failing AS (
               SELECT s.spec, s.n, s.main_sha, s.suite_run_id, s.mode, s.observed_at, t->>'title' AS title, t->>'errorSignature' AS signature
                 FROM seen s CROSS JOIN LATERAL jsonb_array_elements(s.tests) t
                WHERE s.n <= 2 AND s.status = 'failed' AND t->>'status' = 'failed' AND coalesce(t->>'errorSignature', '') <> '')
             SELECT a.spec, a.title, a.signature, a.main_sha AS "mainSha",
                    (SELECT x.attempt->>'error'
                       FROM runtime.runtime_suite_results res
                       CROSS JOIN LATERAL jsonb_array_elements(res.tests) rt
                       CROSS JOIN LATERAL jsonb_array_elements(rt->'attempts') WITH ORDINALITY AS x(attempt, i)
                      WHERE res.organization_id = $1 AND res.suite_run_id = a.suite_run_id AND res.spec = a.spec
                        AND res.phase = CASE WHEN a.mode = 'baseline' THEN 'shard' ELSE 'rerun_main' END
                        AND rt->>'title' = a.title AND x.attempt->>'error' IS NOT NULL
                      ORDER BY x.i DESC LIMIT 1) AS error
               FROM failing a
               JOIN failing b ON b.spec = a.spec AND b.title = a.title AND b.signature = a.signature AND b.n = 2
              WHERE a.n = 1 AND NOT EXISTS (SELECT 1 FROM seen p WHERE p.spec = a.spec AND p.main_sha = a.main_sha AND p.status = 'passed')
              ORDER BY b.observed_at, a.spec, a.title LIMIT $4`,
            [organizationId, environmentId, repositoryId, limit],
        );
        return rows.map((r) => ({ spec: r.spec, title: r.title, signature: r.signature, mainSha: r.mainSha, ...(r.error ? { error: r.error } : {}) }));
    }

    async latestOnPullRequest(organizationId: string, environmentId: string, repositoryId: string, prNumber: number, specs: readonly string[]): Promise<RepairSuiteResult | null> {
        const run = (
            await this.db.query(
                `SELECT suite_run_id, pr_sha FROM runtime.runtime_suite_runs
                  WHERE organization_id = $1 AND environment_id = $2 AND repository_id = $3 AND pr_number = $4 AND mode = 'ci'
                    AND state IN ('passed', 'failed', 'neutral') AND pr_sha IS NOT NULL AND selection->'benchmark' IS NULL
                  ORDER BY requested_at DESC LIMIT 1`,
                [organizationId, environmentId, repositoryId, prNumber],
            )
        ).rows[0];
        if (!run) return null;
        const { rows } = await this.db.query(
            `SELECT spec, status, tests FROM runtime.runtime_suite_results
              WHERE organization_id = $1 AND suite_run_id = $2 AND phase = 'shard' AND spec = ANY($3::text[])`,
            [organizationId, run.suite_run_id, [...specs]],
        );
        return { suiteRunId: run.suite_run_id, headSha: run.pr_sha, results: rows.map((r) => ({ spec: r.spec, status: r.status, tests: r.tests ?? [] })) };
    }
}
