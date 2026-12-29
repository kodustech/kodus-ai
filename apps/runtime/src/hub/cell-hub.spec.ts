import probeOkFixture from '@libs/runtime/protocol/fixtures/step-result-probe-ok.json';
import { decideProbe } from '@libs/runtime/gate/gate';
import { toGateStep } from '../worker/run/probe-fields';
import type { Probe, ProbeResult } from '@libs/runtime/probe';
import { generateKeyPairSync, randomUUID, X509Certificate } from 'crypto';

import { decodeFrame, MIN_CELL_PROTOCOL_VERSION, PROTOCOL_VERSION } from '@libs/runtime/protocol';
import { InMemoryRunStreamStore } from '@libs/runtime/run/testing';
import { RuntimeMetrics } from '@libs/runtime/telemetry';

import { generateCellRegistrationToken } from '@libs/runtime/contracts/cell-token';

import { createCa, createCsr, normalizeSerial } from './ca/x509';
import { CellCredential, CellHub, HubLogLine } from './cell-hub';
import { InternalController } from './http/internal.controller';
import { claimIdFor } from './claims/claim.service';
import type { Blocked } from '@libs/runtime/environment/environment-runtime';
import { InMemoryHubStore } from './testing';

class FakeSocket {
    sent: any[] = [];
    closed = false;
    send(d: string) {
        const r = decodeFrame(d);
        if ('code' in r) throw new Error(`hub sent an invalid frame: ${r.code} ${r.message}`);
        this.sent.push(r.message);
    }
    close() {
        this.closed = true;
    }
    last(type?: string) {
        return [...this.sent].reverse().find((m) => !type || m.type === type);
    }
}

const SHA = 'a'.repeat(40);
const frame = (cellId: string, type: string, body: unknown, extra: Record<string, unknown> = {}) =>
    JSON.stringify({ v: PROTOCOL_VERSION, id: randomUUID(), cellId, type, body, ...extra });
/** What a hello may add (absent: an older cell that names nothing). */
type HelloCaps = {
    features?: string[];
    maxClaimSize?: { memoryMb: number; cpus: number };
    isolation?: string;
    capabilities?: {
        backends: string[];
        snapshotMemory: boolean;
        nestedDocker: boolean;
        kvm: boolean;
        arch: string;
        maxSize?: { memoryMb: number; cpus: number };
        defaultSize?: { memoryMb: number; cpus: number };
    };
};
const hello = (cellId: string, owner = 'kodus', caps: HelloCaps = {}) => frame(cellId, 'hello', { versions: [1], driver: 'fake', isolation: 'vm', regions: ['local'], owner, ...caps });
/** A cell of this build: it decodes every optional claim.acquire field and grants up to 64 GB / 16 CPUs. */
const CURRENT_CELL: HelloCaps = { features: ['seedsCache', 'claimSize', 'egressAllow', 'poolMachineSize', 'authoredFiles'], maxClaimSize: { memoryMb: 65_536, cpus: 16 } };
const CRED: Record<string, CellCredential> = {
    'cell-a': { cellId: 'cell-a', owner: 'kodus' },
    'cell-b': { cellId: 'cell-b', owner: 'customer', orgId: 'org-b' },
    'cell-c': { cellId: 'cell-c', owner: 'kodus' },
};
const CA = createCa('spec CA');
const manifest = { services: [{ name: 'web', health: 'ok' }], expose: [{ service: 'web', port: 3000, kind: 'http' }], imageId: 'img-1', seedSha: 'seed-1' };
const tick = () => new Promise((r) => setImmediate(r));
/** The claim as the worker names it: with its tenant (org-a, as every claim below). */
const ref = (claimId: string, organizationId = 'org-a') => ({ claimId, organizationId });

const probe = {
    id: 'p1',
    origin: 'agent' as const,
    purpose: 'x',
    expected: '400',
    compare: ['status' as const],
    spec: { kind: 'http' as const, target: { service: 'web', port: 3000 }, method: 'POST' as const, path: '/orders', timeoutMs: 1_000 },
};

function setup(extra: { secretTokens?: never; allowInsecureCells?: boolean; readyTimeoutMs?: number; now?: () => Date; cellSilenceMs?: number } = {}) {
    const store = new InMemoryHubStore();
    const streams = new InMemoryRunStreamStore();
    const metrics = new RuntimeMetrics();
    const violations: string[] = [];
    const logs: HubLogLine[] = [];
    jest.spyOn(metrics, 'recordProtocolViolation').mockImplementation((a) => void violations.push(a.code));
    const hub = new CellHub(store, streams, metrics, {
        replicaId: 'r1',
        replicaUrl: 'http://hub',
        ca: CA,
        log: (l) => void logs.push(l),
        ...extra,
    });
    const connect = async (cellId: string, owner = 'kodus', caps: HelloCaps = {}) => {
        const sock = new FakeSocket();
        const h = hub.attach(sock, CRED[cellId]);
        await h.onMessage(hello(cellId, owner, caps));
        return { sock, ...h };
    };
    const acquireOn = async (c: Awaited<ReturnType<typeof connect>>, cellId: string, org = 'org-a', then: 'ready' | 'failed' | 'none' = 'ready', ready: Record<string, unknown> = {}) => {
        const p = hub.acquire(cellId, {
            organizationId: org,
            environmentId: 'shop',
            runId: 'run-1',
            imageId: 'img-1',
            ref: { side: 'base', sha: SHA },
            consumer: 'runtime',
            idempotencyKey: 'run-1:base:1',
            expose: [{ service: 'web', port: 3000, kind: 'http' }],
            repo: { provider: 'github', fullName: 'acme/shop', apiBase: 'https://api.github.com' },
            repoToken: 'tok',
        });
        await tick();
        await tick();
        const req = c.sock.last('claim.acquire');
        if (req) await c.onMessage(frame(cellId, 'ack', {}, { re: req.id }));
        if (req && then === 'ready') await c.onMessage(frame(cellId, 'claim.ready', { manifest, observer: { id: 'obs-1', state: 'ready' }, ...ready }, { claimId: req.claimId }));
        if (req && then === 'failed') await c.onMessage(frame(cellId, 'claim.failed', { kind: 'resources', signature: 'create_workload', reason: 'no capacity' }, { claimId: req.claimId }));
        return p;
    };
    return { hub, store, streams, violations, logs, connect, acquireOn };
}

describe('heartbeat memory persisted for the API', () => {
    it('writes it on the first heartbeat, then only when allocatable changes or every five minutes', async () => {
        let t = Date.parse('2026-01-01T00:00:00Z');
        const { store, connect } = setup({ now: () => new Date(t) });
        const c = await connect('cell-a');
        const beat = (allocatableMb: number, committedMb: number) =>
            c.onMessage(frame('cell-a', 'heartbeat', { freeSlots: 1, claims: [], memory: { allocatableMb, committedMb, bootMb: 2048, readyMb: 1024 } }));
        const mem = () => (store.sessions.get('cell-a') as any)?.memory;
        await beat(22_528, 0);
        expect(mem()).toEqual({ allocatableMb: 22_528, committedMb: 0 });
        t += 10_000;
        await beat(22_528, 4096);
        expect(mem()).toEqual({ allocatableMb: 22_528, committedMb: 0 });
        t += 10_000;
        await beat(30_000, 4096);
        expect(mem()).toEqual({ allocatableMb: 30_000, committedMb: 4096 });
        t += 5 * 60_000;
        await beat(30_000, 8192);
        expect(mem()).toEqual({ allocatableMb: 30_000, committedMb: 8192 });
    });
});

describe('heartbeat sandbox pool persisted for the API', () => {
    it('writes it on the first heartbeat, then only when the target changes or every five minutes; a heartbeat without it leaves it', async () => {
        let t = Date.parse('2026-01-01T00:00:00Z');
        const { store, connect } = setup({ now: () => new Date(t) });
        const c = await connect('cell-a');
        const beat = (sandboxPool?: { target: number; ready: number }) =>
            c.onMessage(frame('cell-a', 'heartbeat', { freeSlots: 1, claims: [], ...(sandboxPool ? { sandboxPool } : {}) }));
        const pool = () => (store.sessions.get('cell-a') as any)?.sandboxPool;
        await beat({ target: 4, ready: 4 });
        expect(pool()).toEqual({ target: 4, ready: 4 });
        t += 10_000;
        await beat({ target: 4, ready: 1 });
        expect(pool()).toEqual({ target: 4, ready: 4 });
        t += 10_000;
        await beat({ target: 6, ready: 2 });
        expect(pool()).toEqual({ target: 6, ready: 2 });
        t += 10_000;
        await beat();
        expect(pool()).toEqual({ target: 6, ready: 2 });
        t += 5 * 60_000;
        await beat({ target: 6, ready: 5 });
        expect(pool()).toEqual({ target: 6, ready: 5 });
    });
});

describe('a cell that goes silent', () => {
    const heartbeat = (cellId: string) => frame(cellId, 'heartbeat', { freeSlots: 4, claims: [] });

    it('keeps a cell that sends heartbeats and ends the session of one that stopped, resolving the boot that waited on it', async () => {
        let t = 1_000_000;
        const { hub, store, logs, connect, acquireOn } = setup({ now: () => new Date(t), cellSilenceMs: 45_000 });
        const quiet = await connect('cell-a', 'kodus', CURRENT_CELL);
        const alive = await connect('cell-c', 'kodus', CURRENT_CELL);
        // cell-a took a claim and is building it when its path dies.
        const booting = acquireOn(quiet, 'cell-a', 'org-a', 'none');
        // Until the cell acked the claim.acquire: from here the round only waits for claim.ready.
        for (let i = 0; i < 8; i++) await tick();
        expect(quiet.sock.last('claim.acquire')).toBeDefined();

        for (let i = 0; i < 4; i++) {
            t += 10_000;
            await alive.onMessage(heartbeat('cell-c'));
            expect(await hub.dropSilentCells()).toEqual([]);
        }
        t += 10_000;
        await alive.onMessage(heartbeat('cell-c'));
        expect(await hub.dropSilentCells()).toEqual(['cell-a']);

        expect(quiet.sock.closed).toBe(true);
        expect(hub.isConnected('cell-a')).toBe(false);
        expect(hub.isConnected('cell-c')).toBe(true);
        expect((await store.session('cell-a'))?.cellId).toBeUndefined();
        expect(logs.some((l) => l.msg === 'cell.silent' && l.cellId === 'cell-a')).toBe(true);
        // The round that waited for claim.ready ends as a lost cell, which the worker asks again.
        expect(await booting).toMatchObject({ status: 'blocked', blockers: [{ kind: 'platform', signature: 'cell_lost' }] });
    });

    it('drops nothing on a check that ran late: the frames that arrived meanwhile are not read yet', async () => {
        let t = 1_000_000;
        const { hub, connect } = setup({ now: () => new Date(t), cellSilenceMs: 45_000 });
        const cell = await connect('cell-a', 'kodus', CURRENT_CELL);
        expect(await hub.dropSilentCells()).toEqual([]);
        // The process was paused for two minutes (a host that slept).
        t += 120_000;
        expect(await hub.dropSilentCells()).toEqual([]);
        // Its queued heartbeat is read before the next check.
        await cell.onMessage(heartbeat('cell-a'));
        t += 5_000;
        expect(await hub.dropSilentCells()).toEqual([]);
        // Still silent a full window later: gone.
        t += 20_000;
        expect(await hub.dropSilentCells()).toEqual([]);
        t += 20_000;
        expect(await hub.dropSilentCells()).toEqual([]);
        t += 20_000;
        expect(await hub.dropSilentCells()).toEqual(['cell-a']);
    });
});

describe('a cell that sends frames faster than the hub handles them', () => {
    class PausableSocket extends FakeSocket {
        paused = false;
        pauses = 0;
        terminated = false;
        pause() {
            this.paused = true;
            this.pauses++;
        }
        resume() {
            this.paused = false;
        }
        terminate() {
            this.terminated = true;
        }
    }
    /** A store whose heartbeat write waits until the test lets it go: the hub's DB fell behind. */
    const slowHeartbeats = (store: InMemoryHubStore) => {
        let release!: () => void;
        const gate = new Promise<void>((r) => (release = r));
        const original = store.heartbeat.bind(store);
        jest.spyOn(store, 'heartbeat').mockImplementation(async (...args) => {
            await gate;
            return original(...args);
        });
        return () => release();
    };

    it('stops reading the socket while its frames queue up, and reads again once the queue drains', async () => {
        const { hub, store } = setup();
        const sock = new PausableSocket();
        const h = hub.attach(sock, CRED['cell-a']);
        await h.onMessage(hello('cell-a'));
        const release = slowHeartbeats(store);
        const handled = Array.from({ length: 100 }, () => h.onMessage(frame('cell-a', 'heartbeat', { claims: [], freeSlots: 3 })));
        expect(sock.paused).toBe(true);
        release();
        await Promise.all(handled);
        expect(sock.paused).toBe(false);
        expect(sock.terminated).toBe(false);
        expect(hub.isConnected('cell-a')).toBe(true);
    });

    it('closes the connection of a cell whose queued frames pass the ceiling, and handles none of the excess', async () => {
        const { hub, store, logs } = setup();
        const sock = new PausableSocket();
        const h = hub.attach(sock, CRED['cell-a']);
        await h.onMessage(hello('cell-a'));
        const release = slowHeartbeats(store);
        const beats = jest.mocked(store.heartbeat);
        // Frames a paused socket still delivers (ws emits what it already read).
        const handled = Array.from({ length: 2_000 }, () => h.onMessage(frame('cell-a', 'heartbeat', { claims: [], freeSlots: 3 })));
        expect(sock.terminated).toBe(true);
        expect(sock.closed).toBe(true);
        expect(logs.some((l) => l.msg === 'cell.overloaded' && l.reason === 'inbound')).toBe(true);
        release();
        await Promise.all(handled);
        // Only the frame already being handled reached the store; the queued ones met a closed connection.
        expect(beats.mock.calls.length).toBeLessThanOrEqual(1);
    });
});

describe('cell session fencing', () => {
    it('serializes a replaced hello whose session write finishes after the next hello starts', async () => {
        const { hub, store } = setup();
        let entered!: () => void; let release!: () => void;
        const began = new Promise<void>((resolve) => { entered = resolve; });
        const gate = new Promise<void>((resolve) => { release = resolve; });
        const persist = store.upsertSession.bind(store);
        jest.spyOn(store, 'upsertSession').mockImplementationOnce(async (session) => { entered(); await gate; await persist(session); });
        const old = hub.attach(new FakeSocket(), CRED['cell-a']);
        const oldHello = old.onMessage(hello('cell-a')); await began;
        const nextSocket = new FakeSocket(); const next = hub.attach(nextSocket, CRED['cell-a']);
        const nextHello = next.onMessage(hello('cell-a'));
        await tick(); await tick();
        // Another cell's hello is independent of the blocked cell.
        const otherSocket = new FakeSocket(); const other = hub.attach(otherSocket, CRED['cell-c']);
        await other.onMessage(hello('cell-c')); expect(otherSocket.last()?.type).toBe('ack');
        release(); await Promise.all([oldHello, nextHello]);
        expect(nextSocket.last()?.type).toBe('ack');
        expect((await store.session('cell-a'))?.sessionEpoch).toBe(hub.connections.require('cell-a').sessionEpoch);
        await next.onMessage(frame('cell-a', 'heartbeat', { claims: [], freeSlots: 7 }));
        expect(store.sessions.get('cell-a')?.freeSlots).toBe(7);
    });

    it('ignores a heartbeat queued on a replaced connection', async () => {
        const { hub, store, connect } = setup();
        const old = await connect('cell-a');
        await connect('cell-a');
        await old.onMessage(
            frame('cell-a', 'heartbeat', { freeSlots: 9, claims: [] }),
        );
        expect(store.sessions.get('cell-a')?.freeSlots).toBe(0);
        expect(hub.claims.memory.view('cell-a')).toBeNull();
    });

    it('does not apply a heartbeat after its connection was replaced during persistence', async () => {
        const { hub, store, connect } = setup();
        const old = await connect('cell-a');
        let unblock!: () => void;
        let entered!: () => void;
        const enteredPromise = new Promise<void>((r) => {
            entered = r;
        });
        const gate = new Promise<void>((r) => {
            unblock = r;
        });
        const original = store.heartbeat.bind(store);
        jest.spyOn(store, 'heartbeat').mockImplementation(async (...args) => {
            entered();
            await gate;
            return original(...args);
        });
        const pending = old.onMessage(
            frame('cell-a', 'heartbeat', { freeSlots: 9, claims: [] }),
        );
        await enteredPromise;
        await connect('cell-a');
        unblock();
        await pending;
        expect(store.sessions.get('cell-a')?.freeSlots).toBe(0);
        expect(hub.claims.memory.view('cell-a')).toBeNull();
    });
});

