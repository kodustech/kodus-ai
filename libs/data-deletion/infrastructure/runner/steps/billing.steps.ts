import { Inject, Injectable, Optional } from '@nestjs/common';

import {
    BILLING_DELETION_TOKEN,
    IBillingDeletion,
} from '@libs/data-deletion/domain/contracts/billing-deletion.contract';
import { OrganizationDeletionStatus } from '@libs/data-deletion/domain/enums/organization-deletion-status.enum';
import { OrganizationFenceService } from '@libs/data-deletion/infrastructure/fence/organization-fence.service';

import {
    DELETION_CLOCK,
    DeletionClock,
    DeletionStep,
    DeletionStepContext,
    DeletionStepOutcome,
} from '../deletion-step';

/** Stripe retries an undelivered event for up to three days (live mode). */
export const STRIPE_AUTOMATIC_RETRY_MS = 3 * 24 * 3_600_000;
const BILLING_CLOSE_RECHECK_MS = 5 * 60_000;

/**
 * Rolls a `requested` deletion forward: the billing freeze is retried with
 * the same idempotency key, then the organization is fenced. A freeze that
 * is still not confirmed fails the step, so it backs off and, from the fifth
 * attempt, opens an incident.
 */
@Injectable()
export class FreezeStep implements DeletionStep {
    readonly name = 'freeze';

    constructor(private readonly fence: OrganizationFenceService) {}

    async run(context: DeletionStepContext): Promise<DeletionStepOutcome> {
        if (context.deletion.status !== OrganizationDeletionStatus.REQUESTED) {
            return { status: 'done' };
        }
        const outcome = await this.fence.freezeAndFence(
            context.deletionId,
            context.organizationId,
        );
        if (outcome !== OrganizationDeletionStatus.PENDING) {
            throw new Error('Billing freeze not confirmed');
        }
        context.deletion.status = OrganizationDeletionStatus.PENDING;
        return { status: 'done' };
    }
}

/**
 * Cancels every subscription in scope (the workspace's and each Git
 * connection's), expires open checkouts and settles in-flight top-ups. Done
 * only when billing confirms, against Stripe, that nothing is active.
 */
@Injectable()
export class BillingCloseStep implements DeletionStep {
    readonly name = 'billing_close';

    constructor(
        @Inject(BILLING_DELETION_TOKEN)
        private readonly billing: IBillingDeletion,
    ) {}

    async run(context: DeletionStepContext): Promise<DeletionStepOutcome> {
        const result = await this.billing.close(
            context.organizationId,
            context.deletionId,
        );
        context.report.billing = result;
        if (result.done) return { status: 'done' };
        return {
            status: 'wait',
            until: new Date(Date.now() + BILLING_CLOSE_RECHECK_MS),
            reason: `billing not closed yet: ${result.subscriptions.filter((s) => s.status !== 'canceled').length} subscription(s) active, ${result.pendingTopUps} top-up(s) in flight`,
        };
    }
}

/**
 * Deletes billing's records once Stripe can no longer redeliver an event on
 * its own. Billing leaves a tombstone for manual resends.
 */
@Injectable()
export class BillingPurgeStep implements DeletionStep {
    readonly name = 'billing_purge';

    private readonly now: DeletionClock;

    constructor(
        @Inject(BILLING_DELETION_TOKEN)
        private readonly billing: IBillingDeletion,
        @Optional()
        @Inject(DELETION_CLOCK)
        now?: DeletionClock,
    ) {
        this.now = now ?? (() => new Date());
    }

    async run(context: DeletionStepContext): Promise<DeletionStepOutcome> {
        const closedAt = context.steps.billing_close?.finishedAt;
        const purgeAfter = new Date(
            (closedAt ? new Date(closedAt) : this.now()).getTime() +
                STRIPE_AUTOMATIC_RETRY_MS,
        );
        if (this.now() < purgeAfter) {
            return {
                status: 'wait',
                until: purgeAfter,
                reason: "Stripe's automatic retry window",
            };
        }
        await this.billing.purge(context.organizationId, context.deletionId);
        return { status: 'done' };
    }
}
