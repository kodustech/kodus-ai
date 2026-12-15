import { createHmac } from 'crypto';
import { HttpStatus } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import request from 'supertest';

import { configureWebhookBodyParsing } from '../body-parsing';

import {
    GithubMarketplaceController,
    MARKETPLACE_SECRET_ENV,
} from './githubMarketplace.controller';

const log = jest.fn();
const error = jest.fn();
jest.mock('@libs/core/log/logger', () => ({
    createLogger: () => ({
        log: (...a: unknown[]) => log(...a),
        warn: jest.fn(),
        error: (...a: unknown[]) => error(...a),
        debug: jest.fn(),
    }),
}));

const SECRET = 'marketplace-secret';

const purchase = {
    action: 'purchased',
    effective_date: '2026-12-15T00:00:00+00:00',
    sender: { login: 'octocat' },
    marketplace_purchase: {
        account: {
            id: 42,
            login: 'acme',
            type: 'Organization',
            organization_billing_email: 'billing@acme.test',
        },
        billing_cycle: 'monthly',
        unit_count: 1,
        on_free_trial: false,
        plan: { id: 7, name: 'Free', price_model: 'FREE' },
    },
};

const signed = (body: object, secret = SECRET) => {
    const rawBody = Buffer.from(JSON.stringify(body));
    return {
        rawBody,
        signature:
            'sha256=' +
            createHmac('sha256', secret).update(rawBody).digest('hex'),
    };
};

const makeReq = (
    body: object,
    headers: Record<string, string>,
    rawBody?: Buffer,
): any => ({ body, rawBody, headers });

const makeRes = () => {
    const res: any = {};
    res.status = jest.fn().mockReturnValue(res);
    res.send = jest.fn().mockReturnValue(res);
    return res;
};

const controllerWith = (secret: string | undefined) =>
    new GithubMarketplaceController({
        get: (key: string) =>
            key === MARKETPLACE_SECRET_ENV ? secret : undefined,
    } as unknown as ConfigService);

