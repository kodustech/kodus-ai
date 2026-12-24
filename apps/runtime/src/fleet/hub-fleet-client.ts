import { Agent as HttpsAgent, request as httpsRequest } from 'https';
import { request as httpRequest } from 'http';

import type { HubFleetPort } from './per-run-host';
import { MAX_BAKE_FAILURE_DETAIL } from '@libs/runtime/protocol';
import { clipChars } from '@libs/runtime/redaction';

// runtime-fleet → hub internal fleet routes (hub/http/fleet.controller.ts),
// over mTLS with the fleet's own client certificate (OU=worker, a CN in the
// hub's RUNTIME_FLEET_ALLOWED_CNS). The token comes back once and is sealed
// by the caller's step; it is never logged.

type Post = (url: string, body: string) => Promise<{ status: number; text: string }>;

const MAX_RESPONSE_BYTES = 64 * 1024;

/** What a cell refuses cell.seal for while it is still working (`cellSeal` in the cell): the fleet asks again later. */
const SEAL_BUSY = new Set(['bake_running', 'claim_live']);

/** The cell's nack of cell.seal for a bake that ended with no image: `bake_failed_<reason>`. */
const BAKE_FAILED_CODE = /^bake_failed_[a-z_]{1,40}$/;

/** What the cell's seal ack said about the baked images (feature bakeOutcome); both absent from a cell that does not say. */
export interface SealCounts {
    bakeImagesKept?: number;
    bakeImagesWanted?: number;
}

function sealCountsOf(text: string): SealCounts {
    if (!text) return {};
    let b: { bakeImagesKept?: unknown; bakeImagesWanted?: unknown };
    try {
        b = JSON.parse(text);
    } catch (e) {
        throw new Error('hub_bad_answer', { cause: e });
    }
    return {
        ...(typeof b.bakeImagesKept === 'number' && Number.isInteger(b.bakeImagesKept) && b.bakeImagesKept >= 0 ? { bakeImagesKept: b.bakeImagesKept } : {}),
        ...(typeof b.bakeImagesWanted === 'number' && Number.isInteger(b.bakeImagesWanted) && b.bakeImagesWanted >= 0 ? { bakeImagesWanted: b.bakeImagesWanted } : {}),
    };
}

/** A failed bake's error text the hub relays from the cell's seal nack (`cellDetail`), already redacted and on one line there. */
function cellDetailOf(text: string): string | undefined {
    const b = refusalBody(text);
    return typeof b.cellDetail === 'string' && b.cellDetail.length > 0 ? clipChars(b.cellDetail, MAX_BAKE_FAILURE_DETAIL) : undefined;
}

/** The seal refused for a bake that ended with no image: the message is `bake_failed_<reason>`, `detail` the cell's error text when the hub relayed it. */
export class BakeFailedError extends Error {
    constructor(
        code: string,
        readonly detail?: string,
    ) {
        super(code);
    }
}

/** The hub's 409 body; a body that is not JSON carries neither the cell's code nor its detail. */
function refusalBody(text: string): { cellCode?: unknown; cellDetail?: unknown } {
    try {
        return JSON.parse(text) as { cellCode?: unknown; cellDetail?: unknown };
    } catch {
        return {};
    }
}

/** The cell's own nack code the hub put in its 409 (`{ code: 'refused', cellCode }`), when there is one. */
function cellCodeOf(text: string): string | undefined {
    const b = refusalBody(text);
    return typeof b.cellCode === 'string' && /^[a-z_]{1,64}$/.test(b.cellCode) ? b.cellCode : undefined;
}

export function fleetPost(opts: { tls?: { cert: string; key: string; ca: string }; testOnlyToken?: string; timeoutMs?: number }): Post {
    const agent = opts.tls ? new HttpsAgent({ cert: opts.tls.cert, key: opts.tls.key, ca: opts.tls.ca, minVersion: 'TLSv1.3', keepAlive: true }) : undefined;
    return (url, body) =>
        new Promise((resolve, reject) => {
            const u = new URL(url);
            if (u.protocol === 'https:' && !agent) return reject(new Error('fleet TLS material is required for an https hub'));
            const headers: Record<string, string> = { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)) };
            if (opts.testOnlyToken) headers.authorization = `Bearer ${opts.testOnlyToken}`;
            const send = u.protocol === 'https:' ? httpsRequest : httpRequest;
            const req = send(u, { method: 'POST', headers, ...(agent ? { agent } : {}) }, (res) => {
                const chunks: Buffer[] = [];
                let size = 0;
                res.on('data', (c: Buffer) => {
                    size += c.length;
                    if (size > MAX_RESPONSE_BYTES) return req.destroy(new Error('hub answer too large'));
                    chunks.push(c);
                });
                res.on('end', () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }));
                res.on('error', reject);
            });
            req.setTimeout(opts.timeoutMs ?? 30_000, () => req.destroy(new Error('hub request timed out')));
            req.on('error', reject);
            req.end(body);
        });
}

