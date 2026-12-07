import { createServer, request } from 'http';
import type { AddressInfo } from 'net';

import { hubRequestPipeline, isInternalRoute } from './hub-app';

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

