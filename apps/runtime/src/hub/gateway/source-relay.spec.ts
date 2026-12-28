import { readFileSync } from 'fs';
import { createServer, type Server } from 'http';
import { connect, type AddressInfo } from 'net';
import { join } from 'path';

import { WebSocket } from 'ws';

import { SOURCE_RELAY_FRAME_BYTES, SOURCE_RELAY_MAX_STREAMS_PER_CELL, SOURCE_RELAY_PATH, SourceRelay, type SourceObjects } from './source-relay';

// /cells/source: the object of a claim's repository goes only to the cell that holds the claim live, as binary frames
// of at most 64 KiB, then a close 1000. A refusal is an HTTP status before any upgrade; the key never reaches a log.

const KEY = `rt/sources/org-a/${'1'.repeat(32)}/${'a'.repeat(40)}.tar.gz`;

const streamOf = (chunks: Buffer[]) =>
    new ReadableStream<Uint8Array>({
        start(c) {
            for (const x of chunks) c.enqueue(new Uint8Array(x));
            c.close();
        },
    });

type Log = { level: string; msg: string; fields: Record<string, unknown> };

async function serve(relay: SourceRelay, cellId = 'cell-a'): Promise<{ server: Server; port: number }> {
    const server = createServer();
    server.on('upgrade', (req, socket, head) => {
        const path = new URL(req.url ?? '/', 'http://hub').pathname;
        if (path !== SOURCE_RELAY_PATH) return socket.destroy();
        void relay.handleUpgrade(req, socket, head, cellId);
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    return { server, port: (server.address() as AddressInfo).port };
}

/** The frames a client reads, how the socket closed, or the HTTP status that refused it. */
function fetchSource(port: number, query: string): Promise<{ frames: Buffer[]; code?: number; status?: number }> {
    return new Promise((resolve) => {
        const frames: Buffer[] = [];
        const ws = new WebSocket(`ws://127.0.0.1:${port}${SOURCE_RELAY_PATH}?${query}`);
        ws.on('message', (d: Buffer, binary: boolean) => {
            if (binary) frames.push(Buffer.from(d));
        });
        ws.on('unexpected-response', (_req, res) => resolve({ frames, status: res.statusCode }));
        ws.on('close', (code) => resolve({ frames, code }));
        ws.on('error', () => undefined);
    });
}

const objects = (body: Buffer[] | null, contentLength?: number): SourceObjects & { asked: string[] } => {
    const asked: string[] = [];
    return {
        asked,
        async getStream(key: string, opts: { maxBytes?: number }) {
            asked.push(key);
            if (!body) return null;
            const length = contentLength ?? body.reduce((n, b) => n + b.length, 0);
            if (opts.maxBytes !== undefined && length > opts.maxBytes) throw Object.assign(new Error('s3 get failed: 413 TooLarge'), { status: 413 });
            return { contentLength: length, body: streamOf(body) };
        },
    };
};

describe('SourceRelay', () => {
    const servers: Server[] = [];
    afterEach(() => {
        for (const s of servers.splice(0)) s.close();
    });
    const start = async (relay: SourceRelay) => {
        const s = await serve(relay);
        servers.push(s.server);
        return s.port;
    };

    it("serves the claim's object to its cell in frames of at most 64 KiB, then closes 1000", async () => {
        const logs: Log[] = [];
        const body = [Buffer.alloc(150_000, 1), Buffer.alloc(10, 2)];
        const store = objects(body);
        const admitted: string[][] = [];
        const relay = new SourceRelay(
            async (cellId, claimId, repo) => {
                admitted.push([cellId, claimId, repo]);
                return KEY;
            },
            store,
            (level, msg, fields) => void logs.push({ level, msg, fields }),
        );
        const port = await start(relay);
        const out = await fetchSource(port, 'claim=claim-1&repo=primary');
        expect(out.code).toBe(1000);
        expect(Buffer.concat(out.frames)).toEqual(Buffer.concat(body));
        expect(Math.max(...out.frames.map((f) => f.length))).toBeLessThanOrEqual(SOURCE_RELAY_FRAME_BYTES);
        expect(admitted).toEqual([['cell-a', 'claim-1', 'primary']]);
        expect(store.asked).toEqual([KEY]);
        expect(logs).toEqual([{ level: 'info', msg: 'source.relay.served', fields: expect.objectContaining({ cellId: 'cell-a', claimId: 'claim-1', bytes: 150_010 }) }]);
        expect(JSON.stringify(logs)).not.toContain('sources/');
    });

    it('refuses with 403 a cell that does not hold the claim live, and reads nothing', async () => {
        const logs: Log[] = [];
        const store = objects([Buffer.from('gz')]);
        const port = await start(new SourceRelay(async () => null, store, (level, msg, fields) => void logs.push({ level, msg, fields })));
        expect(await fetchSource(port, 'claim=claim-1&repo=primary')).toMatchObject({ status: 403, frames: [] });
        expect(store.asked).toEqual([]);
        expect(logs).toEqual([{ level: 'warn', msg: 'source.relay.refused', fields: { cellId: 'cell-a', claimId: 'claim-1', why: 'not_this_cells_claim' } }]);
    });

    it('refuses a request that names no valid claim or repository before asking the store', async () => {
        let asked = 0;
        const port = await start(new SourceRelay(async () => (asked++, KEY), objects([Buffer.from('gz')]), () => undefined));
        expect(await fetchSource(port, 'claim=claim-1&repo=../x')).toMatchObject({ status: 403 });
        expect(await fetchSource(port, 'repo=primary')).toMatchObject({ status: 403 });
        expect(asked).toBe(0);
    });

    it('refuses with 404 when the hub has no store or the object is gone', async () => {
        const noStore = await start(new SourceRelay(async () => KEY, undefined, () => undefined));
        expect(await fetchSource(noStore, 'claim=claim-1&repo=primary')).toMatchObject({ status: 404 });
        const gone = await start(new SourceRelay(async () => KEY, objects(null), () => undefined));
        expect(await fetchSource(gone, 'claim=claim-1&repo=primary')).toMatchObject({ status: 404 });
    });

    it('holds at most the bound of downloads for one cell at once and frees the slot when one ends or is refused', async () => {
        const logs: Log[] = [];
        // An object that never ends: the download stays open until the cell closes it.
        let cancelled = 0;
        const endless: SourceObjects = {
            async getStream() {
                // One chunk, then nothing more and no end.
                return { contentLength: 10, body: new ReadableStream<Uint8Array>({ start: (c) => c.enqueue(new Uint8Array(1)), cancel: () => void cancelled++ }) };
            },
        };
        let admit = true;
        const port = await start(new SourceRelay(async () => (admit ? KEY : null), endless, (level, msg, fields) => void logs.push({ level, msg, fields }), { maxBytes: 1 << 30, maxMs: 60_000, maxStreamsPerCell: 1 }));
        const first = new WebSocket(`ws://127.0.0.1:${port}${SOURCE_RELAY_PATH}?claim=claim-1&repo=primary`);
        await new Promise((res) => first.once('message', res));
        expect(await fetchSource(port, 'claim=claim-1&repo=primary')).toMatchObject({ status: 429, frames: [] });
        expect(logs.at(-1)).toEqual({ level: 'warn', msg: 'source.relay.refused', fields: { cellId: 'cell-a', claimId: 'claim-1', why: 'too_many_streams' } });
        await new Promise<void>((res) => (first.on('close', () => res()), first.terminate()));
        await new Promise((res) => setTimeout(res, 50));
        expect(cancelled).toBe(1);
        // A refusal holds no slot: two in a row answer 403, never 429.
        admit = false;
        expect(await fetchSource(port, 'claim=claim-1&repo=primary')).toMatchObject({ status: 403 });
        expect(await fetchSource(port, 'claim=claim-1&repo=primary')).toMatchObject({ status: 403 });
        admit = true;
        const again = new WebSocket(`ws://127.0.0.1:${port}${SOURCE_RELAY_PATH}?claim=claim-1&repo=primary`);
        await new Promise((res) => again.once('message', res));
        again.terminate();
    });

    it('gives the slot and the read back once when the connection of the cell closes while the object is opened', async () => {
        const logs: Log[] = [];
        let cancelled = 0;
        const endless: SourceObjects = {
            async getStream() {
                return { contentLength: 10, body: new ReadableStream<Uint8Array>({ start: (c) => c.enqueue(new Uint8Array(1)), cancel: () => void cancelled++ }) };
            },
        };
        // The store answers this upgrade only after its socket has closed.
        let gone: Promise<void> = Promise.resolve();
        let asked = () => undefined as void;
        const relay = new SourceRelay(
            async () => {
                asked();
                await gone;
                return KEY;
            },
            endless,
            (level, msg, fields) => void logs.push({ level, msg, fields }),
            { maxBytes: 1 << 30, maxMs: 60_000, maxStreamsPerCell: 2 },
        );
        const server = createServer();
        servers.push(server);
        let closing = 1;
        server.on('upgrade', (req, socket, head) => {
            // The gateway's TLS socket listens for errors; a plain test socket needs its own listener for the reset.
            socket.on('error', () => undefined);
            if (closing-- > 0) gone = new Promise((res) => socket.once('close', () => res()));
            void relay.handleUpgrade(req, socket, head, 'cell-a');
        });
        await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
        const port = (server.address() as AddressInfo).port;
        const path = `${SOURCE_RELAY_PATH}?claim=claim-1&repo=primary`;

        const reachedStore = new Promise<void>((res) => (asked = res));
        const cell = connect(port, '127.0.0.1');
        cell.on('error', () => undefined);
        cell.write(`GET ${path} HTTP/1.1\r\nHost: hub\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n`);
        await reachedStore;
        cell.resetAndDestroy();
        await gone;
        await new Promise((res) => setTimeout(res, 50));
        expect(logs).toEqual([{ level: 'warn', msg: 'source.relay.refused', fields: { cellId: 'cell-a', claimId: 'claim-1', why: 'cell_closed' } }]);
        // The object opened for the closed upgrade is read by nobody: its read ended.
        expect(cancelled).toBe(1);
        // Both slots are free again, and no more than both: the closed upgrade counted once, either way.
        const first = new WebSocket(`ws://127.0.0.1:${port}${path}`);
        await new Promise((res) => first.once('message', res));
        const second = new WebSocket(`ws://127.0.0.1:${port}${path}`);
        await new Promise((res) => second.once('message', res));
        expect(await fetchSource(port, 'claim=claim-1&repo=primary')).toMatchObject({ status: 429, frames: [] });
        for (const ws of [first, second]) await new Promise<void>((res) => (ws.on('close', () => res()), ws.terminate()));
        relay.close();
    });

    it('refuses an object past the byte bound, stated or streamed', async () => {
        const stated = await start(new SourceRelay(async () => KEY, objects([Buffer.alloc(10)], 5000), () => undefined, { maxBytes: 1000, maxMs: 60_000 }));
        expect(await fetchSource(stated, 'claim=claim-1&repo=primary')).toMatchObject({ status: 413 });
        // A length that lies: the relay counts what it sends and cuts the stream, never a clean close.
        const logs: Log[] = [];
        const lying = await start(new SourceRelay(async () => KEY, objects([Buffer.alloc(800), Buffer.alloc(800)], 10), (level, msg, fields) => void logs.push({ level, msg, fields }), { maxBytes: 1000, maxMs: 60_000 }));
        const out = await fetchSource(lying, 'claim=claim-1&repo=primary');
        expect(out.code).not.toBe(1000);
        expect(logs.at(-1)).toMatchObject({ msg: 'source.relay.refused', fields: { why: 'bytes' } });
    });
});

describe('SourceRelay per-cell bound', () => {
    it("is not below the claims a cell runs at once, since the cell takes a 429 as final, and stays bounded", () => {
        const config = readFileSync(join(__dirname, '../../../../runtime-cell/internal/agent/config.go'), 'utf8');
        const maxClaims = Number(/cfg\.MaxClaims == 0 \{\s*cfg\.MaxClaims = (\d+)/.exec(config)?.[1]);
        expect(maxClaims).toBeGreaterThan(0);
        expect(SOURCE_RELAY_MAX_STREAMS_PER_CELL).toBeGreaterThanOrEqual(maxClaims);
        expect(SOURCE_RELAY_MAX_STREAMS_PER_CELL).toBeLessThanOrEqual(64);
    });
});