describe('CellHub', () => {
    it('records the session on hello and refuses frames before it or for another cell', async () => {
        const { hub, store, violations } = setup();
        const sock = new FakeSocket();
        const h = hub.attach(sock, CRED['cell-a']);
        await h.onMessage(frame('cell-a', 'heartbeat', { claims: [], freeSlots: 1 }));
        expect(sock.last().body.code).toBe('hello_first');
        await h.onMessage(hello('cell-a'));
        expect(sock.last()).toMatchObject({ type: 'ack', body: { version: PROTOCOL_VERSION } });
        expect((await store.session('cell-a'))!.replicaId).toBe('r1');
        await h.onMessage(frame('cell-b', 'heartbeat', { claims: [], freeSlots: 1 }));
        expect(sock.last().body.code).toBe('wrong_cell');
        // A frame that does not decode has no id to answer: counted, not nacked.
        const sentBefore = sock.sent.length;
        await h.onMessage('{"v":1,"v":1}');
        expect(sock.sent).toHaveLength(sentBefore);
        await h.onMessage(frame('cell-a', 'exec', { stepId: randomUUID(), command: 'id', timeoutMs: 10 }, { claimId: 'claim-x' }));
        expect(sock.last().body.code).toBe('wrong_direction');
        expect(violations).toEqual(['hello_first', 'wrong_cell', 'duplicate_key', 'wrong_direction']);
    });

    // Version skew (docs/runtime/cell-distribution.md): a cell is never newer
    // than the hub it dials, and never older than MIN_CELL_PROTOCOL_VERSION.
    describe('version skew at hello', () => {
        /** Keeps the raw frames: a refusal goes out in the cell's version, which this hub's own decoder may not read. */
        class RawSocket {
            sent: any[] = [];
            send(d: string) {
                this.sent.push(JSON.parse(d));
            }
            close() {}
        }
        const helloAt = (v: number, versions: number[], id = randomUUID()) =>
            JSON.stringify({ v, id, cellId: 'cell-a', type: 'hello', body: { versions, driver: 'fake', isolation: 'vm', regions: ['local'], owner: 'kodus' } });

        it('accepts a cell of the hub protocol and frames the session in the version it chose', async () => {
            const { hub } = setup();
            const sock = new RawSocket();
            const h = hub.attach(sock, CRED['cell-a']);
            await h.onMessage(helloAt(PROTOCOL_VERSION, [MIN_CELL_PROTOCOL_VERSION, PROTOCOL_VERSION].filter((v, i, a) => a.indexOf(v) === i)));
            expect(sock.sent.at(-1)).toMatchObject({ v: PROTOCOL_VERSION, type: 'ack', body: { version: PROTOCOL_VERSION } });
        });

        it('refuses a cell newer than the hub with cell_too_new, in its own version, and keeps no session', async () => {
            const { hub, store, violations, logs } = setup();
            const sock = new RawSocket();
            const h = hub.attach(sock, CRED['cell-a']);
            const id = randomUUID();
            const newer = PROTOCOL_VERSION + 1;
            await h.onMessage(helloAt(newer, [PROTOCOL_VERSION, newer], id));
            const refusal = sock.sent.at(-1);
            expect(refusal).toMatchObject({ v: newer, re: id, type: 'nack', body: { code: 'cell_too_new' } });
            expect(refusal.body.message).toContain(`cell speaks protocol v${newer}`);
            expect(refusal.body.message).toContain(`accepts cells of protocol v${MIN_CELL_PROTOCOL_VERSION} to v${PROTOCOL_VERSION}`);
            expect(refusal.body.message).toContain('upgrade the hub first');
            expect(await store.session('cell-a')).toBeFalsy();
            expect(violations).toEqual(['cell_too_new']);
            expect(logs).toContainEqual(expect.objectContaining({ level: 'warn', msg: 'cell.refused_version', cellId: 'cell-a', code: 'cell_too_new', cellProtocol: newer, hubProtocol: PROTOCOL_VERSION, minCellProtocol: MIN_CELL_PROTOCOL_VERSION }));
            // Not a session: what it sends next is refused as before a hello.
            await h.onMessage(JSON.stringify({ v: PROTOCOL_VERSION, id: randomUUID(), cellId: 'cell-a', type: 'heartbeat', body: { claims: [], freeSlots: 1 } }));
            expect(sock.sent.at(-1).body.code).toBe('hello_first');
        });

        it('a refused cell that upgrades or downgrades to the hub protocol is accepted on the same connection', async () => {
            const { hub, store } = setup();
            const sock = new RawSocket();
            const h = hub.attach(sock, CRED['cell-a']);
            await h.onMessage(helloAt(PROTOCOL_VERSION + 1, [PROTOCOL_VERSION + 1]));
            await h.onMessage(helloAt(PROTOCOL_VERSION, [PROTOCOL_VERSION]));
            expect(sock.sent.at(-1)).toMatchObject({ type: 'ack', body: { version: PROTOCOL_VERSION } });
            expect(await store.session('cell-a')).toBeTruthy();
        });
    });

    it('binds a claim, routes a probe and accepts only the result of a step it sent', async () => {
        const { hub, streams, violations, connect, acquireOn } = setup();
        const c = await connect('cell-a');
        const claim: any = await acquireOn(c, 'cell-a');
        expect(claim.claimId).toMatch(/^claim-/);

        const forged = randomUUID();
        await c.onMessage(frame('cell-a', 'step.result', { stepId: forged, executor: 'observer', imageId: 'img-1', vmHealth: 'ok' }, { claimId: claim.claimId }));
        expect(violations).toContain('unknown_step');

        const pending = hub.probe(ref(claim.claimId), probe);
        await tick();
        await tick();
        await tick();
        const sent = c.sock.last('probe.run');
        expect(sent.claimId).toBe(claim.claimId);
        const stepId = sent.body.stepId;
        await c.onMessage(
            frame(
                'cell-a',
                'step.result',
                {
                    stepId,
                    executor: 'observer',
                    imageId: 'img-1',
                    vmHealth: 'ok',
                    probe: { stepId, executor: 'observer', imageId: 'img-1', http: { status: 400, headers: {}, body: '' }, requests: [], durationMs: 3, transport: 'ok' },
                },
                { claimId: claim.claimId },
            ),
        );
        const result: any = await pending;
        expect(result.http.status).toBe(400);
        const events = (await streams.read('org-a', 'run-1'))!.events.map((e) => e.type);
        expect(events).toEqual(['step.started', 'step.finished']);

        // The same step answered twice is refused: at most once.
        await c.onMessage(frame('cell-a', 'step.result', { stepId, executor: 'observer', imageId: 'img-1', vmHealth: 'ok' }, { claimId: claim.claimId }));
        expect(violations.filter((v) => v === 'unknown_step')).toHaveLength(2);
    });

    // The cell answers the step frame itself before its step.result: an ack
    // admits it (no unknown_correlation back), a nack ends the step at once
    // with the cell's reason instead of at the probe's timeout.
    it('a step the cell admits is not nacked back, and one it refuses ends now', async () => {
        const { hub, violations, connect, acquireOn } = setup();
        const c = await connect('cell-a');
        const claim: any = await acquireOn(c, 'cell-a');

        const admitted = hub.probe(ref(claim.claimId), probe);
        await tick();
        await tick();
        await tick();
        const first = c.sock.last('probe.run');
        await c.onMessage(frame('cell-a', 'ack', {}, { re: first.id }));
        expect(violations).not.toContain('unknown_correlation');
        expect(c.sock.sent.filter((m) => m.type === 'nack')).toHaveLength(0);
        const stepId = first.body.stepId;
        await c.onMessage(
            frame('cell-a', 'step.result', { stepId, executor: 'observer', imageId: 'img-1', vmHealth: 'ok', probe: { stepId, executor: 'observer', imageId: 'img-1', http: { status: 200, headers: {}, body: '' }, requests: [], durationMs: 1, transport: 'ok' } }, { claimId: claim.claimId }),
        );
        expect(((await admitted) as any).http.status).toBe(200);

        const refused = hub.probe(ref(claim.claimId), probe);
        await tick();
        await tick();
        await tick();
        const second = c.sock.last('probe.run');
        const started = Date.now();
        await c.onMessage(frame('cell-a', 'nack', { code: 'not_accepting', message: 'cell lost the hub' }, { re: second.id }));
        expect(await refused).toMatchObject({ code: 'cell_unavailable', cellId: 'cell-a' });
        expect(Date.now() - started).toBeLessThan(1_000);
    });

    // A probe that got no answer carries the services that exited (feature serviceStates): the ready
    // check reads them to end at once on an app that died.
    it('hands the exited services of a probe that got no answer to the caller, with or without the probe result', async () => {
        const { hub, connect, acquireOn } = setup();
        const c = await connect('cell-a');
        const claim: any = await acquireOn(c, 'cell-a');
        const services = [{ name: 'api', state: 'Exited (1) 2 seconds ago', exitCode: 1, logTail: ['seed failed'] }];

        const unanswered = hub.probe(ref(claim.claimId), probe);
        await tick();
        await tick();
        await tick();
        const first = c.sock.last('probe.run');
        await c.onMessage(frame('cell-a', 'ack', {}, { re: first.id }));
        const stepId = first.body.stepId;
        await c.onMessage(frame('cell-a', 'step.result', { stepId, executor: 'observer', imageId: 'img-1', vmHealth: 'ok', probe: { stepId, executor: 'observer', imageId: 'img-1', requests: [], durationMs: 1, transport: 'lost' }, services }, { claimId: claim.claimId }));
        expect(await unanswered).toMatchObject({ vmHealth: 'ok', services });

        const lost = hub.probe(ref(claim.claimId), probe);
        await tick();
        await tick();
        await tick();
        const second = c.sock.last('probe.run');
        await c.onMessage(frame('cell-a', 'ack', {}, { re: second.id }));
        await c.onMessage(frame('cell-a', 'step.result', { stepId: second.body.stepId, executor: 'observer', imageId: 'img-1', vmHealth: 'ok', services }, { claimId: claim.claimId }));
        expect(await lost).toEqual({ code: 'transport_lost', stepId: second.body.stepId, services });
    });

    it('a step in flight when the connection drops becomes transport lost, never resent', async () => {
        const { hub, connect, acquireOn } = setup();
        const c = await connect('cell-a');
        const claim: any = await acquireOn(c, 'cell-a');
        const pending = hub.probe(ref(claim.claimId), probe);
        await tick();
        await tick();
        await tick();
        const before = c.sock.sent.filter((m) => m.type === 'probe.run').length;
        await c.onClose();
        expect(await pending).toMatchObject({ code: 'transport_lost' });
        expect(c.sock.sent.filter((m) => m.type === 'probe.run').length).toBe(before);
    });

    it('refuses a customer cell for another org and records egress only for its own claims', async () => {
        const { store, violations, connect, acquireOn } = setup();
        const b = await connect('cell-b', 'customer');
        await expect(acquireOn(b, 'cell-b', 'org-a')).rejects.toThrow('does not serve this organization');
        expect(violations).toContain('cross_org_claim');

        const a = await connect('cell-a');
        const claim: any = await acquireOn(a, 'cell-a');
        await a.onMessage(frame('cell-a', 'egress.blocked', { host: 'evil.test', port: 443, phase: 'test', at: new Date().toISOString() }, { claimId: claim.claimId }));
        expect(store.egress).toHaveLength(1);
        await b.onMessage(frame('cell-b', 'egress.blocked', { host: 'x.test', port: 443, phase: 'test', at: new Date().toISOString() }, { claimId: claim.claimId }));
        expect(store.egress).toHaveLength(1);
        expect(violations).toContain('unknown_claim');
    });

    it("keeps a claim's preparation progress from its own cell, for its own org only", async () => {
        const { hub, violations, connect, acquireOn } = setup();
        const a = await connect('cell-a');
        const claim: any = await acquireOn(a, 'cell-a');
        const at = new Date().toISOString();
        await a.onMessage(frame('cell-a', 'claim.progress', { phase: 'compose', state: 'started', at }, { claimId: claim.claimId }));
        await a.onMessage(frame('cell-a', 'claim.progress', { phase: 'compose', state: 'started', at, lines: ['#13 RUN go mod download'] }, { claimId: claim.claimId }));
        await a.onMessage(frame('cell-a', 'claim.progress', { phase: 'fetch', state: 'done', at, ms: 9323 }, { claimId: claim.claimId }));
        expect(hub.claimProgress(claim.claimId, 'org-a')).toMatchObject({
            phases: [
                { phase: 'compose', state: 'started' },
                { phase: 'fetch', state: 'done', ms: 9323 },
            ],
            lines: ['#13 RUN go mod download'],
        });
        expect(hub.claimProgress(claim.claimId, 'org-b')).toBeNull();

        const b = await connect('cell-b', 'customer');
        await b.onMessage(frame('cell-b', 'claim.progress', { phase: 'fetch', state: 'started', at }, { claimId: claim.claimId }));
        expect(violations).toContain('unknown_claim');
    });

    it("keeps a ready claim's workload change as one blocker row, once per signature, and out of its setup progress", async () => {
        const { hub, store, violations, connect, acquireOn } = setup();
        const a = await connect('cell-a');
        const claim: any = await acquireOn(a, 'cell-a');
        const at = new Date().toISOString();
        const oom = { phase: 'workload_state', state: 'done', at, lines: ['web:oom_killed:137:2', 'service web oom killed (status exited, exit code 137, 2 restarts) token=ghp_' + 'a'.repeat(36)] };
        await a.onMessage(frame('cell-a', 'claim.progress', oom, { claimId: claim.claimId }));
        await a.onMessage(frame('cell-a', 'claim.progress', oom, { claimId: claim.claimId }));
        await a.onMessage(frame('cell-a', 'claim.progress', { ...oom, lines: ['cgroup:oom_kill:1', 'the kernel OOM-killed 1 process(es) in the claim memory budget'] }, { claimId: claim.claimId }));
        const rows = store.blockers.filter((b) => b.claimId === claim.claimId);
        expect(rows.map((b) => [b.kind, b.signature, b.side])).toEqual([
            ['workload_state', 'web:oom_killed:137:2', rows[0].side],
            ['workload_state', 'cgroup:oom_kill:1', rows[0].side],
        ]);
        expect(rows[0].message).not.toContain('ghp_');
        // The claim is still ready and its setup view shows nothing of it.
        expect((await store.claim(claim.claimId))?.state).toBe('bound');
        expect(hub.claimProgress(claim.claimId, 'org-a')).toBeNull();
        // A frame whose first line is no signature, and another cell's claim, record nothing.
        await a.onMessage(frame('cell-a', 'claim.progress', { ...oom, lines: ['not a signature at all', 'x'] }, { claimId: claim.claimId }));
        const b = await connect('cell-b', 'customer');
        await b.onMessage(frame('cell-b', 'claim.progress', { ...oom, lines: ['web:exited:1:0', 'x'] }, { claimId: claim.claimId }));
        expect(store.blockers.filter((x) => x.claimId === claim.claimId)).toHaveLength(2);
        expect(violations).toContain('unknown_claim');
    });

    it("keeps the memory a claim used at its end (claim.memory) on the claim row and logs it, from its own cell and a cell that names claimMemoryPeak only", async () => {
        const { hub, store, logs, violations, connect, acquireOn } = setup();
        const MEM = ['seedsCache', 'claimSize', 'egressAllow', 'poolMachineSize', 'authoredFiles', 'claimMemoryPeak'];
        const a = await connect('cell-a', 'kodus', { features: MEM, maxClaimSize: { memoryMb: 65_536, cpus: 16 } });
        const claim: any = await acquireOn(a, 'cell-a');
        // The cell reads it while tearing the claim down, after the hub released it.
        const rel = hub.release(ref(claim.claimId));
        await tick();
        const req = a.sock.last('claim.release');
        if (req) await a.onMessage(frame('cell-a', 'ack', {}, { re: req.id }));
        await rel;
        await a.onMessage(frame('cell-a', 'claim.memory', { peakMb: 3_100, readyPeakMb: 1_450, oomKills: 0 }, { claimId: claim.claimId }));
        expect(a.sock.last()).toMatchObject({ type: 'ack' });
        expect((await store.claim(claim.claimId))?.memoryUsed).toEqual({ peakMb: 3_100, readyPeakMb: 1_450, oomKills: 0 });
        expect(logs.find((l) => l.msg === 'claim.memory')).toMatchObject({ level: 'info', cellId: 'cell-a', claimId: claim.claimId, runId: 'run-1', environmentId: 'shop', peakMb: 3_100, readyPeakMb: 1_450, oomKills: 0 });

        // Another cell's frame for that claim is refused and changes nothing.
        const b = await connect('cell-b', 'customer', { features: MEM, maxClaimSize: { memoryMb: 65_536, cpus: 16 } });
        await b.onMessage(frame('cell-b', 'claim.memory', { peakMb: 1, oomKills: 9 }, { claimId: claim.claimId }));
        expect(violations).toContain('unknown_claim');
        expect((await store.claim(claim.claimId))?.memoryUsed?.peakMb).toBe(3_100);
    });

    it('refuses claim.memory from a cell whose hello did not name claimMemoryPeak', async () => {
        const { store, connect, acquireOn } = setup();
        const a = await connect('cell-a');
        const claim: any = await acquireOn(a, 'cell-a');
        await a.onMessage(frame('cell-a', 'claim.memory', { peakMb: 3_100, oomKills: 0 }, { claimId: claim.claimId }));
        expect(a.sock.last()).toMatchObject({ type: 'nack', body: { code: 'feature_not_named' } });
        expect((await store.claim(claim.claimId))?.memoryUsed ?? null).toBeNull();
    });

    it('handles the frames of one connection in order (hello is done before the next frame)', async () => {
        const { hub, violations } = setup();
        const sock = new FakeSocket();
        const h = hub.attach(sock, CRED['cell-a']);
        void h.onMessage(hello('cell-a'));
        await h.onMessage(frame('cell-a', 'step.result', { stepId: randomUUID(), executor: 'observer', imageId: 'img', vmHealth: 'ok' }, { claimId: 'x' }));
        expect(violations).toEqual(['unknown_step']);
    });

    it('a blocked reply becomes Blocked', async () => {
        const { hub, connect } = setup();
        const c = await connect('cell-a');
        const p = hub.acquire('cell-a', {
            organizationId: 'org-a',
            environmentId: 'broken',
            runId: 'run-2',
            ref: { side: 'base', sha: SHA },
            consumer: 'runtime',
            idempotencyKey: 'run-2:base:1',
            expose: [],
            repo: { provider: 'github', fullName: 'acme/shop', apiBase: 'https://api.github.com' },
            repoToken: 'tok',
        });
        await tick();
        await tick();
        const req = c.sock.last('claim.acquire');
        await c.onMessage(frame('cell-a', 'blocked', { kind: 'missing_env', signature: 'KEY', message: 'needs a fake' }, { re: req.id, claimId: req.claimId }));
        expect(await p).toEqual({ status: 'blocked', blockers: [{ kind: 'missing_env', signature: 'KEY', message: 'needs a fake' }] });
    });

    it("registers a cell that names no topology with the token's, and refuses one revoked before use", async () => {
        const { hub, store } = setup();
        const key = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey;
        const issue = async () => {
            const t = generateCellRegistrationToken();
            await store.ledger.record({ tokenHash: t.tokenHash, organizationId: 'org-b', topology: 'self_hosted', expiresAt: new Date(Date.now() + 60_000).toISOString(), issuedBy: 'admin' });
            return t;
        };
        const plain = await issue();
        const reg: any = await hub.register(plain.token, undefined, createCsr(key));
        expect(reg.ok).toBe(true);
        expect(store.cells.get(reg.cellId)).toMatchObject({ organizationId: 'org-b', owner: 'customer', topology: 'self_hosted' });

        const revoked = await issue();
        expect(await store.ledger.revoke(revoked.tokenHash, 'org-b', 'admin')).toBe(true);
        expect(await hub.register(revoked.token, undefined, createCsr(key))).toEqual({ ok: false, reason: 'unknown_or_used' });
    });

    it('registers a customer cell from a CSR: 24 h cert, CN = cellId, pinned serial, refused once revoked', async () => {
        const { hub, store } = setup();
        const { token, tokenHash } = generateCellRegistrationToken();
        await store.ledger.record({ tokenHash, organizationId: 'org-b', topology: 'hybrid', expiresAt: new Date(Date.now() + 60_000).toISOString(), issuedBy: 'admin' });
        const key = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey;

        // A CSR is read only after its token redeems; the parser's words never leave the hub.
        const spare = generateCellRegistrationToken();
        await store.ledger.record({ tokenHash: spare.tokenHash, organizationId: 'org-b', topology: 'hybrid', expiresAt: new Date(Date.now() + 60_000).toISOString(), issuedBy: 'admin' });
        expect(await hub.register(spare.token, 'hybrid', 'not a csr')).toEqual({ ok: false, reason: 'invalid_csr' });
        expect(await hub.register('kcr_unknown', 'hybrid', 'not a csr')).toMatchObject({ ok: false, reason: expect.not.stringMatching(/csr/) });
        const reg: any = await hub.register(token, 'hybrid', createCsr(key));
        expect(reg.ok).toBe(true);
        expect(await hub.register(token, 'hybrid', createCsr(key))).toEqual({ ok: false, reason: 'unknown_or_used' });

        const x = new X509Certificate(reg.certificate);
        expect(x.verify(new X509Certificate(CA.certPem).publicKey)).toBe(true);
        expect(x.subject).toContain(`CN=${reg.cellId}`);
        expect(Date.parse(x.validTo) - Date.now()).toBeLessThanOrEqual(24 * 3_600_000);
        expect(store.cells.get(reg.cellId)!.certificateSerial).toBe(normalizeSerial(x.serialNumber));

        const peer = { authorized: true, role: 'cell', cn: reg.cellId, serial: x.serialNumber };
        const cred = await hub.authenticateCell(peer);
        expect(cred).toEqual({ cellId: reg.cellId, owner: 'customer', orgId: 'org-b' });
        expect(await hub.authenticateCell({ ...peer, authorized: false })).toBeNull();
        expect(await hub.authenticateCell({ ...peer, role: 'worker' })).toBeNull();
        expect(await hub.authenticateCell({ ...peer, serial: 'ABCDEF' })).toBeNull();
        await hub.refreshPins();
        expect(hub.handshakeAllowed({ ...peer, presented: true })).toBe(true);
        expect(hub.handshakeAllowed({ ...peer, presented: true, serial: 'ABCDEF' })).toBe(false);

        // Renewal moves the pin: the old certificate is refused from then on.
        const renewed: any = await hub.renew(cred!, createCsr(key));
        expect(renewed.ok).toBe(true);
        expect(await hub.authenticateCell(peer)).toBeNull();
        expect(hub.handshakeAllowed({ ...peer, presented: true })).toBe(false);
        const peer2 = { ...peer, serial: new X509Certificate(renewed.certificate).serialNumber };
        expect(await hub.authenticateCell(peer2)).toEqual(cred);

        const sock = new FakeSocket();
        const h = hub.attach(sock, cred!);
        await h.onMessage(hello(reg.cellId, 'customer'));
        store.cells.get(reg.cellId)!.status = 'revoked';
        expect(await hub.enforceRevocations()).toEqual([reg.cellId]);
        expect(sock.last('cell.revoked')).toBeDefined();
        expect(sock.closed).toBe(true);
        expect(await hub.authenticateCell(peer2)).toBeNull();
        // The revoked serial is refused at the TLS handshake on this replica.
        expect(hub.handshakeAllowed({ ...peer2, presented: true })).toBe(false);
        expect(await hub.renew(cred!, createCsr(key))).toEqual({ ok: false, reason: 'revoked' });
    });

    it('ends the live session of a cell whose certificate expired without a renewal, and keeps one that renewed', async () => {
        let now = Date.now();
        const { hub, store } = setup({ now: () => new Date(now) });
        const key = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey;
        const register = async () => {
            const t = generateCellRegistrationToken();
            await store.ledger.record({ tokenHash: t.tokenHash, organizationId: 'org-b', topology: 'self_hosted', expiresAt: new Date(now + 60_000).toISOString(), issuedBy: 'admin' });
            const reg: any = await hub.register(t.token, undefined, createCsr(key));
            const cred = (await hub.authenticateCell({ authorized: true, role: 'cell', cn: reg.cellId, serial: new X509Certificate(reg.certificate).serialNumber }))!;
            const sock = new FakeSocket();
            const h = hub.attach(sock, cred);
            await h.onMessage(hello(reg.cellId, 'customer'));
            return { cred, sock };
        };
        const stale = await register();
        const renewing = await register();
        now += 20 * 3_600_000;
        expect((await hub.renew(renewing.cred, createCsr(key)) as any).ok).toBe(true);
        now += 5 * 3_600_000;
        expect(await hub.enforceRevocations()).toEqual([stale.cred.cellId]);
        expect(stale.sock.closed).toBe(true);
        expect(hub.isConnected(stale.cred.cellId)).toBe(false);
        expect(renewing.sock.closed).toBe(false);
        expect(hub.isConnected(renewing.cred.cellId)).toBe(true);
    });

    it('managed cells from config get a row and a pin', async () => {
        const { hub, store } = setup();
        await hub.ensureManagedCells({ 'cell-m': '0a:bc' }, new Date(Date.now() + 3_600_000).toISOString());
        expect(store.cells.get('cell-m')).toMatchObject({ owner: 'kodus', certificateSerial: 'ABC' });
        expect(await hub.authenticateCell({ authorized: true, role: 'cell', cn: 'cell-m', serial: '0ABC' })).toEqual({ cellId: 'cell-m', owner: 'kodus', orgId: undefined });
    });

    it('a managed cell that renewed keeps its pin across a hub restart; a new config serial re-pins it', async () => {
        const { hub, store } = setup();
        const exp = new Date(Date.now() + 3_600_000).toISOString();
        await hub.ensureManagedCells({ 'cell-m': 'AA01' }, exp);
        const key = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey;
        const renewed: any = await hub.renew({ cellId: 'cell-m', owner: 'kodus' }, createCsr(key));
        const serial = normalizeSerial(new X509Certificate(renewed.certificate).serialNumber);
        expect(store.cells.get('cell-m')!.certificateSerial).toBe(serial);

        // The hub restarts with the same RUNTIME_MANAGED_CELLS: the renewed pin stays.
        const restarted = new CellHub(store, new InMemoryRunStreamStore(), new RuntimeMetrics(), { replicaId: 'r2', replicaUrl: 'http://hub2', ca: CA, log: () => undefined });
        await restarted.ensureManagedCells({ 'cell-m': 'AA01' }, exp);
        expect(store.cells.get('cell-m')!.certificateSerial).toBe(serial);
        expect(await restarted.authenticateCell({ authorized: true, role: 'cell', cn: 'cell-m', serial })).toMatchObject({ cellId: 'cell-m' });
        expect(restarted.handshakeAllowed({ authorized: true, role: 'cell', cn: 'cell-m', serial: 'AA01', presented: true })).toBe(false);

        // dev-ca.sh ran again: the config names a new serial and it wins.
        await restarted.ensureManagedCells({ 'cell-m': 'BB02' }, exp);
        expect(store.cells.get('cell-m')!.certificateSerial).toBe('BB02');
        // A revoked managed cell is never re-pinned.
        store.cells.get('cell-m')!.status = 'revoked';
        await restarted.ensureManagedCells({ 'cell-m': 'CC03' }, exp);
        expect(store.cells.get('cell-m')!).toMatchObject({ status: 'revoked', certificateSerial: 'BB02' });
    });

    it('a fresh replica refuses client certificates until it has loaded the pins and revocations', async () => {
        const { hub, store } = setup();
        store.cells.set('cell-r', { cellId: 'cell-r', organizationId: null, owner: 'kodus', topology: 'managed', status: 'revoked', certificateSerial: 'DEAD', certificateExpiresAt: new Date(Date.now() + 3_600_000).toISOString() });
        store.cells.set('cell-ok', { cellId: 'cell-ok', organizationId: null, owner: 'kodus', topology: 'managed', status: 'disconnected', certificateSerial: 'BEEF', certificateExpiresAt: new Date(Date.now() + 3_600_000).toISOString() });
        const revoked = { authorized: true, role: 'cell', cn: 'cell-r', serial: 'DEAD', presented: true };
        const good = { authorized: true, role: 'cell', cn: 'cell-ok', serial: 'BEEF', presented: true };
        expect(hub.handshakeAllowed(good)).toBe(false);
        expect(hub.handshakeAllowed(revoked)).toBe(false);
        expect(hub.handshakeAllowed({ authorized: false, presented: false })).toBe(true); // /cells/register, /health
        await hub.refreshPins();
        expect(hub.handshakeAllowed(good)).toBe(true);
        expect(hub.handshakeAllowed(revoked)).toBe(false);
    });

    it('refuses isolation none unless the dev flag is set, and warns when it allows it', async () => {
        const none = (id: string) => frame(id, 'hello', { versions: [1], driver: 'local-docker', isolation: 'none', regions: [], owner: 'kodus' });
        const off = setup();
        const s1 = new FakeSocket();
        await off.hub.attach(s1, CRED['cell-a']).onMessage(none('cell-a'));
        expect(s1.last()).toMatchObject({ type: 'nack', body: { code: 'insecure_isolation' } });
        const on = setup({ allowInsecureCells: true });
        const s2 = new FakeSocket();
        await on.hub.attach(s2, CRED['cell-a']).onMessage(none('cell-a'));
        expect(s2.last()).toMatchObject({ type: 'ack', body: { version: PROTOCOL_VERSION } });
        expect(on.logs.find((l) => l.msg === 'cell.insecure_isolation')).toMatchObject({ level: 'warn', cellId: 'cell-a' });
    });

    it('refuses a cell that names devCell unless the hub runs in dev, and treats a cell that names nothing as not dev', async () => {
        const dev = (id: string) => hello(id, 'kodus', { features: ['claimSize', 'devCell'] });
        const off = setup();
        const s1 = new FakeSocket();
        await off.hub.attach(s1, CRED['cell-a']).onMessage(dev('cell-a'));
        expect(s1.last()).toMatchObject({ type: 'nack', body: { code: 'dev_cell' } });
        // An old cell (no devCell in its features, or none at all) is not dev: current fleets keep working.
        for (const caps of [{}, { features: ['claimSize'] }]) {
            const s = new FakeSocket();
            await off.hub.attach(s, CRED['cell-a']).onMessage(hello('cell-a', 'kodus', caps));
            expect(s.last()).toMatchObject({ type: 'ack' });
        }
        const on = setup({ allowInsecureCells: true });
        const s2 = new FakeSocket();
        await on.hub.attach(s2, CRED['cell-a']).onMessage(dev('cell-a'));
        expect(s2.last()).toMatchObject({ type: 'ack', body: { version: PROTOCOL_VERSION } });
        expect(on.logs.find((l) => l.msg === 'cell.dev')).toMatchObject({ level: 'warn', cellId: 'cell-a' });
    });

    it('a claim is bound only on claim.ready, with the manifest the cell sent', async () => {
        const { hub, store, connect } = setup();
        const c = await connect('cell-a');
        let settled = false;
        const p = hub
            .acquire('cell-a', {
                organizationId: 'org-a',
                environmentId: 'shop',
                runId: 'run-3',
                ref: { side: 'base', sha: SHA },
                consumer: 'runtime',
                idempotencyKey: 'run-3:base:1',
                expose: [],
                repo: { provider: 'github', fullName: 'acme/shop', apiBase: 'https://api.github.com' },
                repoToken: 'tok',
            })
            .finally(() => (settled = true));
        await tick();
        await tick();
        const req = c.sock.last('claim.acquire');
        await c.onMessage(frame('cell-a', 'ack', {}, { re: req.id }));
        await tick();
        expect(settled).toBe(false);
        expect((await store.claim(req.claimId))!.state).toBe('pending');
        // Another cell cannot make it ready.
        const b = await connect('cell-b', 'customer');
        await b.onMessage(frame('cell-b', 'claim.ready', { manifest, observer: { id: 'o', state: 'ready' } }, { claimId: req.claimId }));
        expect(b.sock.last()).toMatchObject({ type: 'nack', body: { code: 'unknown_claim' } });
        await c.onMessage(frame('cell-a', 'claim.ready', { manifest, observer: { id: 'obs-9', state: 'ready' } }, { claimId: req.claimId }));
        expect(c.sock.last().type).toBe('ack');
        expect(await p).toMatchObject({ claimId: req.claimId, manifest: { seedSha: 'seed-1', imageId: 'img-1' }, observer: { id: 'obs-9' } });
        expect((await store.claim(req.claimId))!).toMatchObject({ state: 'bound', environmentId: 'shop' });
    });

    it('a retried acquire binds on the cell it went to: after a lost round on another cell, or on the same one', async () => {
        let t = Date.parse('2026-11-06T10:00:00.000Z');
        const { store, connect, acquireOn, logs } = setup({ now: () => new Date(t) });
        const a = await connect('cell-a');
        const lost = acquireOn(a, 'cell-a', 'org-a', 'none');
        for (let i = 0; i < 5; i++) await tick();
        await a.onClose();
        expect(await lost).toMatchObject({ status: 'blocked', blockers: [{ kind: 'platform', signature: 'cell_lost' }] });
        const claimId = [...store.claims.keys()][0];
        expect((await store.claim(claimId))!).toMatchObject({ cellId: 'cell-a', state: 'failed' });

        // The worker retries on another cell: that cell's claim.ready binds it, a new boot with its own deadlines.
        const firstHard = (await store.claim(claimId))!.hardExpiresAt;
        t += 10 * 60_000;
        const c = await connect('cell-c');
        expect(await acquireOn(c, 'cell-c')).toMatchObject({ claimId, cellId: 'cell-c', hardExpiresAt: new Date(Date.parse(firstHard) + 10 * 60_000).toISOString() });
        expect((await store.claim(claimId))!).toMatchObject({ cellId: 'cell-c', state: 'bound' });
        expect(logs.find((l) => l.msg === 'claim.rebound')).toMatchObject({ previousCellId: 'cell-a', previousState: 'failed' });
    });

    it("a retry on the cell the claim went to carries the first round's deadlines, which a cell that rejoins it keeps", async () => {
        let t = Date.parse('2026-11-06T10:00:00.000Z');
        const { store, connect, acquireOn } = setup({ now: () => new Date(t) });
        const a = await connect('cell-a');
        const lost = acquireOn(a, 'cell-a', 'org-a', 'none');
        for (let i = 0; i < 5; i++) await tick();
        const first = a.sock.last('claim.acquire').body;
        await a.onClose();
        await lost;

        // The cell kept booting the claim; the worker retries ten minutes later.
        t += 10 * 60_000;
        const again = await connect('cell-a');
        const claim = await acquireOn(again, 'cell-a');
        const sent = again.sock.last('claim.acquire').body;
        const deadlines = { leaseExpiresAt: first.leaseExpiresAt, hardExpiresAt: first.hardExpiresAt };
        expect(sent).toMatchObject(deadlines);
        expect(claim).toMatchObject(deadlines);
        expect([...store.claims.values()][0]).toMatchObject({ state: 'bound', ...deadlines });
    });

    it('a retry under a minute before the kept ceiling does not wait for a boot the cell is about to destroy', async () => {
        let t = Date.parse('2026-11-06T10:00:00.000Z');
        const { connect, acquireOn } = setup({ now: () => new Date(t) });
        const a = await connect('cell-a');
        const lost = acquireOn(a, 'cell-a', 'org-a', 'none');
        for (let i = 0; i < 5; i++) await tick();
        await a.onClose();
        await lost;
        t += 59.5 * 60_000; // a runtime claim's ceiling is 60 min
        const again = await connect('cell-a');
        expect(await acquireOn(again, 'cell-a', 'org-a', 'none')).toMatchObject({ status: 'blocked', blockers: [{ signature: 'boot_timeout' }] });
    });

    it('a retry on the same cell after claim.failed is pending again and binds on claim.ready', async () => {
        const { store, connect, acquireOn } = setup();
        const a = await connect('cell-a');
        await acquireOn(a, 'cell-a', 'org-a', 'failed');
        expect(await acquireOn(a, 'cell-a')).toMatchObject({ cellId: 'cell-a' });
        expect([...store.claims.values()][0].state).toBe('bound');
    });

    it('claim.failed fails the claim with its kind and signature', async () => {
        const { store, connect, acquireOn } = setup();
        const c = await connect('cell-a');
        const r: any = await acquireOn(c, 'cell-a', 'org-a', 'failed');
        expect(r).toEqual({ status: 'blocked', blockers: [{ kind: 'resources', signature: 'create_workload', message: 'no capacity' }], cellId: 'cell-a' });
        expect([...store.claims.values()][0].state).toBe('failed');
    });

    it('claim.failed keeps the blocker with its error line and a bounded, redacted tail of the build output', async () => {
        const { hub, store, connect } = setup();
        const c = await connect('cell-a');
        const p = hub.acquire('cell-a', {
            organizationId: 'org-a',
            environmentId: 'shop',
            runId: 'run-1',
            imageId: 'img-1',
            ref: { side: 'pr', sha: SHA },
            consumer: 'runtime',
            idempotencyKey: 'run-1:pr:1',
            expose: [],
            repo: { provider: 'github', fullName: 'acme/shop', apiBase: 'https://api.github.com' },
            repoToken: 'tok',
        });
        await tick();
        await tick();
        const req = c.sock.last('claim.acquire');
        await c.onMessage(frame('cell-a', 'ack', {}, { re: req.id }));
        const reason = [
            'compose up: exit 1',
            ...Array.from({ length: 60 }, (_, i) => `#12 ${i}.0 step ${i}`),
            '#12 1.2 go: verifying module: github.com/a/b@v1.2.3: Get "https://sum.golang.org/lookup/github.com/a/b@v1.2.3": dial tcp: lookup sum.golang.org on 10.0.0.2:53: no such host',
            '#12 1.3 token ghp_0123456789abcdefghijklmnopqrstuvwxyzAB',
            `#12 ERROR: process "/bin/sh -c go work sync" did not complete successfully: exit code: 1 ${'x'.repeat(500)}`,
        ].join('\n');
        await c.onMessage(frame('cell-a', 'claim.failed', { kind: 'unknown', signature: 'compose_up', reason }, { claimId: req.claimId }));
        const r: any = await p;
        expect(r.blockers[0]).toMatchObject({ kind: 'unknown', signature: 'compose_up', message: reason });
        const [row] = await store.claimBlockers([req.claimId]);
        expect(row).toMatchObject({ claimId: req.claimId, orgId: 'org-a', runId: 'run-1', side: 'pr', kind: 'unknown', signature: 'compose_up' });
        expect(row.message).toContain('lookup sum.golang.org on 10.0.0.2:53: no such host');
        expect(row.logTail).toHaveLength(40);
        expect(row.logTail!.every((l) => l.length <= 300)).toBe(true);
        expect(row.logTail!.at(-1)).toMatch(/^#12 ERROR: process .*…x+$/);
        expect(JSON.stringify(row)).not.toContain('ghp_0123456789');
    });

    it("a boot that outlives the wait is the repository's timeout, and the cell is told to stop it at once", async () => {
        const { store, connect, acquireOn } = setup({ readyTimeoutMs: 30 });
        const c = await connect('cell-a');
        const r = await acquireOn(c, 'cell-a', 'org-a', 'none');
        expect(r).toMatchObject({ status: 'blocked', blockers: [{ kind: 'resources', signature: 'boot_timeout', message: expect.stringContaining('the most a boot of this claim waits') }] });
        // A Run's claim: calcom's comment named the setup's wait (2026-11-13).
        expect((r as Blocked).blockers[0].message).not.toContain('setup');
        expect((r as Blocked).buildStateEvictedAt).toBeUndefined();
        const claimId = [...store.claims.keys()][0];
        expect((await store.claim(claimId))!.state).toBe('failed');
        await tick();
        expect(c.sock.sent.filter((m) => m.type === 'claim.release').map((m) => m.claimId)).toEqual([claimId]);
    });

    // The Run's PR side builds its images cold when the environment's build cache is gone: a wait that ran out while the cell's
    // own progress said a build step was running is not the same as one that ran out with the build finished (S1-01: the hub
    // reads the cell's phases, never the PR's output).
    describe('a boot that outlives the wait says whether the cell was still building', () => {
        const run = async (phases: Array<{ name: string; ms: number; running?: true }> | undefined) => {
            const { hub, connect } = setup({ readyTimeoutMs: 150 });
            const c = await connect('cell-a');
            const p = hub.acquire('cell-a', {
                organizationId: 'org-a',
                environmentId: 'shop',
                runId: 'run-1',
                imageId: 'img-1',
                ref: { side: 'pr', sha: SHA },
                consumer: 'runtime',
                idempotencyKey: 'run-1:pr:1',
                expose: [],
                repo: { provider: 'github', fullName: 'acme/shop', apiBase: 'https://api.github.com' },
                repoToken: 'tok',
            });
            await tick();
            await tick();
            const req = c.sock.last('claim.acquire');
            await c.onMessage(frame('cell-a', 'ack', {}, { re: req.id }));
            if (phases) await c.onMessage(frame('cell-a', 'claim.progress', { phase: 'compose', state: 'started', at: new Date().toISOString(), lines: ['#8 RUN yarn install'], phases }, { claimId: req.claimId }));
            return (await p) as Blocked;
        };

        it('a build step running when the wait ran out: building at the timeout', async () => {
            const r = await run([{ name: 'yarn install', ms: 900_000, running: true }, { name: 'pull image', ms: 20_000 }]);
            expect(r.blockers[0].signature).toBe('boot_timeout');
            expect(r.buildingAtTimeout).toBe(true);
        });

        it('a boot that outlived the wait keeps the phases the cell last sent, so the Run can say where it stopped', async () => {
            const r = await run([{ name: 'yarn install', ms: 900_000, running: true }, { name: 'pull image', ms: 20_000 }]);
            expect(r.blockers[0]).toMatchObject({ signature: 'boot_timeout', phases: [{ name: 'yarn install', ms: 900_000, running: true }, { name: 'pull image', ms: 20_000 }] });
        });

        it('a cell that sent no phases leaves the timeout blocker without them', async () => {
            const r = await run(undefined);
            expect(r.blockers[0].phases).toBeUndefined();
        });

        it.each([
            ['compose up running: the images were built', [{ name: 'compose up', ms: 60_000, running: true }, { name: 'yarn install', ms: 900_000 }]],
            ['the first healthy answer awaited', [{ name: 'first healthy', ms: 60_000, running: true }, { name: 'yarn install', ms: 900_000 }]],
            ['every step done', [{ name: 'yarn install', ms: 900_000 }]],
            ['no phases sent at all', undefined],
        ])('not building at the timeout: %s', async (_label, phases) => {
            const r = await run(phases as any);
            expect(r.blockers[0].signature).toBe('boot_timeout');
            expect(r.buildingAtTimeout).toBeUndefined();
        });
    });

    describe('build states a cell evicted (heartbeat evictedBuildStates)', () => {
        const evicted = { orgId: 'org-a', environmentId: 'shop', evictedAt: '2026-11-13T07:31:31.000Z' };
        const beat = (body: Record<string, unknown> = {}) => frame('cell-a', 'heartbeat', { freeSlots: 4, claims: [], ...body });

        it('keeps what the cell names, drops what it stops naming, and hears nothing from a cell that did not name the feature', async () => {
            const { store, connect } = setup();
            const old = await connect('cell-a', 'kodus', CURRENT_CELL);
            await old.onMessage(beat({ evictedBuildStates: [evicted] }));
            expect(await store.evictedBuildStateAt('cell-a', 'org-a', 'shop')).toBeNull();

            const c = await connect('cell-a', 'kodus', { ...CURRENT_CELL, features: [...CURRENT_CELL.features!, 'buildStateEvicted'] });
            await c.onMessage(beat({ evictedBuildStates: [evicted] }));
            expect(await store.evictedBuildStateAt('cell-a', 'org-a', 'shop')).toBe(evicted.evictedAt);
            expect(await store.evictedBuildStateAt('cell-a', 'org-b', 'shop')).toBeNull();
            // A setup seeded it again: the cell no longer names it.
            await c.onMessage(beat());
            expect(await store.evictedBuildStateAt('cell-a', 'org-a', 'shop')).toBeNull();
        });

        it('keeps the free space and the floor that removed the cache, to show why it was not kept', async () => {
            const { store, connect } = setup();
            const c = await connect('cell-a', 'kodus', { ...CURRENT_CELL, features: [...CURRENT_CELL.features!, 'buildStateEvicted', 'buildStateDiskFacts'] });
            await c.onMessage(beat({ evictedBuildStates: [{ ...evicted, freeBytes: 8 * 2 ** 30, floorBytes: 20 * 2 ** 30 }] }));
            expect(await store.evictedBuildState('cell-a', 'org-a', 'shop')).toEqual({ ...evicted, freeBytes: 8 * 2 ** 30, floorBytes: 20 * 2 ** 30 });
        });

        it("a Run's boot that outlives the wait on an evicted state says it built with no cache and that a setup restores it", async () => {
            const { store, connect, acquireOn } = setup({ readyTimeoutMs: 30 });
            const c = await connect('cell-a', 'kodus', { ...CURRENT_CELL, features: [...CURRENT_CELL.features!, 'buildStateEvicted'] });
            await c.onMessage(beat({ evictedBuildStates: [evicted] }));
            const r = (await acquireOn(c, 'cell-a', 'org-a', 'none')) as Blocked;
            expect(r.buildStateEvictedAt).toBe(evicted.evictedAt);
            expect(r.blockers[0]).toMatchObject({ kind: 'resources', signature: 'boot_timeout' });
            expect(r.blockers[0].message).toContain('removed this environment\'s build cache to free disk at 2026-11-13T07:31:31.000Z, and a new setup restores it');
            await tick();
            expect(store.claims.size).toBe(1);
        });

        it("a customer cell writes no eviction row for another org, and no cell writes one dated in the future (#10)", async () => {
            const at = Date.parse('2026-11-14T12:00:00.000Z');
            const { store, connect } = setup({ now: () => new Date(at) });
            const features = [...CURRENT_CELL.features!, 'buildStateEvicted'];
            // cell-b is org-b's own cell: it may speak only for org-b.
            const b = await connect('cell-b', 'customer', { ...CURRENT_CELL, features });
            await b.onMessage(
                frame('cell-b', 'heartbeat', {
                    freeSlots: 4,
                    claims: [],
                    evictedBuildStates: [
                        { orgId: 'org-a', environmentId: 'shop', evictedAt: '2026-11-13T07:31:31.000Z' },
                        { orgId: 'org-b', environmentId: 'shop', evictedAt: '2026-11-13T07:31:31.000Z' },
                        { orgId: 'org-b', environmentId: 'cart', evictedAt: new Date(at + 3_600_000).toISOString() },
                        { orgId: 'org-b', environmentId: 'skew', evictedAt: new Date(at + 30_000).toISOString() },
                    ],
                }),
            );
            expect(await store.evictedBuildStateAt('cell-b', 'org-a', 'shop')).toBeNull();
            expect(await store.evictedBuildStateAt('cell-b', 'org-b', 'shop')).toBe('2026-11-13T07:31:31.000Z');
            expect(await store.evictedBuildStateAt('cell-b', 'org-b', 'cart')).toBeNull();
            // A few seconds of clock skew pass.
            expect(await store.evictedBuildStateAt('cell-b', 'org-b', 'skew')).toBe(new Date(at + 30_000).toISOString());
            // A Kodus shared cell serves every org; a future date is refused there too.
            const a = await connect('cell-a', 'kodus', { ...CURRENT_CELL, features });
            await a.onMessage(beat({ evictedBuildStates: [evicted, { orgId: 'org-b', environmentId: 'cart', evictedAt: new Date(at + 3_600_000).toISOString() }] }));
            expect(await store.evictedBuildStateAt('cell-a', 'org-a', 'shop')).toBe(evicted.evictedAt);
            expect(await store.evictedBuildStateAt('cell-a', 'org-b', 'cart')).toBeNull();
        });

        describe("a Run's PR side on a cell that evicted the state (architecture review P3)", () => {
            const evictingCell = { ...CURRENT_CELL, features: [...CURRENT_CELL.features!, 'buildStateEvicted'] };
            const acquireAs = (hub: ReturnType<typeof setup>['hub'], over: { side: 'base' | 'pr' | 'setup'; consumer?: 'runtime' | 'setup'; org?: string }) =>
                hub.acquire('cell-a', {
                    organizationId: over.org ?? 'org-a',
                    environmentId: 'shop',
                    ...(over.consumer === 'setup' ? {} : { runId: 'run-1' }),
                    imageId: 'img-1',
                    ref: { side: over.side, sha: SHA },
                    consumer: over.consumer ?? 'runtime',
                    idempotencyKey: `run-1:${over.side}:1`,
                    expose: [],
                    repo: { provider: 'github', fullName: 'acme/shop', apiBase: 'https://api.github.com' },
                    repoToken: 'tok',
                });

            // Behavior: the PR would build cold past its wait, so nothing is taken, recorded or sent, and the blocker names the setup as the fix.
            it('is refused at once: no claim recorded, no claim.acquire sent, and the blocker says a setup restores the cache', async () => {
                const { hub, store, connect } = setup();
                const c = await connect('cell-a', 'kodus', evictingCell);
                await c.onMessage(beat({ evictedBuildStates: [evicted] }));

                const r = (await acquireAs(hub, { side: 'pr' })) as Blocked;

                expect(r).toEqual({
                    status: 'blocked',
                    blockers: [{ kind: 'platform', signature: 'build_state_evicted', message: expect.stringContaining('Run the setup again') }],
                    buildStateEvictedAt: evicted.evictedAt,
                });
                expect(store.claims.size).toBe(0);
                expect(c.sock.last('claim.acquire')).toBeUndefined();
            });

            // Behavior: a state the cell measured as rebuilt within the wait boots (its exported cache keeps it warm);
            // one whose build from none took the wait or longer is refused, and the blocker says how long it took.
            it.each([
                ['boots when its measured rebuild fits in the wait', 10 * 60, true],
                ['is refused when its measured rebuild takes the whole wait or longer', 40 * 60, false],
            ])('a PR side on an evicted state %s', async (_name, rebuildSeconds, boots) => {
                const { hub, connect } = setup();
                const c = await connect('cell-a', 'kodus', { ...evictingCell, features: [...evictingCell.features!, 'buildStateRebuildCost'] });
                await c.onMessage(beat({ evictedBuildStates: [{ ...evicted, rebuildSeconds }] }));

                const p = acquireAs(hub, { side: 'pr' });
                await tick();
                await tick();

                expect(c.sock.last('claim.acquire') !== undefined).toBe(boots);
                if (!boots) expect(((await p) as Blocked).blockers[0]).toMatchObject({ signature: 'build_state_evicted', message: expect.stringContaining('took 40 min') });
                await c.onClose();
                await p.catch(() => undefined);
            });

            // Behavior: the base boots on the baked image and a setup is what makes the state again; neither is refused.
            it.each([
                ['the base side of the Run', { side: 'base' as const }],
                ['a setup', { side: 'setup' as const, consumer: 'setup' as const }],
            ])('still sends %s to the cell', async (_name, over) => {
                const { hub, connect } = setup();
                const c = await connect('cell-a', 'kodus', evictingCell);
                await c.onMessage(beat({ evictedBuildStates: [evicted] }));

                const p = acquireAs(hub, over);
                await tick();
                await tick();

                expect(c.sock.last('claim.acquire')).toBeDefined();
                await c.onClose();
                await p.catch(() => undefined);
            });

            // Behavior: once a setup made the state again (the cell stops naming it), or for another org's environment, the PR boots.
            it.each([
                ['after a setup made the state again', [] as (typeof evicted)[], 'org-a'],
                ["for another org's environment of the same id", [evicted], 'org-b'],
            ])('boots the PR side %s', async (_name, evictedBuildStates, org) => {
                const { hub, connect } = setup();
                const c = await connect('cell-a', 'kodus', evictingCell);
                await c.onMessage(beat({ evictedBuildStates: [evicted] }));
                await c.onMessage(beat({ evictedBuildStates }));

                const p = acquireAs(hub, { side: 'pr', org });
                await tick();
                await tick();

                expect(c.sock.last('claim.acquire')).toBeDefined();
                await c.onClose();
                await p.catch(() => undefined);
            });
        });

        it('a claim that booted after building on an evicted state carries when it was evicted', async () => {
            const { connect, acquireOn } = setup();
            const c = await connect('cell-a', 'kodus', { ...CURRENT_CELL, features: [...CURRENT_CELL.features!, 'buildStateEvicted'] });
            await c.onMessage(beat({ evictedBuildStates: [evicted] }));
            const built = await acquireOn(c, 'cell-a', 'org-a', 'ready', { timing: { prepareMs: 10, buildMs: 900_000 } });
            expect(built).toMatchObject({ buildStateEvictedAt: evicted.evictedAt });
        });
    });

    it('a claim pending when the connection drops is not bound', async () => {
        const { hub, connect, acquireOn } = setup();
        const c = await connect('cell-a');
        const p = acquireOn(c, 'cell-a', 'org-a', 'none');
        for (let i = 0; i < 5; i++) await tick();
        // Acked (accepted) but never ready: the drop resolves it as not ready.
        expect(c.sock.sent.some((m) => m.type === 'claim.acquire')).toBe(true);
        await c.onClose();
        expect(await p).toMatchObject({ status: 'blocked', blockers: [{ kind: 'platform', signature: 'cell_lost' }] });
        expect(hub.isConnected('cell-a')).toBe(false);
    });

    it('S-15: a step.result is accepted only from the connection the step was sent on', async () => {
        const { hub, violations, connect, acquireOn } = setup();
        const a = await connect('cell-a');
        const claim: any = await acquireOn(a, 'cell-a');
        const pending = hub.probe(ref(claim.claimId), probe);
        await tick();
        await tick();
        await tick();
        const stepId = a.sock.last('probe.run').body.stepId;
        const result = { stepId, executor: 'observer', imageId: 'img-1', vmHealth: 'ok' };
        // A different cell, and the same cell on a second connection, are both refused.
        const b = await connect('cell-b', 'customer');
        await b.onMessage(frame('cell-b', 'step.result', result, { claimId: claim.claimId }));
        expect(violations).toContain('unknown_step');
        await a.onMessage(frame('cell-a', 'step.result', { ...result, vmHealth: 'oom' }, { claimId: claim.claimId }));
        expect(a.sock.last()).toMatchObject({ type: 'ack' });
        expect(await pending).toMatchObject({ code: 'vm_unhealthy', vmHealth: 'oom' });
    });

    it('pushes egress.policy to the live claims of the environment only, with the approvals it reads again', async () => {
        const { hub, store, connect, acquireOn } = setup();
        const c = await connect('cell-a');
        const claim: any = await acquireOn(c, 'cell-a');
        // The hub reads the approvals itself (a revoked one is gone from them); the worker's list is the fallback only.
        store.approvals.set('org-a/shop', ['Registry.npmjs.org', 'api.stripe.com']);
        const p = hub.pushEgressPolicy('org-a', 'shop', ['stale.example']);
        await tick();
        await tick();
        const sent = c.sock.last('egress.policy');
        expect(sent).toMatchObject({ claimId: claim.claimId, body: { allow: ['api.stripe.com', 'registry.npmjs.org'] } });
        await c.onMessage(frame('cell-a', 'ack', {}, { re: sent.id }));
        expect(await p).toEqual([claim.claimId]);
        expect(await hub.pushEgressPolicy('org-a', 'other-env', ['x.test'])).toEqual([]);
        expect(await hub.pushEgressPolicy('org-z', 'shop', ['x.test'])).toEqual([]);
    });

    it("pushes the worker's list when the approvals cannot be read, and logs the failed read", async () => {
        const { hub, store, logs, connect, acquireOn } = setup();
        const c = await connect('cell-a');
        const claim: any = await acquireOn(c, 'cell-a');
        jest.spyOn(store, 'approvedEgress').mockRejectedValueOnce(new Error('approvals table unavailable'));
        const p = hub.pushEgressPolicy('org-a', 'shop', ['API.stripe.com']);
        await tick();
        await tick();
        const sent = c.sock.last('egress.policy');
        expect(sent).toMatchObject({ claimId: claim.claimId, body: { allow: ['api.stripe.com'] } });
        await c.onMessage(frame('cell-a', 'ack', {}, { re: sent.id }));
        expect(await p).toEqual([claim.claimId]);
        expect(logs.filter((l) => l.msg === 'claim.egress_policy.unread')).toEqual([
            expect.objectContaining({ level: 'error', cellId: 'cell-a', claimId: claim.claimId, error: 'approvals table unavailable', fallback: 'worker_list' }),
        ]);
    });

    // docs/runtime/egress-allowlist.md §9: an org-list change reaches every environment of the org; an inspected
    // approval goes as inspect only to a cell that names egressTiers (an older one gets the host alone).
    it('pushes an org-list change to every environment and the inspected approvals only to a cell that names egressTiers', async () => {
        const { hub, store, connect, acquireOn } = setup();
        const tiers = await connect('cell-a', 'kodus', { ...CURRENT_CELL, features: [...CURRENT_CELL.features!, 'egressTiers'] });
        const claim: any = await acquireOn(tiers, 'cell-a');
        store.approvals.set('org-a/*', ['cdn.vendor.example']);
        store.inspectedApprovals.set('org-a/*', [{ host: 'cdn.vendor.example', paths: ['/dist/'] }]);
        const p = hub.pushEgressPolicy('org-a', '*', []);
        await tick();
        await tick();
        const sent = tiers.sock.last('egress.policy');
        expect(sent).toMatchObject({ claimId: claim.claimId, body: { allow: ['cdn.vendor.example'], inspect: [{ host: 'cdn.vendor.example', paths: ['/dist/'] }] } });
        await tiers.onMessage(frame('cell-a', 'ack', {}, { re: sent.id }));
        expect(await p).toEqual([claim.claimId]);

        const older = setup();
        const o = await older.connect('cell-a', 'kodus', CURRENT_CELL);
        await older.acquireOn(o, 'cell-a');
        older.store.approvals.set('org-a/*', ['cdn.vendor.example']);
        older.store.inspectedApprovals.set('org-a/*', [{ host: 'cdn.vendor.example', paths: ['/dist/'] }]);
        void older.hub.pushEgressPolicy('org-a', '*', []);
        await tick();
        await tick();
        expect(o.sock.last('egress.policy').body).toEqual({ allow: ['cdn.vendor.example'], issuedAt: expect.any(String) });
    });

    it('acks a resent claim.ready or claim.failed by claimId and refuses the other outcome', async () => {
        const { store, violations, connect, acquireOn } = setup();
        const c = await connect('cell-a');
        const claim: any = await acquireOn(c, 'cell-a');
        const ready = frame('cell-a', 'claim.ready', { manifest, observer: { id: 'obs-1', state: 'ready' } }, { claimId: claim.claimId });
        await c.onMessage(ready);
        expect(c.sock.last()).toMatchObject({ type: 'ack' });
        await c.onMessage(frame('cell-a', 'claim.failed', { kind: 'resources', signature: 'x', reason: 'y' }, { claimId: claim.claimId }));
        expect(c.sock.last()).toMatchObject({ type: 'nack', body: { code: 'claim_settled' } });
        expect((await store.claim(claim.claimId))!.state).toBe('bound');
        expect(violations).toEqual(['claim_settled']);

        const other = setup();
        const failed = await other.connect('cell-a');
        const r: any = await other.acquireOn(failed, 'cell-a', 'org-a', 'failed');
        expect(r.status).toBe('blocked');
        const id = [...other.store.claims.values()].find((x) => x.state === 'failed')!.claimId;
        await failed.onMessage(frame('cell-a', 'claim.failed', { kind: 'resources', signature: 'create_workload', reason: 'no capacity' }, { claimId: id }));
        expect(failed.sock.last()).toMatchObject({ type: 'ack' });
    });

    // Feature egressTiers (docs/runtime/egress-allowlist.md): the inspected approvals and, when the org turned the
    // Kodus recommended list off (D2), egressRecommended false; a cell without the feature gets the hosts alone.
    it.each([
        ['names egressTiers', true],
        ['does not name egressTiers', false],
    ])('a cell that %s gets the inspected approvals and the recommended switch accordingly', async (_name, tiers) => {
        const { hub, store, connect } = setup();
        store.approvals.set('org-a/shop', ['cdn.vendor.example', 'api.stripe.com']);
        store.inspectedApprovals.set('org-a/shop', [{ host: 'cdn.vendor.example', paths: ['/dist/'] }]);
        store.egressSettings.set('org-a', false);
        const c = await connect('cell-a', 'kodus', { ...CURRENT_CELL, features: [...CURRENT_CELL.features!, ...(tiers ? ['egressTiers'] : [])] });
        // Never answered here: the acquire ends on its ack timeout, which must not reject unobserved.
        void hub.acquire('cell-a', {
            organizationId: 'org-a', environmentId: 'shop', runId: 'run-8', ref: { side: 'pr', sha: SHA }, consumer: 'runtime', idempotencyKey: 'run-8:pr:1',
            expose: [], repo: { provider: 'github', fullName: 'acme/shop', apiBase: 'https://api.github.com' }, repoToken: 'tok',
        }).catch(() => undefined);
        await tick();
        await tick();
        const body = c.sock.last('claim.acquire').body;
        expect(body.egressAllow).toEqual(['api.stripe.com', 'cdn.vendor.example']);
        if (tiers) {
            expect(body.egressInspect).toEqual([{ host: 'cdn.vendor.example', paths: ['/dist/'] }]);
            expect(body.egressRecommended).toBe(false);
        } else {
            expect(body).not.toHaveProperty('egressInspect');
            expect(body).not.toHaveProperty('egressRecommended');
        }
    });

    it('sends the approved hosts of the environment in claim.acquire and again after claim.ready', async () => {
        const { hub, store, logs, connect } = setup();
        store.approvals.set('org-a/shop', ['Api.Stripe.com', 'registry.npmjs.org']);
        const c = await connect('cell-a', 'kodus', CURRENT_CELL);
        const p = hub.acquire('cell-a', {
            organizationId: 'org-a',
            environmentId: 'shop',
            runId: 'run-7',
            ref: { side: 'pr', sha: SHA },
            consumer: 'runtime',
            idempotencyKey: 'run-7:pr:1',
            expose: [],
            repo: { provider: 'github', fullName: 'acme/shop', apiBase: 'https://api.github.com' },
            repoToken: 'ghs_secret_token',
        });
        await tick();
        await tick();
        const req = c.sock.last('claim.acquire');
        expect(req.body.runId).toBe('run-7');
        // In the acquire itself: the project builds while the claim is prepared (a Dockerfile's apk add),
        // so the policy the cell pushes before the build has them, with no race against a later frame.
        expect(req.body.egressAllow).toEqual(['api.stripe.com', 'registry.npmjs.org']);
        // The hub's lease goes with it: the machines' first expiry, so a long boot is not swept (runtime: 45 min, under the 60 min ceiling).
        const lease = Date.parse(req.body.leaseExpiresAt) - Date.parse(req.body.hardExpiresAt);
        expect(lease).toBe(-15 * 60_000);
        await c.onMessage(frame('cell-a', 'ack', {}, { re: req.id }));
        for (let i = 0; i < 5; i++) await tick();
        expect(c.sock.last('egress.policy')).toBeUndefined();
        const timing = { prepareMs: 4210, bootMs: 3500, buildMs: 100, upMs: 2900, seedMs: 200, readyMs: 300 };
        await c.onMessage(frame('cell-a', 'claim.ready', { manifest, observer: { id: 'obs-1', state: 'ready' }, timing }, { claimId: req.claimId }));
        for (let i = 0; i < 5; i++) await tick();
        const policy = c.sock.last('egress.policy');
        expect(policy).toMatchObject({ claimId: req.claimId, body: { allow: ['api.stripe.com', 'registry.npmjs.org'] } });
        await c.onMessage(frame('cell-a', 'ack', {}, { re: policy.id }));
        const claim: any = await p;
        expect(claim).toMatchObject({ claimId: req.claimId, timing });

        // Per-claim log lines carry the ids and never the repo token.
        const msgs = logs.map((l) => l.msg);
        expect(msgs).toEqual(expect.arrayContaining(['claim.acquire', 'claim.ready', 'claim.egress_policy']));
        for (const l of logs.filter((x) => x.msg.startsWith('claim.'))) expect(l).toMatchObject({ cellId: 'cell-a', claimId: req.claimId, runId: 'run-7', replicaId: 'r1' });
        expect(logs.find((l) => l.msg === 'claim.ready')).toMatchObject({ prepareMs: 4210, upMs: 2900 });
        expect(JSON.stringify(logs)).not.toContain('ghs_secret_token');
    });

    it('the approved hosts never reach the PR side of a fork: not in the acquire, not after ready, not on a new approval', async () => {
        const { hub, store, connect } = setup();
        store.approvals.set('org-a/shop', ['registry.npmjs.org']);
        const c = await connect('cell-a', 'kodus', CURRENT_CELL);
        const acquire = (side: 'base' | 'pr') =>
            hub.acquire('cell-a', {
                organizationId: 'org-a',
                environmentId: 'shop',
                runId: 'run-fork',
                ref: { side, sha: SHA },
                consumer: 'runtime',
                idempotencyKey: `run-fork:${side}:1`,
                expose: [],
                repo: { provider: 'github', fullName: 'acme/shop', apiBase: 'https://api.github.com' },
                repoToken: 'ghs_secret_token',
                ...(side === 'pr' ? { forkPullRequest: true } : {}),
            });
        const boot = async (side: 'base' | 'pr') => {
            const p = acquire(side);
            for (let i = 0; i < 3; i++) await tick();
            const req = c.sock.last('claim.acquire');
            await c.onMessage(frame('cell-a', 'ack', {}, { re: req.id }));
            await c.onMessage(frame('cell-a', 'claim.ready', { manifest, observer: { id: 'obs-1', state: 'ready' } }, { claimId: req.claimId }));
            for (let i = 0; i < 5; i++) await tick();
            return { req, p };
        };

        const pr = await boot('pr');
        expect(pr.req.body).not.toHaveProperty('egressAllow');
        expect(c.sock.sent.filter((f: any) => f.type === 'egress.policy')).toEqual([]);
        expect(await pr.p).toMatchObject({ claimId: pr.req.claimId });
        expect((await store.claim(pr.req.claimId))!.forkPullRequest).toBe(true);

        // The base side of the same Run is the repository's own code: it keeps the approvals.
        const base = await boot('base');
        expect(base.req.body.egressAllow).toEqual(['registry.npmjs.org']);
        const after = c.sock.last('egress.policy');
        expect(after).toMatchObject({ claimId: base.req.claimId });
        await c.onMessage(frame('cell-a', 'ack', {}, { re: after.id }));
        await base.p;

        const pushed = hub.pushEgressPolicy('org-a', 'shop', ['api.stripe.com']);
        for (let i = 0; i < 3; i++) await tick();
        const policies = c.sock.sent.filter((f: any) => f.type === 'egress.policy');
        expect(policies.map((f: any) => f.claimId)).not.toContain(pr.req.claimId);
        await c.onMessage(frame('cell-a', 'ack', {}, { re: policies.at(-1).id }));
        expect(await pushed).toEqual([base.req.claimId]);
    });

    it('a cell that does not name egressAllow gets the approved hosts only in the push after claim.ready', async () => {
        const { store, connect, acquireOn } = setup();
        store.approvals.set('org-a/shop', ['registry.npmjs.org']);
        // A cell built before the field: its strict decoder refuses a claim.acquire that carries it.
        const c = await connect('cell-a', 'kodus', { features: ['seedsCache', 'claimSize'] });
        const p = acquireOn(c, 'cell-a');
        for (let i = 0; i < 5; i++) await tick();
        expect(c.sock.last('claim.acquire').body).not.toHaveProperty('egressAllow');
        const policy = c.sock.last('egress.policy');
        expect(policy).toMatchObject({ body: { allow: ['registry.npmjs.org'] } });
        await c.onMessage(frame('cell-a', 'ack', {}, { re: policy.id }));
        expect(await p).toMatchObject({ cellId: 'cell-a' });
    });

    it('a claim with no approved hosts gets no egress.policy; machine.reset reports the cell duration', async () => {
        const { hub, streams, logs, connect, acquireOn } = setup();
        const c = await connect('cell-a');
        const claim: any = await acquireOn(c, 'cell-a');
        expect(c.sock.last('egress.policy')).toBeUndefined();
        const pending = hub.reset(ref(claim.claimId), 'img-1');
        for (let i = 0; i < 4; i++) await tick();
        const sent = c.sock.last('machine.reset');
        await c.onMessage(frame('cell-a', 'step.result', { stepId: sent.body.stepId, executor: 'vm', imageId: 'img-1', vmHealth: 'ok', durationMs: 13_600 }, { claimId: claim.claimId }));
        expect(await pending).toEqual({ ok: true, durationMs: 13_600 });
        const finished = (await streams.read('org-a', 'run-1'))!.events.find((e) => e.type === 'step.finished')!;
        expect(finished.data).toMatchObject({ stepId: sent.body.stepId, cellDurationMs: 13_600 });
        expect(logs.find((l) => l.msg === 'step.result')).toMatchObject({ stepId: sent.body.stepId, claimId: claim.claimId, runId: 'run-1', cellDurationMs: 13_600 });

        const rel = hub.release(ref(claim.claimId));
        for (let i = 0; i < 3; i++) await tick();
        await c.onMessage(frame('cell-a', 'ack', {}, { re: c.sock.last('claim.release').id }));
        await rel;
        expect(logs.find((l) => l.msg === 'claim.release')).toMatchObject({ claimId: claim.claimId, runId: 'run-1', reply: 'ack' });
    });

    it("a machine.reset waits the caller's deadline, not a fixed one", async () => {
        const { hub, connect, acquireOn } = setup();
        const c = await connect('cell-a');
        const claim: any = await acquireOn(c, 'cell-a');
        const started = Date.now();
        expect(await hub.reset(ref(claim.claimId), 'img-1', undefined, undefined, 50)).toEqual({ code: 'timeout', afterMs: 50 });
        expect(Date.now() - started).toBeLessThan(5_000);
    });

    it('acks heartbeats', async () => {
        const { connect } = setup();
        const c = await connect('cell-a');
        await c.onMessage(frame('cell-a', 'heartbeat', { claims: [], freeSlots: 3 }));
        expect(c.sock.last().type).toBe('ack');
    });

    describe('S-51, S-52 and the diagnostic hold', () => {
        const acquireAs = async (
            ctx: ReturnType<typeof setup>,
            c: Awaited<ReturnType<ReturnType<typeof setup>['connect']>>,
            over: {
                side: 'base' | 'pr' | 'setup';
                consumer: 'runtime' | 'setup';
                runId?: string;
                diagnosticHold?: boolean;
                seedsCache?: boolean;
                size?: { memoryMb: number; cpus: number };
                canaries?: { slot: 'npmrc' | 'config' | 'seed'; value: string }[];
                identity?: { hostname: string; user: string; domain: string };
                key: string;
            },
            reply: (claimId: string) => string,
        ) => {
            const p = ctx.hub.acquire('cell-a', {
                organizationId: 'org-a',
                environmentId: 'shop',
                ...(over.runId ? { runId: over.runId } : {}),
                imageId: 'img-1',
                ref: { side: over.side, sha: SHA },
                consumer: over.consumer,
                idempotencyKey: over.key,
                expose: [{ service: 'web', port: 3000, kind: 'http' }],
                repo: { provider: 'github', fullName: 'acme/shop', apiBase: 'https://api.github.com' },
                repoToken: 'tok',
                ...(over.diagnosticHold ? { diagnosticHold: true } : {}),
                ...(over.seedsCache ? { seedsCache: true } : {}),
                ...(over.size ? { size: over.size } : {}),
                ...(over.canaries ? { canaries: over.canaries } : {}),
                ...(over.identity ? { identity: over.identity } : {}),
            });
            await tick();
            await tick();
            const req = c.sock.last('claim.acquire');
            await c.onMessage(frame('cell-a', 'ack', {}, { re: req.id }));
            await c.onMessage(reply(req.claimId));
            return { claim: (await p) as any, req };
        };
        const ready = (claimId: string) => frame('cell-a', 'claim.ready', { manifest, observer: { id: 'obs-1', state: 'ready' } }, { claimId });

        it('S-52: refuses image.bake and pool.target tied to a PR claim before they reach the cell', async () => {
            const ctx = setup();
            const c = await ctx.connect('cell-a', 'kodus', CURRENT_CELL);
            const { claim } = await acquireAs(ctx, c, { side: 'pr', consumer: 'runtime', runId: 'run-1', key: 'run-1:pr:1' }, ready);
            const sentBefore = c.sock.sent.length;
            expect(await ctx.hub.bake({ organizationId: 'org-a', environmentId: 'shop', recipeSha: SHA, sha: SHA, claimId: claim.claimId })).toMatchObject({ status: 'refused', code: 'pr_claim' });
            expect(await ctx.hub.poolTarget('cell-a', { organizationId: 'org-a', environmentId: 'shop', imageId: 'img-1', size: 1, claimId: claim.claimId })).toMatchObject({
                status: 'refused',
                code: 'pr_claim',
            });
            expect(c.sock.sent.length).toBe(sentBefore);
            expect(ctx.violations).toContain('bake_from_pr');
            // A Run's base claim does not bake either.
            const base = await acquireAs(ctx, c, { side: 'base', consumer: 'runtime', runId: 'run-1', key: 'run-1:base:1' }, ready);
            expect(await ctx.hub.bake({ organizationId: 'org-a', environmentId: 'shop', recipeSha: SHA, sha: SHA, claimId: base.claim.claimId })).toMatchObject({ code: 'not_setup_claim' });
        });

        it("S-29: hands a Run's canaries to a cell that plants them, never to an older cell, a setup or the log", async () => {
            const canaries = [
                { slot: 'config' as const, value: 'kdx_live_0123456789abcdef0123456789abcdef' },
                { slot: 'npmrc' as const, value: 'npm_0123456789abcdef0123456789abcdef' },
            ];
            const ctx = setup();
            const c = await ctx.connect('cell-a', 'kodus', { ...CURRENT_CELL, features: [...CURRENT_CELL.features, 'canaries'] });
            const run = await acquireAs(ctx, c, { side: 'pr', consumer: 'runtime', runId: 'run-1', key: 'run-1:pr:1', canaries }, ready);
            expect(run.req.body.canaries).toEqual(canaries);
            // A setup's workload may be baked: a decoy in it would reach every later claim.
            const setupClaim = await acquireAs(ctx, c, { side: 'setup', consumer: 'setup', key: 'setup:c', canaries }, ready);
            expect(setupClaim.req.body).not.toHaveProperty('canaries');
            // A cell built before the field: its strict decoder would refuse the claim.
            const old = setup();
            const oc = await old.connect('cell-a', 'kodus', CURRENT_CELL);
            const older = await acquireAs(old, oc, { side: 'pr', consumer: 'runtime', runId: 'run-1', key: 'run-1:pr:1', canaries }, ready);
            expect(older.req.body).not.toHaveProperty('canaries');
            for (const v of canaries) expect(JSON.stringify([ctx.logs, old.logs])).not.toContain(v.value);
        });

        it("S-36: hands a Run's drawn identity to a cell that sets it and says so on the claim, never to an older cell or a setup", async () => {
            const identity = { hostname: 'kr-3f9a1c0b', user: 'u3f9a1c0b7d', domain: 'd7e2b9a41c.test' };
            const ctx = setup();
            const c = await ctx.connect('cell-a', 'kodus', { ...CURRENT_CELL, features: [...CURRENT_CELL.features, 'runIdentity'] });
            const run = await acquireAs(ctx, c, { side: 'pr', consumer: 'runtime', runId: 'run-1', key: 'run-1:pr:1', identity }, ready);
            expect(run.req.body.identity).toEqual(identity);
            expect(run.claim.identity).toEqual(identity);
            // A setup's workload may be baked: a Run's values in it would be every later Run's.
            const setupClaim = await acquireAs(ctx, c, { side: 'setup', consumer: 'setup', key: 'setup:c', identity }, ready);
            expect(setupClaim.req.body).not.toHaveProperty('identity');
            expect(setupClaim.claim).not.toHaveProperty('identity');
            // A cell built before the field: its strict decoder would refuse the claim, and the probes must not expect the values.
            const old = setup();
            const oc = await old.connect('cell-a', 'kodus', CURRENT_CELL);
            const older = await acquireAs(old, oc, { side: 'pr', consumer: 'runtime', runId: 'run-1', key: 'run-1:pr:1', identity }, ready);
            expect(older.req.body).not.toHaveProperty('identity');
            expect(older.claim).not.toHaveProperty('identity');
        });

        it('S-52: sends image.bake for a setup claim and returns what the cell answered', async () => {
            const ctx = setup();
            const c = await ctx.connect('cell-a', 'kodus', CURRENT_CELL);
            const { claim } = await acquireAs(ctx, c, { side: 'setup', consumer: 'setup', key: 'setup:1' }, ready);
            const p = ctx.hub.bake({ organizationId: 'org-a', environmentId: 'shop', recipeSha: SHA, sha: SHA, claimId: claim.claimId });
            await tick();
            await tick();
            const sent = c.sock.last('image.bake');
            expect(sent).toMatchObject({ claimId: claim.claimId, body: { orgId: 'org-a', environmentId: 'shop', sha: SHA } });
            await c.onMessage(frame('cell-a', 'nack', { code: 'sha_mismatch', message: 'x' }, { re: sent.id }));
            expect(await p).toEqual({ status: 'refused', code: 'sha_mismatch', message: 'x' });
        });

        it("sends snapshot.forget for a closed PR's sessions to a cell that names it, and to no older cell", async () => {
            const ctx = setup();
            const ids = ['ksn-' + '1'.repeat(32), 'ksn-' + '2'.repeat(32)];
            const c = await ctx.connect('cell-a', 'kodus', { ...CURRENT_CELL, features: [...CURRENT_CELL.features!, 'snapshots', 'snapshotForget'] });
            const p = ctx.hub.forgetSessions('cell-a', { organizationId: 'org-a', snapshotIds: ids });
            await tick();
            const sent = c.sock.last('snapshot.forget');
            expect(sent.body).toEqual({ orgId: 'org-a', snapshotIds: ids });
            await c.onMessage(frame('cell-a', 'ack', {}, { re: sent.id }));
            expect(await p).toEqual({ status: 'forgotten' });

            const old = await ctx.connect('cell-c', 'kodus', { ...CURRENT_CELL, features: [...CURRENT_CELL.features!, 'snapshots'] });
            const before = old.sock.sent.length;
            expect(await ctx.hub.forgetSessions('cell-c', { organizationId: 'org-a', snapshotIds: ids })).toEqual({ status: 'unsupported' });
            expect(old.sock.sent.length).toBe(before);
        });

        it("sends the environment's machine size on pool.target to a cell that makes sized pools", async () => {
            const ctx = setup();
            const c = await ctx.connect('cell-a', 'kodus', CURRENT_CELL);
            const big = { memoryMb: 16_384, cpus: 8 };
            const p = ctx.hub.poolTarget('cell-a', { organizationId: 'org-a', environmentId: 'shop', imageId: 'latest', size: 2, machineSize: big });
            await tick();
            const sent = c.sock.last('pool.target');
            expect(sent.body).toEqual({ orgId: 'org-a', environmentId: 'shop', imageId: 'latest', size: 2, machineSize: big });
            await c.onMessage(frame('cell-a', 'ack', {}, { re: sent.id }));
            expect(await p).toEqual({ status: 'accepted' });
        });

        // Behavior (dev 2026-12-16): the setup host of a large environment is a 32 GB VM whose cell grants 29729 MB; pool.target
        // asked the preset's 32768 MB and was refused. On a bound host the machines are made at the grant.
        it("makes the pool machines of a bound host at the cell's grant, never above it", async () => {
            const ctx = setup();
            const c = await ctx.connect('cell-a', 'kodus', { ...CURRENT_CELL, maxClaimSize: { memoryMb: 29_729, cpus: 4 } });
            const session = await ctx.store.session('cell-a');
            await ctx.store.upsertSession({ ...session!, boundKey: 'setup:org-a/abc' });
            const p = ctx.hub.poolTarget('cell-a', { organizationId: 'org-a', environmentId: 'shop', imageId: 'latest', size: 1, machineSize: { memoryMb: 32_768, cpus: 4 } });
            await tick();
            const sent = c.sock.last('pool.target');
            expect(sent.body.machineSize).toEqual({ memoryMb: 29_729, cpus: 4 });
            await c.onMessage(frame('cell-a', 'ack', {}, { re: sent.id }));
            expect(await p).toEqual({ status: 'accepted' });
        });

        it('drains the pool of a sized environment on a cell that makes pools only at its default size, and says so', async () => {
            const ctx = setup();
            const c = await ctx.connect('cell-a', 'kodus', { ...CURRENT_CELL, features: ['seedsCache', 'claimSize', 'egressAllow'] });
            const p = ctx.hub.poolTarget('cell-a', { organizationId: 'org-a', environmentId: 'shop', imageId: 'latest', size: 2, machineSize: { memoryMb: 16_384, cpus: 8 } });
            await tick();
            const sent = c.sock.last('pool.target');
            // The older cell's strict decoder never sees machineSize; default-size machines no Run adopts are not kept.
            expect(sent.body).toEqual({ orgId: 'org-a', environmentId: 'shop', imageId: 'latest', size: 0 });
            await c.onMessage(frame('cell-a', 'ack', {}, { re: sent.id }));
            expect(await p).toMatchObject({ status: 'refused', code: 'pool_size_unsupported' });
            // An environment at the default size keeps its pool there.
            const q = ctx.hub.poolTarget('cell-a', { organizationId: 'org-a', environmentId: 'shop', imageId: 'latest', size: 2 });
            await tick();
            const plain = c.sock.last('pool.target');
            expect(plain.body).toEqual({ orgId: 'org-a', environmentId: 'shop', imageId: 'latest', size: 2 });
            await c.onMessage(frame('cell-a', 'ack', {}, { re: plain.id }));
            expect(await q).toEqual({ status: 'accepted' });
        });

        it('a failed setup with the hold is held: bundle on the blocker, exec allowed, probe refused', async () => {
            const ctx = setup();
            const c = await ctx.connect('cell-a', 'kodus', CURRENT_CELL);
            const bundle = { services: [], ports: [], disk: [], deniedEgress: [], redactions: 0, truncated: false, collectedAt: '2026-10-31T12:00:00Z' };
            const { claim, req } = await acquireAs(ctx, c, { side: 'setup', consumer: 'setup', diagnosticHold: true, key: 'setup:2' }, (claimId) =>
                frame('cell-a', 'claim.failed', { kind: 'platform', signature: 'repo_upload', reason: 'up failed', bundle, held: true }, { claimId }),
            );
            expect(req.body.diagnosticHold).toBe(true);
            expect(claim).toMatchObject({ status: 'blocked', blockers: [{ signature: 'repo_upload', bundle }], held: { claimId: req.claimId, cellId: 'cell-a' }, cellId: 'cell-a' });
            expect((await ctx.store.claim(req.claimId))!.state).toBe('held');
            expect(await ctx.hub.probe(ref(req.claimId), probe)).toEqual({ code: 'lease_expired' });
            const exec = ctx.hub.exec(ref(req.claimId), { stepId: randomUUID(), command: 'docker ps', timeoutMs: 1_000 });
            await tick();
            await tick();
            await tick();
            const sent = c.sock.last('exec');
            expect(sent.claimId).toBe(req.claimId);
            await c.onMessage(
                frame(
                    'cell-a',
                    'step.result',
                    { stepId: sent.body.stepId, executor: 'vm', imageId: 'img-1', vmHealth: 'ok', exec: { exitCode: 0, stdout: '[redacted:jwt]', stderr: '', truncated: false, durationMs: 1 }, redactions: 1 },
                    { claimId: req.claimId },
                ),
            );
            // S-51: the count reaches the step result.
            expect(await exec).toMatchObject({ exitCode: 0, stdout: '[redacted:jwt]', redactions: 1 });
        });

        it('never asks a hold for a PR claim', async () => {
            const ctx = setup();
            const c = await ctx.connect('cell-a', 'kodus', CURRENT_CELL);
            const { req } = await acquireAs(ctx, c, { side: 'pr', consumer: 'setup', diagnosticHold: true, key: 'setup:pr' }, ready);
            expect(req.body.diagnosticHold).toBeUndefined();
        });

        it('passes the environment machine size to the cell, and none when the environment asks none', async () => {
            const ctx = setup();
            const c = await ctx.connect('cell-a', 'kodus', CURRENT_CELL);
            const sized = await acquireAs(ctx, c, { side: 'setup', consumer: 'setup', size: { memoryMb: 16_384, cpus: 8 }, key: 'setup:sized' }, ready);
            expect(sized.req.body.size).toEqual({ memoryMb: 16_384, cpus: 8 });
            const run = await acquireAs(ctx, c, { side: 'pr', consumer: 'runtime', runId: 'run-s', size: { memoryMb: 8_192, cpus: 4 }, key: 'run-s:pr:1' }, ready);
            expect(run.req.body.size).toEqual({ memoryMb: 8_192, cpus: 4 });
            const plain = await acquireAs(ctx, c, { side: 'setup', consumer: 'setup', key: 'setup:plain' }, ready);
            expect(plain.req.body).not.toHaveProperty('size');
        });

        it("records a sized claim's vCPUs with what it held, for the usage report; none at the default size of a cell that does not say it", async () => {
            const ctx = setup();
            const c = await ctx.connect('cell-a', 'kodus', CURRENT_CELL);
            const sized = await acquireAs(ctx, c, { side: 'pr', consumer: 'runtime', runId: 'run-cpus', size: { memoryMb: 8_192, cpus: 4 }, key: 'run-cpus:pr:1' }, ready);
            expect((await ctx.store.claim(sized.req.claimId))!.metering).toMatchObject({ cpus: 4 });
            const plain = await acquireAs(ctx, c, { side: 'setup', consumer: 'setup', key: 'setup:plain-cpus' }, ready);
            expect((await ctx.store.claim(plain.req.claimId))!.metering?.cpus).toBeUndefined();
        });

        it("records the vCPUs of a claim at the cell's default size when its hello says that size", async () => {
            const ctx = setup();
            const capabilities = { backends: ['gvisor'], snapshotMemory: false, nestedDocker: true, kvm: false, arch: 'arm64', defaultSize: { memoryMb: 4_096, cpus: 2 } };
            const c = await ctx.connect('cell-a', 'kodus', { ...CURRENT_CELL, capabilities });
            const plain = await acquireAs(ctx, c, { side: 'setup', consumer: 'setup', key: 'setup:default-cpus' }, ready);
            expect((await ctx.store.claim(plain.req.claimId))!.metering).toMatchObject({ cpus: 2 });
            const sized = await acquireAs(ctx, c, { side: 'pr', consumer: 'runtime', runId: 'run-cpus', size: { memoryMb: 8_192, cpus: 4 }, key: 'run-cpus:pr:2' }, ready);
            expect((await ctx.store.claim(sized.req.claimId))!.metering).toMatchObject({ cpus: 4 });
        });

        it('records how the workload came to be when the cell says it, and accepts the field from a cell that names readyStart', async () => {
            const ctx = setup();
            const c = await ctx.connect('cell-a', 'kodus', { ...CURRENT_CELL, features: [...CURRENT_CELL.features!, 'readyStart'] });
            expect(c.sock.last('ack').body.accepts).toContain('readyStart');
            const pooled = await acquireAs(ctx, c, { side: 'pr', consumer: 'runtime', runId: 'run-start', key: 'run-start:pr:1' }, (claimId) =>
                frame('cell-a', 'claim.ready', { manifest, observer: { id: 'obs-1', state: 'ready' }, start: 'pool' }, { claimId }),
            );
            expect(pooled.claim).toMatchObject({ claimId: pooled.req.claimId });
            expect((await ctx.store.claim(pooled.req.claimId))!.start).toBe('pool');
            const unsaid = await acquireAs(ctx, c, { side: 'base', consumer: 'runtime', runId: 'run-start', key: 'run-start:base:1' }, ready);
            expect((await ctx.store.claim(unsaid.req.claimId))!.start).toBeNull();
        });

        it('a size the cell refuses although its hello granted it comes back as its blocker, nothing bound', async () => {
            const ctx = setup();
            const c = await ctx.connect('cell-a', 'kodus', CURRENT_CELL);
            const failed = (claimId: string) =>
                frame('cell-a', 'claim.failed', { kind: 'resources', signature: 'size_unavailable', reason: 'asked 65536 MB / 16 CPUs, this cell grants at most 16384 MB / 8 CPUs' }, { claimId });
            const { claim, req } = await acquireAs(ctx, c, { side: 'setup', consumer: 'setup', size: { memoryMb: 65_536, cpus: 16 }, key: 'setup:huge' }, failed);
            expect(claim).toMatchObject({ status: 'blocked', blockers: [{ kind: 'resources', signature: 'size_unavailable' }] });
            expect((await ctx.store.claim(req.claimId))!.state).toBe('failed');
        });

        it('S-52: only a setup claim that is not a PR seeds the build cache', async () => {
            const ctx = setup();
            const c = await ctx.connect('cell-a', 'kodus', CURRENT_CELL);
            const seeded = await acquireAs(ctx, c, { side: 'setup', consumer: 'setup', seedsCache: true, key: 'setup:seed' }, ready);
            expect(seeded.req.body.seedsCache).toBe(true);
            for (const over of [
                { side: 'pr' as const, consumer: 'setup' as const, key: 'setup:seed-pr' },
                { side: 'base' as const, consumer: 'runtime' as const, runId: 'run-seed', key: 'run:seed' },
            ]) {
                const { req } = await acquireAs(ctx, c, { ...over, seedsCache: true }, ready);
                expect(req.body.seedsCache).toBeUndefined();
            }
        });
    });

    describe('cell-sent fields the hub accepts (hello ack accepts)', () => {
        const buildSteps = { steps: 14, done: 9, cached: 5, errored: 0, slowest: [{ service: 'grafana', name: '[build 5/6] RUN go build ./pkg/cmd/grafana', ms: 380_200 }] };

        it('a cell that names readyBuildSteps hears it accepted in the hello ack', async () => {
            const ctx = setup();
            const c = await ctx.connect('cell-a', 'kodus', { ...CURRENT_CELL, features: [...CURRENT_CELL.features!, 'readyBuildSteps'] });
            expect(c.sock.last('ack').body).toEqual({ version: PROTOCOL_VERSION, accepts: ['readyBuildSteps'] });
        });

        it("a microVM cell's host report is accepted from a cell that names hostHardening and logged once per change; a Kodus cell on an unsafe host it calls dedicated is an alarm", async () => {
            const ctx = setup();
            const c = await ctx.connect('cell-a', 'kodus', { ...CURRENT_CELL, features: [...CURRENT_CELL.features!, 'hostHardening'] });
            expect(c.sock.last('ack').body.accepts).toContain('hostHardening');
            const host = { policy: 'dedicated', smt: 'on', ksm: 'off', swap: 'off', vulnerable: [], microcode: '0x2b000603' };
            for (let i = 0; i < 2; i++) await c.onMessage(frame('cell-a', 'heartbeat', { claims: [], freeSlots: 4, host }));
            const lines = ctx.logs.filter((l) => l.msg.startsWith('cell.host'));
            expect(lines).toEqual([expect.objectContaining({ level: 'warn', msg: 'cell.host.unsafe_shared', cellId: 'cell-a', smt: 'on', alarm: true })]);
            await c.onMessage(frame('cell-a', 'heartbeat', { claims: [], freeSlots: 4, host: { ...host, policy: 'shared', smt: 'off' } }));
            expect(ctx.logs.filter((l) => l.msg.startsWith('cell.host')).at(-1)).toMatchObject({ level: 'info', msg: 'cell.host', policy: 'shared' });
        });

        it('a Kodus cell bound to one key (a fleet host of one org) on the same unsafe host is info, never the shared-host alarm', async () => {
            const ctx = setup();
            const c = await ctx.connect('cell-a', 'kodus', { ...CURRENT_CELL, features: [...CURRENT_CELL.features!, 'hostHardening'] });
            const session = await ctx.store.session('cell-a');
            await ctx.store.upsertSession({ ...session!, boundKey: 'run:org-a/run-1' });
            const host = { policy: 'dedicated', smt: 'off', ksm: 'off', swap: 'off', vulnerable: ['mmio_stale_data'], microcode: '0x2b000603' };
            await c.onMessage(frame('cell-a', 'heartbeat', { claims: [], freeSlots: 4, host }));
            const lines = ctx.logs.filter((l) => l.msg.startsWith('cell.host'));
            expect(lines).toEqual([expect.objectContaining({ level: 'info', msg: 'cell.host', cellId: 'cell-a', bound: true, vulnerable: ['mmio_stale_data'] })]);
            expect(lines[0]).not.toHaveProperty('alarm');
        });

        it('a cell that names cellProtocols hears in the hello ack the cell protocols this hub accepts, so cell update can refuse a release the hub would refuse', async () => {
            const ctx = setup();
            const c = await ctx.connect('cell-a', 'kodus', { ...CURRENT_CELL, features: [...CURRENT_CELL.features!, 'cellProtocols'] });
            expect(c.sock.last('ack').body).toEqual({ version: PROTOCOL_VERSION, cellProtocols: { min: MIN_CELL_PROTOCOL_VERSION, max: PROTOCOL_VERSION } });
            // The ack decodes as a cell decodes it (a strict decoder, the shared schema).
            expect(decodeFrame(JSON.stringify(c.sock.last('ack')))).toMatchObject({ ok: true });
        });

        it('a cell that does not name it gets the ack it always got, without accepts', async () => {
            const ctx = setup();
            const old = await ctx.connect('cell-a', 'kodus', CURRENT_CELL);
            expect(old.sock.last('ack').body).toEqual({ version: PROTOCOL_VERSION });
            const older = await ctx.connect('cell-c');
            expect(older.sock.last('ack').body).toEqual({ version: PROTOCOL_VERSION });
        });

        it("the steps reach the claim with the timing, and the claim.ready line counts them without the steps' names", async () => {
            const ctx = setup();
            const c = await ctx.connect('cell-a', 'kodus', { ...CURRENT_CELL, features: [...CURRENT_CELL.features!, 'readyBuildSteps'] });
            const timing = { prepareMs: 462_000, buildMs: 450_000, buildSteps };
            const claim: any = await ctx.acquireOn(c, 'cell-a', 'org-a', 'ready', { timing });
            expect(claim.timing).toEqual(timing);
            const line = ctx.logs.find((l) => l.msg === 'claim.ready')!;
            expect(line).toMatchObject({ prepareMs: 462_000, buildMs: 450_000, buildSteps: 14, buildStepsCached: 5, slowestBuildStepMs: 380_200 });
            expect(JSON.stringify(line)).not.toContain('go build');
        });

        it('the build cache signal reaches the claim and the claim.ready line, as values and never a service name', async () => {
            const ctx = setup();
            const c = await ctx.connect('cell-a', 'kodus', { ...CURRENT_CELL, features: [...CURRENT_CELL.features!, 'readyBuildSteps'] });
            const buildCache = [
                { service: 'repo-text-service', input: 'cold', imported: 'not_found', exported: 'failed' },
                { service: 'other-service', input: 'state_overlay', imported: 'hit', exported: 'landed' },
            ];
            const claim: any = await ctx.acquireOn(c, 'cell-a', 'org-a', 'ready', { timing: { prepareMs: 5_000, buildSteps: { ...buildSteps, buildCache } } });
            expect(claim.timing.buildSteps.buildCache).toEqual(buildCache);
            const line = ctx.logs.find((l) => l.msg === 'claim.ready')!;
            expect(line).toMatchObject({ buildCacheInput: 'cold+state_overlay', buildCacheImported: 'not_found+hit', buildCacheExported: 'failed+landed' });
            expect(JSON.stringify(line)).not.toContain('repo-text-service');
        });

        it('a cell that sends buildSteps without a build cache signal logs none', async () => {
            const ctx = setup();
            const c = await ctx.connect('cell-a', 'kodus', { ...CURRENT_CELL, features: [...CURRENT_CELL.features!, 'readyBuildSteps'] });
            await ctx.acquireOn(c, 'cell-a', 'org-a', 'ready', { timing: { prepareMs: 5_000, buildSteps } });
            const line = ctx.logs.find((l) => l.msg === 'claim.ready')!;
            expect(line).not.toHaveProperty('buildCacheInput');
            expect(line).not.toHaveProperty('cacheGranted');
        });

        it("an older cell's ready, without buildSteps or without timing, binds as before", async () => {
            const ctx = setup();
            const c = await ctx.connect('cell-a', 'kodus', CURRENT_CELL);
            const claim: any = await ctx.acquireOn(c, 'cell-a', 'org-a', 'ready', { timing: { prepareMs: 4_210, buildMs: 100 } });
            expect(claim).toMatchObject({ timing: { prepareMs: 4_210, buildMs: 100 } });
            expect(claim.timing).not.toHaveProperty('buildSteps');
            expect(ctx.logs.find((l) => l.msg === 'claim.ready')).not.toHaveProperty('buildSteps');
        });
    });

    describe('evidence capture (EVIDENCE-CAPTURE-DESIGN): only what the cell named', () => {
        const grant = (type: 'logs' | 'db') => ({
            type,
            url: `https://evidence.kodus.test/org-a/run-1/pr/0b9c8d7e-6f50-4a1b-9c2d-3e4f5a6b7c8d/${type}?exp=1&max=1&nonce=AAAAAAAAAAAAAAAA&sig=x`,
            contentType: 'text/plain' as const,
            maxBytes: 1,
            expiresAt: '2026-11-06T12:00:00.000Z',
        });
        const evidence = { capture: ['logs', 'db', 'outbound'] as Array<'logs' | 'db' | 'outbound'>, uploads: [grant('logs'), grant('db')] };
        const answer = async (c: any, claimId: string, extra: Record<string, unknown> = {}) => {
            await tick();
            await tick();
            await tick();
            const sent = c.sock.last('probe.run');
            const stepId = sent.body.stepId;
            await c.onMessage(
                frame(
                    'cell-a',
                    'step.result',
                    { stepId, executor: 'observer', imageId: 'img-1', vmHealth: 'ok', probe: { stepId, executor: 'observer', imageId: 'img-1', requests: [], durationMs: 3, transport: 'ok', ...extra } },
                    { claimId },
                ),
            );
            return sent;
        };

        it('an older cell gets probe.run without evidence', async () => {
            const ctx = setup();
            const c = await ctx.connect('cell-a', 'kodus', CURRENT_CELL);
            const claim: any = await ctx.acquireOn(c, 'cell-a');
            const pending = ctx.hub.probe(ref(claim.claimId), probe, undefined, evidence);
            const sent = await answer(c, claim.claimId);
            await pending;
            expect(sent.body).not.toHaveProperty('evidence');
        });

        it('a cell that names serviceLogs only gets the logs capture and its grant, and its evidence reaches the worker', async () => {
            const ctx = setup();
            const c = await ctx.connect('cell-a', 'kodus', { ...CURRENT_CELL, features: [...CURRENT_CELL.features!, 'serviceLogs', 'timedRequests'] });
            expect(c.sock.last('ack').body.accepts).toEqual(['timedRequests', 'serviceLogs']);
            const claim: any = await ctx.acquireOn(c, 'cell-a');
            const pending = ctx.hub.probe(ref(claim.claimId), probe, undefined, evidence);
            const ev = { t0: '2026-11-06T12:00:00.000Z', windowMs: 3, logs: { lines: 1, truncated: false, tail: [{ at: 1, service: 'api', text: 'ok' }] } };
            const sent = await answer(c, claim.claimId, { evidence: ev });
            expect(sent.body.evidence).toEqual({ capture: ['logs'], uploads: [grant('logs')] });
            expect(((await pending) as any).evidence).toEqual(ev);
        });
    });

    describe('capability negotiation (hello features and max claim size)', () => {
        const SETUP = {
            organizationId: 'org-a',
            environmentId: 'shop',
            imageId: 'img-1',
            ref: { side: 'setup' as const, sha: SHA },
            consumer: 'setup' as const,
            expose: [{ service: 'web', port: 3000, kind: 'http' as const }],
            repo: { provider: 'github' as const, fullName: 'acme/shop', apiBase: 'https://api.github.com' },
            repoToken: 'tok',
        };
        /** A setup acquire on cell-a; answered ready when the hub sent claim.acquire, else what the hub returned. */
        const setupOn = async (ctx: ReturnType<typeof setup>, c: Awaited<ReturnType<ReturnType<typeof setup>['connect']>>, key: string, over: { isolation?: 'any' | 'kernel' | 'vm'; seedsCache?: boolean; size?: { memoryMb: number; cpus: number }; recipe?: { path: string; content: string | null; digest?: string; files?: Array<{ path: string; content: string }> } }) => {
            const before = c.sock.sent.filter((m) => m.type === 'claim.acquire').length;
            const p = ctx.hub.acquire('cell-a', { ...SETUP, idempotencyKey: key, ...over });
            await tick();
            await tick();
            const sent = c.sock.sent.filter((m) => m.type === 'claim.acquire');
            const req = sent.length > before ? sent[sent.length - 1] : undefined;
            if (req) {
                await c.onMessage(frame('cell-a', 'ack', {}, { re: req.id }));
                await c.onMessage(frame('cell-a', 'claim.ready', { manifest, observer: { id: 'obs-1', state: 'ready' } }, { claimId: req.claimId }));
            }
            return { claim: (await p) as any, req };
        };

        it('stores what the hello named, ignoring a feature it does not know and a size without claimSize', async () => {
            const ctx = setup();
            await ctx.connect('cell-a', 'kodus', CURRENT_CELL);
            expect(await ctx.store.session('cell-a')).toMatchObject({ features: ['seedsCache', 'claimSize', 'egressAllow', 'poolMachineSize', 'authoredFiles'], maxClaimSize: { memoryMb: 65_536, cpus: 16 } });
            await ctx.connect('cell-c', 'kodus', { features: ['seedsCache', 'someFutureField'], maxClaimSize: { memoryMb: 8_192, cpus: 4 } });
            // A cell that does not decode size grants none, whatever it says its driver could.
            expect(await ctx.store.session('cell-c')).toMatchObject({ features: ['seedsCache'], maxClaimSize: null });
            expect(ctx.logs.find((l) => l.msg === 'cell.hello' && l.cellId === 'cell-a')).toMatchObject({ features: 'seedsCache,claimSize,egressAllow,poolMachineSize,authoredFiles', maxClaimMemoryMb: 65_536, maxClaimCpus: 16 });
        });

        it('an older cell (hello without features) never gets seedsCache, and a sized claim is refused before it reaches it', async () => {
            const ctx = setup();
            const c = await ctx.connect('cell-a');
            expect(await ctx.store.session('cell-a')).toMatchObject({ features: [], maxClaimSize: null });

            const seeded = await setupOn(ctx, c, 'setup:old-seed', { seedsCache: true });
            expect(seeded.req).toBeDefined();
            expect(seeded.req.body).not.toHaveProperty('seedsCache');
            expect(seeded.claim).toMatchObject({ claimId: seeded.req.claimId });

            const sized = await setupOn(ctx, c, 'setup:old-size', { size: { memoryMb: 8_192, cpus: 4 } });
            expect(sized.req).toBeUndefined();
            expect(sized.claim).toEqual({
                status: 'blocked',
                blockers: [{ kind: 'resources', signature: 'size_unavailable', message: 'asked 8192 MB / 4 CPUs, this cell grants no machine size' }],
            });
            // Nothing was recorded for a claim that never left the hub.
            expect(await ctx.store.claim(claimIdFor('org-a', 'setup:old-size'))).toBeNull();
            expect(ctx.logs.find((l) => l.msg === 'claim.size_unavailable')).toMatchObject({ cellId: 'cell-a', memoryMb: 8_192, cpus: 4 });
        });

        it('a gVisor cell is never sent a vm claim: blocked capacity before anything is recorded; a kernel claim boots there', async () => {
            const ctx = setup();
            const gvisor = { ...CURRENT_CELL, isolation: 'sandboxed-container', capabilities: { backends: ['gvisor'], snapshotMemory: false, nestedDocker: true, kvm: false, arch: 'arm64' } };
            const c = await ctx.connect('cell-a', 'kodus', gvisor);
            expect(ctx.logs.find((l) => l.msg === 'cell.hello')).toMatchObject({ isolation: 'sandboxed-container', backends: 'gvisor', kvm: false, arch: 'arm64' });

            const vm = await setupOn(ctx, c, 'setup:vm', { isolation: 'vm' });
            expect(vm.req).toBeUndefined();
            expect(vm.claim).toMatchObject({ status: 'blocked', blockers: [{ kind: 'capacity', signature: 'isolation_unavailable' }] });
            expect(await ctx.store.claim(claimIdFor('org-a', 'setup:vm'))).toBeNull();
            expect(ctx.logs.find((l) => l.msg === 'claim.isolation_unavailable')).toMatchObject({ cellId: 'cell-a', isolation: 'vm', cellIsolation: 'sandboxed-container' });

            const kernel = await setupOn(ctx, c, 'setup:kernel', { isolation: 'kernel' });
            expect(kernel.claim).toMatchObject({ claimId: kernel.req.claimId });
        });

        it('the internal acquire route takes an isolation minimum and the hub honours it: a vm claim on a gVisor cell is blocked, not refused as a bad body', async () => {
            const ctx = setup();
            const gvisor = { ...CURRENT_CELL, isolation: 'sandboxed-container', capabilities: { backends: ['gvisor'], snapshotMemory: false, nestedDocker: true, kvm: false, arch: 'arm64' } };
            const c = await ctx.connect('cell-a', 'kodus', gvisor);
            const controller = new InternalController(ctx.hub);
            const body = { ...SETUP, expose: [], idempotencyKey: 'setup:route-vm', isolation: 'vm' };
            expect(await controller.acquire('cell-a', body)).toMatchObject({ status: 'blocked', blockers: [{ kind: 'capacity', signature: 'isolation_unavailable' }] });
            expect(c.sock.sent.some((m) => m.type === 'claim.acquire')).toBe(false);
            await expect(controller.acquire('cell-a', { ...body, idempotencyKey: 'setup:route-bad', isolation: 'container' })).rejects.toMatchObject({ status: 400 });
        });

        it("a recipe with Kody's files never boots on a cell that cannot write them: blocked before it reaches the cell", async () => {
            const ctx = setup();
            const files = [{ path: '.kodus/Dockerfile', content: 'FROM node:22-bookworm-slim\n' }];
            const recipe = { path: '.kodus/workspace.yaml', content: 'version: 1\n', digest: 'sha256:both', files };
            const old = await ctx.connect('cell-a', 'kodus', { features: ['seedsCache', 'claimSize', 'egressAllow'] });
            const refused = await setupOn(ctx, old, 'setup:old-files', { recipe });
            expect(refused.req).toBeUndefined();
            expect(refused.claim).toEqual({
                status: 'blocked',
                blockers: [{ kind: 'platform', signature: 'authored_files_unsupported', message: expect.stringContaining('older than the build files Kody writes') }],
            });
            expect(await ctx.store.claim(claimIdFor('org-a', 'setup:old-files'))).toBeNull();
            expect(ctx.logs.find((l) => l.msg === 'claim.authored_files_unsupported')).toMatchObject({ cellId: 'cell-a', files: 1 });
            // The same cell still takes a recipe without files, and the field never reaches it.
            const plain = await setupOn(ctx, old, 'setup:old-plain', { recipe: { path: '.kodus/workspace.yaml', content: 'version: 1\n' } });
            expect(plain.req.body.recipe).toEqual({ path: '.kodus/workspace.yaml', content: 'version: 1\n' });

            const fresh = setup();
            const current = await fresh.connect('cell-a', 'kodus', CURRENT_CELL);
            const sent = await setupOn(fresh, current, 'setup:new-files', { recipe });
            expect(sent.req.body.recipe).toEqual(recipe);
        });

        it("a committed recipe's build files go in fill_missing mode only to a cell that names authoredFilesFill; any other cell boots the recipe without them", async () => {
            const files = [{ path: '.kodus/compose.yaml', content: 'services: {}\n' }];
            const recipe = { path: '.kodus/workspace.yaml', content: 'version: 1\n', digest: 'sha256:d', files, filesMode: 'fill_missing' as const };

            // A cell with authoredFiles only (before the mode): neither blocked nor sent the field its decoder would refuse.
            const ctx = setup();
            const before = await ctx.connect('cell-a', 'kodus', CURRENT_CELL);
            const old = await setupOn(ctx, before, 'setup:fill-old', { recipe });
            expect(old.claim).not.toMatchObject({ status: 'blocked' });
            expect(old.req.body.recipe).toEqual({ path: '.kodus/workspace.yaml', content: 'version: 1\n', digest: 'sha256:d' });

            // A cell with no authoredFiles at all still boots it: the files are the checkout's to have, not required.
            const none = setup();
            const bare = await none.connect('cell-a', 'kodus', { features: ['seedsCache', 'claimSize', 'egressAllow'] });
            const bareSent = await setupOn(none, bare, 'setup:fill-bare', { recipe });
            expect(bareSent.req.body.recipe).toEqual({ path: '.kodus/workspace.yaml', content: 'version: 1\n', digest: 'sha256:d' });

            const fresh = setup();
            const current = await fresh.connect('cell-a', 'kodus', { ...CURRENT_CELL, features: [...CURRENT_CELL.features!, 'authoredFilesFill'] });
            const sent = await setupOn(fresh, current, 'setup:fill-new', { recipe });
            expect(sent.req.body.recipe).toEqual({ path: '.kodus/workspace.yaml', content: 'version: 1\n', digest: 'sha256:d', files, filesMode: 'fill_missing' });
        });

        it('a cell that names the features gets seedsCache and the size it grants', async () => {
            const ctx = setup();
            const c = await ctx.connect('cell-a', 'kodus', CURRENT_CELL);
            const { req } = await setupOn(ctx, c, 'setup:new', { seedsCache: true, size: { memoryMb: 65_536, cpus: 16 } });
            expect(req.body).toMatchObject({ seedsCache: true, size: { memoryMb: 65_536, cpus: 16 } });
        });

        it('a size above the max the cell named is refused before it reaches the cell, naming that max', async () => {
            const ctx = setup();
            const c = await ctx.connect('cell-a', 'kodus', CURRENT_CELL);
            for (const size of [
                { memoryMb: 131_072, cpus: 16 },
                { memoryMb: 65_536, cpus: 32 },
            ]) {
                const { claim, req } = await setupOn(ctx, c, `setup:${size.memoryMb}:${size.cpus}`, { size });
                expect(req).toBeUndefined();
                expect(claim.blockers[0]).toEqual({
                    kind: 'resources',
                    signature: 'size_unavailable',
                    message: `asked ${size.memoryMb} MB / ${size.cpus} CPUs, this cell grants at most 65536 MB / 16 CPUs`,
                });
            }
        });

        it('a cell that names claimSize but no max grants no size', async () => {
            const ctx = setup();
            const c = await ctx.connect('cell-a', 'kodus', { features: ['claimSize'] });
            const { claim, req } = await setupOn(ctx, c, 'setup:no-max', { size: { memoryMb: 4_096, cpus: 2 } });
            expect(req).toBeUndefined();
            expect(claim.blockers[0].message).toBe('asked 4096 MB / 2 CPUs, this cell grants no machine size');
        });
    });
});

describe('the login sessions a claim\'s cell can hold', () => {
    it('tells the worker on the claim, so a Run on a cell without them learns no sign-in', async () => {
        const features = ['browserExplore', 'environmentBindings', 'loginSessions'];
        const t = setup({ secretTokens: { mint: async () => 'unused', revoke: async () => undefined } as never });
        const withIt = await t.acquireOn(await t.connect('cell-a', 'kodus', { features }), 'cell-a');
        expect(withIt).toMatchObject({ capabilities: { browserExplore: 'v1', environmentBindings: 'v1', loginSessions: 'v1' } });
        // Named, but this hub mints no token to read the password with: no sign-in is possible on the claim.
        const t3 = setup();
        const unminted = await t3.acquireOn(await t3.connect('cell-a', 'kodus', { features }), 'cell-a');
        if ('status' in unminted) throw new Error('blocked');
        expect(unminted.capabilities).toEqual({ browserExplore: 'v1' });
        const t2 = setup();
        const without = await t2.acquireOn(await t2.connect('cell-a', 'kodus', { features: ['browserExplore'] }), 'cell-a');
        if ('status' in without) throw new Error('blocked');
        expect(without.capabilities).toEqual({ browserExplore: 'v1' });
    });
});

const exploreRequest = { steps: [{ goto: '/' }], viewport: { width: 800, height: 600 }, timeoutMs: 1000 };
const exploreResult = { status: 'observed', snapshot: 'button Cart [ref=e1]', candidates: [{ ref: 'e1', selector: '#cart' }], actionsCompleted: 1, durationMs: 2, cliCalls: 3, truncated: false };
describe('local browser exploration transport', () => {
    it('negotiates capability from hello and dispatches one scoped observer step, never a proof', async () => {
        const t = setup(); const c = await t.connect('cell-a', 'kodus', { features: ['browserExplore'] });
        expect(c.sock.last('ack').body.accepts).toContain('browserExplore');
        const claim = await t.acquireOn(c, 'cell-a');
        expect(claim).toMatchObject({ capabilities: { browserExplore: 'v1' } });
        if ('status' in claim) throw new Error('blocked');
        const id = randomUUID(); const out = t.hub.exploreBrowser(ref(claim.claimId), exploreRequest, id);
        await tick(); await tick();
        const sent = c.sock.last('browser.explore');
        expect(sent).toMatchObject({ claimId: claim.claimId, body: { stepId: id, request: exploreRequest } });
        await c.onMessage(frame('cell-a', 'step.result', { stepId: id, executor: 'observer', imageId: 'img-1', vmHealth: 'ok', browserExploration: exploreResult }, { claimId: claim.claimId }));
        expect(await out).toEqual(exploreResult);
        expect(c.sock.sent.filter(m => m.type === 'probe.run')).toEqual([]);
        expect(await t.hub.exploreBrowser(ref(claim.claimId), exploreRequest, id)).toEqual({ code: 'transport_lost', stepId: id });
        expect(c.sock.sent.filter(m => m.type === 'browser.explore')).toHaveLength(1);
        await expect(t.hub.exploreBrowser(ref(claim.claimId, 'org-other'), exploreRequest, randomUUID())).rejects.toThrow();
    });

    it('refuses held, PR and malformed jobs without sending them, and a disconnect never resends a pending job', async () => {
        const t = setup(); const c = await t.connect('cell-a', 'kodus', { features: ['browserExplore'] });
        const claim = await t.acquireOn(c, 'cell-a');
        if ('status' in claim) throw new Error('blocked');
        const row = t.store.claims.get(claim.claimId)!;
        row.side = 'pr';
        expect(await t.hub.exploreBrowser(ref(claim.claimId), exploreRequest, randomUUID())).toMatchObject({ status: 'unavailable' });
        row.side = 'base'; row.state = 'held';
        expect(await t.hub.exploreBrowser(ref(claim.claimId), exploreRequest, randomUUID())).toEqual({ code: 'lease_expired' });
        row.state = 'bound';
        expect(await t.hub.exploreBrowser(ref(claim.claimId), { ...exploreRequest, steps: [{ goto: '/' }, { click: '@e1' }] }, randomUUID())).toMatchObject({ status: 'unavailable' });
        expect(c.sock.sent.some(m => m.type === 'browser.explore')).toBe(false);
        const id = randomUUID(); const out = t.hub.exploreBrowser(ref(claim.claimId), exploreRequest, id);
        await tick(); await tick();
        await c.onClose();
        expect(await out).toEqual({ code: 'transport_lost', stepId: id });
        const next = await t.connect('cell-a', 'kodus', { features: ['browserExplore'] });
        expect(await t.hub.exploreBrowser(ref(claim.claimId), exploreRequest, id)).toEqual({ code: 'transport_lost', stepId: id });
        expect(next.sock.sent.some(m => m.type === 'browser.explore')).toBe(false);
    });

    it('validates the internal browser route and maps a foreign tenant to 404 without forwarding a job', async () => {
        const t = setup(); const c = await t.connect('cell-a', 'kodus', { features: ['browserExplore'] });
        const claim = await t.acquireOn(c, 'cell-a');
        if ('status' in claim) throw new Error('blocked');
        const controller = new InternalController(t.hub);
        const body = { organizationId: 'org-a', runId: 'run-1', stepId: randomUUID(), request: exploreRequest };
        await expect(controller.exploreBrowser(claim.claimId, { ...body, request: { ...exploreRequest, provider: 'external' } })).rejects.toMatchObject({ status: 400 });
        await expect(controller.exploreBrowser(claim.claimId, { ...body, organizationId: 'org-foreign' })).rejects.toMatchObject({ status: 404 });
        expect(c.sock.sent.some(m => m.type === 'browser.explore')).toBe(false);
    });

    it('does not send a new frame when an older cell replaces the negotiated session during dispatch', async () => {
        const t = setup(); const c = await t.connect('cell-a', 'kodus', { features: ['browserExplore'] });
        const claim = await t.acquireOn(c, 'cell-a');
        if ('status' in claim) throw new Error('blocked');
        const session = t.store.session.bind(t.store);
        let replacement: Awaited<ReturnType<typeof t.connect>> | undefined;
        jest.spyOn(t.store, 'session').mockImplementationOnce(async (cellId) => {
            const old = await session(cellId);
            replacement = await t.connect('cell-a', 'kodus', { features: ['browser'] });
            return old;
        });
        const id = randomUUID();
        const out = t.hub.exploreBrowser(ref(claim.claimId), exploreRequest, id);
        await tick(); await tick(); await tick();
        expect(replacement).toBeDefined();
        expect(replacement!.sock.sent.some(m => m.type === 'browser.explore')).toBe(false);
        await replacement!.onClose();
        expect(await out).toMatchObject({ code: 'cell_unavailable' });
    });

    it('does not offer or send exploration to an older cell with only browser evidence support', async () => {
        const t = setup(); const c = await t.connect('cell-a', 'kodus', { features: ['browser'] });
        const claim = await t.acquireOn(c, 'cell-a');
        expect(claim).not.toHaveProperty('capabilities');
        if ('status' in claim) throw new Error('blocked');
        expect(await t.hub.exploreBrowser(ref(claim.claimId), exploreRequest, randomUUID())).toMatchObject({ status: 'unavailable' });
        expect(c.sock.sent.some(m => m.type === 'browser.explore')).toBe(false);
    });
});


describe('browser observer refusal is not an app regression (#2486)', () => {
    it('keeps PR-only policy refusal inconclusive through hub and the production gate', async () => {
        const t = setup();
        const c = await t.connect('cell-a', 'kodus', { features: ['browser'] });
        const claim = await t.acquireOn(c, 'cell-a');
        if ('status' in claim) throw new Error('claim blocked');
        t.store.claims.get(claim.claimId)!.side = 'pr';
        const recorded: Probe = { id: 'owned-page', origin: 'agent', purpose: 'read heading', expected: 'Ready', compare: ['dom'], spec: { kind: 'browser', steps: [{ goto: '/' }, { expectText: ['h1', 'Ready'] }], viewport: { width: 640, height: 480 }, timeoutMs: 1000 } };
        const result: ProbeResult = { stepId: randomUUID(), executor: 'observer', imageId: 'img-1', browser: { network: [], console: [], steps: [{ index: 0, kind: 'goto', ok: true, startMs: 0, endMs: 1 }, { index: 1, kind: 'expectText', ok: true, value: 'Ready', startMs: 1, endMs: 2 }] }, requests: [{ method: 'GET', route: '/', status: 200 }], durationMs: 2, transport: 'ok' };
        const steps = Array.from({ length: 4 }, (_, i) => toGateStep({ probe: recorded, side: 'base', round: i + 1, stepId: randomUUID(), result: { ...result, vmHealth: 'ok' } }));
        for (let round = 1; round <= 4; round++) {
            const stepId = randomUUID();
            const pending = t.hub.probe(ref(claim.claimId), recorded, stepId);
            await tick(); await tick();
            // Capture refusal returns no ProbeResult. The workload remains healthy;
            // rendering this as a failed browser step would manufacture a finding.
            await c.onMessage(frame('cell-a', 'step.result', { stepId, executor: 'observer', imageId: 'img-1', vmHealth: 'ok' }, { claimId: claim.claimId }));
            const refusal = await pending;
            expect(refusal).toEqual({ code: 'transport_lost', stepId });
            steps.push(toGateStep({ probe: recorded, side: 'pr', round, stepId, result: refusal }));
            const decision = decideProbe(steps, { pinnedImageId: 'img-1' });
            if (decision.kind === 'verdict') expect(decision.verdict).toBe('inconclusive');
        }
        expect(decideProbe(steps, { pinnedImageId: 'img-1' })).toMatchObject({ kind: 'verdict', verdict: 'inconclusive' });
        await c.onClose();
    });
});

// #2488: source continuity loss is infrastructure unavailability. Even when
// it occurs only on the PR's cell, it supplies no unhealthy-VM fact.
describe('alert-source admission refusal through hub and gate', () => {
    it('keeps repeated not_accepting responses inconclusive rather than manufacturing a regression', async () => {
        const t = setup();
        const c = await t.connect('cell-a');
        const claim = await t.acquireOn(c, 'cell-a');
        if ('status' in claim) throw new Error('claim blocked');
        t.store.claims.get(claim.claimId)!.side = 'pr';
        const healthy = { stepId: randomUUID(), executor: 'observer' as const, imageId: 'img-1', vmHealth: 'ok' as const, transport: 'ok' as const, http: { status: 200, headers: {}, body: '{}' }, requests: [], durationMs: 1 };
        const steps = [1, 2].map((round) => toGateStep({ probe, side: 'base', round, stepId: randomUUID(), result: healthy }));
        for (let round = 1; round <= 4; round++) {
            const stepId = randomUUID();
            const pending = t.hub.probe(ref(claim.claimId), probe, stepId);
            await tick(); await tick(); await tick();
            const request = c.sock.last('probe.run');
            await c.onMessage(frame('cell-a', 'nack', { code: 'not_accepting', message: 'cell cannot accept work' }, { re: request.id }));
            const refusal = await pending;
            expect(refusal).toMatchObject({ code: 'cell_unavailable' });
            const recorded = toGateStep({ probe, side: 'pr', round, stepId, result: refusal });
            expect(recorded).toMatchObject({ transport: 'lost', vmHealth: 'ok' });
            steps.push(recorded);
        }
        expect(decideProbe(steps, { pinnedImageId: 'img-1' })).toMatchObject({ kind: 'verdict', verdict: 'inconclusive' });
        expect(decideProbe(steps, { pinnedImageId: 'img-1' })).not.toHaveProperty('findingKind');
        await c.onClose();
    });
});

const exercisedRequest = { files: [{ path: 'src/x.js', lines: [3, 4, 9] }] };
const exercisedResult = { language: 'node', files: [{ path: 'src/x.js', changedLines: 3, exercisedLines: 2, status: 'measured' }] };
describe('claim.exercised', () => {
    it('asks the PR claim of a cell that names exercisedLines and returns its counts', async () => {
        const t = setup(); const c = await t.connect('cell-a', 'kodus', { features: ['exercisedLines'] });
        const claim = await t.acquireOn(c, 'cell-a');
        if ('status' in claim) throw new Error('blocked');
        t.store.claims.get(claim.claimId)!.side = 'pr';
        const id = randomUUID(); const out = t.hub.exercised(ref(claim.claimId), id, exercisedRequest);
        await tick(); await tick();
        expect(c.sock.last('claim.exercised')).toMatchObject({ claimId: claim.claimId, body: { stepId: id, exercised: exercisedRequest } });
        await c.onMessage(frame('cell-a', 'step.result', { stepId: id, executor: 'vm', imageId: 'img-1', vmHealth: 'ok', exercised: exercisedResult }, { claimId: claim.claimId }));
        expect(await out).toEqual(exercisedResult);
    });

    it('answers not supported without a frame when the cell does not name exercisedLines, or the claim is not the PR side', async () => {
        const t = setup(); const c = await t.connect('cell-a', 'kodus', { features: [] });
        const claim = await t.acquireOn(c, 'cell-a');
        if ('status' in claim) throw new Error('blocked');
        const row = t.store.claims.get(claim.claimId)!;
        row.side = 'pr';
        expect(await t.hub.exercised(ref(claim.claimId), randomUUID(), exercisedRequest)).toBeUndefined();
        const t2 = setup(); const c2 = await t2.connect('cell-a', 'kodus', { features: ['exercisedLines'] });
        const base = await t2.acquireOn(c2, 'cell-a');
        if ('status' in base) throw new Error('blocked');
        expect(await t2.hub.exercised(ref(base.claimId), randomUUID(), exercisedRequest)).toBeUndefined();
        expect([...c.sock.sent, ...c2.sock.sent].some(m => m.type === 'claim.exercised')).toBe(false);
    });
});

describe('claim.source', () => {
    const request = { op: 'grep' as const, text: 'createOrder' };
    const answer = { paths: ['src/orders.ts'], scanned: 45_000 };

    it('asks the base claim of a cell that names claimSource and returns what its checkout holds', async () => {
        const t = setup(); const c = await t.connect('cell-a', 'kodus', { features: ['claimSource'] });
        const claim = await t.acquireOn(c, 'cell-a');
        if ('status' in claim) throw new Error('blocked');
        expect(claim.capabilities).toMatchObject({ claimSource: 'v1' });
        const id = randomUUID(); const out = t.hub.source(ref(claim.claimId), id, request);
        await tick(); await tick();
        expect(c.sock.last('claim.source')).toMatchObject({ claimId: claim.claimId, body: { stepId: id, source: request } });
        await c.onMessage(frame('cell-a', 'step.result', { stepId: id, executor: 'vm', imageId: 'img-1', vmHealth: 'ok', source: answer }, { claimId: claim.claimId }));
        expect(await out).toEqual(answer);
        // The planner reads code many times a Run: the Run page lists none of it, the log does.
        expect((await t.streams.read('org-a', 'run-1'))?.events ?? []).toEqual([]);
        const step = { stepId: id, kind: 'claim.source', claimId: claim.claimId, cellId: 'cell-a', runId: 'run-1' };
        expect(t.logs.filter((l) => l.stepId === id)).toEqual([expect.objectContaining({ msg: 'step.sent', ...step }), expect.objectContaining({ msg: 'step.result', vmHealth: 'ok', ...step })]);
    });

    it('is undefined when the cell could not read its checkout', async () => {
        const t = setup(); const c = await t.connect('cell-a', 'kodus', { features: ['claimSource'] });
        const claim = await t.acquireOn(c, 'cell-a');
        if ('status' in claim) throw new Error('blocked');
        const id = randomUUID(); const out = t.hub.source(ref(claim.claimId), id, request);
        await tick(); await tick();
        await c.onMessage(frame('cell-a', 'step.result', { stepId: id, executor: 'vm', imageId: 'img-1', vmHealth: 'ok' }, { claimId: claim.claimId }));
        expect(await out).toBeUndefined();
    });

    it('sends no frame when the cell does not name claimSource, or the claim is the PR side', async () => {
        const t = setup(); const c = await t.connect('cell-a', 'kodus', { features: [] });
        const claim = await t.acquireOn(c, 'cell-a');
        if ('status' in claim) throw new Error('blocked');
        expect(await t.hub.source(ref(claim.claimId), randomUUID(), request)).toBeUndefined();
        const t2 = setup(); const c2 = await t2.connect('cell-a', 'kodus', { features: ['claimSource'] });
        const pr = await t2.acquireOn(c2, 'cell-a');
        if ('status' in pr) throw new Error('blocked');
        t2.store.claims.get(pr.claimId)!.side = 'pr';
        expect(await t2.hub.source(ref(pr.claimId), randomUUID(), request)).toBeUndefined();
        expect([...c.sock.sent, ...c2.sock.sent].some(m => m.type === 'claim.source')).toBe(false);
    });
});

const sessionRequest = {
    role: 'admin',
    script: {
        steps: [{ goto: '/login' }, { fill: ['#e', '{{kody:admin.email}}'] }, { fill: ['#p', '{{kody:admin.password}}'] }, { click: 'button' }],
        signedIn: '#avatar',
    },
    viewport: { width: 800, height: 600 },
    timeoutMs: 20_000,
};
describe('login session transport', () => {
    it('opens a session on a base claim and on a PR claim, answers by step.result session, requires the feature', async () => {
        for (const side of ['base', 'pr'] as const) {
            const t = setup(); const c = await t.connect('cell-a', 'kodus', { features: ['loginSessions'] });
            expect(c.sock.last('ack').body.accepts).toContain('loginSessions');
            const claim = await t.acquireOn(c, 'cell-a');
            if ('status' in claim) throw new Error('blocked');
            t.store.claims.get(claim.claimId)!.side = side;
            const id = randomUUID(); const out = t.hub.openSession(ref(claim.claimId), sessionRequest as never, id);
            await tick(); await tick();
            expect(c.sock.last('session.open')).toMatchObject({ claimId: claim.claimId, body: { stepId: id, request: { role: 'admin' } } });
            await c.onMessage(frame('cell-a', 'step.result', { stepId: id, executor: 'observer', imageId: 'img-1', vmHealth: 'ok', session: { status: 'open', carries: ['cookies'], durationMs: 4 } }, { claimId: claim.claimId }));
            expect(await out).toEqual({ status: 'open', carries: ['cookies'], durationMs: 4 });
        }
        const t = setup(); const c = await t.connect('cell-a', 'kodus', { features: ['browserExplore'] });
        const claim = await t.acquireOn(c, 'cell-a');
        if ('status' in claim) throw new Error('blocked');
        expect(await t.hub.openSession(ref(claim.claimId), sessionRequest as never, randomUUID())).toMatchObject({ status: 'failed', code: 'unavailable' });
        expect(c.sock.sent.some(m => m.type === 'session.open')).toBe(false);
    });
});

describe('held values transport (probe.run hold)', () => {
    const from = randomUUID();
    const probe = { id: 'p', spec: { kind: 'http', target: { service: 'api', port: 80 }, method: 'GET', path: '/me', headers: { Authorization: 'Bearer {{token}}' }, timeoutMs: 1_000 }, origin: 'agent', purpose: 'p', expected: '200', compare: ['status'] };
    const capture = [{ name: 'token', path: [{ key: 'accessToken' }] }];
    const answer = (id: string, extra: object) => {
        const { body } = (probeOkFixture as any).message;
        return { ...body, stepId: id, probe: { ...body.probe, stepId: id }, ...extra };
    };

    it('goes to a cell that names it and brings back only the names', async () => {
        const t = setup(); const c = await t.connect('cell-a', 'kodus', { features: ['heldValues'] });
        expect(c.sock.last('ack').body.accepts).toContain('heldValues');
        const claim = await t.acquireOn(c, 'cell-a');
        if ('status' in claim) throw new Error('blocked');
        const id = randomUUID(); const out = t.hub.probe(ref(claim.claimId), probe as never, id, undefined, { capture });
        await tick(); await tick(); await tick();
        expect(c.sock.last('probe.run').body.hold).toEqual({ capture });
        await c.onMessage(frame('cell-a', 'step.result', answer(id, { held: ['token'] }), { claimId: claim.claimId }));
        expect(await out).toMatchObject({ held: ['token'] });
    });

    it('an older cell is asked for no capture, and a probe that needs a held value is not sent to it', async () => {
        const t = setup(); const c = await t.connect('cell-a', 'kodus', { features: ['browserExplore'] });
        const claim = await t.acquireOn(c, 'cell-a');
        if ('status' in claim) throw new Error('blocked');
        expect(await t.hub.probe(ref(claim.claimId), probe as never, randomUUID(), undefined, { fill: [{ name: 'token', from }] })).toMatchObject({ code: 'transport_lost' });
        expect(c.sock.sent.some((m) => m.type === 'probe.run')).toBe(false);
        const id = randomUUID(); const out = t.hub.probe(ref(claim.claimId), probe as never, id, undefined, { capture });
        await tick(); await tick(); await tick();
        expect(c.sock.last('probe.run').body.hold).toBeUndefined();
        await c.onMessage(frame('cell-a', 'step.result', answer(id, {}), { claimId: claim.claimId }));
        expect(await out).not.toHaveProperty('held');
    });
});
