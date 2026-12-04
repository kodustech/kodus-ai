import type { Pool } from 'pg';

import { ORG_EGRESS_SCOPE } from '@libs/runtime/contracts/egress';
import { KODUS_EGRESS_DENY_PATTERNS, matchesEgressPattern, RECOMMENDED_EGRESS } from '@libs/runtime/protocol/egress-catalog';

/**
 * The hosts a fleet host's claims may reach beyond its class's own list, for the provider's network policy (agent37 `network`)
 * (docs/runtime/host-providers.md): the Kodus recommended list while the org keeps it on, and the
 * environment's approved hosts (its own and the org list). The same rows the hub sends a claim
 * (`HubStore.approvedEgress`, `egressRecommendedEnabled`), read when the host is made: an approval given later reaches the
 * cell's proxy at once but the provider's policy only on its next host. A host the Kodus deny list names is left out.
 */
export interface EgressHostsReader {
    hostsFor(organizationId: string, environmentId: string | null): Promise<string[]>;
}

export const recommendedHosts = (): string[] => RECOMMENDED_EGRESS.map((e) => e.host.toLowerCase());

export function egressHostsOf(approved: readonly string[], recommendedOn: boolean): string[] {
    const hosts = [...(recommendedOn ? recommendedHosts() : []), ...approved.map((h) => h.toLowerCase())];
    return [...new Set(hosts)].filter((h) => !KODUS_EGRESS_DENY_PATTERNS.some((p) => matchesEgressPattern(h, p))).sort();
}

export class PgEgressHostsReader implements EgressHostsReader {
    constructor(private readonly pool: Pick<Pool, 'query'>) {}

    async hostsFor(organizationId: string, environmentId: string | null): Promise<string[]> {
        const settings = await this.pool.query(`SELECT recommended_enabled FROM runtime.runtime_egress_settings WHERE organization_id = $1`, [organizationId]);
        const recommendedOn = settings.rows.length ? settings.rows[0].recommended_enabled !== false : true;
        const scopes = environmentId ? [environmentId, ORG_EGRESS_SCOPE] : [ORG_EGRESS_SCOPE];
        const r = await this.pool.query(
            `SELECT DISTINCT host FROM runtime.runtime_egress_approvals
              WHERE organization_id = $1 AND environment_id = ANY($2::text[]) AND revoked_at IS NULL LIMIT 256`,
            [organizationId, scopes],
        );
        return egressHostsOf(
            r.rows.map((x: { host: string }) => x.host),
            recommendedOn,
        );
    }
}
