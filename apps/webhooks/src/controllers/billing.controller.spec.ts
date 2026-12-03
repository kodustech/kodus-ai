import { createHmac } from 'crypto';
import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { HttpStatus } from '@nestjs/common';
import { Response } from 'express';

import { OrganizationDeletionGuard } from '@libs/core/infrastructure/organization-deletion/organization-deletion.guard';
import { NotificationService } from '@libs/notifications/application/notification.service';
import { NotificationEvent } from '@libs/notifications/domain/catalog/events';
import { TelemetryService } from '@libs/telemetry/application/services/telemetry.service';

import { BillingController } from './billing.controller';

jest.mock('@libs/core/log/logger', () => ({
    createLogger: () => ({
        log: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
        debug: jest.fn(),
    }),
}));

const SECRET = 'test-shared-secret';

const sign = (body: object): { rawBody: Buffer; signature: string } => {
    const rawBody = Buffer.from(JSON.stringify(body));
    const signature = createHmac('sha256', SECRET)
        .update(rawBody)
        .digest('hex');
    return { rawBody, signature };
};

const makeReq = (
    body: object,
    signature: string | undefined,
    rawBody: Buffer | undefined = Buffer.from(JSON.stringify(body)),
): any => ({
    body,
    rawBody,
    headers: signature ? { 'x-kodus-signature': signature } : {},
});

const makeRes = (): jest.Mocked<Pick<Response, 'status' | 'send' | 'json'>> => {
    const res: any = {};
    res.status = jest.fn().mockReturnValue(res);
    res.send = jest.fn().mockReturnValue(res);
    res.json = jest.fn().mockReturnValue(res);
    return res;
};

