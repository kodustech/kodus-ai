import type { Pool } from 'pg';

import { LIVE_CLAIM_STATES } from '@libs/runtime/contracts/enums';

import type { ClaimTokenAccessorStore } from './claim-secret-tokens';

/**
 * The accessors of claim tokens in the Runtime Postgres (migration 76, runtime.runtime_claim_token_accessors), keyed by
 * the claim: any hub replica revokes what another minted, and a restart finds the tokens of claims that ended while it
 * was down. An accessor cannot be used as a token (it only revokes or looks one up, with a policy that allows it).
 */
export class PgClaimTokenAccessors implements ClaimTokenAccessorStore {
    constructor(private readonly db: Pool) {}

    async add(r: { claimId: string; organizationId: string; accessor: string; expiresAt: Date }): Promise<void> {
        await this.db.query(
            `INSERT INTO runtime.runtime_claim_token_accessors (claim_id, org_id, accessor, expires_at) VALUES ($1, $2, $3, $4)
             ON CONFLICT (claim_id, accessor) DO NOTHING`,
            [r.claimId, r.organizationId, r.accessor, r.expiresAt],
        );
    }

    async ofClaim(claimId: string): Promise<string[]> {
        const { rows } = await this.db.query<{ accessor: string }>(`SELECT accessor FROM runtime.runtime_claim_token_accessors WHERE claim_id = $1 ORDER BY created_at, accessor`, [claimId]);
        return rows.map((r) => r.accessor);
    }

    async remove(claimId: string, accessors: readonly string[]): Promise<void> {
        if (!accessors.length) return;
        await this.db.query(`DELETE FROM runtime.runtime_claim_token_accessors WHERE claim_id = $1 AND accessor = ANY($2::text[])`, [claimId, [...accessors]]);
    }

    async claimLive(claimId: string): Promise<boolean> {
        const { rowCount } = await this.db.query(`SELECT 1 FROM runtime.runtime_claims WHERE claim_id = $1 AND state = ANY($2::text[])`, [claimId, [...LIVE_CLAIM_STATES]]);
        return (rowCount ?? 0) > 0;
    }

    async ended(now: Date, limit: number): Promise<Array<{ claimId: string; accessor: string; expired: boolean }>> {
        const { rows } = await this.db.query<{ claim_id: string; accessor: string; expired: boolean }>(
            `SELECT a.claim_id, a.accessor, a.expires_at <= $1 AS expired
               FROM runtime.runtime_claim_token_accessors a
               LEFT JOIN runtime.runtime_claims c ON c.claim_id = a.claim_id
              WHERE a.expires_at <= $1 OR c.claim_id IS NULL OR NOT (c.state = ANY($2::text[]))
              ORDER BY a.expires_at
              LIMIT $3`,
            [now, [...LIVE_CLAIM_STATES], limit],
        );
        return rows.map((r) => ({ claimId: r.claim_id, accessor: r.accessor, expired: r.expired }));
    }
}
