import { BlockList, isIP, type Socket } from 'net';

/**
 * The client address behind a TCP load balancer (RUNTIME_HUB_PROXY_PROTOCOL_FROM, docs/runtime/knobs.md). The hub
 * terminates TLS itself (cells authenticate with mTLS), so a proxy in front of it forwards TCP and cannot add an
 * X-Forwarded-For header: it states the client in a PROXY protocol header (v1 text or v2 binary,
 * https://www.haproxy.org/download/2.9/doc/proxy-protocol.txt) before the TLS bytes. Only a connection from a
 * configured proxy address is read for one, and from such an address the header is required; anyone else connects as
 * before and is known by its socket address. Off by default.
 */

/**
 * v1 is at most 107 bytes. v2 is a 16-byte head, the addresses (12 bytes for TCP over IPv4, 36 over IPv6) and then TLVs
 * a proxy may append (a load balancer's endpoint id, a unique connection id, TLS details): the hub reads none of them
 * and skips each, but a header that stated only addresses would drop every connection from such a proxy. 1 KiB is
 * room for what proxies send while still bounding what the hub buffers before the header ends.
 */
const V1_MAX = 107;
const V2_SIGNATURE = Buffer.from([0x0d, 0x0a, 0x0d, 0x0a, 0x00, 0x0d, 0x0a, 0x51, 0x55, 0x49, 0x54, 0x0a]);
const V2_MAX_PAYLOAD = 1024;
/** How long a proxy has to send its header once connected. */
export const PROXY_HEADER_TIMEOUT_MS = 5_000;

export type ProxyHeader = { consumed: number; address?: string };

/**
 * A PROXY header at the start of `buf`: what it consumed and the client address it states (none for v1 UNKNOWN and v2
 * LOCAL, a health check of the proxy itself). 'more' when `buf` holds only part of one, 'invalid' when it is not one.
 */
export function parseProxyHeader(buf: Buffer): ProxyHeader | 'more' | 'invalid' {
    if (buf.length >= 1 && buf[0] === 0x0d) {
        const head = Math.min(buf.length, V2_SIGNATURE.length);
        if (!buf.subarray(0, head).equals(V2_SIGNATURE.subarray(0, head))) return 'invalid';
        if (buf.length < 16) return 'more';
        const version = buf[12] >> 4;
        const command = buf[12] & 0x0f;
        const family = buf[13] >> 4;
        const length = buf.readUInt16BE(14);
        if (version !== 2 || command > 1 || length > V2_MAX_PAYLOAD) return 'invalid';
        if (buf.length < 16 + length) return 'more';
        const consumed = 16 + length;
        if (command === 0) return { consumed };
        if (family === 1 && length >= 12) return tlvsFit(buf, 16 + 12, consumed) ? { consumed, address: [...buf.subarray(16, 20)].join('.') } : 'invalid';
        if (family === 2 && length >= 36) {
            if (!tlvsFit(buf, 16 + 36, consumed)) return 'invalid';
            const groups: string[] = [];
            for (let i = 0; i < 8; i++) groups.push(buf.readUInt16BE(16 + i * 2).toString(16));
            return { consumed, address: groups.join(':') };
        }
        // AF_UNSPEC or a family the hub does not serve: the connection is the proxy's own.
        return family === 0 ? { consumed } : 'invalid';
    }
    const prefix = 'PROXY ';
    const head = buf.subarray(0, Math.min(buf.length, prefix.length)).toString('latin1');
    if (!prefix.startsWith(head)) return 'invalid';
    const end = buf.indexOf('\r\n');
    if (end < 0) return buf.length >= V1_MAX ? 'invalid' : 'more';
    if (end + 2 > V1_MAX) return 'invalid';
    const parts = buf.subarray(0, end).toString('latin1').split(' ');
    if (parts[1] === 'UNKNOWN') return { consumed: end + 2 };
    if (parts.length !== 6 || (parts[1] !== 'TCP4' && parts[1] !== 'TCP6')) return 'invalid';
    const address = parts[2];
    if (isIP(address) !== (parts[1] === 'TCP4' ? 4 : 6)) return 'invalid';
    return { consumed: end + 2, address };
}

