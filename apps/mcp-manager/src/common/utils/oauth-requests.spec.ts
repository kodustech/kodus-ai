import { createServer, type RequestListener, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { inspect } from 'node:util';

import {
    checkAndRefreshOAuth,
    discoverOAuth,
    exchangeCodeForTokens,
    OAUTH_MAX_RESPONSE_BYTES,
    registerOauthClient,
    type TokenData,
} from './oauth';

// The servers here are on this machine, which the address guard refuses.
jest.mock('@libs/llm/gateway-address-guard', () => ({
    integrationRequestGuard: () => ({}),
}));

describe('requests to an OAuth server', () => {
    let server: Server;
    const listen = async (handler: RequestListener) => {
        server = createServer(handler);
        await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
        return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    };
    afterEach(async () => {
        jest.restoreAllMocks();
        server?.closeAllConnections();
        await new Promise((done) => server.close(done));
    });

    const exchange = (url: string) =>
        exchangeCodeForTokens(`${url}/token`, {
            clientId: 'client-1',
            clientSecret: 'client-secret-value',
            code: 'code-value',
            redirectUri: 'http://localhost/cb',
            codeVerifier: 'verifier-value',
            resource: 'https://mcp.example.com',
            state: 'state-value',
        });
    const refresh = (url: string) =>
        checkAndRefreshOAuth(`${url}/token`, {
            tokens: {
                accessToken: 'access-value',
                refreshToken: 'refresh-value',
            } as TokenData,
            clientId: 'client-1',
            clientSecret: 'client-secret-value',
            redirectUri: 'http://localhost/cb',
            force: true,
        });
    const requests: Array<[string, (url: string) => Promise<unknown>]> = [
        ['discovery', discoverOAuth],
        [
            'registration',
            (url) => registerOauthClient(`${url}/register`, 'http://x/cb', []),
        ],
        ['code exchange', exchange],
        ['refresh', refresh],
    ];

    it.each(requests)(
        'stops reading a %s answer past the limit',
        async (_, ask) => {
            const url = await listen((_req, res) => {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(`"${'a'.repeat(OAUTH_MAX_RESPONSE_BYTES)}"`);
            });
            await expect(ask(url)).rejects.toThrow(
                'The OAuth server sent an answer that is too large',
            );
        },
    );

    it.each(requests)(
        'gives up on a %s answer that never ends',
        async (_, ask) => {
            const timeout = AbortSignal.timeout.bind(AbortSignal);
            jest.spyOn(AbortSignal, 'timeout').mockImplementation(() =>
                timeout(150),
            );
            // A byte now and then keeps the connection busy.
            const url = await listen((_req, res) => {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                const drip = setInterval(() => res.write(' '), 20);
                res.on('close', () => clearInterval(drip));
            });
            await expect(ask(url)).rejects.toThrow('took too long');
        },
    );

    it.each(requests.slice(2))(
        'reports a %s that got no answer without what it sent',
        async (_, ask) => {
            const url = await listen((req) => req.socket.destroy());
            const error: any = await ask(url).catch((e) => e);
            expect(error).toBeInstanceOf(Error);
            expect(error.code).toBe('ECONNRESET');
            expect(error.message).toBe('The OAuth server could not be reached');
            expect(inspect(error, { depth: 10 })).not.toMatch(/-value/);
        },
    );
});
