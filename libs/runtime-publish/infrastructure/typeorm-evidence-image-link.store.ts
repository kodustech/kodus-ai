import type { Sql } from '@libs/runtime/api/infrastructure/typeorm-sql';

import { type EvidenceImageLink, type EvidenceImageLinkStore, isEvidenceImageContentType } from '../domain/evidence-image-link';

export const RUNTIME_EVIDENCE_LINKS_TABLE = 'runtime_evidence_links';

const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : new Date(String(v)).toISOString());

/** `runtime_evidence_links` in the product Postgres: one row per link, keyed by the SHA-256 of its token. */
export class TypeOrmEvidenceImageLinkStore implements EvidenceImageLinkStore {
    constructor(private readonly sql: Sql) {}

    async insert(links: readonly EvidenceImageLink[]): Promise<void> {
        if (!links.length) return;
        const values: unknown[] = [];
        const rows = links.map((l, i) => {
            values.push(l.tokenHash, l.organizationId, l.runId, l.evidenceKey, l.contentType, l.expiresAt, l.createdAt);
            const o = i * 7;
            return `($${o + 1}, $${o + 2}, $${o + 3}, $${o + 4}, $${o + 5}, $${o + 6}::timestamptz, $${o + 7}::timestamptz)`;
        });
        // A token is 256 random bits: a conflict is never a second link, so it is not silently kept.
        await this.sql.query(
            `INSERT INTO ${RUNTIME_EVIDENCE_LINKS_TABLE} (token_hash, organization_id, run_id, evidence_key, content_type, expires_at, created_at)
             VALUES ${rows.join(', ')}`,
            values,
        );
    }

    async findLive(tokenHash: string, now: Date): Promise<EvidenceImageLink | null> {
        const row = (
            await this.sql.query(
                `SELECT token_hash, organization_id, run_id, evidence_key, content_type, expires_at, created_at
                 FROM ${RUNTIME_EVIDENCE_LINKS_TABLE} WHERE token_hash = $1 AND expires_at > $2::timestamptz`,
                [tokenHash, now.toISOString()],
            )
        ).rows[0];
        if (!row || !isEvidenceImageContentType(row.content_type)) return null;
        return {
            tokenHash: String(row.token_hash),
            organizationId: String(row.organization_id),
            runId: String(row.run_id),
            evidenceKey: String(row.evidence_key),
            contentType: row.content_type,
            expiresAt: iso(row.expires_at),
            createdAt: iso(row.created_at),
        };
    }
}
