import type { IncomingMessage } from 'http';
import { createHash, timingSafeEqual } from 'crypto';
import type { Duplex } from 'stream';
import type { TLSSocket } from 'tls';

import { Inject, Injectable, Logger, OnApplicationShutdown, OnModuleInit } from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';
import { WebSocketServer } from 'ws';

import { MAX_FRAME_BYTES } from '@libs/runtime/protocol';

import { RUNTIME_CONFIG, RuntimeConfig } from '../shared/config';
import { CellHub } from './cell-hub';
import { peerCert } from './gateway/peer-cert';
import { VAULT_RELAY_MAX_BYTES, VAULT_RELAY_MAX_MS, VAULT_RELAY_PATH, VaultRelay } from './gateway/vault-relay';
import { SOURCE_RELAY_PATH, SourceRelay } from './gateway/source-relay';
import { S3ObjectClient } from '../shared/evidence/s3-object-client';
import type { CellCredential } from './hub-types';

export { peerCert } from './gateway/peer-cert';

const h = (s: string) => createHash('sha256').update(s).digest();
const REVOCATION_TICK_MS = 5_000;
export const SILENCE_TICK_MS = 5_000;
const PR_IMAGE_SWEEP_TICK_MS = 60_000;

/**
 * Accepts the cells' outbound WebSocket at /cells (ADR-051): no compression,
 * 1 MiB frames, and only over mTLS with a cell certificate (ADR-054). The
 * public listener asks for a client certificate without requiring one
 * (/cells/register has none yet); secureConnection drops a socket whose
 * certificate does not chain, is revoked or is not the pinned serial, and
 * every route then demands the certificate it needs.
 */
@Injectable()
export class CellGatewayService implements OnModuleInit, OnApplicationShutdown {
    private readonly logger = new Logger('CellGateway');
    private wss?: WebSocketServer;
    private revocations?: NodeJS.Timeout;
    private silence?: NodeJS.Timeout;
    private prImages?: NodeJS.Timeout;
    private vaultRelay?: VaultRelay;
    private sourceRelay?: SourceRelay;

    constructor(
        private readonly adapterHost: HttpAdapterHost,
        @Inject(CellHub) private readonly hub: CellHub,
        @Inject(RUNTIME_CONFIG) private readonly config: RuntimeConfig,
    ) {}

    /** Plaintext test mode only: a shared per-cell token (never with TLS). */
    private testOnlyToken(cellId: string | undefined, auth: string): CellCredential | null {
        const entry = cellId ? this.config.testOnlyPlaintext?.cellTokens[cellId] : undefined;
        const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
        if (!entry || !token || !timingSafeEqual(h(entry.token), h(token))) return null;
        return { cellId: cellId!, owner: entry.owner, orgId: entry.orgId };
    }

    private async authenticate(req: IncomingMessage): Promise<CellCredential | null> {
        const peer = peerCert(req.socket);
        if (peer) return peer.presented ? this.hub.authenticateCell(peer) : null;
        return this.testOnlyToken(req.headers['x-kodus-cell-id'] as string | undefined, req.headers.authorization ?? '');
    }