export class HubFleetClient implements HubFleetPort {
    constructor(
        private readonly hubInternalUrl: string,
        private readonly post: Post,
    ) {}

    async mint(req: { hostId: string; poolId: string; boundKey: string | null; ttlSeconds: number }) {
        const res = await this.post(`${this.hubInternalUrl}/internal/fleet/registration-tokens`, JSON.stringify(req));
        if (res.status === 200) {
            const body = JSON.parse(res.text) as { token?: unknown };
            if (typeof body.token !== 'string' || !body.token.startsWith('kcf_')) throw new Error('hub answered a registration token it should not');
            return { ok: true as const, token: body.token };
        }
        if (res.status === 404 || res.status === 409) {
            const code = (() => {
                try {
                    return String((JSON.parse(res.text) as { code?: unknown }).code ?? 'refused');
                } catch {
                    return 'refused';
                }
            })();
            return { ok: false as const, reason: code };
        }
        throw new Error(`hub fleet token answered ${res.status}`);
    }

    async retire(hostId: string) {
        const res = await this.post(`${this.hubInternalUrl}/internal/fleet/hosts/${encodeURIComponent(hostId)}/retire`, '{}');
        if (res.status !== 200) throw new Error(`hub fleet retire answered ${res.status}`);
    }

    /** Binds a warm host's cell to a Run's key; false when the hub refused (the cell is not warm, not connected or not that org's). */
    async bind(hostId: string, from: string, to: string) {
        const res = await this.post(`${this.hubInternalUrl}/internal/fleet/hosts/${encodeURIComponent(hostId)}/bind`, JSON.stringify({ from, to }));
        if (res.status === 200) return true;
        if (res.status === 409) return false;
        throw new Error(`hub fleet bind answered ${res.status}`);
    }

    /** A request whose network failure is a short code (`hub_timeout`, `hub_unreachable`): a template build records it as its cause. */
    private async call(url: string): Promise<{ status: number; text: string }> {
        try {
            return await this.post(url, '{}');
        } catch (e) {
            throw new Error((e as Error).message === 'hub request timed out' ? 'hub_timeout' : 'hub_unreachable', { cause: e });
        }
    }

    /**
     * Asks the hub to have the template host's cell seal itself; resolves once the cell acked. A cell that is still working
     * (a bake in progress, a claim live) throws `seal_busy_<its code>`, to be asked again; a bake that ended with no image `bake_failed_<reason>`; any other refusal `seal_refused_<status>`.
     */
    async seal(hostId: string): Promise<SealCounts> {
        const res = await this.call(`${this.hubInternalUrl}/internal/fleet/hosts/${encodeURIComponent(hostId)}/seal`);
        if (res.status === 200) return sealCountsOf(res.text);
        const cellCode = cellCodeOf(res.text);
        // A bake the cell accepted ended with no image (cell.seal nack bake_failed_<reason>): the build fails on it, named.
        if (res.status === 409 && cellCode && BAKE_FAILED_CODE.test(cellCode)) throw new BakeFailedError(cellCode, cellDetailOf(res.text));
        throw new Error(res.status === 409 && cellCode && SEAL_BUSY.has(cellCode) ? `seal_busy_${cellCode}` : `seal_refused_${res.status}`);
    }

    async connection(hostId: string): Promise<{ cellId: string | null; connected: boolean }> {
        const res = await this.call(`${this.hubInternalUrl}/internal/fleet/hosts/${encodeURIComponent(hostId)}/connection`);
        if (res.status !== 200) throw new Error(`connection_refused_${res.status}`);
        let b: { cellId?: unknown; connected?: unknown };
        try {
            b = JSON.parse(res.text);
        } catch {
            throw new Error('hub_bad_answer');
        }
        return { cellId: typeof b.cellId === 'string' ? b.cellId : null, connected: b.connected === true };
    }
}
