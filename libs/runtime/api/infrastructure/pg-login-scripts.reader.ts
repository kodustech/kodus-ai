import type { SqlQuery } from '@libs/runtime/run/adapters/pg-sql';

import type { LoginScriptsReader } from '../domain/ports';

/** runtime.runtime_login_scripts (runtime-schema v88), read through the read-only RuntimeReadDb; state, times and closed code only. */
export class PgLoginScriptsReader implements LoginScriptsReader {
    constructor(private readonly db: SqlQuery) {}

    async states(organizationId: string, environmentId: string) {
        const { rows } = await this.db.query(
            `SELECT role, state, verified_at, failure_code, failure_step, updated_at AS checked_at FROM runtime.runtime_login_scripts
             WHERE organization_id = $1 AND environment_id = $2`,
            [organizationId, environmentId],
        );
        const out: Record<string, { state: 'learned' | 'failed'; at?: string; code?: string; step?: number; checkedAt: string }> = {};
        for (const r of rows as Array<{ role: string; state: 'learned' | 'failed'; verified_at: Date | string | null; failure_code: string | null; failure_step: number | null; checked_at: Date | string }>) {
            out[r.role] = {
                // A learned script with a failure note is shown as failed: the account cannot be read (save it again), or the
                // sign-in failed under the environment's current recipe while the script of an earlier recipe is kept.
                state: r.state === 'learned' && r.failure_code ? 'failed' : r.state,
                ...(r.verified_at ? { at: new Date(r.verified_at).toISOString() } : {}),
                ...(r.failure_code ? { code: r.failure_code } : {}),
                ...(r.failure_step !== null ? { step: r.failure_step } : {}),
                checkedAt: new Date(r.checked_at).toISOString(),
            };
        }
        return out;
    }
}
