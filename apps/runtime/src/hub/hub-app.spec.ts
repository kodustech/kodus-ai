import { createServer, request } from 'http';
import { connect, type AddressInfo } from 'net';

import type { INestApplication } from '@nestjs/common';

import type { RuntimeConfig } from '../shared/config';
import { hubRequestPipeline, isInternalRoute, listenRuntimeHub } from './hub-app';

describe('isInternalRoute', () => {
    it.each(['/internal', '/internal/', '/internal/health', '/internal?x=1', '/INTERNAL/claims/x/exec', '/Internal/fleet/hosts'])('%s is internal', (url) => {
        expect(isInternalRoute(url)).toBe(true);
    });

    it.each(['/', '/cells/register', '/health', '/internals', '/x/internal', '//internal/health', undefined])('%s is not', (url) => {
        expect(isInternalRoute(url)).toBe(false);
    });

    // Express routes an absolute-form target (RFC 9112 3.2.2) by its path, so the split must too.
    it.each(['http://hub.example/internal/health', 'HTTP://hub.example/INTERNAL/claims/x/exec', 'https://hub.example:3410/internal?x=1', '/%69nternal/health'])(
        'an absolute-form or encoded target to the internal routes (%s) is internal',
        (url) => {
            expect(isInternalRoute(url)).toBe(true);
        },
    );

    // One malformed escape does not leave the valid ones around it undecoded.
    it.each(['/%69nternal/health%E0', '/%69nternal/x%ZZ'])('an internal target with a broken escape elsewhere (%s) is internal', (url) => {
        expect(isInternalRoute(url)).toBe(true);
    });

    it.each(['http://hub.example/cells/register', 'http://internal/health', '*'])('%s is not', (url) => {
        expect(isInternalRoute(url)).toBe(false);
    });
});

describe('the public listener refuses an internal route before reading its body', () => {
    /** The hub's pre-route pipeline on a real HTTP server whose port is the public one; what the 404 saw of the body. */
    async function serve() {
        const seen: Array<{ parsed: boolean }> = [];
        const steps = hubRequestPipeline(1); // the internal listener is another port
        const server = createServer((req, res) => {
            const end = res.end.bind(res);
            res.end = ((...a: unknown[]) => {
                seen.push({ parsed: (req as { body?: unknown }).body !== undefined });
                return end(...(a as []));
            }) as never;
            const run = (i: number) => (e?: unknown) => {
                if (e) {
                    res.statusCode = 400;
                    return res.end('parse error');
                }
                if (i === steps.length) return res.end('route');
                steps[i](req, res, run(i + 1));
            };
            run(0)();
        });
        await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
        return { seen, port: (server.address() as AddressInfo).port, close: () => new Promise<void>((r) => server.close(() => r())) };
    }
    const post = (port: number, path: string, body: string) =>
        new Promise<number>((resolve, reject) => {
            const req = request({ host: '127.0.0.1', port, path, method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } }, (res) => {
                res.resume();
                resolve(res.statusCode ?? 0);
            });
            req.on('error', reject);
            req.end(body);
        });

    it('a 1 MiB sandbox-op body to the public port is a 404 that never parsed it', async () => {
        const s = await serve();
        try {
            const big = JSON.stringify({ data: 'x'.repeat(1024 * 1024 - 20) });
            expect(await post(s.port, '/internal/claims/c1/sandbox-op', big)).toBe(404);
            expect(s.seen).toEqual([{ parsed: false }]);
            // Malformed JSON is no different: the split answers first, not the parser.
            expect(await post(s.port, '/INTERNAL/claims/c1/sandbox-op', '{not json')).toBe(404);
            // A public route still gets its body parsed.
            expect(await post(s.port, '/cells/register', '{"a":1}')).toBe(200);
            expect(s.seen[2]).toEqual({ parsed: true });
        } finally {
            await s.close();
        }
    });
});