describe('BillingController', () => {
    let controller: BillingController;
    let module: TestingModule;
    let notify: jest.Mocked<Pick<NotificationService, 'emit'>>;
    let config: jest.Mocked<Pick<ConfigService, 'get'>>;
    let telemetry: jest.Mocked<
        Pick<
            TelemetryService,
            | 'paymentFailed'
            | 'trialExpiring'
            | 'planChanged'
            | 'creditsPurchased'
            | 'creditsLow'
        >
    >;

    beforeEach(async () => {
        notify = { emit: jest.fn().mockResolvedValue(undefined) };
        telemetry = {
            paymentFailed: jest.fn().mockResolvedValue(undefined),
            trialExpiring: jest.fn().mockResolvedValue(undefined),
            planChanged: jest.fn().mockResolvedValue(undefined),
            creditsPurchased: jest.fn().mockResolvedValue(undefined),
            creditsLow: jest.fn().mockResolvedValue(undefined),
        };
        config = {
            get: jest
                .fn()
                .mockImplementation((key: string) =>
                    key === 'API_BILLING_WEBHOOK_SECRET' ? SECRET : undefined,
                ),
        };

        module = await Test.createTestingModule({
            controllers: [BillingController],
            providers: [
                { provide: NotificationService, useValue: notify },
                { provide: TelemetryService, useValue: telemetry },
                { provide: ConfigService, useValue: config },
                {
                    provide: OrganizationDeletionGuard,
                    useValue: {
                        isDeleting: jest.fn(
                            async (id?: string) => id === 'org-gone',
                        ),
                    },
                },
            ],
        }).compile();

        controller = module.get(BillingController);
    });

    describe('signature verification', () => {
        it('rejects requests missing the signature header (401)', async () => {
            const res = makeRes();
            await controller.paymentFailed(
                makeReq(
                    {
                        organizationId: 'org-1',
                        amount: 2400,
                        currency: 'usd',
                        failureReason: 'declined',
                    },
                    undefined,
                ),
                res as unknown as Response,
            );

            expect(res.status).toHaveBeenCalledWith(HttpStatus.UNAUTHORIZED);
            expect(notify.emit).not.toHaveBeenCalled();
        });

        it('rejects requests with an invalid signature (401)', async () => {
            const res = makeRes();
            await controller.paymentFailed(
                makeReq(
                    {
                        organizationId: 'org-1',
                        amount: 2400,
                        currency: 'usd',
                        failureReason: 'declined',
                    },
                    'deadbeef',
                ),
                res as unknown as Response,
            );

            expect(res.status).toHaveBeenCalledWith(HttpStatus.UNAUTHORIZED);
            expect(notify.emit).not.toHaveBeenCalled();
        });

        it('rejects when the secret env var is missing (500)', async () => {
            config.get.mockReturnValue(undefined as any);
            const body = { organizationId: 'org-1' };
            const { signature, rawBody } = sign(body);
            const res = makeRes();

            await controller.paymentFailed(
                makeReq(body, signature, rawBody),
                res as unknown as Response,
            );

            expect(res.status).toHaveBeenCalledWith(
                HttpStatus.INTERNAL_SERVER_ERROR,
            );
            expect(notify.emit).not.toHaveBeenCalled();
        });
    });

    describe('an organization being deleted', () => {
        it.each([
            'paymentFailed',
            'trialExpiring',
            'planChanged',
            'creditsPurchased',
            'creditsLow',
        ] as const)(
            '%s is acked and dropped, with no notification or telemetry',
            async (handler) => {
                const body = { organizationId: 'org-gone', teamId: 'team-1' };
                const { signature, rawBody } = sign(body);
                const res = makeRes();

                await controller[handler](
                    makeReq(body, signature, rawBody),
                    res as unknown as Response,
                );

                expect(res.status).toHaveBeenCalledWith(HttpStatus.OK);
                expect(notify.emit).not.toHaveBeenCalled();
                for (const emit of Object.values(telemetry)) {
                    expect(emit).not.toHaveBeenCalled();
                }
            },
        );

        it('still refuses an unsigned call for it (401)', async () => {
            const res = makeRes();
            await controller.planChanged(
                makeReq({ organizationId: 'org-gone' }, undefined),
                res as unknown as Response,
            );
            expect(res.status).toHaveBeenCalledWith(HttpStatus.UNAUTHORIZED);
        });
    });

    describe('payment-failed', () => {
        it('emits billing.payment_failed with role:OWNER + role:BILLING_MANAGER on a valid request', async () => {
            const body = {
                organizationId: 'org-1',
                amount: 2400,
                currency: 'usd',
                failureReason: 'Card declined: insufficient funds',
                nextRetryAt: '2026-03-05T00:00:00Z',
                updatePaymentUrl: 'https://app.kodus.io/billing',
            };
            const { signature, rawBody } = sign(body);
            const res = makeRes();

            await controller.paymentFailed(
                makeReq(body, signature, rawBody),
                res as unknown as Response,
            );

            expect(res.status).toHaveBeenCalledWith(HttpStatus.OK);
            expect(notify.emit).toHaveBeenCalledWith({
                event: NotificationEvent.BILLING_PAYMENT_FAILED,
                payload: {
                    amount: 2400,
                    currency: 'usd',
                    failureReason: 'Card declined: insufficient funds',
                    nextRetryAt: '2026-03-05T00:00:00Z',
                    updatePaymentUrl: 'https://app.kodus.io/billing',
                },
                organizationId: 'org-1',
            });
        });

        it('rejects when organizationId is missing (400)', async () => {
            const body = {
                amount: 2400,
                currency: 'usd',
                failureReason: 'declined',
            };
            const { signature, rawBody } = sign(body);
            const res = makeRes();

            await controller.paymentFailed(
                makeReq(body, signature, rawBody),
                res as unknown as Response,
            );

            expect(res.status).toHaveBeenCalledWith(HttpStatus.BAD_REQUEST);
            expect(notify.emit).not.toHaveBeenCalled();
        });

        it('still returns 200 when notification emit throws (additive, fail-silent)', async () => {
            notify.emit.mockRejectedValueOnce(new Error('outbox down'));
            const body = {
                organizationId: 'org-1',
                amount: 2400,
                currency: 'usd',
                failureReason: 'declined',
            };
            const { signature, rawBody } = sign(body);
            const res = makeRes();

            await controller.paymentFailed(
                makeReq(body, signature, rawBody),
                res as unknown as Response,
            );

            // 200 so the billing service doesn't think we rejected the
            // webhook and retry forever.
            expect(res.status).toHaveBeenCalledWith(HttpStatus.OK);
        });
    });

    describe('trial-expiring', () => {
        it('emits billing.trial_expiring with role:OWNER + role:BILLING_MANAGER', async () => {
            const body = {
                organizationId: 'org-1',
                trialEndsAt: '2026-03-12T00:00:00Z',
                daysRemaining: 7,
                upgradeUrl: 'https://app.kodus.io/billing',
            };
            const { signature, rawBody } = sign(body);
            const res = makeRes();

            await controller.trialExpiring(
                makeReq(body, signature, rawBody),
                res as unknown as Response,
            );

            expect(res.status).toHaveBeenCalledWith(HttpStatus.OK);
            expect(notify.emit).toHaveBeenCalledWith({
                event: NotificationEvent.BILLING_TRIAL_EXPIRING,
                payload: {
                    trialEndsAt: '2026-03-12T00:00:00Z',
                    daysRemaining: 7,
                    upgradeUrl: 'https://app.kodus.io/billing',
                },
                organizationId: 'org-1',
            });
        });
    });

    describe('plan-changed', () => {
        it('acknowledges a signed request with 200 and emits nothing', async () => {
            const body = { organizationId: 'org-1', planType: 'teams_byok' };
            const { signature, rawBody } = sign(body);
            const res = makeRes();

            await controller.planChanged(
                makeReq(body, signature, rawBody),
                res as unknown as Response,
            );

            expect(res.status).toHaveBeenCalledWith(HttpStatus.OK);
            expect(notify.emit).not.toHaveBeenCalled();
        });

        it('rejects an unsigned request (401) and a missing org (400)', async () => {
            const unsigned = makeRes();
            await controller.planChanged(
                makeReq({ organizationId: 'org-1' }, undefined),
                unsigned as unknown as Response,
            );
            expect(unsigned.status).toHaveBeenCalledWith(
                HttpStatus.UNAUTHORIZED,
            );

            const body = { planType: 'free' };
            const { signature, rawBody } = sign(body);
            const noOrg = makeRes();
            await controller.planChanged(
                makeReq(body, signature, rawBody),
                noOrg as unknown as Response,
            );
            expect(noOrg.status).toHaveBeenCalledWith(HttpStatus.BAD_REQUEST);
        });
    });

    describe('prepaid credits webhooks', () => {
        it('credits-purchased → CREDITS_PURCHASED with the amounts', async () => {
            const body = {
                organizationId: 'org-1',
                teamId: 't',
                creditUsd: 100,
                balanceUsd: 142.5,
            };
            const { signature, rawBody } = sign(body);
            const res = makeRes();

            await controller.creditsPurchased(
                makeReq(body, signature, rawBody),
                res as unknown as Response,
            );

            expect(res.status).toHaveBeenCalledWith(HttpStatus.OK);
            expect(notify.emit).toHaveBeenCalledWith({
                event: NotificationEvent.CREDITS_PURCHASED,
                payload: { creditUsd: 100, balanceUsd: 142.5 },
                organizationId: 'org-1',
            });
        });

        it('credits-low (not exhausted) → CREDITS_LOW with threshold + top-up link', async () => {
            const body = {
                organizationId: 'org-1',
                balanceUsd: 4.2,
                thresholdUsd: 5,
                exhausted: false,
            };
            const { signature, rawBody } = sign(body);
            const res = makeRes();

            await controller.creditsLow(
                makeReq(body, signature, rawBody),
                res as unknown as Response,
            );

            expect(res.status).toHaveBeenCalledWith(HttpStatus.OK);
            expect(notify.emit).toHaveBeenCalledWith({
                event: NotificationEvent.CREDITS_LOW,
                payload: expect.objectContaining({
                    balanceUsd: 4.2,
                    thresholdUsd: 5,
                    topUpUrl: expect.stringContaining('/byok#kodus'),
                }),
                organizationId: 'org-1',
            });
        });

        it('credits-low with exhausted=true → CREDITS_EXHAUSTED (critical, sticky)', async () => {
            const body = {
                organizationId: 'org-1',
                balanceUsd: -0.3,
                thresholdUsd: 5,
                exhausted: true,
            };
            const { signature, rawBody } = sign(body);
            const res = makeRes();

            await controller.creditsLow(
                makeReq(body, signature, rawBody),
                res as unknown as Response,
            );

            expect(notify.emit).toHaveBeenCalledWith({
                event: NotificationEvent.CREDITS_EXHAUSTED,
                payload: expect.objectContaining({ balanceUsd: -0.3 }),
                organizationId: 'org-1',
            });
        });

        it('rejects an unsigned credits webhook (401) and a missing org (400)', async () => {
            const res1 = makeRes();
            await controller.creditsLow(
                makeReq({ organizationId: 'org-1', balanceUsd: 0 }, undefined),
                res1 as unknown as Response,
            );
            expect(res1.status).toHaveBeenCalledWith(HttpStatus.UNAUTHORIZED);

            const body = { balanceUsd: 0 };
            const { signature, rawBody } = sign(body);
            const res2 = makeRes();
            await controller.creditsPurchased(
                makeReq(body, signature, rawBody),
                res2 as unknown as Response,
            );
            expect(res2.status).toHaveBeenCalledWith(HttpStatus.BAD_REQUEST);
            expect(notify.emit).not.toHaveBeenCalled();
        });
    });

    describe('product telemetry', () => {
        // The rules sync this used to run alongside now lives in the API's
        // BillingEventsController (#2007); this path only acknowledges, and the
        // conversion event still has to leave.
        it('plan-changed emits plan_changed on the acknowledge-only path', async () => {
            const body = {
                organizationId: 'org-9',
                teamId: 'team-9',
                planType: 'teams_byok',
                subscriptionStatus: 'active',
            };
            const { rawBody, signature } = sign(body);
            const res = makeRes();

            await controller.planChanged(
                makeReq(body, signature, rawBody),
                res as unknown as Response,
            );

            expect(telemetry.planChanged).toHaveBeenCalledWith({
                organizationId: 'org-9',
                teamId: 'team-9',
                planType: 'teams_byok',
                subscriptionStatus: 'active',
            });
            expect(res.status).toHaveBeenCalledWith(HttpStatus.OK);
        });

        it('credits-low forwards the exhausted flag so the two events can be told apart', async () => {
            const body = {
                organizationId: 'org-9',
                balanceUsd: 0,
                thresholdUsd: 5,
                exhausted: true,
            };
            const { rawBody, signature } = sign(body);
            const res = makeRes();

            await controller.creditsLow(
                makeReq(body, signature, rawBody),
                res as unknown as Response,
            );

            expect(telemetry.creditsLow).toHaveBeenCalledWith(
                expect.objectContaining({
                    organizationId: 'org-9',
                    balanceUsd: 0,
                    thresholdUsd: 5,
                    exhausted: true,
                }),
            );
        });

        it('does not emit telemetry for an unsigned webhook', async () => {
            const res = makeRes();

            await controller.paymentFailed(
                makeReq({ organizationId: 'org-9' }, undefined),
                res as unknown as Response,
            );

            expect(telemetry.paymentFailed).not.toHaveBeenCalled();
            expect(res.status).toHaveBeenCalledWith(HttpStatus.UNAUTHORIZED);
        });
    });
});
