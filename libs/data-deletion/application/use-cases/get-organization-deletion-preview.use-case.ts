import { Inject, Injectable } from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import { InjectDataSource } from '@nestjs/typeorm';
import { Connection } from 'mongoose';
import { DataSource } from 'typeorm';

import { STATUS } from '@libs/core/infrastructure/config/types/database/status.type';
import { Role } from '@libs/identity/domain/permissions/enums/permissions.enum';
import { IUser } from '@libs/identity/domain/user/interfaces/user.interface';
import {
    BILLING_DELETION_TOKEN,
    BillingDeletionPreview,
    IBillingDeletion,
} from '@libs/data-deletion/domain/contracts/billing-deletion.contract';
import { OrganizationDeletionStatus } from '@libs/data-deletion/domain/enums/organization-deletion-status.enum';
import {
    OrganizationDeletionRefusal,
    organizationDeletionGate,
} from '@libs/data-deletion/domain/organization-deletion-gate';
import { RETENTION_DISCLOSURE } from '@libs/data-deletion/domain/retention-disclosure';
import { OrganizationDeletionRepository } from '@libs/data-deletion/infrastructure/repositories/organization-deletion.repository';

/** What deleting the organization does on each Git connection's provider. */
export type ConnectionDeletionAction =
    'uninstall_app' | 'kept_shared_installation' | 'remove_webhooks';

export interface OrganizationDeletionPreview {
    canDelete: boolean;
    reason?: OrganizationDeletionRefusal;
    organizationName: string;
    counts: {
        activeMembers: number;
        pendingInvites: number;
        reviewedPullRequests: number;
    };
    connections: Array<{
        id: string;
        platform: string;
        action: ConnectionDeletionAction;
    }>;
    billing: BillingDeletionPreview;
    retention: typeof RETENTION_DISCLOSURE;
    deletion: { id: string; status: OrganizationDeletionStatus } | null;
}

const PENDING_INVITE = [
    STATUS.PENDING,
    STATUS.PENDING_EMAIL,
    STATUS.AWAITING_APPROVAL,
];

/**
 * `GET /organization/deletion/preview`: everything the confirmation modal
 * shows before anything is deleted, and whether the caller may delete.
 */
@Injectable()
export class GetOrganizationDeletionPreviewUseCase {
    constructor(
        @InjectDataSource()
        private readonly dataSource: DataSource,
        private readonly repository: OrganizationDeletionRepository,
        @Inject(BILLING_DELETION_TOKEN)
        private readonly billing: Pick<IBillingDeletion, 'preview'>,
        @InjectConnection() private readonly mongo: Connection,
    ) {}

    async execute(user: Partial<IUser>): Promise<OrganizationDeletionPreview> {
        const organizationId = user.organization?.uuid;

        const [[org], [requester], [counts], connections, deletion] =
            await Promise.all([
                this.dataSource.query(
                    `SELECT name FROM organizations WHERE uuid = $1`,
                    [organizationId],
                ),
                this.dataSource.query(
                    `SELECT role, status FROM users WHERE uuid = $1 AND organization_id = $2`,
                    [user.uuid, organizationId],
                ),
                this.dataSource.query(
                    `SELECT count(*) FILTER (WHERE status = $2)::int AS "activeMembers",
                            count(*) FILTER (WHERE status = $2 AND role = $3)::int AS "activeOwners",
                            count(*) FILTER (WHERE status = ANY($4))::int AS "pendingInvites"
                       FROM users WHERE organization_id = $1`,
                    [organizationId, STATUS.ACTIVE, Role.OWNER, PENDING_INVITE],
                ),
                this.connections(organizationId),
                this.repository.findByOrganization(organizationId),
            ]);

        const gate = organizationDeletionGate({
            requester: requester ?? { role: '', status: '' },
            activeUsers: counts.activeMembers,
            activeOwners: counts.activeOwners,
        });

        const [billing, reviewedPullRequests] = await Promise.all([
            this.billing.preview(organizationId),
            this.mongo
                .collection('pullRequests')
                .countDocuments({ organizationId }),
        ]);

        return {
            canDelete: gate.allowed && !deletion,
            ...(gate.allowed === false ? { reason: gate.reason } : {}),
            organizationName: org?.name ?? '',
            counts: {
                activeMembers: counts.activeMembers,
                pendingInvites: counts.pendingInvites,
                reviewedPullRequests,
            },
            connections,
            billing,
            retention: RETENTION_DISCLOSURE,
            deletion: deletion
                ? { id: deletion.uuid, status: deletion.status }
                : null,
        };
    }

    /**
     * A GitHub App installation another active credential (of any
     * organization) also uses stays installed; any other connection has its
     * webhooks removed.
     */
    private async connections(organizationId: string) {
        const rows: Array<{
            id: string;
            platform: string;
            authMode: string | null;
            installationId: string | null;
            sharedInstallation: boolean;
        }> = await this.dataSource.query(
            `SELECT i.uuid AS id,
                    i.platform::text AS platform,
                    a."authDetails"->>'authMode' AS "authMode",
                    a."authDetails"->>'installationId' AS "installationId",
                    EXISTS (
                        SELECT 1 FROM auth_integrations other
                         WHERE other.status = true
                           AND other.uuid <> a.uuid
                           AND other."authDetails"->>'installationId' = a."authDetails"->>'installationId'
                    ) AS "sharedInstallation"
               FROM integrations i
               LEFT JOIN auth_integrations a ON a.uuid = i.auth_integration_id
              WHERE i.organization_id = $1
                AND i."integrationCategory" = 'CODE_MANAGEMENT'
              ORDER BY i."createdAt"`,
            [organizationId],
        );

        return rows.map((row) => ({
            id: row.id,
            platform: row.platform,
            action: this.actionFor(row),
        }));
    }

    private actionFor(row: {
        platform: string;
        authMode: string | null;
        installationId: string | null;
        sharedInstallation: boolean;
    }): ConnectionDeletionAction {
        const isApp =
            row.platform === 'GITHUB' &&
            row.authMode === 'oauth' &&
            row.installationId;
        if (!isApp) return 'remove_webhooks';
        return row.sharedInstallation
            ? 'kept_shared_installation'
            : 'uninstall_app';
    }
}
