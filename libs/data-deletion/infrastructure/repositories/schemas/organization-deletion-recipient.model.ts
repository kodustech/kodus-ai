import {
    Column,
    CreateDateColumn,
    Entity,
    JoinColumn,
    OneToOne,
    PrimaryColumn,
} from 'typeorm';

import type { OrganizationDeletionModel } from './organization-deletion.model';

/**
 * Who receives the completion email. It holds the only personal data of a
 * deletion and is kept apart from the receipt: written with the deletion
 * row, deleted when the email is sent, and deleted unsent at `expiresAt`.
 */
@Entity({ name: 'organization_deletion_recipients' })
export class OrganizationDeletionRecipientModel {
    @PrimaryColumn({ type: 'uuid' })
    deletionId: string;

    @OneToOne('OrganizationDeletionModel', { onDelete: 'CASCADE' })
    @JoinColumn({ name: 'deletionId', referencedColumnName: 'uuid' })
    deletion?: OrganizationDeletionModel;

    @Column({ type: 'varchar', length: 320 })
    email: string;

    @Column({ type: 'varchar', length: 255 })
    organizationName: string;

    @CreateDateColumn({ type: 'timestamptz', default: () => 'now()' })
    createdAt: Date;

    @Column({ type: 'timestamptz' })
    expiresAt: Date;
}
