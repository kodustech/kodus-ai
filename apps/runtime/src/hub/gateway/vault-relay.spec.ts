import { execFileSync } from 'child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { createServer as createHttpServer, type Server as HttpServer } from 'http';
import { connect as netConnect, createServer as createNetServer, type Server as NetServer, type Socket } from 'net';
import { tmpdir } from 'os';
import { join } from 'path';
import { connect as tlsConnect, createServer as createTlsServer, type Server as TlsServer } from 'tls';

import WebSocket, { createWebSocketStream } from 'ws';

import { fleetHostVault, openBaoRelay } from '../../shared/config';
import { VaultRelay, type VaultRelayLog } from './vault-relay';

describe('RUNTIME_OPENBAO_RELAY', () => {
    it('relays to the host and port of RUNTIME_OPENBAO_ADDR, only when on', () => {
        expect(openBaoRelay({})).toEqual({});
        expect(openBaoRelay({ RUNTIME_OPENBAO_RELAY: 'on', RUNTIME_OPENBAO_ADDR: 'https://runtime-openbao:8200' })).toEqual({ openBaoRelay: { host: 'runtime-openbao', port: 8200 } });
        expect(() => openBaoRelay({ RUNTIME_OPENBAO_RELAY: 'on' })).toThrow(/RUNTIME_OPENBAO_ADDR/);
        expect(() => openBaoRelay({ RUNTIME_OPENBAO_RELAY: 'yes', RUNTIME_OPENBAO_ADDR: 'https://b:8200' })).toThrow(/on or off/);
    });
});

const hasOpenssl = (() => {
    try {
        execFileSync('openssl', ['version'], { stdio: 'ignore' });
        return true;
    } catch {
        return false;
    }
})();

const SECRET = 'npm_synthetic_relay_secret_6c1e94';

