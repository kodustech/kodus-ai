import type { IncomingMessage } from 'http';
import { normalizeIp } from '@nestjs/throttler';
import proxyaddr from 'proxy-addr';

/**
 * Hops trusted to report who they forward for, in proxy-addr's (Express
 * `trust proxy`) syntax: names (`loopback`, `linklocal`, `uniquelocal`),
 * addresses or CIDR ranges, comma separated. The default trusts every
 * private hop (the ALB or nginx in front, the web app's proxy, the Docker
 * network), so the client is the rightmost public address in
 * X-Forwarded-For however many private hops sit in between.
 */
export const DEFAULT_TRUSTED_PROXIES = 'loopback,linklocal,uniquelocal';

export type TrustProxy = (address: string, hop: number) => boolean;

/** Throws on an entry proxy-addr cannot read, so a typo fails at boot. */
export function compileTrustedProxies(value: string | undefined): TrustProxy {
    const entries = (value?.trim() ? value : DEFAULT_TRUSTED_PROXIES)
        .split(',')
        .map((entry) => entry.trim())
        .filter(Boolean);
    return proxyaddr.compile(entries);
}

export interface ClientAddress {
    /**
     * The client's address: IPv4 as is (IPv4-mapped IPv6 unwrapped), IPv6
     * by its /64, the block one subscriber gets, so walking addresses inside
     * it does not start a new count.
     */
    key: string;
    /**
     * A trusted hop called with no X-Forwarded-For: a server-side call from
     * the web app (NextAuth refreshing a session) rather than a browser.
     * Every user behind one web replica shares that address.
     */
    internal: boolean;
}

/**
 * Who sent the request: walking X-Forwarded-For from the right, the first
 * address that is not a trusted hop. Entries a client writes itself sit to
 * the left of the one the first trusted proxy appended, so they are never
 * read; a client that connects directly is its socket address, whatever it
 * puts in the header.
 */
export function resolveClientAddress(
    req: IncomingMessage,
    trust: TrustProxy,
): ClientAddress {
    const peer = req.socket?.remoteAddress ?? '';
    const forwarded = req.headers['x-forwarded-for'];
    const hasForwarded = Array.isArray(forwarded)
        ? forwarded.some((value) => value.trim())
        : !!forwarded?.trim();
    return {
        key: normalizeIp(proxyaddr(req, trust)),
        internal: !hasForwarded && !!peer && trust(peer, 0),
    };
}
