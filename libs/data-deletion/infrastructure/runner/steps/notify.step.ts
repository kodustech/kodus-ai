import { Inject, Injectable, Optional } from '@nestjs/common';

import { EmailService } from '@libs/common/email/services/email.service';
import { createLogger } from '@libs/core/log/logger';
import { ExternalErasureResult } from '@libs/data-deletion/domain/contracts/external-eraser.contract';
import { RETENTION_DISCLOSURE } from '@libs/data-deletion/domain/retention-disclosure';
import { ResendSentEmails } from '@libs/data-deletion/infrastructure/external/resend-sent-emails';
import { OrganizationDeletionRepository } from '@libs/data-deletion/infrastructure/repositories/organization-deletion.repository';

import {
    DELETION_CLOCK,
    DeletionClock,
    DeletionStep,
    DeletionStepContext,
    DeletionStepOutcome,
} from '../deletion-step';

/** How long Resend honors an idempotency key. */
export const RESEND_IDEMPOTENCY_MS = 24 * 3_600_000;

const PROCESSOR_NAMES: Record<string, string> = {
    posthog: 'Product analytics (PostHog)',
    resend: 'Email contact (Resend)',
    langfuse: 'AI review traces (Langfuse)',
};

/**
 * The completion email, sent once every step before it is done. The
 * recipient lives apart from the receipt and is deleted when the email is
 * sent, or unsent past its window (with an incident).
 *
 * Exactly once, across crashes: the attempt time is saved before sending,
 * the Resend id after. Within Resend's 24-hour idempotency window a retry
 * reuses the key; past it, with no id saved, the email is looked up in
 * Resend and only sent again when it is not found. The worst case is a
 * duplicate, never a missing confirmation.
 */
@Injectable()
export class NotifyStep implements DeletionStep {
    readonly name = 'notify';
    private readonly logger = createLogger(NotifyStep.name);

    private readonly now: DeletionClock;

    constructor(
        private readonly repository: OrganizationDeletionRepository,
        private readonly email: EmailService,
        private readonly sentEmails: ResendSentEmails,
        @Optional()
        @Inject(DELETION_CLOCK)
        now?: DeletionClock,
    ) {
        this.now = now ?? (() => new Date());
    }

    async run(context: DeletionStepContext): Promise<DeletionStepOutcome> {
        const recipient = await this.repository.recipient(context.deletionId);
        if (!recipient) return { status: 'done' };

        const meta = {
            deletionId: context.deletionId,
            deletedOrganizationId: context.organizationId,
        };

        if (new Date(recipient.expiresAt) < this.now()) {
            await this.repository.deleteRecipient(context.deletionId);
            this.logger.error({
                message:
                    'Organization deletion confirmation not sent: its recipient expired and was deleted',
                context: NotifyStep.name,
                metadata: meta,
            });
            context.report.notify = {
                sent: false,
                reason: 'recipient expired',
            };
            return { status: 'done' };
        }

        const data = context.state?.data ?? {};
        let emailId = data.emailId as string | undefined;
        const attemptedAt = data.attemptedAt
            ? new Date(data.attemptedAt as string)
            : undefined;

        if (
            !emailId &&
            attemptedAt &&
            this.now().getTime() - attemptedAt.getTime() > RESEND_IDEMPOTENCY_MS
        ) {
            emailId = await this.sentEmails.find({
                to: recipient.email,
                since: attemptedAt,
                deletionId: context.deletionId,
            });
            if (emailId) await context.checkpoint({ emailId });
        }

        if (!emailId) {
            if (!attemptedAt) {
                await context.checkpoint({
                    attemptedAt: this.now().toISOString(),
                });
            }
            const sent = await this.email.sendOrganizationDeletionCompleted(
                recipient.email,
                context.deletionId,
                {
                    organizationName: recipient.organizationName,
                    manualCleanup:
                        (context.report.manualCleanup as Array<{
                            provider: string;
                            target: string;
                        }>) ?? [],
                    retained: this.retained(context),
                },
            );
            emailId = sent.id;
            await context.checkpoint({ emailId });
        }

        await this.repository.deleteRecipient(context.deletionId);
        context.report.notify = { sent: true, at: this.now().toISOString() };
        this.logger.log({
            message: 'Organization deletion confirmation sent',
            context: NotifyStep.name,
            metadata: { ...meta, emailId },
        });
        return { status: 'done', data: { emailId } };
    }

    private retained(context: DeletionStepContext) {
        const kept = (
            (context.report.external as ExternalErasureResult[]) ?? []
        )
            .filter((r) => r.status === 'not_configured')
            .map((r) => ({
                what: PROCESSOR_NAMES[r.processor] ?? r.processor,
                window: 'kept by the processor; ask us to remove it',
            }));
        return [...RETENTION_DISCLOSURE, ...kept];
    }
}
