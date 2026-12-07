import { createServer as createHttpsServer } from 'https';
import { connect, createServer, type AddressInfo, type Server, type Socket } from 'net';
import { connect as tlsConnect } from 'tls';

import { createCa } from '../ca/x509';
import type { CellHub } from '../cell-hub';
import { acceptProxied, clientAddressOf, parseProxyHeader, trustedProxies } from './proxy-protocol';
import { PublicCellController } from './public-cell.controller';
import { REGISTRATION_ATTEMPTS_PER_WINDOW } from './registration-rate-limit';

const v2 = (address: number[], command = 1) => {
    const head = Buffer.from([0x0d, 0x0a, 0x0d, 0x0a, 0x00, 0x0d, 0x0a, 0x51, 0x55, 0x49, 0x54, 0x0a, 0x20 | command, 0x11, 0x00, 0x0c]);
    return Buffer.concat([head, Buffer.from([...address, 10, 0, 0, 1]), Buffer.from([0x30, 0x39, 0x0d, 0x22])]);
};

describe('PROXY protocol header', () => {
    it('reads v1 and v2 client addresses, and asks for more on a partial header', () => {
        expect(parseProxyHeader(Buffer.from('PROXY TCP4 203.0.113.7 10.0.0.1 51000 3410\r\nTLS'))).toEqual({ consumed: 44, address: '203.0.113.7' });
        expect(parseProxyHeader(Buffer.from('PROXY TCP6 2001:db8::7 2001:db8::1 51000 3410\r\n'))).toMatchObject({ address: '2001:db8::7' });
        expect(parseProxyHeader(Buffer.from('PROXY UNKNOWN\r\n'))).toEqual({ consumed: 15 });
        expect(parseProxyHeader(v2([198, 51, 100, 9]))).toEqual({ consumed: 28, address: '198.51.100.9' });
        expect(parseProxyHeader(v2([198, 51, 100, 9], 0))).toEqual({ consumed: 28 });
        expect(parseProxyHeader(Buffer.from('PROXY TCP4 203.0.113.7'))).toBe('more');
        expect(parseProxyHeader(v2([198, 51, 100, 9]).subarray(0, 20))).toBe('more');
    });

    it('refuses what is not a header', () => {
        for (const bad of ['\x16\x03\x01\x02\x00', 'GET / HTTP/1.1\r\n', 'PROXY TCP4 not-an-ip 10.0.0.1 1 2\r\n', 'PROXY TCP4 2001:db8::7 10.0.0.1 1 2\r\n', `PROXY TCP4 ${'1'.repeat(120)}`]) {
            expect(parseProxyHeader(Buffer.from(bad, 'latin1'))).toBe('invalid');
        }
    });

    it('trusts only the configured proxies, and refuses an entry that is not an address or a CIDR', () => {
        const trusted = trustedProxies(['10.0.0.0/8', '2001:db8::1']);
        expect(trusted('10.4.5.6')).toBe(true);
        expect(trusted('::ffff:10.4.5.6')).toBe(true);
        expect(trusted('2001:db8::1')).toBe(true);
        expect(trusted('11.0.0.1')).toBe(false);
        expect(trusted(undefined)).toBe(false);
        for (const bad of ['10.0.0.0/33', 'proxy.internal', '10.0.0.1/8/1', '']) expect(() => trustedProxies([bad])).toThrow('RUNTIME_HUB_PROXY_PROTOCOL_FROM');
    });
});

/** A TCP front that runs acceptProxied, then hands each socket to `handle`. */
async function front(trusted: (a: string | undefined) => boolean, handle: (s: Socket) => void): Promise<{ server: Server; port: number }> {
    const server = createServer((s) => acceptProxied(s, trusted, handle, 1_000));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    return { server, port: (server.address() as AddressInfo).port };
}

describe('behind a trusted TCP proxy', () => {
    it('TLS runs after the header, and the route sees the client the proxy stated', async () => {
        const ca = createCa('proxy-protocol test');
        const https = createHttpsServer({ cert: ca.certPem, key: ca.keyPem }, (req, res) => res.end(String(clientAddressOf(req.socket))));
        const f = await front(trustedProxies(['127.0.0.1']), (s) => https.emit('connection', s));
        try {
            const seen = await new Promise<string>((resolve, reject) => {
                const raw = connect(f.port, '127.0.0.1', () => {
                    raw.write('PROXY TCP4 203.0.113.7 10.0.0.1 51000 3410\r\n');
                    const tls = tlsConnect({ socket: raw, rejectUnauthorized: false }, () => tls.write('GET / HTTP/1.1\r\nHost: hub\r\nConnection: close\r\n\r\n'));
                    let out = '';
                    tls.on('data', (c) => (out += c));
                    tls.on('end', () => resolve(out.split('\r\n\r\n')[1]));
                    tls.on('error', reject);
                });
                raw.on('error', reject);
            });
            expect(seen).toBe('203.0.113.7');
        } finally {
            f.server.close();
        }
    });

    it('a trusted proxy that sends no header is disconnected; any other peer is known by its own address', async () => {
        const handled: string[] = [];
        const f = await front(trustedProxies(['127.0.0.1']), (s) => handled.push(String(clientAddressOf(s))));
        const g = await front(trustedProxies(['10.9.9.9']), (s) => {
            handled.push(String(clientAddressOf(s)));
            s.end();
        });
        try {
            await new Promise<void>((resolve) => {
                const raw = connect(f.port, '127.0.0.1', () => raw.write('\x16\x03\x01 not a header\r\n'));
                raw.on('close', () => resolve());
                raw.on('error', () => undefined);
            });
            await new Promise<void>((resolve) => {
                const raw = connect(g.port, '127.0.0.1');
                raw.on('close', () => resolve());
            });
            expect(handled).toEqual(['127.0.0.1']);
        } finally {
            f.server.close();
            g.server.close();
        }
    });

    it("counts each cell's registration attempts against its own address, not the proxy's", async () => {
        const sockets: Socket[] = [];
        const f = await front(trustedProxies(['127.0.0.1']), (s) => sockets.push(s));
        const hub = { register: async () => ({ ok: true, cellId: 'c', certificate: 'x' }) } as unknown as CellHub;
        const controller = new PublicCellController(hub);
        const body = { token: 'synthetic-token', csr: 'c'.repeat(64) };
        const via = async (client: string) => {
            const n = sockets.length;
            const raw = connect(f.port, '127.0.0.1', () => raw.write(`PROXY TCP4 ${client} 10.0.0.1 51000 3410\r\n`));
            while (sockets.length === n) await new Promise((r) => setTimeout(r, 5));
            raw.destroy();
            return sockets[n];
        };
        try {
            // More cells than one address may try in a window, all through the one proxy: none is turned away.
            for (let i = 0; i <= REGISTRATION_ATTEMPTS_PER_WINDOW; i++) await expect(controller.register({ socket: await via(`198.51.100.${i + 1}`) }, body)).resolves.toMatchObject({ ok: true });
            // One client past its attempts still is.
            const one = await via('203.0.113.50');
            for (let i = 0; i < REGISTRATION_ATTEMPTS_PER_WINDOW; i++) await controller.register({ socket: one }, body);
            await expect(controller.register({ socket: one }, body)).rejects.toMatchObject({ status: 429 });
        } finally {
            f.server.close();
        }
    });
});
