import type { Pool } from 'pg';

import type { EnvironmentSetupRecord } from '@libs/runtime/run';
import { PgEnvironmentSetupReads } from '@libs/runtime/run/adapters/pg-environment-setup.store';

// The setups the template rebuild pass looks at (docs/runtime/host-providers.md §8.2): the latest setup of each
// environment, read from the worker's table (runtime.runtime_environment_setups) with the existing read adapter.

export interface SetupCandidatesReader {
    /** Active setups, not a template build's own, of these orgs (null: any org), whose setup changed or whose environment ran a PR after `since`; most recently used first. */
    activeSince(since: Date, organizationIds: string[] | null, limit: number): Promise<EnvironmentSetupRecord[]>;
}

export class PgSetupCandidates implements SetupCandidatesReader {
    private readonly reads: PgEnvironmentSetupReads;
    constructor(private readonly db: Pick<Pool, 'query'>) {
        this.reads = new PgEnvironmentSetupReads(db);
    }

    async activeSince(since: Date, organizationIds: string[] | null, limit: number) {
        const ids = (
            await this.db.query(
                // In use: its setup changed, or it ran a PR, since `since`. A setup alone ages out of the window while the
                // environment keeps running, and its template then never meets a new cell base or the freshness bounds.
                `SELECT s.environment_id, GREATEST(s.updated_at, r.last_run) AS active_at
                   FROM runtime.runtime_environment_setups s
                   LEFT JOIN LATERAL (SELECT max(requested_at) AS last_run FROM runtime.runtime_runs
                                       WHERE environment_id = s.environment_id AND requested_at > $1) r ON true
                  WHERE s.state = 'active' AND s.setup_key NOT LIKE 'template:%' AND ($2::text[] IS NULL OR s.organization_id = ANY($2::text[]))
                    AND (s.updated_at > $1 OR r.last_run IS NOT NULL)
                  ORDER BY active_at DESC LIMIT $3`,
                [since, organizationIds, limit],
            )
        ).rows.map((r: { environment_id: string }) => r.environment_id);
        const out: EnvironmentSetupRecord[] = [];
        for (const id of ids) {
            const rec = await this.reads.get(id);
            if (rec) out.push(rec);
        }
        return out;
    }
}
