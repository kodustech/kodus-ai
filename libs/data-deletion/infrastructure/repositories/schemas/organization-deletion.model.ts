import { Column, Entity, Index } from 'typeorm';

import { CoreModel } from '@libs/core/infrastructure/repositories/model/typeOrm';
import { OrganizationDeletionStatus } from '@libs/data-deletion/domain/enums/organization-deletion-status.enum';

/**
 * One row per organization deletion. It has no foreign key to
 * `organizations`, so it outlives the organization: guards read it to stop
 * background work, and once the runner is done it is the receipt (ids,
 * timestamps and counts, no personal data).
 */
@Entity({ name: 'organization_deletions' })
@Index('UQ_organization_deletions_organization_id', ['organizationId'], {
    unique: true,
})
@Index('IDX_organization_deletions_due', ['status', 'nextAttemptAt'])
export class OrganizationDeletionModel extends CoreModel {
    @Column({ type: 'uuid' })
    organizationId: string;

    @Column({ type: 'uuid', nullable: true })
    requestedByUserId?: string | null;

    @Column({
        type: 'varchar',
        length: 16,
        default: OrganizationDeletionStatus.REQUESTED,
    })
    status: OrganizationDeletionStatus;

    @Column({ type: 'timestamptz', nullable: true })
    fencedAt?: Date | null;

    @Column({ type: 'jsonb', default: {} })
    steps: Record<string, unknown>;

    @Column({ type: 'jsonb', default: {} })
    report: Record<string, unknown>;

    @Column({ type: 'timestamptz', default: () => 'now()' })
    nextAttemptAt: Date;

    @Column({ type: 'varchar', length: 255, nullable: true })
    leaseOwner?: string | null;

    @Column({ type: 'timestamptz', nullable: true })
    leaseUntil?: Date | null;

    @Column({ type: 'timestamptz', nullable: true })
    completedAt?: Date | null;
}
