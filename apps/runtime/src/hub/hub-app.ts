import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from 'http';
import { createServer as createHttpsServer } from 'https';
import { createServer as createTcpServer, type Server as TcpServer } from 'net';
import { unescape } from 'querystring';

import type { INestApplication, LoggerService } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { json, urlencoded } from 'express';

import { NEST_APP_OPTIONS } from '@libs/core/infrastructure/nest/nest-app-options';

import type { RuntimeConfig } from '../shared/config';
import { RuntimeLogger } from '../shared/observability/logger';
import { acceptProxied, trustedProxies } from './http/proxy-protocol';
import { RuntimeHubModule } from './runtime-hub.module';

/**
 * Whether a request URL addresses the internal routes. Case-insensitive because Express routes are: `/INTERNAL/...` reaches
 * the same controller as `/internal/...`, so a case-sensitive test here would let it past the listener split (the guards
 * still answer 404 on the public port; this keeps the split itself the first line, not the only one).
 */
export const isInternalRoute = (url: string | undefined): boolean => /^\/internal(?:\/|$)/i.test(requestPath(url));

/**
 * The path a request addresses, as the router will see it: the path of an absolute-form target (`GET http://host/internal/x
 * HTTP/1.1`, which Express routes by its path), dot segments resolved, and percent-escapes decoded. A target that is not
 * a URL at all (`*`) has no path.
 */
function requestPath(url: string | undefined): string {
    const raw = url ?? '/';
    // A leading '/' is origin-form: parsed against a fixed origin so '//internal' stays a path, not a host.
    const target = raw.startsWith('/') ? `http://hub${raw}` : raw;
    if (!URL.canParse(target)) return '';
    // unescape never throws: a malformed escape stays as it is and the valid ones around it are still decoded.
    return unescape(new URL(target).pathname);
}

type Step = (req: IncomingMessage, res: ServerResponse, next: (e?: unknown) => void) => void;

/**
 * What runs on every request before Nest's routes, in order. The body parsers are here, not Nest's defaults: two kinds
 * of internal route take more than 100 kB. A sandbox write carries half a MiB of base64 (docs/runtime/sandbox.md). A
 * probe or exec step carries its evidence request: up to 32 upload grants and 10 baseline screenshots, each a signed
 * URL, and an S3 URL signed with an instance role holds its session token (about 2.5 kB each).
 */
export function hubRequestPipeline(internalPort: number): Step[] {
    const small = [json({ limit: '100kb' }), urlencoded({ extended: true, limit: '100kb' })];
    const large = json({ limit: '1mb' });
    const parse: Step = (req, res, next) => {
        if (/^\/internal\/claims\/[^/?]+\/(sandbox-op|probe|exec)(\?|$)/.test(req.url ?? '')) return large(req as never, res as never, next);
        small[0](req as never, res as never, (e?: unknown) => (e ? next(e) : small[1](req as never, res as never, next)));
    };
    const split: Step = (req, res, next) => {
        const internalRoute = isInternalRoute(req.url);
        const onInternal = req.socket.localPort === internalPort;
        if (internalRoute !== onInternal) {
            res.statusCode = 404;
            res.setHeader('content-type', 'application/json');
            return res.end(JSON.stringify({ statusCode: 404, message: 'Not Found' }));
        }
        next();
    };
    // The listener split first: a public caller never makes the hub read an internal route's body (1 MiB for sandbox-op).
    return [split, parse];
}

/**
 * The hub's Nest app on two listeners (ADR-054):
 *  - public (RUNTIME_HUB_PORT): the cells. It asks for a client certificate without
 *    requiring one at the handshake (/cells/register has none yet); CellGatewayService
 *    and the routes enforce it per connection.
 *  - internal (RUNTIME_HUB_INTERNAL_PORT): the worker, private network only. It
 *    requires a client certificate from the worker CA at the handshake.
 * Each listener serves only its own routes: /internal/* is 404 on the public port and
 * everything else is 404 on the internal one.
 */
export async function createRuntimeHubApp(config: RuntimeConfig, logger: LoggerService | Array<'log' | 'warn' | 'error'> = new RuntimeLogger('runtime-hub')) {
    const tls = config.tls;
    if (!config.testOnlyPlaintext && !(tls?.cert && tls.key)) throw new Error('runtime-hub: RUNTIME_TLS_CERT/KEY/CA are required (mTLS, ADR-054)');
    const httpsOptions = tls?.cert && tls.key ? { cert: tls.cert, key: tls.key, ca: tls.ca, requestCert: true, rejectUnauthorized: false, minVersion: 'TLSv1.3' as const } : undefined;
    // Bodies are parsed by hubRequestPipeline, not by Nest's defaults.
    const app = await NestFactory.create(RuntimeHubModule, { ...NEST_APP_OPTIONS, logger, httpsOptions, bodyParser: false });
    for (const step of hubRequestPipeline(config.internalPort)) app.use(step);
    if (!httpsOptions) new RuntimeLogger('runtime-hub').write('warn', 'RUNTIME_TEST_ONLY_PLAINTEXT=1: plain HTTP and shared tokens. Test only.');
    return { app, mtls: !!httpsOptions };
}

/** Opens both listeners; close() closes the internal one (app.close() closes the public one). */
export async function listenRuntimeHub(app: INestApplication, config: RuntimeConfig, host = '0.0.0.0'): Promise<{ internal: Server; front?: TcpServer; close: () => Promise<void> }> {
    let front: TcpServer | undefined;
    if (config.proxyProtocolFrom.length) {
        // Behind TCP proxies (RUNTIME_HUB_PROXY_PROTOCOL_FROM): the public port is a TCP front that reads the PROXY header
        // of a connection from one of them and hands every connection to the app's own server, which listens on loopback
        // only (so app.close() still closes it).
        await app.listen(0, '127.0.0.1');
        const server = app.getHttpServer() as Server;
        const trusted = trustedProxies(config.proxyProtocolFrom);
        front = createTcpServer((socket) => acceptProxied(socket, trusted, (s) => server.emit('connection', s)));
        await new Promise<void>((resolve, reject) => {
            front!.once('error', reject);
            front!.listen(config.hubPort, host, () => {
                front!.off('error', reject);
                resolve();
            });
        });
        keepServingOnError(front, 'public front');
    } else {
        await app.listen(config.hubPort, host);
    }
    const handler = app.getHttpAdapter().getInstance();
    const tls = config.tls;
    const internal: Server =
        tls?.cert && tls.key
            ? createHttpsServer({ cert: tls.cert, key: tls.key, ca: tls.workerCa ?? tls.ca, requestCert: true, rejectUnauthorized: true, minVersion: 'TLSv1.3' }, handler)
            : createHttpServer(handler);
    await new Promise<void>((resolve, reject) => {
        internal.once('error', reject);
        internal.listen(config.internalPort, host, () => {
            internal.off('error', reject);
            resolve();
        });
    });
    keepServingOnError(internal, 'internal listener');
    const closeServer = (server: Server | TcpServer | undefined) => new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    return { internal, front, close: async () => void (await Promise.all([closeServer(internal), closeServer(front)])) };
}

/**
 * An error a listening server emits later (an accept that fails on EMFILE, say) is logged: with no listener Node throws
 * it, and the hub would exit over one refused connection.
 */
function keepServingOnError(server: Server | TcpServer, name: string): void {
    const logger = new RuntimeLogger('runtime-hub');
    server.on('error', (e: Error) => logger.write('error', `runtime-hub: ${name} error: ${e.message}`));
}
