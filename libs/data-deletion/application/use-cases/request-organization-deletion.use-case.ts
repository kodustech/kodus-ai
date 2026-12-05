import { ForbiddenException, Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';

import { STATUS } from '@libs/core/infrastructure/config/types/database/status.type';
import { createLogger } from '@libs/core/log/logger';
import { Role } from '@libs/identity/domain/permissions/enums/permissions.enum';
import { IUser } from '@libs/identity/domain/user/interfaces/user.interface';
import { deletionConflict } from '@libs/data-deletion/domain/deletion-conflict';
import { OrganizationDeletionStatus } from '@libs/data-deletion/domain/enums/organization-deletion-status.enum';
import { organizationDeletionGate } from '@libs/data-deletion/domain/organization-deletion-gate';
import { OrganizationFenceService } from '@libs/data-deletion/infrastructure/fence/organization-fence.service';
import { OrganizationDeletionRepository } from '@libs/data-deletion/infrastructure/repositories/organization-deletion.repository';

export interface RequestOrganizationDeletionInput {
    confirmationName: string;
}

export interface RequestOrganizationDeletionResult {
    deletionId: string;
    /** `pending`: fenced. `requested`: starts once billing confirms the freeze. */
    status: OrganizationDeletionStatus;
}

interface OrganizationFacts {
    name: string;
    requester: { role: Role; status: STATUS; email: string } | undefined;
    activeUsers: number;
    activeOwners: number;
}

/**
 * `POST /organization/deletion`. The intent is committed first; freezing
 * billing and switching the organization off run through the fence
 * service, which the runner also uses to roll a `requested` deletion
 * forward. A retry while still `requested` reuses the same deletion.
 */
@Injectable()
export class RequestOrganizationDeletionUseCase {
    private readonly logger = createLogger(
        RequestOrganizationDeletionUseCase.name,
    );

    constructor(
        @InjectDataSource()
        private readonly dataSource: DataSource,
        private readonly repository: OrganizationDeletionRepository,
        private readonly fence: OrganizationFenceService,
    ) {}

    async execute(
        user: Partial<IUser>,
        input: RequestOrganizationDeletionInput,
    ): Promise<RequestOrganizationDeletionResult> {
        const organizationId = user.organization?.uuid;
        const existing = organizationId
            ? await this.repository.findByOrganization(organizationId)
            : undefined;
        if (
            existing &&
            existing.status !== OrganizationDeletionStatus.REQUESTED
        ) {
            throw deletionConflict('ALREADY_REQUESTED');
        }

        const facts = await this.facts(organizationId, user.uuid);
        const gate = organizationDeletionGate({
            requester: facts.requester ?? { role: '', status: '' },
            activeUsers: facts.activeUsers,
            activeOwners: facts.activeOwners,
        });
        if (gate.allowed === false) {
            this.refused(user.uuid, organizationId, gate.reason);
            throw new ForbiddenException({
                code: gate.reason,
                message:
                    gate.reason === 'NO_ACTIVE_OWNER'
                        ? 'This workspace has no active owner. Contact support to restore one first.'
                        : 'Only an owner can delete this workspace.',
            });
        }

        if ((input?.confirmationName ?? '').trim() !== facts.name.trim()) {
            this.refused(user.uuid, organizationId, 'CONFIRMATION_MISMATCH');
            throw deletionConflict('CONFIRMATION_MISMATCH');
        }

        const deletionId =
            existing?.uuid ??
            (await this.dataSource.transaction((manager) =>
                this.repository.insertRequested(manager, {
                    organizationId,
                    requestedByUserId: user.uuid,
                    recipientEmail: facts.requester.email,
                    organizationName: facts.name,
                }),
            ));

        this.logger.log({
            message: 'Organization deletion requested',
            context: RequestOrganizationDeletionUseCase.name,
            metadata: {
                deletionId,
                organizationId,
                requestedByUserId: user.uuid,
                retry: Boolean(existing),
            },
        });

        const status = await this.fence.freezeAndFence(
            deletionId,
            organizationId,
        );
        return { deletionId, status };
    }

    private async facts(
        organizationId: string | undefined,
        userId: string | undefined,
    ): Promise<OrganizationFacts> {
        if (!organizationId || !userId) {
            return {
                name: '',
                requester: undefined,
                activeUsers: 0,
                activeOwners: 0,
            };
        }
        const [org] = await this.dataSource.query(
            `SELECT name FROM organizations WHERE uuid = $1`,
            [organizationId],
        );
        const [requester] = await this.dataSource.query(
            `SELECT role, status, email FROM users WHERE uuid = $1 AND organization_id = $2`,
            [userId, organizationId],
        );
        const [counts] = await this.dataSource.query(
            `SELECT count(*) FILTER (WHERE status = $2)::int AS "activeUsers",
                    count(*) FILTER (WHERE status = $2 AND role = $3)::int AS "activeOwners"
               FROM users WHERE organization_id = $1`,
            [organizationId, STATUS.ACTIVE, Role.OWNER],
        );
        return {
            name: org?.name ?? '',
            requester,
            activeUsers: counts.activeUsers,
            activeOwners: counts.activeOwners,
        };
    }

    private refused(
        userId: string | undefined,
        organizationId: string | undefined,
        code: string,
    ) {
        this.logger.warn({
            message: 'Organization deletion refused',
            context: RequestOrganizationDeletionUseCase.name,
            metadata: { userId, organizationId, code },
        });
    }
}
