import type { IncomingMessage } from 'http';
import type { Duplex } from 'stream';

import { WebSocketServer, type WebSocket } from 'ws';

import { SOURCE_MAX_BYTES } from '../../shared/evidence/source-objects';
import { CellStreams } from './relay-streams';

/**
 * A claim's repository tarball, for a cell that downloads from the hub (claim.acquire repoSource 'hub', feature
 * hubSource): an org's personal forge token never leaves the product, so the worker staged the commit's tarball in
 * the Runtime bucket and recorded its key with the claim. The cell opens `/cells/source?claim=<claimId>&repo=<primary|alias>`
 * over its mTLS connection; any replica serves it, only while runtime_claims has that claim live on that cell with
 * that repository's key. The object goes out as binary frames of at most 64 KiB, then a close 1000. A cell holds at
 * most `maxStreamsPerCell` downloads at once on a replica. Logs carry the cell, the claim and the bytes, never the key.
 */
export const SOURCE_RELAY_PATH = '/cells/source';
/** 2 GiB at a few MB/s; the worker's staging has the same bound. */
export const SOURCE_RELAY_MAX_MS = 10 * 60_000;
export const SOURCE_RELAY_FRAME_BYTES = 64 << 10;
/**
 * A claim downloads its repositories one after another, and a cell runs up to 20 claims at once (MaxClaims in
 * apps/runtime-cell/internal/agent/config.go) and takes a 429 as final: 32 lets every claim download side by side.
 */
export const SOURCE_RELAY_MAX_STREAMS_PER_CELL = 32;

export interface SourceRelayLimits {
    maxBytes: number;
    maxMs: number;
    /** Downloads one cell holds open at once on this replica (SOURCE_RELAY_MAX_STREAMS_PER_CELL when absent). */
    maxStreamsPerCell?: number;
}

/** The object store the relay reads (S3ObjectClient.getStream). */
export interface SourceObjects {
    getStream(key: string, opts: { maxBytes?: number; timeoutMs?: number }): Promise<{ contentLength: number; body: ReadableStream<Uint8Array> } | null>;
}

export type SourceRelayLog = (level: 'info' | 'warn', msg: string, fields: Record<string, unknown>) => void;

const CLAIM = /^[A-Za-z0-9_.:-]{1,256}$/;
const REPO = /^[a-z0-9][a-z0-9._-]{0,62}$/;

const STATUS_TEXT: Record<number, string> = { 403: 'Forbidden', 404: 'Not Found', 413: 'Payload Too Large', 429: 'Too Many Requests' };

class Refusal {
    constructor(
        readonly status: number,
        readonly why: string,
    ) {}
}

export class SourceRelay {
    private readonly wss = new WebSocketServer({ noServer: true, maxPayload: 1024, perMessageDeflate: false });
    private readonly streams: CellStreams;

    constructor(
        /** The object key of that claim's repository when the cell holds the claim live (HubStore.claimSourceKey). */
        private readonly admit: (cellId: string, claimId: string, repo: string) => Promise<string | null>,
        /** Absent: no S3 store on this hub, every request is refused. */
        private readonly objects: SourceObjects | undefined,
        private readonly log: SourceRelayLog,
        private readonly limits: SourceRelayLimits = { maxBytes: SOURCE_MAX_BYTES, maxMs: SOURCE_RELAY_MAX_MS },
    ) {
        this.streams = new CellStreams(limits.maxStreamsPerCell ?? SOURCE_RELAY_MAX_STREAMS_PER_CELL);
    }

