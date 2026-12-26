import { createServer, IncomingMessage, Server } from 'node:http';
import { AddressInfo } from 'node:net';

import { callAsMember } from './member-api.client';

describe('callAsMember', () => {
    let server: Server;
    let answer: { status: number; body: string; location?: string };
    let seen: { request: IncomingMessage; body: string } | undefined;
    const port = process.env.API_PORT;

    beforeAll(async () => {
        server = createServer(async (request, response) => {
            let body = '';
            for await (const chunk of request) body += chunk;
            seen = { request, body };
            response.writeHead(answer.status, {
                ...(answer.location ? { location: answer.location } : {}),
            });
            response.end(answer.body);
        });
        await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
        process.env.API_PORT = String((server.address() as AddressInfo).port);
    });

    afterAll(async () => {
        if (port === undefined) delete process.env.API_PORT;
        else process.env.API_PORT = port;
        await new Promise((r) => server.close(r));
    });

    const request = {
        operationId: 'x',
        method: 'PUT',
        url: '/kody-rules/r1?a=1',
        body: { title: 'x' },
    };
    const session = { authorization: 'Bearer member', ip: '10.0.0.9' };

    it("sends the call with the member's session and hides secrets", async () => {
        answer = { status: 200, body: '{"id":1,"apiKey":"sk"}' };
        expect(await callAsMember(request, session)).toEqual({
            ok: true,
            status: 200,
            data: { id: 1, apiKey: '[hidden]' },
        });
        expect(seen?.request.method).toBe('PUT');
        expect(seen?.request.url).toBe('/kody-rules/r1?a=1');
        expect(seen?.request.headers).toMatchObject({
            'authorization': 'Bearer member',
            'x-forwarded-for': '10.0.0.9',
        });
        expect(seen?.body).toBe('{"title":"x"}');
    });

    it('returns a refusal, and never follows a redirect with the session', async () => {
        answer = { status: 403, body: 'no' };
        expect(await callAsMember(request, session)).toEqual({
            ok: false,
            status: 403,
            data: 'no',
        });
        answer = { status: 302, body: '', location: 'http://127.0.0.1:1/' };
        await expect(callAsMember(request, session)).rejects.toThrow();
    });
});
