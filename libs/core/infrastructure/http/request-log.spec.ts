import { readFileSync } from 'fs';
import { request, Server } from 'http';
import { AddressInfo } from 'net';
import { join } from 'path';

import express from 'express';

import { redactCredentialParams, requestLogger } from './request-log';

describe('request log', () => {
    describe('redactCredentialParams', () => {
        it('masks the value of credential query parameters', () => {
            const line = redactCredentialParams(
                'POST /azure-repos/webhook?token=v2.abc.def&team=t-1 5 KB',
            );

            expect(line).toBe(
                'POST /azure-repos/webhook?token=[REDACTED]&team=t-1 5 KB',
            );
        });

        it.each([
            'access_token',
            'refresh_token',
            'client_secret',
            'password',
            'signature',
            'api_key',
            'apiKey',
            'key',
            'code',
            'sig',
        ])('masks %s', (name) => {
            expect(redactCredentialParams(`GET /x?a=1&${name}=s3cr3t`)).toBe(
                `GET /x?a=1&${name}=[REDACTED]`,
            );
        });

        it('keeps every other parameter and a line without a query', () => {
            expect(
                redactCredentialParams('GET /x?teamId=1&page=2&state=open'),
            ).toBe('GET /x?teamId=1&page=2&state=open');
            expect(redactCredentialParams('GET /health 200')).toBe(
                'GET /health 200',
            );
        });
    });

    describe('requestLogger', () => {
        let server: Server;
        const lines: string[] = [];

        beforeAll(async () => {
            const app = express();
            app.use(requestLogger((line) => lines.push(line)));
            app.post('/azure-repos/webhook', (_req, res) => res.send('ok'));
            server = await new Promise<Server>((resolve) => {
                const s = app.listen(0, () => resolve(s));
            });
        });

        afterAll(() => new Promise((resolve) => server.close(resolve)));

        it('logs the request and its response without the token value', async () => {
            const { port } = server.address() as AddressInfo;
            await new Promise<void>((resolve, reject) => {
                const req = request(
                    {
                        port,
                        method: 'POST',
                        path: '/azure-repos/webhook?token=v2.repo-secret.tag&team=t-1',
                    },
                    (res) => {
                        res.resume();
                        res.on('end', () => resolve());
                    },
                );
                req.on('error', reject);
                req.end();
            });
            await new Promise((resolve) => setImmediate(resolve));

            const log = lines.join('\n');
            expect(log).toContain(
                '/azure-repos/webhook?token=[REDACTED]&team=t-1',
            );
            expect(log).toContain('200');
            expect(log).not.toContain('repo-secret');
        });
    });

    it.each(['apps/api/src/main.ts', 'apps/webhooks/src/main.ts'])(
        '%s logs requests through requestLogger',
        (file) => {
            const source = readFileSync(
                join(__dirname, '../../../..', file),
                'utf8',
            );

            expect(source).toContain('app.use(requestLogger())');
            expect(source).not.toMatch(/app\.use\(volleyball\)/);
        },
    );
});