    /** An authenticated cell's upgrade on SOURCE_RELAY_PATH. */
    async handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, cellId: string): Promise<void> {
        const url = new URL(req.url ?? '/', 'http://hub');
        const claimId = url.searchParams.get('claim') ?? '';
        const repo = url.searchParams.get('repo') ?? '';
        let object: { contentLength: number; body: ReadableStream<Uint8Array> } | undefined;
        const claimField = CLAIM.test(claimId) ? { claimId } : {};
        /** Ends a read no stream took over: the store's connection goes back with it. */
        const cancelUnread = () => {
            if (object && !object.body.locked) void object.body.cancel().catch((e: Error) => this.log('warn', 'source.relay.cancel_failed', { cellId, ...claimField, error: e?.name ?? 'error' }));
        };
        // The slot is taken before the claim is read and the object opened: a burst of upgrades counts at once.
        const release = this.streams.take(cellId);
        // Listened to before the store is asked: the slot and the read go back with the socket whether it closes while
        // the object is opened, during the upgrade or at the end of the stream. `release` counts once.
        if (release) {
            socket.once('close', () => {
                release();
                cancelUnread();
            });
        }
        try {
            if (!release) throw new Refusal(429, 'too_many_streams');
            object = await this.open(cellId, claimId, repo);
        } catch (e) {
            release?.();
            const r = e instanceof Refusal ? e : new Refusal(502, 'store_error');
            this.log('warn', 'source.relay.refused', { cellId, ...claimField, why: r.why });
            socket.write(`HTTP/1.1 ${r.status} ${STATUS_TEXT[r.status] ?? 'Bad Gateway'}\r\nConnection: close\r\n\r\n`);
            socket.destroy();
            return;
        }
        const body = object.body;
        if (socket.destroyed) {
            // Closed while the object was opened: there is nothing to upgrade, and the read just opened ends here.
            release();
            cancelUnread();
            this.log('warn', 'source.relay.refused', { cellId, ...claimField, why: 'cell_closed' });
            return;
        }
        this.wss.handleUpgrade(req, socket, head, (ws) => void this.send(ws, body, cellId, claimId, release));
    }

    private async open(cellId: string, claimId: string, repo: string) {
        if (!CLAIM.test(claimId) || !REPO.test(repo)) throw new Refusal(403, 'bad_request');
        if (!this.objects) throw new Refusal(404, 'no_store');
        // A store error here reaches handleUpgrade's catch: refused 502, logged.
        const key = await this.admit(cellId, claimId, repo);
        if (!key) throw new Refusal(403, 'not_this_cells_claim');
        const object = await this.objects.getStream(key, { maxBytes: this.limits.maxBytes, timeoutMs: this.limits.maxMs }).catch((e: { status?: number }) => {
            throw new Refusal(e?.status === 413 ? 413 : 502, e?.status === 413 ? 'too_large' : 'store_error');
        });
        if (!object) throw new Refusal(404, 'no_object');
        return object;
    }

    private async send(ws: WebSocket, body: ReadableStream<Uint8Array>, cellId: string, claimId: string, release: () => void) {
        const started = Date.now();
        let bytes = 0;
        let ended = false;
        const reader = body.getReader();
        const end = (reason: string, code?: number) => {
            if (ended) return;
            ended = true;
            clearTimeout(timer);
            release();
            void reader.cancel().catch((e: Error) => this.log('warn', 'source.relay.cancel_failed', { cellId, claimId, error: e?.name ?? 'error' }));
            if (code === 1000) ws.close(1000);
            else ws.terminate();
            const fields = { cellId, claimId, bytes, ms: Date.now() - started };
            if (reason === 'served') this.log('info', 'source.relay.served', fields);
            else this.log('warn', 'source.relay.refused', { ...fields, why: reason });
        };
        const timer = setTimeout(() => end('time'), this.limits.maxMs);
        ws.on('close', () => end('cell_closed'));
        ws.on('error', () => end('cell_error'));
        // The cell only reads: anything it sends is a protocol error.
        ws.on('message', () => end('protocol'));
        const write = (chunk: Uint8Array) => new Promise<void>((resolve, reject) => ws.send(chunk, { binary: true }, (err) => (err ? reject(err) : resolve())));
        try {
            for (;;) {
                const { done, value } = await reader.read();
                if (ended) return;
                if (done) break;
                bytes += value.byteLength;
                if (bytes > this.limits.maxBytes) return end('bytes');
                for (let at = 0; at < value.byteLength; at += SOURCE_RELAY_FRAME_BYTES) {
                    await write(value.subarray(at, at + SOURCE_RELAY_FRAME_BYTES));
                    if (ended) return;
                }
            }
            end('served', 1000);
        } catch {
            end(ended ? 'cell_closed' : 'store_error');
        }
    }

    close() {
        this.wss.close();
    }
}