describe('the internal listener reads a step that carries evidence grants', () => {
    /** The pipeline on a server that is the internal listener; the status and whether the body reached the route parsed. */
    async function postInternal(path: string, body: string) {
        let steps: ReturnType<typeof hubRequestPipeline> = [];
        let parsed = false;
        const server = createServer((req, res) => {
            const run = (i: number) => (e?: unknown) => {
                if (e) {
                    res.statusCode = (e as { status?: number }).status ?? 400;
                    return res.end();
                }
                if (i === steps.length) {
                    parsed = (req as { body?: unknown }).body !== undefined;
                    return res.end('route');
                }
                steps[i](req, res, run(i + 1));
            };
            run(0)();
        });
        await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
        const port = (server.address() as AddressInfo).port;
        steps = hubRequestPipeline(port);
        try {
            const status = await new Promise<number>((resolve, reject) => {
                const req = request({ host: '127.0.0.1', port, path, method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } }, (res) => {
                    res.resume();
                    resolve(res.statusCode ?? 0);
                });
                req.on('error', reject);
                req.end(body);
            });
            return { status, parsed };
        } finally {
            await new Promise<void>((r) => server.close(() => r()));
        }
    }

    // An S3 grant signed with an instance role carries its session token in the URL (about 2.5 kB); 32 of them and 10
    // baseline screenshots are past 100 kB. The hub answered 413 and the Run errored with no probe run.
    const grant = { type: 'video', url: `https://bucket.s3.sa-east-1.amazonaws.com/k?X-Amz-Security-Token=${'t'.repeat(4_000)}`, contentType: 'video/webm', maxBytes: 1, expiresAt: '2026-12-09T00:00:00.000Z' };
    const evidence = { capture: ['browser'], uploads: Array.from({ length: 32 }, () => grant), baseline: Array.from({ length: 10 }, (_, i) => ({ step: 0, screenshot: i, url: grant.url })) };

    it.each(['probe', 'exec'])('a %s with the most grants a step can carry is parsed, not refused as too large', async (route) => {
        const body = JSON.stringify({ organizationId: 'o', stepId: 's', evidence });
        expect(Buffer.byteLength(body)).toBeGreaterThan(100 * 1024);
        expect(await postInternal(`/internal/claims/c1/${route}`, body)).toEqual({ status: 200, parsed: true });
    });

    it('any other internal route keeps the 100 kB limit', async () => {
        const body = JSON.stringify({ organizationId: 'o', pad: 'x'.repeat(200 * 1024) });
        expect((await postInternal('/internal/claims/c1/progress', body)).status).toBe(413);
    });
});

describe('the public front behind TCP proxies', () => {
    it('an error on the front after it listens is logged, not an uncaught exception that ends the hub', async () => {
        const app = createServer((_req, res) => res.end('ok'));
        const fake = {
            listen: (port: number, host: string) => new Promise<void>((r) => app.listen(port, host, () => r())),
            getHttpServer: () => app,
            getHttpAdapter: () => ({ getInstance: () => (_req: unknown, res: { end: (s: string) => void }) => res.end('internal') }),
            close: () => new Promise<void>((r) => app.close(() => r())),
        } as unknown as INestApplication;
        const config = { proxyProtocolFrom: ['192.0.2.1'], hubPort: 0, internalPort: 0, testOnlyPlaintext: true } as unknown as RuntimeConfig;
        const written: string[] = [];
        const spy = jest.spyOn(process.stdout, 'write').mockImplementation(((line: string) => (written.push(String(line)), true)) as never);
        const hub = await listenRuntimeHub(fake, config, '127.0.0.1');
        try {
            expect(hub.front).toBeDefined();
            expect(() => hub.front!.emit('error', new Error('accept EMFILE'))).not.toThrow();
            expect(() => hub.internal.emit('error', new Error('accept EMFILE'))).not.toThrow();
            expect(written.join('')).toContain('accept EMFILE');
            // Still serving: a peer that is not a proxy connects as before.
            const port = (hub.front!.address() as AddressInfo).port;
            await new Promise<void>((resolve, reject) => connect(port, '127.0.0.1', function (this: ReturnType<typeof connect>) { this.end(); resolve(); }).on('error', reject));
        } finally {
            spy.mockRestore();
            await hub.close();
            await (fake as unknown as { close: () => Promise<void> }).close();
        }
    });
});
