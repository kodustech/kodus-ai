import {
    Body,
    Controller,
    HttpCode,
    HttpStatus,
    Inject,
    Optional,
    Post,
    UseGuards,
} from '@nestjs/common';

import { OrganizationDeletionGuard } from '@libs/core/infrastructure/organization-deletion/organization-deletion.guard';
import { createLogger } from '@libs/core/log/logger';
import { Public } from '@libs/identity/infrastructure/adapters/services/auth/public.decorator';
import {
    PlanChangedBody,
    SyncRulesOnPlanChangeUseCase,
} from '@libs/kodyRules/application/use-cases/sync-rules-on-plan-change.use-case';
import {
    BillingNotificationBody,
    EmitBillingNotificationUseCase,
} from '@libs/notifications/application/use-cases/emit-billing-notification.use-case';
import { TelemetryService } from '@libs/telemetry/application/services/telemetry.service';

import { BillingSignatureGuard } from '../guards/billing-signature.guard';

/** Route prefix billing calls, in the one form both consumers use verbatim:
 *  `@Controller` here and the raw-body parser mount in `apps/api/src/main.ts`. */
export const BILLING_EVENTS_PATH = '/billing/events';

/**
 * Receives outbound callbacks from kodus-service-billing.
 *
 * Lives in the API, not in `apps/webhooks`: plan-changed needs the Kody
 * Rules graph and Mongo, which the API already boots and the ingestion
 * service must not (#2007). The path must not contain "webhook" — the ALB
 * routes every `*\/webhook*` path to the webhooks service.
 *
 * `BillingSignatureGuard` authenticates every call. Bodies are typed with
 * interfaces, not DTO classes, so the global whitelisting ValidationPipe does
 * not 400 a callback when billing adds a field.
 *
 * These callbacks are also where the money events are emitted: they arrive
 * with everything an event needs, and they are the moment the change is real
 * rather than requested. The legacy `/billing/webhook/*` controller in
 * `apps/webhooks` emits the same five — billing calls one path or the other,
 * never both, so nothing is counted twice while that copy lives (#2007).
 *
 * Emitted AFTER the use-case: both of them swallow their own failures and only
 * throw when `organizationId` is missing, which is the one case that must not
 * produce an event.
 *
 * Callbacks of an organization being deleted are acked and dropped: closing
 * its billing cancels the subscriptions, and the plan-changed that follows
 * would otherwise write its Kody Rules and telemetry back after the purge.
 */
@Public()
@UseGuards(BillingSignatureGuard)
@Controller(BILLING_EVENTS_PATH)
export class BillingEventsController {
    private readonly logger = createLogger(BillingEventsController.name);

    @Optional()
    @Inject(OrganizationDeletionGuard)
    private readonly deletionGuard?: OrganizationDeletionGuard;

    constructor(
        private readonly emitBillingNotificationUseCase: EmitBillingNotificationUseCase,
        private readonly syncRulesOnPlanChangeUseCase: SyncRulesOnPlanChangeUseCase,
        private readonly telemetry: TelemetryService,
    ) {}

    @Post('/payment-failed')
    @HttpCode(HttpStatus.OK)
    async paymentFailed(
        @Body() body: BillingNotificationBody,
    ): Promise<string> {
        if (await this.dropsDeleted('payment-failed', body.organizationId))
            return 'ok';

        await this.emitBillingNotificationUseCase.execute(
            'payment-failed',
            body,
        );

        void this.telemetry.paymentFailed({
            organizationId: body.organizationId,
            amount: body.amount,
            currency: body.currency,
            failureReason: body.failureReason,
        });

        return 'ok';
    }

    @Post('/trial-expiring')
    @HttpCode(HttpStatus.OK)
    async trialExpiring(
        @Body() body: BillingNotificationBody,
    ): Promise<string> {
        if (await this.dropsDeleted('trial-expiring', body.organizationId))
            return 'ok';

        await this.emitBillingNotificationUseCase.execute(
            'trial-expiring',
            body,
        );

        void this.telemetry.trialExpiring({
            organizationId: body.organizationId,
            daysRemaining: body.daysRemaining,
            trialEndsAt: body.trialEndsAt,
        });

        return 'ok';
    }

    @Post('/plan-changed')
    @HttpCode(HttpStatus.OK)
    async planChanged(@Body() body: PlanChangedBody): Promise<string> {
        if (await this.dropsDeleted('plan-changed', body.organizationId))
            return 'ok';

        await this.syncRulesOnPlanChangeUseCase.execute(body);

        // The closing step of the paywall funnel.
        void this.telemetry.planChanged({
            organizationId: body.organizationId,
            teamId: body.teamId,
            planType: body.planType,
            subscriptionStatus: body.subscriptionStatus,
        });

        return 'ok';
    }

    // ── Prepaid credits ("Kodus as the provider") ────────────────────────

    @Post('/credits-purchased')
    @HttpCode(HttpStatus.OK)
    async creditsPurchased(
        @Body() body: BillingNotificationBody,
    ): Promise<string> {
        if (await this.dropsDeleted('credits-purchased', body.organizationId))
            return 'ok';

        await this.emitBillingNotificationUseCase.execute(
            'credits-purchased',
            body,
        );

        void this.telemetry.creditsPurchased({
            organizationId: body.organizationId,
            teamId: body.teamId,
            creditUsd: Number(body.creditUsd ?? 0),
            balanceUsd: Number(body.balanceUsd ?? 0),
        });

        return 'ok';
    }

    @Post('/credits-low')
    @HttpCode(HttpStatus.OK)
    async creditsLow(@Body() body: BillingNotificationBody): Promise<string> {
        if (await this.dropsDeleted('credits-low', body.organizationId))
            return 'ok';

        await this.emitBillingNotificationUseCase.execute('credits-low', body);

        void this.telemetry.creditsLow({
            organizationId: body.organizationId,
            teamId: body.teamId,
            balanceUsd: Number(body.balanceUsd ?? 0),
            thresholdUsd: Number(body.thresholdUsd ?? 0),
            exhausted: !!body.exhausted,
        });

        return 'ok';
    }

    private async dropsDeleted(
        event: string,
        organizationId: string | undefined,
    ): Promise<boolean> {
        if (!(await this.deletionGuard?.isDeleting(organizationId))) {
            return false;
        }
        this.logger.log({
            message:
                'Dropped a billing callback of an organization being deleted',
            context: BillingEventsController.name,
            metadata: { event, deletedOrganizationId: organizationId },
        });
        return true;
    }
}
