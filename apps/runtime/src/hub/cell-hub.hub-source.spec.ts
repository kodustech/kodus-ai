import { randomUUID } from 'crypto';

import { decodeFrame, PROTOCOL_VERSION } from '@libs/runtime/protocol';
import { InMemoryRunStreamStore } from '@libs/runtime/run/testing';
import { RuntimeMetrics } from '@libs/runtime/telemetry';

import { createCa } from './ca/x509';
import { CellCredential, CellHub, HubLogLine } from './cell-hub';
import { claimIdFor } from './claims/claim.service';
import { InMemoryHubStore } from './testing';

// claim.acquire repoSource 'hub' (feature hubSource): the worker staged the commit's tarball and hands the hub its
// object key in place of a token. Only a cell that names hubSource gets the claim, with repoSource 'hub' and no token
// and no key; the keys are recorded with the claim for the source relay. A key of another claim is refused.

class FakeSocket {
    sent: any[] = [];
    send(d: string) {
        const r = decodeFrame(d);
        if ('code' in r) throw new Error(`hub sent an invalid frame: ${r.code} ${r.message}`);
        this.sent.push(r.message);
    }
    close() {}
}

const SHA = 'a'.repeat(40);
const MEMBER_SHA = 'c'.repeat(40);
const frame = (cellId: string, type: string, body: unknown, extra: Record<string, unknown> = {}) => JSON.stringify({ v: PROTOCOL_VERSION, id: randomUUID(), cellId, type, body, ...extra });
const CRED: Record<string, CellCredential> = { 'cell-a': { cellId: 'cell-a', owner: 'kodus' } };
const CA = createCa('hub source spec CA');
const manifest = { services: [{ name: 'web', health: 'ok' }], expose: [{ service: 'web', port: 3000, kind: 'http' }], imageId: 'img-1', seedSha: 'seed-1' };
const tick = () => new Promise((r) => setImmediate(r));
const FEATURES = ['seedsCache', 'claimSize', 'egressAllow', 'poolMachineSize', 'authoredFiles', 'workspace'];
const keyOf = (claimId: string, repo: string) => `rt/sources/org-a/${claimId}/${repo}.tar.gz`;

function setup() {
    const store = new InMemoryHubStore();
    const logs: HubLogLine[] = [];
    const hub = new CellHub(store, new InMemoryRunStreamStore(), new RuntimeMetrics(), { replicaId: 'r1', replicaUrl: 'http://hub', ca: CA, log: (l) => void logs.push(l) });
    const connect = async (features: string[]) => {
        const sock = new FakeSocket();
        const h = hub.attach(sock, CRED['cell-a']);
        await h.onMessage(frame('cell-a', 'hello', { versions: [1], driver: 'fake', isolation: 'vm', regions: ['local'], owner: 'kodus', features }));
        return { sock, ...h };
    };
    const acquire = async (c: Awaited<ReturnType<typeof connect>>, key: string, over: (claimId: string) => Record<string, unknown>) => {
        const claimId = claimIdFor('org-a', key);
        const p = hub.acquire('cell-a', {
            organizationId: 'org-a',
            environmentId: 'shop',
            imageId: 'setup',
            ref: { side: 'setup', sha: SHA },
            consumer: 'setup',
            idempotencyKey: key,
            expose: [{ service: 'web', port: 3000, kind: 'http' }],
            repo: { provider: 'github', fullName: 'acme/app', apiBase: 'https://api.github.com' },
            ...over(claimId),
        } as any);
        await tick();
        await tick();
        const req = c.sock.sent.filter((m) => m.type === 'claim.acquire').at(-1);
        if (req) {
            await c.onMessage(frame('cell-a', 'ack', {}, { re: req.id }));
            await c.onMessage(frame('cell-a', 'claim.ready', { manifest, observer: { id: 'obs-1', state: 'ready' } }, { claimId: req.claimId }));
        }
        return { claim: (await p) as any, req, claimId };
    };
    return { hub, store, logs, connect, acquire };
}

const member = (claimId: string) => ({
    alias: 'billing',
    repo: { provider: 'github' as const, fullName: 'acme/billing', apiBase: 'https://api.github.com' },
    sha: MEMBER_SHA,
    repoSource: { kind: 'hub' as const, key: keyOf(claimId, 'billing') },
});

describe('claim.acquire repoSource hub', () => {
    it('a cell that names hubSource gets repoSource hub, no token and no key; the keys are recorded with the claim', async () => {
        const ctx = setup();
        const c = await ctx.connect([...FEATURES, 'hubSource']);
        const { claim, req, claimId } = await ctx.acquire(c, 'setup:hub', (id) => ({ repoSource: { kind: 'hub', key: keyOf(id, 'primary') }, repos: [member(id)] }));
        expect(claim.status).not.toBe('blocked');
        expect(req.body.repoSource).toBe('hub');
        expect(req.body.repoToken).toBeUndefined();
        expect(req.body.repos).toEqual([{ alias: 'billing', repo: expect.any(Object), sha: MEMBER_SHA, repoSource: 'hub' }]);
        expect(JSON.stringify(req)).not.toContain('sources/');
        expect(await ctx.store.claimSourceKey('cell-a', claimId, 'primary')).toBe(keyOf(claimId, 'primary'));
        expect(await ctx.store.claimSourceKey('cell-a', claimId, 'billing')).toBe(keyOf(claimId, 'billing'));
        expect(await ctx.store.claimSourceKey('cell-b', claimId, 'primary')).toBeNull();
        expect(await ctx.store.claimSourceKey('cell-a', claimId, 'ledger')).toBeNull();
        expect(JSON.stringify(ctx.logs)).not.toContain('sources/');
    });

    it('a cell without hubSource is refused source_unavailable; nothing is recorded or sent', async () => {
        const ctx = setup();
        const c = await ctx.connect(FEATURES);
        const { claim, req, claimId } = await ctx.acquire(c, 'setup:old', (id) => ({ repoSource: { kind: 'hub', key: keyOf(id, 'primary') } }));
        expect(req).toBeUndefined();
        expect(claim).toMatchObject({ status: 'blocked', blockers: [{ kind: 'platform', signature: 'source_unavailable', message: 'the cell is too old to download from the hub' }] });
        expect(ctx.store.claims.has(claimId)).toBe(false);
        expect(ctx.store.sourceKeys.has(claimId)).toBe(false);
    });

    it("a key of another claim is refused before anything is sent", async () => {
        const ctx = setup();
        const c = await ctx.connect([...FEATURES, 'hubSource']);
        const { claim, req } = await ctx.acquire(c, 'setup:other', () => ({ repoSource: { kind: 'hub', key: keyOf(claimIdFor('org-a', 'setup:else'), 'primary') } }));
        expect(req).toBeUndefined();
        expect(claim).toMatchObject({ status: 'blocked', blockers: [{ signature: 'source_unavailable' }] });
    });

    it('a claim with a token sends it as before and records no source keys', async () => {
        const ctx = setup();
        const c = await ctx.connect([...FEATURES, 'hubSource']);
        const { req, claimId } = await ctx.acquire(c, 'setup:token', () => ({ repoToken: 'ghs_primary_token_app' }));
        expect(req.body.repoToken).toBe('ghs_primary_token_app');
        expect(req.body.repoSource).toBeUndefined();
        expect(ctx.store.sourceKeys.has(claimId)).toBe(false);
    });
});