    onModuleInit() {
        const server = this.adapterHost.httpAdapter.getHttpServer();
        this.wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME_BYTES, perMessageDeflate: false });
        server.on('secureConnection', (tls: TLSSocket) => {
            const peer = peerCert(tls);
            if (peer && !this.hub.handshakeAllowed(peer)) {
                this.logger.warn({ msg: 'tls.peer_refused', cn: peer.cn ?? null, serial: peer.serial ?? null, why: 'untrusted, revoked or not the pinned certificate' });
                tls.destroy();
            }
        });
        const relayTo = this.config.openBaoRelay;
        if (relayTo) {
            this.vaultRelay = new VaultRelay(
                { host: relayTo.host, port: relayTo.port, maxBytes: VAULT_RELAY_MAX_BYTES, maxMs: VAULT_RELAY_MAX_MS },
                (cellId) => this.hub.cellHoldsSecretClaim(cellId),
                (level, msg, fields) => this.logger[level === 'warn' ? 'warn' : 'log']({ msg, ...fields }),
            );
        }
        // Always routed: without a store (no RUNTIME_EVIDENCE_STORE=s3) the relay refuses every request. A worker may still
        // send repoSource (its own store is configured apart): the hub's acquire refuses it source_unavailable before
        // recording or sending anything (ClaimService.sourceRefusal), so no cell is told to fetch what this relay cannot serve.
        this.sourceRelay = new SourceRelay(
            (cellId, claimId, repo) => this.hub.claimSourceKey(cellId, claimId, repo),
            this.config.sourceStore ? new S3ObjectClient(this.config.sourceStore) : undefined,
            (level, msg, fields) => this.logger[level === 'warn' ? 'warn' : 'log']({ msg, ...fields }),
        );
        server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
            const url = new URL(req.url ?? '/', 'http://hub');
            const relay = url.pathname === VAULT_RELAY_PATH ? this.vaultRelay : url.pathname === SOURCE_RELAY_PATH ? this.sourceRelay : undefined;
            if (relay) {
                void this.authenticate(req)
                    .then((cred) => {
                        if (!cred) {
                            socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
                            socket.destroy();
                            return;
                        }
                        return relay.handleUpgrade(req, socket, head, cred.cellId);
                    })
                    .catch(() => socket.destroy());
                return;
            }
            if (url.pathname !== '/cells') return socket.destroy();
            void this.authenticate(req)
                .then((cred) => {
                    if (!cred) {
                        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
                        return socket.destroy();
                    }
                    this.accept(req, socket, head, cred);
                })
                .catch((e) => {
                    this.hub.hubMetrics.backgroundError('ws_upgrade');
                    this.logger.warn({ msg: 'ws.upgrade_failed', error: (e as Error).message });
                    socket.destroy();
                });
        });
        this.revocations = setInterval(
            () =>
                void this.hub.enforceRevocations().catch((e) => {
                    this.hub.hubMetrics.backgroundError('revocation');
                    this.logger.error({ msg: 'revocation.enforce_failed', error: (e as Error).message });
                }),
            REVOCATION_TICK_MS,
        );
        this.revocations.unref?.();
        this.silence = setInterval(
            () =>
                void this.hub.dropSilentCells().catch((e) => {
                    this.hub.hubMetrics.backgroundError('cell_silence');
                    this.logger.error({ msg: 'cell.silence_check_failed', error: (e as Error).message });
                }),
            SILENCE_TICK_MS,
        );
        this.silence.unref?.();
        this.prImages = setInterval(
            () =>
                void this.hub.sweepHeldPrImages().catch((e) => {
                    this.hub.hubMetrics.backgroundError('pr_image_sweep');
                    this.logger.error({ msg: 'pr_image.sweep_failed', error: (e as Error).message });
                }),
            PR_IMAGE_SWEEP_TICK_MS,
        );
        this.prImages.unref?.();
    }

    private accept(req: IncomingMessage, socket: Duplex, head: Buffer, cred: CellCredential) {
        this.wss!.handleUpgrade(req, socket, head, (ws) => {
            const handlers = this.hub.attach(ws, cred);
            this.logger.log({ msg: 'cell.connected', cellId: cred.cellId, owner: cred.owner });
            ws.on('message', (data, isBinary) => void handlers.onMessage(isBinary ? (data as Buffer) : data.toString()));
            ws.on('close', () => {
                this.logger.log({ msg: 'cell.disconnected', cellId: cred.cellId });
                void handlers.onClose();
            });
            ws.on('error', () => ws.terminate());
        });
    }

    onApplicationShutdown() {
        if (this.revocations) clearInterval(this.revocations);
        if (this.silence) clearInterval(this.silence);
        if (this.prImages) clearInterval(this.prImages);
        for (const c of this.wss?.clients ?? []) c.close(1012, 'hub restarting');
        this.wss?.close();
        this.vaultRelay?.close();
        this.sourceRelay?.close();
    }
}