/** A CA and a server leaf for 127.0.0.1, made with openssl under dir. */
function serverCert(dir: string) {
    const run = (args: string[]) => execFileSync('openssl', args, { cwd: dir, stdio: 'ignore' });
    run(['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-keyout', 'ca.key', '-out', 'ca.pem', '-days', '1', '-subj', '/CN=bao-ca', '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign']);
    writeFileSync(join(dir, 'srv.ext'), 'basicConstraints=CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=serverAuth\nsubjectAltName=IP:127.0.0.1\n');
    run(['req', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-keyout', 'srv.key', '-out', 'srv.csr', '-subj', '/CN=runtime-openbao']);
    run(['x509', '-req', '-in', 'srv.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key', '-CAcreateserial', '-days', '1', '-extfile', 'srv.ext', '-out', 'srv.pem']);
    return { ca: readFileSync(join(dir, 'ca.pem')), cert: readFileSync(join(dir, 'srv.pem')), key: readFileSync(join(dir, 'srv.key')) };
}

const listen = <T extends HttpServer | NetServer | TlsServer>(s: T) => new Promise<number>((r) => s.listen(0, '127.0.0.1', () => r((s.address() as { port: number }).port)));
const closeServer = (s: HttpServer | NetServer | TlsServer) => new Promise((r) => s.close(r));

// The cell reaches OpenBao through the hub, never a public address: the hub relays a cell's stream to the one
// configured OpenBao address, only while the cell holds a live claim with secrets, bounded in bytes and time. The TLS
// to OpenBao is the cell's own, so the relay handles ciphertext only.
(hasOpenssl ? describe : describe.skip)('vault relay', () => {
    let dir: string;
    let pki: ReturnType<typeof serverCert>;
    let bao: TlsServer;
    let baoPort: number;
    let other: NetServer;
    let otherPort: number;
    let otherHits = 0;
    beforeAll(async () => {
        dir = mkdtempSync(join(tmpdir(), 'vault-relay-'));
        pki = serverCert(dir);
        // The OpenBao stand-in answers one line with the secret, over its own TLS.
        bao = createTlsServer({ cert: pki.cert, key: pki.key }, (s) => s.once('data', () => s.end(`HTTP/1.1 200 OK\r\nContent-Length: ${SECRET.length}\r\n\r\n${SECRET}`)));
        baoPort = await listen(bao);
        other = createNetServer((s) => (otherHits++, s.destroy()));
        otherPort = await listen(other);
    });
    afterAll(async () => {
        await closeServer(bao);
        await closeServer(other);
        rmSync(dir, { recursive: true, force: true });
    });

    const rig = async (opts: { admit?: boolean; maxBytes?: number; maxMs?: number; maxStreamsPerCell?: number } = {}) => {
        const logs: Array<{ msg: string; [k: string]: unknown }> = [];
        const log: VaultRelayLog = (level, msg, fields) => logs.push({ level, msg, ...fields });
        const handled: Buffer[] = [];
        const relay = new VaultRelay(
            { host: '127.0.0.1', port: baoPort, maxBytes: opts.maxBytes ?? 1 << 20, maxMs: opts.maxMs ?? 10_000, ...(opts.maxStreamsPerCell !== undefined ? { maxStreamsPerCell: opts.maxStreamsPerCell } : {}) },
            async () => opts.admit ?? true,
            log,
            (chunk) => handled.push(Buffer.from(chunk)),
        );
        const http = createHttpServer();
        // The gateway names the cell from its certificate; here the test names it.
        http.on('upgrade', (req, socket, head) => void relay.handleUpgrade(req, socket, head, new URL(req.url ?? '/', 'http://hub').searchParams.get('cell') ?? 'cell-a'));
        const port = await listen(http);
        return { relay, http, port, logs, handled };
    };

    /** The cell side: a TLS client to OpenBao over the relayed WebSocket; the reply, or the error. */
    const throughRelay = (port: number, path = '/cells/vault') =>
        new Promise<string>((resolve, reject) => {
            const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`);
            ws.on('unexpected-response', (_req, res) => reject(new Error(`refused ${res.statusCode}`)));
            ws.on('error', reject);
            ws.on('open', () => {
                const stream = createWebSocketStream(ws);
                const tls = tlsConnect({ socket: stream as unknown as Socket, ca: pki.ca, servername: '127.0.0.1' }, () => tls.write('GET /v1/runtime-kv/data/orgs/org-a/secrets/npm HTTP/1.1\r\n\r\n'));
                let got = '';
                tls.on('data', (d) => (got += d.toString()));
                tls.on('end', () => resolve(got));
                tls.on('error', reject);
                stream.on('error', reject);
            });
        });

    it('carries the cell TLS to OpenBao end to end: the reply reaches the cell, the relay sees no plaintext', async () => {
        const r = await rig();
        try {
            expect(await throughRelay(r.port)).toContain(SECRET);
            const seen = Buffer.concat(r.handled);
            expect(seen.length).toBeGreaterThan(0);
            expect(seen.includes(Buffer.from(SECRET))).toBe(false);
            expect(seen.includes(Buffer.from('/v1/runtime-kv'))).toBe(false);
            await new Promise((res) => setTimeout(res, 50));
            const closed = r.logs.find((l) => l.msg === 'vault.relay.closed');
            expect(closed).toMatchObject({ cellId: 'cell-a' });
            expect(JSON.stringify(r.logs)).not.toContain(SECRET);
        } finally {
            await closeServer(r.http);
        }
    });

    it('goes only to the configured OpenBao, whatever the cell asks', async () => {
        const r = await rig();
        try {
            await expect(throughRelay(r.port, `/cells/vault?host=127.0.0.1&port=${otherPort}`)).resolves.toContain(SECRET);
            expect(otherHits).toBe(0);
        } finally {
            await closeServer(r.http);
        }
    });

    it('opens no stream for a cell without a live claim with secrets', async () => {
        const r = await rig({ admit: false });
        try {
            await expect(throughRelay(r.port)).rejects.toThrow(/refused 403/);
            expect(r.handled).toHaveLength(0);
            expect(r.logs.find((l) => l.msg === 'vault.relay.refused')).toMatchObject({ cellId: 'cell-a', why: 'no_secret_claim' });
        } finally {
            await closeServer(r.http);
        }
    });

    /** A stream the cell opens and holds without sending: the WebSocket once open, or the status that refused it. */
    const hold = (port: number, cell = 'cell-a') =>
        new Promise<{ ws?: WebSocket; status?: number }>((resolve, reject) => {
            const ws = new WebSocket(`ws://127.0.0.1:${port}/cells/vault?cell=${cell}`);
            ws.on('unexpected-response', (_req, res) => resolve({ status: res.statusCode }));
            ws.on('error', reject);
            ws.on('open', () => resolve({ ws }));
        });
    const closed = (ws: WebSocket) => new Promise<void>((res) => (ws.on('close', () => res()), ws.close()));

    it('holds at most the bound of streams for one cell at once, frees a slot when a stream ends, and counts each cell apart', async () => {
        const r = await rig({ maxStreamsPerCell: 2 });
        try {
            const first = await hold(r.port);
            const second = await hold(r.port);
            expect(first.ws && second.ws).toBeTruthy();
            expect(await hold(r.port)).toEqual({ status: 429 });
            expect(r.logs.filter((l) => l.msg === 'vault.relay.refused')).toEqual([expect.objectContaining({ cellId: 'cell-a', why: 'too_many_streams' })]);
            // Another cell is not held back by this one.
            const other = await hold(r.port, 'cell-b');
            expect(other.ws).toBeTruthy();
            await closed(first.ws!);
            await new Promise((res) => setTimeout(res, 50));
            expect(await throughRelay(r.port)).toContain(SECRET);
            await closed(second.ws!);
            await closed(other.ws!);
        } finally {
            await closeServer(r.http);
        }
    });

    it('gives the slot back when the cell is refused for holding no claim with secrets', async () => {
        const r = await rig({ admit: false, maxStreamsPerCell: 1 });
        try {
            expect(await hold(r.port)).toEqual({ status: 403 });
            expect(await hold(r.port)).toEqual({ status: 403 });
        } finally {
            await closeServer(r.http);
        }
    });

    it('gives the slot back once when the connection of the cell closes while the store is asked', async () => {
        const logs: Array<{ msg: string; [k: string]: unknown }> = [];
        // The store answers this upgrade only after its socket has closed.
        let gone: Promise<void> = Promise.resolve();
        let asked = () => undefined as void;
        const relay = new VaultRelay(
            { host: '127.0.0.1', port: baoPort, maxBytes: 1 << 20, maxMs: 10_000, maxStreamsPerCell: 2 },
            async () => {
                asked();
                await gone;
                return true;
            },
            (level, msg, fields) => logs.push({ level, msg, ...fields }),
        );
        const http = createHttpServer();
        let closing = 1;
        http.on('upgrade', (req, socket, head) => {
            // The gateway's TLS socket listens for errors; a plain test socket needs its own listener for the reset.
            socket.on('error', () => undefined);
            if (closing-- > 0) gone = new Promise((res) => socket.once('close', () => res()));
            void relay.handleUpgrade(req, socket, head, 'cell-a');
        });
        const port = await listen(http);
        try {
            const reachedStore = new Promise<void>((res) => (asked = res));
            const cell = netConnect(port, '127.0.0.1');
            cell.on('error', () => undefined);
            cell.write('GET /cells/vault HTTP/1.1\r\nHost: hub\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n');
            await reachedStore;
            cell.resetAndDestroy();
            await gone;
            await new Promise((res) => setTimeout(res, 50));
            expect(logs).toEqual([expect.objectContaining({ msg: 'vault.relay.refused', cellId: 'cell-a', why: 'cell_closed' })]);
            // Both slots are free again, and no more than both: the closed upgrade counted once, either way.
            const first = await hold(port);
            const second = await hold(port);
            expect(first.ws && second.ws).toBeTruthy();
            expect(await hold(port)).toEqual({ status: 429 });
            await closed(first.ws!);
            await closed(second.ws!);
        } finally {
            relay.close();
            await closeServer(http);
        }
    });

    it('closes a stream past its byte or time bound', async () => {
        const bytes = await rig({ maxBytes: 64 });
        try {
            expect(await throughRelay(bytes.port).catch((e: Error) => e.message)).not.toContain(SECRET);
            expect(bytes.logs.find((l) => l.msg === 'vault.relay.closed')).toMatchObject({ reason: 'bytes' });
        } finally {
            await closeServer(bytes.http);
        }
        const time = await rig({ maxMs: 1 });
        try {
            expect(await throughRelay(time.port).catch((e: Error) => e.message)).not.toContain(SECRET);
            expect(time.logs.find((l) => l.msg === 'vault.relay.closed')).toMatchObject({ reason: 'time' });
        } finally {
            await closeServer(time.http);
        }
    });
});

describe('fleetHostVault: what a new host is told of the vault', () => {
    const dir = mkdtempSync(join(tmpdir(), 'vault-'));
    const file = (name: string, text: string) => (writeFileSync(join(dir, name), text), join(dir, name));
    const pem = '-----BEGIN CERTIFICATE-----\nx\n-----END CERTIFICATE-----\n';
    const on = { RUNTIME_OPENBAO_RELAY: 'on', RUNTIME_OPENBAO_ADDR: 'https://runtime-openbao:8200' };

    it('nothing unless the relay is on: a host never dials OpenBao itself', () => {
        expect(fleetHostVault({ RUNTIME_OPENBAO_ADDR: on.RUNTIME_OPENBAO_ADDR, RUNTIME_OPENBAO_CA_FILE: file('a.pem', pem) })).toEqual({});
        expect(fleetHostVault({ ...on, RUNTIME_OPENBAO_CA_FILE: file('b.pem', pem) })).toEqual({ hostVault: { address: 'https://runtime-openbao:8200', ca: pem } });
    });

    it('refuses a missing CA and a file that holds a key: every host gets this text', () => {
        expect(() => fleetHostVault(on)).toThrow(new Error('RUNTIME_OPENBAO_RELAY=on on the fleet needs RUNTIME_OPENBAO_CA_FILE: the CA of the OpenBao certificate, and no key in it'));
        expect(() => fleetHostVault({ ...on, RUNTIME_OPENBAO_CA_FILE: file('c.pem', `${pem}-----BEGIN PRIVATE KEY-----\ny\n`) })).toThrow(new Error('RUNTIME_OPENBAO_RELAY=on on the fleet needs RUNTIME_OPENBAO_CA_FILE: the CA of the OpenBao certificate, and no key in it'));
    });
});
