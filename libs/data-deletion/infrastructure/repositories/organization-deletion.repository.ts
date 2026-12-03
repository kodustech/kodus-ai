import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, EntityManager } from 'typeorm';

import { OrganizationDeletionStatus } from '@libs/data-deletion/domain/enums/organization-deletion-status.enum';

/** How long the completion email's recipient may be kept (decided on #837). */
export const RECIPIENT_RETENTION_DAYS = 30;

export interface OrganizationDeletionRow {
    uuid: string;
    organizationId: string;
    requestedByUserId: string | null;
    status: OrganizationDeletionStatus;
    fencedAt: Date | null;
    steps: Record<string, unknown>;
    report: Record<string, unknown>;
    nextAttemptAt: Date;
    leaseOwner: string | null;
    leaseUntil: Date | null;
    createdAt: Date;
    completedAt: Date | null;
}

@Injectable()
export class OrganizationDeletionRepository {
    constructor(
        @InjectDataSource()
        private readonly dataSource: DataSource,
    ) {}

    async findByOrganization(
        organizationId: string,
        manager: EntityManager = this.dataSource.manager,
    ): Promise<OrganizationDeletionRow | undefined> {
        const [row] = await manager.query(
            `SELECT * FROM organization_deletions WHERE "organizationId" = $1`,
            [organizationId],
        );
        return row;
    }

    async findById(
        deletionId: string,
        manager: EntityManager = this.dataSource.manager,
    ): Promise<OrganizationDeletionRow | undefined> {
        const [row] = await manager.query(
            `SELECT * FROM organization_deletions WHERE uuid = $1`,
            [deletionId],
        );
        return row;
    }

    /** The intent and its recipient, committed together before the fence. */
    async insertRequested(
        manager: EntityManager,
        input: {
            organizationId: string;
            requestedByUserId: string;
            recipientEmail: string;
            organizationName: string;
        },
    ): Promise<string> {
        const [{ uuid }] = await manager.query(
            `INSERT INTO organization_deletions ("organizationId", "requestedByUserId", status)
             VALUES ($1, $2, $3)
             RETURNING uuid`,
            [
                input.organizationId,
                input.requestedByUserId,
                OrganizationDeletionStatus.REQUESTED,
            ],
        );
        await manager.query(
            `INSERT INTO organization_deletion_recipients ("deletionId", email, "organizationName", "expiresAt")
             VALUES ($1, $2, $3, now() + make_interval(days => $4))`,
            [
                uuid,
                input.recipientEmail,
                input.organizationName,
                RECIPIENT_RETENTION_DAYS,
            ],
        );
        return uuid;
    }

    async lock(
        manager: EntityManager,
        deletionId: string,
    ): Promise<OrganizationDeletionRow | undefined> {
        const [row] = await manager.query(
            `SELECT * FROM organization_deletions WHERE uuid = $1 FOR UPDATE`,
            [deletionId],
        );
        return row;
    }

    async markFenced(
        manager: EntityManager,
        deletionId: string,
    ): Promise<void> {
        await manager.query(
            `UPDATE organization_deletions
                SET status = $2, "fencedAt" = now(), "nextAttemptAt" = now(), "updatedAt" = now()
              WHERE uuid = $1`,
            [deletionId, OrganizationDeletionStatus.PENDING],
        );
    }

    async recipient(
        deletionId: string,
        manager: EntityManager = this.dataSource.manager,
    ): Promise<
        { email: string; organizationName: string; expiresAt: Date } | undefined
    > {
        const [row] = await manager.query(
            `SELECT email, "organizationName", "expiresAt" FROM organization_deletion_recipients WHERE "deletionId" = $1`,
            [deletionId],
        );
        return row;
    }

    /** The recipient is the only personal data of a deletion; it goes once the email is sent. */
    async deleteRecipient(deletionId: string): Promise<void> {
        await this.dataSource.query(
            `DELETE FROM organization_deletion_recipients WHERE "deletionId" = $1`,
            [deletionId],
        );
    }

    /**
     * Claims one due deletion for `owner` until the lease expires: one not
     * completed, due, and not leased by a live runner. SKIP LOCKED lets
     * concurrent runners each take a different one.
     */
    async claimDue(
        owner: string,
        leaseMs: number,
    ): Promise<OrganizationDeletionRow | undefined> {
        const result = await this.dataSource.query(
            `UPDATE organization_deletions d
                SET "leaseOwner" = $1,
                    "leaseUntil" = now() + make_interval(secs => $2::double precision / 1000),
                    "updatedAt" = now()
              WHERE d.uuid = (
                    SELECT uuid FROM organization_deletions
                     WHERE status <> $3
                       AND "nextAttemptAt" <= now()
                       AND ("leaseUntil" IS NULL OR "leaseUntil" < now())
                     ORDER BY "nextAttemptAt"
                     LIMIT 1
                     FOR UPDATE SKIP LOCKED
              )
              RETURNING d.*`,
            [owner, leaseMs, OrganizationDeletionStatus.COMPLETED],
        );
        // node-postgres answers [rows, affectedCount] for UPDATE ... RETURNING.
        const rows: OrganizationDeletionRow[] = Array.isArray(result?.[0])
            ? result[0]
            : result;
        return rows?.[0] ?? undefined;
    }

    /**
     * Writes the runner's progress, only while `owner` still holds the
     * lease. Returns false when the lease was lost: the caller stops.
     */
    async saveProgress(
        deletionId: string,
        owner: string,
        progress: {
            steps?: Record<string, unknown>;
            report?: Record<string, unknown>;
            status?: OrganizationDeletionStatus | string;
            nextAttemptAt?: Date;
            completedAt?: Date;
        },
    ): Promise<boolean> {
        const sets: string[] = ['"updatedAt" = now()'];
        const values: unknown[] = [deletionId, owner];
        const add = (column: string, value: unknown, cast = '') => {
            values.push(value);
            sets.push(`"${column}" = $${values.length}${cast}`);
        };
        if (progress.steps !== undefined) {
            add('steps', JSON.stringify(progress.steps), '::jsonb');
        }
        if (progress.report !== undefined) {
            add('report', JSON.stringify(progress.report), '::jsonb');
        }
        if (progress.status !== undefined) add('status', progress.status);
        if (progress.nextAttemptAt !== undefined) {
            add('nextAttemptAt', progress.nextAttemptAt);
        }
        if (progress.completedAt !== undefined) {
            add('completedAt', progress.completedAt);
        }

        const [, affected] = await this.dataSource.query(
            `UPDATE organization_deletions SET ${sets.join(', ')}
              WHERE uuid = $1 AND "leaseOwner" = $2 AND "leaseUntil" > now()`,
            values,
        );
        return affected === 1;
    }

    /** Keeps the lease alive during a long step. */
    async extendLease(
        deletionId: string,
        owner: string,
        leaseMs: number,
    ): Promise<boolean> {
        const [, affected] = await this.dataSource.query(
            `UPDATE organization_deletions
                SET "leaseUntil" = now() + make_interval(secs => $3::double precision / 1000)
              WHERE uuid = $1 AND "leaseOwner" = $2 AND "leaseUntil" > now()`,
            [deletionId, owner, leaseMs],
        );
        return affected === 1;
    }

    async releaseLease(deletionId: string, owner: string): Promise<void> {
        await this.dataSource.query(
            `UPDATE organization_deletions SET "leaseOwner" = NULL, "leaseUntil" = NULL
              WHERE uuid = $1 AND "leaseOwner" = $2`,
            [deletionId, owner],
        );
    }
}
