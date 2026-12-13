/**
 * Runs the real Sentry 11 SDK through `setupSentry` and captures an error from
 * inside an Express request, the way `exceptions.filter.ts` does. Sentry 11's
 * default `dataCollection` attaches request bodies, cookies and the client IP
 * to such an event; this pins that ours keeps the v10 shape (method, URL,
 * non-sensitive headers) and nothing that can carry a secret.
 *
 * Only the transport is replaced, so every integration and filter runs as in
 * production.
 */
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';

const mockEvents: Array<Record<string, any>> = [];

jest.mock('@sentry/nestjs', () => {
    const actual = jest.requireActual('@sentry/nestjs');
    return {
        ...actual,
        init: (options: Record<string, unknown>) =>
            actual.init({
                ...options,
                transport: () => ({
                    send: async (envelope: [unknown, Array<[any, any]>]) => {
                        for (const [header, payload] of envelope[1]) {
                            if (header.type === 'event') {
                                mockEvents.push(payload);
                            }
                        }
                        return {};
                    },
                    flush: async () => true,
                }),
            }),
    };
});

// Built at runtime so they never appear in this file's source lines, which
// Sentry attaches to stack frames as context.
const secret = (label: string) => `${label}-${randomUUID()}`;

describe('Sentry 11 data collection (real SDK)', () => {
    const originalEnv = { ...process.env };
    let sentry: typeof import('@libs/core/infrastructure/config/log/sentry');

    beforeAll(async () => {
        process.env.API_NODE_ENV = 'test';
        process.env.API_BETTERSTACK_DSN =
            'https://public@o0.ingest.example.invalid/1';
        sentry = await import('@libs/core/infrastructure/config/log/sentry');
        expect(sentry.setupSentry('api')).toBe(true);
    });

    afterAll(async () => {
        const Sentry = jest.requireActual('@sentry/nestjs');
        await Sentry.close(1_000);
        process.env = { ...originalEnv };
    });

    it('leaves the global OpenTelemetry TracerProvider for Langfuse to register', () => {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const { trace, ProxyTracerProvider } = require('@opentelemetry/api');
        const provider = trace.getTracerProvider();

        expect(provider).toBeInstanceOf(ProxyTracerProvider);
        expect(provider.getDelegate().constructor.name).toBe(
            'NoopTracerProvider',
        );
    });

    it('reports a request-scoped error with method and URL but no body, cookie, IP or credential', async () => {
        const values = {
            body: secret('body'),
            bearer: secret('bearer'),
            cookie: secret('cookie'),
            queryToken: secret('qtoken'),
            teamKey: secret('teamkey'),
            gitlabToken: secret('gltoken'),
            hubSignature: secret('hubsig'),
            forwardedFor: '203.0.113.77',
        };

        // Required after init, like the app does: instrument.ts runs before
        // Nest pulls Express in.
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const express = require('express');
        const app = express();
        app.use(express.json());
        app.post('/organizations/:id/byok', async (_req: any, res: any) => {
            await sentry.reportExceptionToSentry(
                new Error('byok save failed'),
                {
                    context: 'ExceptionFilter',
                    tags: { statusCode: 500 },
                },
            );
            res.status(500).json({ ok: false });
        });

        const server = await new Promise<any>((resolve) => {
            const s = app.listen(0, '127.0.0.1', () => resolve(s));
        });
        try {
            const { port } = server.address() as AddressInfo;
            await fetch(
                `http://127.0.0.1:${port}/organizations/org-1/byok?token=${values.queryToken}&page=2`,
                {
                    method: 'POST',
                    headers: {
                        'content-type': 'application/json',
                        'authorization': `Bearer ${values.bearer}`,
                        'cookie': `session=${values.cookie}`,
                        'x-team-key': values.teamKey,
                        'x-gitlab-token': values.gitlabToken,
                        'x-hub-signature-256': `sha256=${values.hubSignature}`,
                        'x-forwarded-for': values.forwardedFor,
                        'x-request-id': 'req-123',
                    },
                    body: JSON.stringify({
                        provider: 'anthropic',
                        apiKey: values.body,
                    }),
                },
            );
        } finally {
            await new Promise((resolve) => server.close(resolve));
        }

        const event = mockEvents.find(
            (e) => e.exception?.values?.[0]?.value === 'byok save failed',
        );
        expect(event).toBeDefined();

        // Same data as before the upgrade: tags, server name, request line.
        expect(event.tags).toEqual(
            expect.objectContaining({
                component: 'api',
                context: 'ExceptionFilter',
                statusCode: '500',
            }),
        );
        expect(event.server_name).toBe('kodus-api');
        expect(event.request.method).toBe('POST');
        expect(event.request.url).toContain('/organizations/org-1/byok');
        expect(event.request.headers['x-request-id']).toBe('req-123');
        expect(event.request.query_string).toContain('page=2');

        // What Sentry 11's defaults would add, and must not.
        expect(event.request.data).toBeUndefined();
        expect(event.request.cookies).toBeUndefined();
        expect(event.user).toBeUndefined();
        expect(event.request.headers).not.toHaveProperty('x-forwarded-for');
        // A denied key keeps its name with the value masked.
        expect(event.request.headers['x-hub-signature-256']).toBe('[Filtered]');

        const serialized = JSON.stringify(event);
        for (const [name, value] of Object.entries(values)) {
            expect({ name, leaked: serialized.includes(value) }).toEqual({
                name,
                leaked: false,
            });
        }
    });
});
