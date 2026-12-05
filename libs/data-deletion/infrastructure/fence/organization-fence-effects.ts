import { Injectable } from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import { Connection } from 'mongoose';

import { EmailService } from '@libs/common/email/services/email.service';
import { IOrganizationFenceEffects } from '@libs/data-deletion/domain/contracts/fence-effects.contract';

/**
 * After the fence: scheduled deep scans live in Mongo and run on their own
 * clock, so they are paused here; then the requester and the other members
 * are told. Emails carry idempotency keys, so a repeat sends nothing twice
 * within Resend's window.
 */
@Injectable()
export class OrganizationFenceEffects implements IOrganizationFenceEffects {
    constructor(
        @InjectConnection() private readonly connection: Connection,
        private readonly email: EmailService,
    ) {}

    async afterFence(input: {
        deletionId: string;
        organizationId: string;
        organizationName: string;
        requesterEmail: string;
        memberEmails: string[];
    }): Promise<void> {
        const pause = this.connection
            .collection('security_scan_schedules')
            .updateMany(
                { organizationId: input.organizationId },
                { $set: { enabled: false } },
            );

        const emails = [
            this.email.sendOrganizationDeletionStarted(
                input.requesterEmail,
                input.organizationName,
                input.deletionId,
            ),
            ...input.memberEmails.map((member) =>
                this.email.sendOrganizationDeleted(
                    member,
                    input.organizationName,
                    input.deletionId,
                ),
            ),
        ];

        const [paused] = await Promise.allSettled([pause, ...emails]);
        if (paused.status === 'rejected') {
            throw paused.reason;
        }
    }
}
