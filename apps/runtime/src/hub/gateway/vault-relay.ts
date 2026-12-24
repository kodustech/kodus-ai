import type { IncomingMessage } from 'http';
import { connect as netConnect, type Socket } from 'net';
import type { Duplex } from 'stream';

import { WebSocketServer, type RawData, type WebSocket } from 'ws';

import { CellStreams } from './relay-streams';

/**
 * The cells' way to OpenBao when it is not reachable from them (Cloud: never exposed publicly). A cell opens one
 * WebSocket per TCP connection on `/cells/vault`, over its mTLS connection to the hub, and runs its own TLS to OpenBao
 * inside it (with its client certificate, listener/mtls.hcl). The hub pipes the bytes to the one configured OpenBao
 * address and nowhere else, never terminates that TLS, and so never sees a token or a secret. A stream opens only
 * while the cell holds a live claim the hub minted an OpenBao token for (runtime_claims.secrets_at, any replica), and
 * ends at its byte or time bound. A cell holds at most `maxStreamsPerCell` streams at once on a replica: one claim
 * never opens an unbounded number of sockets to the store every organization shares. Logs carry the cell, the bytes
 * and why it ended, never a payload.
 */
export interface VaultRelayConfig {
    /** OpenBao's internal address: the only destination (RUNTIME_OPENBAO_ADDR's host and port). */
    host: string;
    port: number;
    /** Both directions together, per stream. */
    maxBytes: number;
    /** Per stream, from the upgrade. */
    maxMs: number;
    /** Streams one cell holds open at once on this replica (VAULT_RELAY_MAX_STREAMS_PER_CELL when absent). */
    maxStreamsPerCell?: number;
}

export const VAULT_RELAY_PATH = '/cells/vault';
/** A KV read or a login is a few KB: 1 MiB and 60 s per stream leave room and bound abuse. */
export const VAULT_RELAY_MAX_BYTES = 1 << 20;
export const VAULT_RELAY_MAX_MS = 60_000;
/** The cell's OpenBao clients keep at most 16 (claim tokens) and 8 (the reader) connections: 32 is above both together. */
export const VAULT_RELAY_MAX_STREAMS_PER_CELL = 32;
/** A TLS record is at most 16 KiB plus overhead; a cell's frame is one or more of them. */
const MAX_FRAME = 64 << 10;

export type VaultRelayLog = (level: 'info' | 'warn', msg: string, fields: Record<string, unknown>) => void;

export class VaultRelay {
    private readonly wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME, perMessageDeflate: false });
    private readonly streams: CellStreams;

    constructor(
        private readonly config: VaultRelayConfig,
        /** Whether the cell holds a live claim with secrets now. */
        private readonly admit: (cellId: string) => Promise<boolean>,
        private readonly log: VaultRelayLog,
        /** Test hook: each chunk the relay forwards, either way. */
        private readonly tap?: (chunk: Buffer) => void,
        private readonly connect: (port: number, host: string) => Socket = (port, host) => netConnect(port, host),
    ) {
        this.streams = new CellStreams(config.maxStreamsPerCell ?? VAULT_RELAY_MAX_STREAMS_PER_CELL);
    }

    /** An authenticated cell's upgrade on VAULT_RELAY_PATH; anything the request names is ignored. */
    async handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, cellId: string): Promise<void> {
        // The slot is taken before the store is asked: a burst of upgrades counts at once, not after their admissions.
        const release = this.streams.take(cellId);
        if (!release) {
            this.log('warn', 'vault.relay.refused', { cellId, why: 'too_many_streams' });
            socket.write('HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\n\r\n');
            socket.destroy();
            return;
        }
        // Listened to before the store is asked: the slot goes back with the socket whether it closes while the store
        // answers, during the upgrade or at the end of the stream. `release` counts once, whoever calls it first.
        socket.once('close', release);
        let admitted = false;
        try {
            admitted = await this.admit(cellId);
        } catch {
            admitted = false;
        }
        if (socket.destroyed) {
            // Closed while the store answered: there is nothing to upgrade and nobody to answer.
            release();
            this.log('warn', 'vault.relay.refused', { cellId, why: 'cell_closed' });
            return;
        }
        if (!admitted) {
            release();
            this.log('warn', 'vault.relay.refused', { cellId, why: 'no_secret_claim' });
            socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
            socket.destroy();
            return;
        }
        this.wss.handleUpgrade(req, socket, head, (ws) => this.pipe(ws, cellId, release));
    }

    private pipe(ws: WebSocket, cellId: string, release: () => void) {
        const started = Date.now();
        let up = 0;
        let down = 0;
        let ended = false;
        const tcp = this.connect(this.config.port, this.config.host);
        const end = (reason: string) => {
            if (ended) return;
            ended = true;
            clearTimeout(timer);
            tcp.destroy();
            ws.terminate();
            release();
            this.log('info', 'vault.relay.closed', { cellId, reason, bytesUp: up, bytesDown: down, ms: Date.now() - started });
        };
        const timer = setTimeout(() => end('time'), this.config.maxMs);
        const over = () => up + down > this.config.maxBytes;
        const pending: Buffer[] = [];
        let open = false;
        tcp.on('connect', () => {
            open = true;
            for (const b of pending.splice(0)) tcp.write(b);
        });
        ws.on('message', (data: RawData, isBinary: boolean) => {
            if (!isBinary) return end('protocol');
            const chunk = Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as ArrayBuffer);
            up += chunk.length;
            if (over()) return end('bytes');
            this.tap?.(chunk);
            if (open) tcp.write(chunk);
            else pending.push(chunk);
        });
        tcp.on('data', (chunk: Buffer) => {
            down += chunk.length;
            if (over()) return end('bytes');
            this.tap?.(chunk);
            ws.send(chunk, { binary: true });
        });
        tcp.on('end', () => {
            // OpenBao closed its side: deliver what is in flight, then close.
            if (!ended) ws.close();
        });
        tcp.on('error', () => end('upstream_error'));
        tcp.on('close', () => end('upstream_closed'));
        ws.on('close', () => end('cell_closed'));
        ws.on('error', () => end('cell_error'));
    }

    close() {
        this.wss.close();
    }
}