describe('GithubMarketplaceController', () => {
    beforeEach(() => {
        log.mockClear();
        error.mockClear();
    });

    it('logs a signed marketplace_purchase without the billing email and answers 200', () => {
        const { rawBody, signature } = signed(purchase);
        const res = makeRes();

        controllerWith(SECRET).handleWebhook(
            makeReq(
                purchase,
                {
                    'x-github-event': 'marketplace_purchase',
                    'x-github-delivery': 'd-1',
                    'x-hub-signature-256': signature,
                },
                rawBody,
            ),
            res,
        );

        expect(res.status).toHaveBeenCalledWith(HttpStatus.OK);
        expect(log).toHaveBeenCalledTimes(1);
        const entry = log.mock.calls[0][0];
        expect(entry.metadata).toEqual({
            deliveryId: 'd-1',
            action: 'purchased',
            effectiveDate: '2026-12-15T00:00:00+00:00',
            accountId: 42,
            accountLogin: 'acme',
            accountType: 'Organization',
            planId: 7,
            planName: 'Free',
            priceModel: 'FREE',
            billingCycle: 'monthly',
            unitCount: 1,
            onFreeTrial: false,
            sender: 'octocat',
        });
        expect(JSON.stringify(entry)).not.toContain('billing@acme.test');
    });

    it('answers 200 to ping without logging a purchase', () => {
        const body = { zen: 'Keep it logically awesome.' };
        const { rawBody, signature } = signed(body);
        const res = makeRes();

        controllerWith(SECRET).handleWebhook(
            makeReq(
                body,
                { 'x-github-event': 'ping', 'x-hub-signature-256': signature },
                rawBody,
            ),
            res,
        );

        expect(res.status).toHaveBeenCalledWith(HttpStatus.OK);
        expect(log).not.toHaveBeenCalled();
    });

    it("accepts GitHub's published test vector", () => {
        // docs.github.com/en/webhooks/using-webhooks/validating-webhook-deliveries
        const res = makeRes();

        controllerWith("It's a Secret to Everybody").handleWebhook(
            makeReq(
                {},
                {
                    'x-github-event': 'ping',
                    'x-hub-signature-256':
                        'sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17',
                },
                Buffer.from('Hello, World!'),
            ),
            res,
        );

        expect(res.status).toHaveBeenCalledWith(HttpStatus.OK);
    });

    it('rejects a body signed with another secret', () => {
        const { rawBody, signature } = signed(purchase, 'other-secret');
        const res = makeRes();

        controllerWith(SECRET).handleWebhook(
            makeReq(
                purchase,
                {
                    'x-github-event': 'marketplace_purchase',
                    'x-hub-signature-256': signature,
                },
                rawBody,
            ),
            res,
        );

        expect(res.status).toHaveBeenCalledWith(HttpStatus.UNAUTHORIZED);
        expect(log).not.toHaveBeenCalled();
    });

    it('rejects a body changed after signing', () => {
        const { signature } = signed(purchase);
        const tampered = { ...purchase, action: 'cancelled' };
        const res = makeRes();

        controllerWith(SECRET).handleWebhook(
            makeReq(
                tampered,
                {
                    'x-github-event': 'marketplace_purchase',
                    'x-hub-signature-256': signature,
                },
                Buffer.from(JSON.stringify(tampered)),
            ),
            res,
        );

        expect(res.status).toHaveBeenCalledWith(HttpStatus.UNAUTHORIZED);
    });

    it('rejects a request with no signature or no raw body', () => {
        const { rawBody, signature } = signed(purchase);

        const noSig = makeRes();
        controllerWith(SECRET).handleWebhook(
            makeReq(
                purchase,
                { 'x-github-event': 'marketplace_purchase' },
                rawBody,
            ),
            noSig,
        );
        expect(noSig.status).toHaveBeenCalledWith(HttpStatus.UNAUTHORIZED);

        const noRaw = makeRes();
        controllerWith(SECRET).handleWebhook(
            makeReq(purchase, {
                'x-github-event': 'marketplace_purchase',
                'x-hub-signature-256': signature,
            }),
            noRaw,
        );
        expect(noRaw.status).toHaveBeenCalledWith(HttpStatus.UNAUTHORIZED);
    });

    it('refuses every delivery when the secret is not configured', () => {
        const { rawBody, signature } = signed(purchase);
        const res = makeRes();

        controllerWith(undefined).handleWebhook(
            makeReq(
                purchase,
                {
                    'x-github-event': 'marketplace_purchase',
                    'x-hub-signature-256': signature,
                },
                rawBody,
            ),
            res,
        );

        expect(res.status).toHaveBeenCalledWith(
            HttpStatus.INTERNAL_SERVER_ERROR,
        );
        expect(error).toHaveBeenCalled();
    });
});

/**
 * Over HTTP with the service's own body parsing: the HMAC must cover the
 * bytes GitHub sent, which only `configureWebhookBodyParsing` keeps.
 */
describe('GithubMarketplaceController (HTTP)', () => {
    let app: NestExpressApplication;

    beforeAll(async () => {
        process.env[MARKETPLACE_SECRET_ENV] = SECRET;
        const moduleRef = await Test.createTestingModule({
            imports: [ConfigModule.forRoot({ ignoreEnvFile: true })],
            controllers: [GithubMarketplaceController],
        }).compile();
        app = moduleRef.createNestApplication<NestExpressApplication>();
        configureWebhookBodyParsing(app);
        await app.init();
    });

    afterAll(async () => {
        delete process.env[MARKETPLACE_SECRET_ENV];
        await app?.close();
    });

    // Spacing and key order a re-serialized body would not reproduce.
    const raw =
        '{ "action":"purchased",\n  "marketplace_purchase" : { "account": {"id": 42, "login": "acme"} } }';
    const signature =
        'sha256=' + createHmac('sha256', SECRET).update(raw).digest('hex');

    it('accepts a signed delivery on POST /github/marketplace/webhook', async () => {
        const res = await request(app.getHttpServer())
            .post('/github/marketplace/webhook')
            .set('content-type', 'application/json')
            .set('x-github-event', 'marketplace_purchase')
            .set('x-hub-signature-256', signature)
            .send(raw);

        expect(res.status).toBe(200);
    });

    it('answers 401 to the same body with a wrong signature', async () => {
        const res = await request(app.getHttpServer())
            .post('/github/marketplace/webhook')
            .set('content-type', 'application/json')
            .set('x-github-event', 'marketplace_purchase')
            .set('x-hub-signature-256', 'sha256=' + '0'.repeat(64))
            .send(raw);

        expect(res.status).toBe(401);
    });
});
