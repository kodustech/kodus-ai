import type { Pool } from 'pg';

import { type KnownAccess, readKnownAccess } from '@libs/runtime/planner/known-access';

export interface AccessScope {
    organizationId: string;
    environmentId: string;
}

/** runtime.runtime_known_access: how the last Run that got past the application's login did it, one per environment (libs/runtime/planner/known-access.ts). */
export interface KnownAccessStore {
    get(scope: AccessScope): Promise<KnownAccess | undefined>;
    save(scope: AccessScope, access: KnownAccess): Promise<void>;
}

/** Nothing was written: readKnownAccess would give nothing back of it. */
export class KnownAccessRefusedError extends Error {
    override readonly name = 'KnownAccessRefusedError';
}

export class PgKnownAccess implements KnownAccessStore {
    constructor(private readonly pool: Pick<Pool, 'query'>) {}

    async get(scope: AccessScope): Promise<KnownAccess | undefined> {
        const r = await this.pool.query('SELECT access FROM runtime.runtime_known_access WHERE organization_id = $1 AND environment_id = $2', [scope.organizationId, scope.environmentId]);
        return readKnownAccess(r.rows[0]?.access);
    }

    async save(scope: AccessScope, access: KnownAccess): Promise<void> {
        // What is written is what a read gives back (readKnownAccess drops the values), never more than it.
        const kept = readKnownAccess(access);
        if (!kept) throw new KnownAccessRefusedError('known access not kept');
        await this.pool.query(
            `INSERT INTO runtime.runtime_known_access (organization_id, environment_id, access) VALUES ($1, $2, $3::jsonb)
             ON CONFLICT (organization_id, environment_id) DO UPDATE SET access = EXCLUDED.access, updated_at = now()`,
            [scope.organizationId, scope.environmentId, JSON.stringify(kept)],
        );
    }
}
