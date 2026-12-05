import { Inject, Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';

import { STATUS } from '@libs/core/infrastructure/config/types/database/status.type';
import { OrganizationParametersKey } from '@libs/core/domain/enums/organization-parameters-key.enum';
import { JobStatus } from '@libs/core/workflow/domain/enums/job-status.enum';
import { createLogger } from '@libs/core/log/logger';
import {
    BILLING_DELETION_TOKEN,
    IBillingDeletion,
} from '@libs/data-deletion/domain/contracts/billing-deletion.contract';
import {
    FENCE_EFFECTS_TOKEN,
    IOrganizationFenceEffects,
} from '@libs/data-deletion/domain/contracts/fence-effects.contract';
import { OrganizationDeletionStatus } from '@libs/data-deletion/domain/enums/organization-deletion-status.enum';
import { OrganizationDeletionRepository } from '@libs/data-deletion/infrastructure/repositories/organization-deletion.repository';

export type FreezeAndFenceOutcome =
    OrganizationDeletionStatus.REQUESTED | OrganizationDeletionStatus.PENDING;

interface FenceSnapshot {
    organizationName: string;
    requesterEmail: string;
    memberEmails: string[];
}

/**
 * Finishes a deletion request: freeze billing, then switch the
 * organization off. No remote call runs inside a transaction. A freeze that
 * fails or times out leaves the request `requested` and the organization
 * up; the request is finished forward later (a retry by the user, or the
 * runner), never reversed, and the freeze is idempotent per deletion.
 */
@Injectable()
export class OrganizationFenceService {
    private readonly logger = createLogger(OrganizationFenceService.name);

    constructor(
        @InjectDataSource()
        private readonly dataSource: DataSource,
        private readonly repository: OrganizationDeletionRepository,
        @Inject(BILLING_DELETION_TOKEN)
        private readonly billing: IBillingDeletion,
        @Inject(FENCE_EFFECTS_TOKEN)
        private readonly effects: IOrganizationFenceEffects,
    ) {}

    async freezeAndFence(
        deletionId: string,
        organizationId: string,
    ): Promise<FreezeAndFenceOutcome> {
        try {
            await this.billing.freeze(organizationId, deletionId);
        } catch (error) {
            this.logger.warn({
                message:
                    'Billing freeze not confirmed; the deletion stays requested and rolls forward',
                context: OrganizationFenceService.name,
                error,
                metadata: { deletionId, organizationId },
            });
            return OrganizationDeletionStatus.REQUESTED;
        }

        const snapshot = await this.fence(deletionId, organizationId);
        if (snapshot) {
            await this.runEffects(deletionId, organizationId, snapshot);
        }
        return OrganizationDeletionStatus.PENDING;
    }

    /**
     * Switches the organization off in one transaction. Returns what the after-fence effects need,
     * read before the users are switched off, or null when another caller
     * fenced first.
     */
    private async fence(
        deletionId: string,
        organizationId: string,
    ): Promise<FenceSnapshot | null> {
        return this.dataSource.transaction(async (manager) => {
            const deletion = await this.repository.lock(manager, deletionId);
            if (deletion?.status !== OrganizationDeletionStatus.REQUESTED) {
                return null;
            }

            const recipient = await this.repository.recipient(
                deletionId,
                manager,
            );
            const members: { email: string }[] = await manager.query(
                `SELECT email FROM users
                  WHERE organization_id = $1 AND status = $2 AND uuid IS DISTINCT FROM $3
                  ORDER BY email`,
                [organizationId, STATUS.ACTIVE, deletion.requestedByUserId],
            );

            await manager.query(
                `UPDATE organizations SET status = false, "updatedAt" = now() WHERE uuid = $1`,
                [organizationId],
            );
            await manager.query(
                `UPDATE teams SET status = $2, "updatedAt" = now() WHERE organization_id = $1`,
                [organizationId, STATUS.REMOVED],
            );
            await manager.query(
                `UPDATE integrations SET status = false, "updatedAt" = now() WHERE organization_id = $1`,
                [organizationId],
            );
            // Credentials too: a GitHub App installation stays installed
            // while another active credential uses it, and this
            // organization's must not count.
            await manager.query(
                `UPDATE auth_integrations SET status = false, "updatedAt" = now() WHERE organization_id = $1`,
                [organizationId],
            );
            await manager.query(
                `UPDATE users SET status = $2, "updatedAt" = now() WHERE organization_id = $1`,
                [organizationId, STATUS.REMOVED],
            );
            await manager.query(
                `UPDATE team_cli_key SET active = false, "updatedAt" = now()
                  WHERE team_id IN (SELECT uuid FROM teams WHERE organization_id = $1)`,
                [organizationId],
            );
            await manager.query(
                `UPDATE sso_config SET active = false, "updatedAt" = now() WHERE organization_id = $1`,
                [organizationId],
            );
            await manager.query(
                `DELETE FROM organization_parameters WHERE organization_id = $1 AND "configKey" = $2`,
                [organizationId, OrganizationParametersKey.AUTO_JOIN_CONFIG],
            );
            // Jobs already running are left to finish; the runner drains
            // them before purging.
            await manager.query(
                `UPDATE kodus_workflow.workflow_jobs SET status = $3, "updatedAt" = now()
                  WHERE "organizationId" = $1 AND status = $2`,
                [organizationId, JobStatus.PENDING, JobStatus.CANCELLED],
            );
            await this.repository.markFenced(manager, deletionId);

            return {
                organizationName: recipient?.organizationName ?? '',
                requesterEmail: recipient?.email ?? '',
                memberEmails: members.map((m) => m.email),
            };
        });
    }

    private async runEffects(
        deletionId: string,
        organizationId: string,
        snapshot: FenceSnapshot,
    ): Promise<void> {
        this.logger.log({
            message: 'Organization fenced for deletion',
            context: OrganizationFenceService.name,
            metadata: {
                deletionId,
                organizationId,
                notifiedMembers: snapshot.memberEmails.length,
            },
        });
        try {
            await this.effects.afterFence({
                deletionId,
                organizationId,
                ...snapshot,
            });
        } catch (error) {
            // The organization is already off; telling people is
            // best-effort and never undoes the fence.
            this.logger.error({
                message: 'After-fence effects failed',
                context: OrganizationFenceService.name,
                error,
                metadata: { deletionId, organizationId },
            });
        }
    }
}
