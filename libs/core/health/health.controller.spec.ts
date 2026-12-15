import { INestApplication } from '@nestjs/common';
import { getConnectionToken } from '@nestjs/mongoose';
import { Test } from '@nestjs/testing';
import { getDataSourceToken } from '@nestjs/typeorm';
import request from 'supertest';

import { HealthModule } from './health.module';

/**
 * The health routes over HTTP with the real Terminus indicators and fake
 * database handles. Terminus 12 no longer throws a HealthCheckError for a
 * failed ping: the check resolves `down` with a message, and the routes must
 * still answer 503 for it.
 */
describe('HealthController (HTTP, Terminus 12)', () => {
    let app: INestApplication;
    const postgres = {
        options: { type: 'postgres' },
        query: jest.fn(),
    };
    const mongo = {
        readyState: 1,
        db: { command: jest.fn() },
    };

    beforeAll(async () => {
        const moduleRef = await Test.createTestingModule({
            imports: [HealthModule],
            providers: [
                { provide: getDataSourceToken(), useValue: postgres },
                { provide: getConnectionToken(), useValue: mongo },
            ],
        }).compile();
        app = moduleRef.createNestApplication();
        await app.init();
    });

    afterAll(async () => {
        await app?.close();
    });

    beforeEach(() => {
        process.env.API_NODE_ENV = 'test';
        postgres.query.mockReset().mockResolvedValue([{ '?column?': 1 }]);
        mongo.db.command.mockReset().mockResolvedValue({ ok: 1 });
        mongo.readyState = 1;
    });

    it('answers 200 when both databases answer', async () => {
        const res = await request(app.getHttpServer()).get('/health');

        expect(res.status).toBe(200);
        expect(res.body.status).toBe('ok');
        expect(res.body.details.database.status).toBe('up');
        expect(res.body.details.database.postgres.status).toBe('up');
        expect(res.body.details.database.mongodb.status).toBe('up');
        expect(res.body.details.application.status).toBe('up');
        expect(postgres.query).toHaveBeenCalledWith('SELECT 1');
        expect(mongo.db.command).toHaveBeenCalledWith({ ping: 1 });
    });

    it('answers 503 and says which database failed, without the driver error', async () => {
        postgres.query.mockRejectedValue(
            Object.assign(
                new Error(
                    'password authentication failed for user "kodus_app" at 10.0.3.15:5432',
                ),
                { code: '28P01' },
            ),
        );

        const res = await request(app.getHttpServer()).get('/health/ready');

        expect(res.status).toBe(503);
        expect(res.body.status).toBe('error');
        expect(res.body.details.database.status).toBe('down');
        expect(res.body.details.database.postgres).toMatchObject({
            status: 'down',
            message: 'postgres is not available',
        });
        expect(res.body.details.database.postgres.code).toBeUndefined();
        expect(JSON.stringify(res.body)).not.toMatch(
            /kodus_app|10\.0\.3\.15|28P01/,
        );
        expect(res.body.details.database.mongodb.status).toBe('up');
    });

    it('answers 503 when Mongo is disconnected', async () => {
        mongo.readyState = 0;

        const res = await request(app.getHttpServer()).get('/health');

        expect(res.status).toBe(503);
        expect(res.body.details.database.mongodb.status).toBe('down');
        expect(mongo.db.command).not.toHaveBeenCalled();
    });

    it('pings both databases at once, so the check takes one timeout', async () => {
        const slow = () => new Promise((r) => setTimeout(r, 300));
        postgres.query.mockImplementation(slow);
        mongo.db.command.mockImplementation(slow);

        const started = Date.now();
        const res = await request(app.getHttpServer()).get('/health');

        expect(res.status).toBe(200);
        expect(Date.now() - started).toBeLessThan(550);
    });

    describe('/health/serving (Postgres only)', () => {
        it('answers 200 when Postgres answers, even with Mongo down', async () => {
            mongo.readyState = 0;

            const res = await request(app.getHttpServer()).get(
                '/health/serving',
            );

            expect(res.status).toBe(200);
            expect(res.body.details.postgres.status).toBe('up');
        });

        it('answers 503 when Postgres does not answer in time', async () => {
            postgres.query.mockImplementation(
                () => new Promise((r) => setTimeout(r, 10_000).unref()),
            );

            const started = Date.now();
            const res = await request(app.getHttpServer()).get(
                '/health/serving',
            );

            expect(res.status).toBe(503);
            expect(res.body.details.postgres.status).toBe('down');
            // SERVING_CHECK_TIMEOUT_MS is 3 s.
            expect(Date.now() - started).toBeLessThan(4_500);
        });
    });

    it('answers liveness without touching a database', async () => {
        const res = await request(app.getHttpServer()).get('/health/live');

        expect(res.status).toBe(200);
        expect(postgres.query).not.toHaveBeenCalled();
        expect(mongo.db.command).not.toHaveBeenCalled();
    });
});
