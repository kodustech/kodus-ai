import { createHmac, timingSafeEqual } from 'crypto';

import { createLogger } from '@libs/core/log/logger';
import { Controller, HttpStatus, Post, Req, Res } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Request, Response } from 'express';

import { Public } from '@libs/identity/infrastructure/adapters/services/auth/public.decorator';

/** `rawBody` is captured by `configureWebhookBodyParsing` (body-parsing.ts). */
type WebhookRequest = Request & { rawBody?: Buffer };

export const MARKETPLACE_SECRET_ENV = 'API_GITHUB_MARKETPLACE_WEBHOOK_SECRET';
const SIGNATURE_HEADER = 'x-hub-signature-256';
const SIGNATURE_PREFIX = 'sha256=';

interface MarketplacePurchaseBody {
    action?: string;
    effective_date?: string;
    sender?: { login?: string };
    marketplace_purchase?: {
        account?: { id?: number; login?: string; type?: string };
        billing_cycle?: string;
        unit_count?: number;
        on_free_trial?: boolean;
        plan?: { id?: number; name?: string; price_model?: string };
    };
}

/**
 * Receives the webhook of the kody-ai listing on GitHub Marketplace.
 *
 * GitHub requires every listing, free ones included, to point this webhook
 * at an active URL; it is configured on the listing page, not in the App
 * settings, so it carries its own secret. The listing has only a free plan,
 * which links to the normal sign-up, so a purchase changes nothing in Kodus:
 * each event is verified and logged, and the answer is 200. GitHub does not
 * redeliver a failed delivery, so nothing here may throw after verification.
 *
 * The path contains "webhook" so the ALB sends it to this service.
 */
@Public()
@Controller('github/marketplace')
export class GithubMarketplaceController {
    private readonly logger = createLogger(GithubMarketplaceController.name);

    constructor(private readonly configService: ConfigService) {}

    @Post('/webhook')
    handleWebhook(@Req() req: WebhookRequest, @Res() res: Response): Response {
        const verification = this.verifySignature(req);
        if (verification.status !== 'ok') {
            return res.status(verification.status).send(verification.reason);
        }

        const event = req.headers['x-github-event'] as string | undefined;
        if (event !== 'marketplace_purchase') {
            // `ping` is sent when the webhook is saved.
            return res.status(HttpStatus.OK).send('ok');
        }

        const body = (req.body ?? {}) as MarketplacePurchaseBody;
        const purchase = body.marketplace_purchase;
        // The account's billing email is in the payload and stays out of logs.
        this.logger.log({
            message: `GitHub Marketplace ${body.action ?? 'unknown'} for ${purchase?.account?.login ?? 'unknown account'}`,
            context: GithubMarketplaceController.name,
            metadata: {
                deliveryId: req.headers['x-github-delivery'],
                action: body.action,
                effectiveDate: body.effective_date,
                accountId: purchase?.account?.id,
                accountLogin: purchase?.account?.login,
                accountType: purchase?.account?.type,
                planId: purchase?.plan?.id,
                planName: purchase?.plan?.name,
                priceModel: purchase?.plan?.price_model,
                billingCycle: purchase?.billing_cycle,
                unitCount: purchase?.unit_count,
                onFreeTrial: purchase?.on_free_trial,
                sender: body.sender?.login,
            },
        });

        return res.status(HttpStatus.OK).send('ok');
    }

    private verifySignature(
        req: WebhookRequest,
    ): { status: 'ok' } | { status: HttpStatus; reason: string } {
        const secret = this.configService.get<string>(MARKETPLACE_SECRET_ENV);
        if (!secret) {
            this.logger.error({
                message: `${MARKETPLACE_SECRET_ENV} is not configured — refusing GitHub Marketplace webhook`,
                context: GithubMarketplaceController.name,
            });
            return {
                status: HttpStatus.INTERNAL_SERVER_ERROR,
                reason: 'Webhook secret not configured',
            };
        }

        const provided = req.headers[SIGNATURE_HEADER] as string | undefined;
        if (!provided?.startsWith(SIGNATURE_PREFIX) || !req.rawBody) {
            return {
                status: HttpStatus.UNAUTHORIZED,
                reason: 'Missing signature',
            };
        }

        const expected =
            SIGNATURE_PREFIX +
            createHmac('sha256', secret).update(req.rawBody).digest('hex');
        const a = Buffer.from(provided);
        const b = Buffer.from(expected);
        if (a.length !== b.length || !timingSafeEqual(a, b)) {
            return {
                status: HttpStatus.UNAUTHORIZED,
                reason: 'Invalid signature',
            };
        }

        return { status: 'ok' };
    }
}