/** Whether buf[from, end) is whole TLVs (a type byte, a 2-byte length, that many bytes), each skipped unread. */
function tlvsFit(buf: Buffer, from: number, end: number): boolean {
    let at = from;
    while (at < end) {
        if (at + 3 > end) return false;
        at += 3 + buf.readUInt16BE(at + 1);
    }
    return at === end;
}

/** The proxies RUNTIME_HUB_PROXY_PROTOCOL_FROM names (addresses or CIDRs); throws on anything else. */
export function trustedProxies(entries: readonly string[]): (address: string | undefined) => boolean {
    const list = new BlockList();
    for (const raw of entries) {
        const [ip, bits, extra] = raw.split('/');
        const family = isIP(ip);
        if (!family || extra !== undefined) throw new Error(`RUNTIME_HUB_PROXY_PROTOCOL_FROM: ${raw} is not an address or a CIDR`);
        const type = family === 4 ? 'ipv4' : 'ipv6';
        if (bits === undefined) list.addAddress(ip, type);
        else {
            const prefix = Number(bits);
            if (!/^[0-9]{1,3}$/.test(bits) || prefix > (family === 4 ? 32 : 128)) throw new Error(`RUNTIME_HUB_PROXY_PROTOCOL_FROM: ${raw} is not an address or a CIDR`);
            list.addSubnet(ip, prefix, type);
        }
    }
    return (address) => {
        if (!address) return false;
        // An IPv4 peer on a dual-stack socket reads ::ffff:a.b.c.d.
        const plain = address.startsWith('::ffff:') && isIP(address.slice(7)) === 4 ? address.slice(7) : address;
        const family = isIP(plain);
        return family !== 0 && list.check(plain, family === 4 ? 'ipv4' : 'ipv6');
    };
}

const stated = new WeakMap<object, string>();

/**
 * The client a request came from: the address a trusted proxy stated for its connection, else the socket's own. Takes
 * the TLS socket a route sees (whose parent is the TCP socket the header arrived on) or the TCP socket itself.
 */
export function clientAddressOf(socket: { remoteAddress?: string } | undefined): string | undefined {
    if (!socket) return undefined;
    const parent = (socket as { _parent?: object })._parent;
    return stated.get(socket) ?? (parent ? stated.get(parent) : undefined) ?? socket.remoteAddress;
}

/**
 * Hands `socket` to `accept` once its client is known: at once for a peer that is not a trusted proxy, after its PROXY
 * header for one that is (the bytes after the header stay in the socket for TLS). A trusted proxy that sends no valid
 * header in time is disconnected.
 */
export function acceptProxied(socket: Socket, trusted: (address: string | undefined) => boolean, accept: (socket: Socket) => void, timeoutMs = PROXY_HEADER_TIMEOUT_MS): void {
    if (!trusted(socket.remoteAddress)) return accept(socket);
    let buf = Buffer.alloc(0);
    const timer = setTimeout(() => socket.destroy(), timeoutMs);
    const onData = (chunk: Buffer) => {
        buf = Buffer.concat([buf, chunk]);
        const header = parseProxyHeader(buf);
        if (header === 'more') return;
        socket.off('data', onData);
        clearTimeout(timer);
        if (header === 'invalid') return void socket.destroy();
        socket.pause();
        if (header.address) stated.set(socket, header.address);
        const rest = buf.subarray(header.consumed);
        if (rest.length) socket.unshift(rest);
        accept(socket);
    };
    socket.on('data', onData);
    socket.once('error', () => clearTimeout(timer));
    socket.once('close', () => clearTimeout(timer));
}
