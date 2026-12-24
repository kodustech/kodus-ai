import { createHash } from 'crypto';

import { Body, Controller, HttpCode, Post, Req } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { APP_FILTER } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import request from 'supertest';

import { ExceptionsFilter } from '@libs/core/infrastructure/filters/exceptions.filter';

import { configureWebhookBodyParsing } from './body-parsing';

@Controller('probe')
class ProbeController {
    @Post()
    @HttpCode(200)
    receive(@Req() req: { rawBody?: Buffer }, @Body() body: unknown) {
        return {
            rawSha256: req.rawBody
                ? createHash('sha256').update(req.rawBody).digest('hex')
                : null,
            body,
        };
    }
}

/**
 * The webhooks service's body parsing on Nest 12's Express adapter, with the
 * global ExceptionsFilter the service registers. Signed callbacks are
 * verified over `req.rawBody`, so it must hold the bytes as sent.
 */
describe('webhooks body parsing (HTTP, Nest 12 Express)', () => {
    let app: NestExpressApplication;

    beforeAll(async () => {
        const moduleRef = await Test.createTestingModule({
            imports: [ConfigModule.forRoot({ ignoreEnvFile: true })],
            controllers: [ProbeController],
            providers: [{ provide: APP_FILTER, useClass: ExceptionsFilter }],
        }).compile();
        app = moduleRef.createNestApplication<NestExpressApplication>();
        configureWebhookBodyParsing(app);
        await app.init();
    });

    afterAll(async () => {
        await app?.close();
    });

    it('keeps the exact bytes of a JSON body on req.rawBody', async () => {
        // Spacing, key order and escapes a re-serialized body would change.
        const raw = '{ "b":1,\n  "a" : "caf\\u00e9 → ok" }';

        const res = await request(app.getHttpServer())
            .post('/probe')
            .set('content-type', 'application/json')
            .send(raw);

        expect(res.status).toBe(200);
        expect(res.body.rawSha256).toBe(
            createHash('sha256').update(raw).digest('hex'),
        );
        expect(res.body.body).toEqual({ b: 1, a: 'café → ok' });
    });

    it('parses a urlencoded body', async () => {
        const res = await request(app.getHttpServer())
            .post('/probe')
            .type('form')
            .send('payload=%7B%22x%22%3A1%7D');

        expect(res.status).toBe(200);
        expect(res.body.body).toEqual({ payload: '{"x":1}' });
    });

    it('answers malformed JSON with a 400 in the API error shape', async () => {
        const res = await request(app.getHttpServer())
            .post('/probe')
            .set('content-type', 'application/json')
            .send('{"a":');

        expect(res.status).toBe(400);
        expect(res.body).toMatchObject({
            statusCode: 400,
            error: 'Bad Request',
            path: '/probe',
        });
    });

    it('answers a body over 25 MB with a 413', async () => {
        const res = await request(app.getHttpServer())
            .post('/probe')
            .set('content-type', 'application/json')
            .send(`{"x":"${'a'.repeat(26 * 1024 * 1024)}"}`);

        expect(res.status).toBe(413);
        expect(res.body.statusCode).toBe(413);
    });
});

describe('webhooks body parsing keeps the received bytes of a form body', () => {
    let app: NestExpressApplication;

    beforeAll(async () => {
        const moduleRef = await Test.createTestingModule({
            imports: [ConfigModule.forRoot({ ignoreEnvFile: true })],
            controllers: [ProbeController],
        }).compile();
        app = moduleRef.createNestApplication<NestExpressApplication>();
        configureWebhookBodyParsing(app);
        await app.init();
    });

    afterAll(async () => {
        await app?.close();
    });

    it('holds the exact bytes of a urlencoded body on req.rawBody', async () => {
        const raw = 'payload=%7B%22x%22%3A1%7D&b=%20%2B+z';

        const res = await request(app.getHttpServer())
            .post('/probe')
            .set('content-type', 'application/x-www-form-urlencoded')
            .send(raw);

        expect(res.status).toBe(200);
        expect(res.body.rawSha256).toBe(
            createHash('sha256').update(raw).digest('hex'),
        );
        expect(res.body.body).toEqual({ payload: '{"x":1}', b: ' + z' });
    });
});
