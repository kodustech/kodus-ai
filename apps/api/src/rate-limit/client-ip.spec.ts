import type { IncomingMessage } from 'http';

import { compileTrustedProxies, resolveClientAddress } from './client-ip';

const request = (peer: string, forwardedFor?: string): IncomingMessage =>
    ({
        socket: { remoteAddress: peer },
        headers: forwardedFor ? { 'x-forwarded-for': forwardedFor } : {},
    }) as unknown as IncomingMessage;

describe('resolveClientAddress', () => {
    const trust = compileTrustedProxies(undefined);

    it('a client that connects directly is its socket address, whatever it forwards', () => {
        expect(
            resolveClientAddress(request('203.0.113.9', '198.51.100.1'), trust),
        ).toEqual({ key: '203.0.113.9', internal: false });
    });

    it('behind the load balancer, the address it appended, not what the client wrote', () => {
        // Browser wrote 198.51.100.1; the ALB (10.0.1.5) appended the real
        // 203.0.113.9 and connects to the API.
        expect(
            resolveClientAddress(
                request('10.0.1.5', '198.51.100.1, 203.0.113.9'),
                trust,
            ).key,
        ).toBe('203.0.113.9');
    });

    it('through the web proxy, every private hop is skipped', () => {
        // Browser -> ALB -> web (/api/proxy/api) -> internal LB -> API.
        expect(
            resolveClientAddress(
                request('10.0.2.7', '198.51.100.1, 203.0.113.9, 10.0.1.5'),
                trust,
            ).key,
        ).toBe('203.0.113.9');
    });

    it('self-hosted behind nginx on the Docker network', () => {
        expect(
            resolveClientAddress(request('172.18.0.4', '203.0.113.9'), trust),
        ).toEqual({ key: '203.0.113.9', internal: false });
    });

    it('a server-side call from the web app is internal', () => {
        expect(resolveClientAddress(request('172.18.0.4'), trust)).toEqual({
            key: '172.18.0.4',
            internal: true,
        });
        expect(resolveClientAddress(request('::1'), trust).internal).toBe(true);
    });

    it('a public peer with no forwarded header is not internal', () => {
        expect(resolveClientAddress(request('203.0.113.9'), trust)).toEqual({
            key: '203.0.113.9',
            internal: false,
        });
    });

    it('unwraps IPv4-mapped IPv6 and counts IPv6 by its /64', () => {
        expect(
            resolveClientAddress(request('::ffff:203.0.113.9'), trust).key,
        ).toBe('203.0.113.9');
        expect(
            resolveClientAddress(
                request('::ffff:10.0.1.5', '2001:db8:aa:bb:1:2:3:4'),
                trust,
            ).key,
        ).toBe('2001:db8:aa:bb::/64');
        expect(
            resolveClientAddress(request('2001:db8:aa:bb:9:9:9:9'), trust).key,
        ).toBe('2001:db8:aa:bb::/64');
    });

    it('a narrower trust list makes a LAN user the client', () => {
        const dockerOnly = compileTrustedProxies('loopback, 172.16.0.0/12');
        expect(
            resolveClientAddress(
                request('172.18.0.4', '10.20.0.1, 192.168.1.20'),
                dockerOnly,
            ).key,
        ).toBe('192.168.1.20');
    });

    it('refuses a trust list it cannot read', () => {
        expect(() => compileTrustedProxies('not-an-address')).toThrow();
    });
});
