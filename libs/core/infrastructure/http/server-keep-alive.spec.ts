import { Agent, createServer, get, Server } from 'http';
import { AddressInfo } from 'net';

import { Controller, Get, INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';

import {
    applyServerKeepAlive,
    DEFAULT_KEEP_ALIVE_TIMEOUT_MS,
    LOAD_BALANCER_IDLE_TIMEOUT_MS,
} from './server-keep-alive';

@Controller('ping')
class PingController {
    @Get()
    ping() {
        return 'pong';
    }
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** GET over `agent`; resolves with the local port of the socket used. */
const fetchOn = (port: number, path: string, agent: Agent) =>
    new Promise<{ status: number; socketPort: number }>((resolve, reject) => {
        const req = get({ host: '127.0.0.1', port, path, agent }, (res) => {
            res.resume();
            res.on('end', () =>
                resolve({
                    status: res.statusCode ?? 0,
                    socketPort: (req.socket?.address() as AddressInfo)?.port,
                }),
            );
        });
        req.on('error', reject);
    });

describe('server keep-alive', () => {
    it('outlives the load balancer idle timeout by default', () => {
        expect(DEFAULT_KEEP_ALIVE_TIMEOUT_MS).toBeGreaterThan(
            LOAD_BALANCER_IDLE_TIMEOUT_MS,
        );
    });

    describe('on a Nest app (Express)', () => {
        let app: INestApplication;
        let port: number;

        const boot = async (configure: (server: Server) => void) => {
            const moduleRef = await Test.createTestingModule({
                controllers: [PingController],
            }).compile();
            app = moduleRef.createNestApplication();
            configure(app.getHttpServer());
            await app.listen(0, '127.0.0.1');
            port = (app.getHttpServer().address() as AddressInfo).port;
        };

        afterEach(async () => {
            await app?.close();
        });

        // What happened behind the load balancer: Node's own timeout closed
        // the idle connection, so the next request needed a new one.
        it('closes an idle connection after a short keep-alive timeout', async () => {
            await boot((server) => applyServerKeepAlive(server, 300));
            const agent = new Agent({ keepAlive: true, maxSockets: 1 });

            const first = await fetchOn(port, '/ping', agent);
            await wait(800);
            const second = await fetchOn(port, '/ping', agent);

            expect(first.status).toBe(200);
            expect(second.status).toBe(200);
            expect(second.socketPort).not.toBe(first.socketPort);
            agent.destroy();
        });

        it('keeps the idle connection with the default timeout', async () => {
            await boot((server) => applyServerKeepAlive(server));
            expect(app.getHttpServer().keepAliveTimeout).toBe(
                DEFAULT_KEEP_ALIVE_TIMEOUT_MS,
            );
            const agent = new Agent({ keepAlive: true, maxSockets: 1 });

            const first = await fetchOn(port, '/ping', agent);
            await wait(800);
            const second = await fetchOn(port, '/ping', agent);

            expect(second.status).toBe(200);
            expect(second.socketPort).toBe(first.socketPort);
            agent.destroy();
        });
    });

    // A connection kept for an hour must not hold the shutdown for an hour:
    // closing the server closes its idle keep-alive connections at once.
    it('does not hold app.close() on an idle keep-alive connection', async () => {
        const moduleRef = await Test.createTestingModule({
            controllers: [PingController],
        }).compile();
        const app = moduleRef.createNestApplication();
        applyServerKeepAlive(app.getHttpServer());
        await app.listen(0, '127.0.0.1');
        const { port } = app.getHttpServer().address() as AddressInfo;
        const agent = new Agent({ keepAlive: true, maxSockets: 1 });
        let socketClosed = false;
        agent.on('free', (socket) =>
            socket.once('close', () => (socketClosed = true)),
        );

        await fetchOn(port, '/ping', agent);
        const started = Date.now();
        await app.close();

        expect(Date.now() - started).toBeLessThan(1_000);
        await wait(50);
        expect(socketClosed).toBe(true);
        agent.destroy();
    });

    // A connection serving a request when the shutdown starts is not idle,
    // so close() leaves it open; after the response it must not keep the
    // close waiting for the whole keep-alive.
    it('does not hold app.close() on a connection busy when it starts', async () => {
        @Controller('slow')
        class SlowController {
            @Get()
            async slow() {
                await wait(300);
                return 'done';
            }
        }
        const moduleRef = await Test.createTestingModule({
            controllers: [SlowController],
        }).compile();
        const app = moduleRef.createNestApplication();
        applyServerKeepAlive(app.getHttpServer());
        await app.listen(0, '127.0.0.1');
        const { port } = app.getHttpServer().address() as AddressInfo;
        const agent = new Agent({ keepAlive: true, maxSockets: 1 });

        try {
            const response = fetchOn(port, '/slow', agent);
            await wait(100);
            const started = Date.now();
            const closed = app.close().then(() => Date.now() - started);

            expect((await response).status).toBe(200);
            expect(await closed).toBeLessThan(3_000);
        } finally {
            agent.destroy();
        }
    });

    // Why headersTimeout is left alone: Node times the headers of each
    // request from its first byte, so an idle connection longer than the
    // headers timeout still serves its next request.
    it('serves a request after an idle time longer than headersTimeout', async () => {
        const server = createServer(
            {
                headersTimeout: 300,
                requestTimeout: 300,
                connectionsCheckingInterval: 50,
            },
            (_req, res) => res.end('ok'),
        );
        applyServerKeepAlive(server, 10_000);
        await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
        const { port } = server.address() as AddressInfo;
        const agent = new Agent({ keepAlive: true, maxSockets: 1 });

        try {
            const first = await fetchOn(port, '/', agent);
            await wait(1_000);
            const second = await fetchOn(port, '/', agent);

            expect(second.status).toBe(200);
            expect(second.socketPort).toBe(first.socketPort);
        } finally {
            agent.destroy();
            await new Promise((r) => server.close(r));
        }
    });
});
