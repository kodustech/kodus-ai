import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';

import { createLogger } from '@libs/core/log/logger';

const TTL_MS = 30_000;

/**
 * Whether an organization is being (or has been) deleted. Background
 * writers ask before working for an organization so they stop at the
 * fence: a deletion row exists from the request on and is never removed.
 *
 * Answers are cached for 30 s per process. A lookup failure answers "not
 * deleting": a guard must never stop live organizations, and work that
 * slips through is held by the runner's drain and caught by its verify.
 */
@Injectable()
export class OrganizationDeletionGuard {
    private readonly logger = createLogger(OrganizationDeletionGuard.name);
    private readonly cache = new Map<
        string,
        { deleting: boolean; at: number }
    >();

    constructor(
        @InjectDataSource()
        private readonly dataSource: DataSource,
    ) {}

    async isDeleting(
        organizationId: string | undefined | null,
    ): Promise<boolean> {
        if (!organizationId) return false;
        const [live] = await this.liveOnly([organizationId]);
        return live === undefined;
    }

    /** The given organizations minus those being deleted, order kept. */
    async liveOnly(organizationIds: string[]): Promise<string[]> {
        const now = Date.now();
        const unknown = [
            ...new Set(
                organizationIds.filter((id) => {
                    const hit = this.cache.get(id);
                    return !hit || now - hit.at > TTL_MS;
                }),
            ),
        ];

        if (unknown.length) {
            try {
                const rows: { organizationId: string }[] =
                    await this.dataSource.query(
                        `SELECT "organizationId" FROM organization_deletions WHERE "organizationId"::text = ANY($1::text[])`,
                        [unknown],
                    );
                const deleting = new Set(rows.map((r) => r.organizationId));
                for (const id of unknown) {
                    this.cache.set(id, { deleting: deleting.has(id), at: now });
                }
            } catch (error) {
                this.logger.warn({
                    message:
                        'Deletion guard lookup failed; letting work through',
                    context: OrganizationDeletionGuard.name,
                    error,
                    metadata: { organizations: unknown.length },
                });
                return organizationIds;
            }
        }

        return organizationIds.filter((id) => !this.cache.get(id)?.deleting);
    }
}
