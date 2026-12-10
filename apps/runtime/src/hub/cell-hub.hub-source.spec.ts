import { randomUUID } from 'crypto';

import { decodeFrame, PROTOCOL_VERSION } from '@libs/runtime/protocol';
import { InMemoryRunStreamStore } from '@libs/runtime/run/testing';
import { RuntimeMetrics } from '@libs/runtime/telemetry';

import { createCa } from './ca/x509';
import { CellCredential, CellHub, HubLogLine } from './cell-hub';
import { claimIdFor } from './claims/claim.service';
import { InMemoryHubStore } from './testing';

// claim.acquire repoSource 'hub' (feature hubSource): the worker staged the commit's tarball and hands the hub its
// content-addressed key, SHA-256 and size in place of a token. Only a cell that names hubSource gets the claim, with
// repoSource 'hub' and the digest, no token and no key; key and digest are recorded with the claim for the source relay.
// A key of another org or another commit, a source ticket sent as a token, and a hub without a source store are refused
// before anything is recorded or sent.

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
// The product's source scopes (32 hex, opaque) of the two repositories.
const S1 = '1'.repeat(32);
const S2 = '2'.repeat(32);
const keyOf = (scope: string, sha: string, org = 'org-a') => `rt/sources/${org}/${scope}/${sha}.tar.gz`;
const PRIMARY = { kind: 'hub' as const, key: keyOf(S1, SHA), sha256: '1'.repeat(64), size: 4096 };
const MEMBER = { kind: 'hub' as const, key: keyOf(S2, MEMBER_SHA), sha256: '2'.repeat(64), size: 512 };

function setup(opts: { sourceStore?: { prefix: string } | null } = {}) {
    const store = new InMemoryHubStore();
    const logs: HubLogLine[] = [];
    const sourceStore = opts.sourceStore === null ? {} : { sourceStore: opts.sourceStore ?? { prefix: 'rt/' } };
    const hub = new CellHub(store, new InMemoryRunStreamStore(), new RuntimeMetrics(), { replicaId: 'r1', replicaUrl: 'http://hub', ca: CA, log: (l) => void logs.push(l), ...sourceStore });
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

const memberRepo = { alias: 'billing', repo: { provider: 'github' as const, fullName: 'acme/billing', apiBase: 'https://api.github.com' }, sha: MEMBER_SHA };
const member = (source: object = MEMBER) => ({ ...memberRepo, repoSource: source });

/** Nothing reached the cell, the claim was never recorded, no source key was kept. */
function refusedBeforeSending(ctx: ReturnType<typeof setup>, out: { claim: any; req: any; claimId: string }, message?: string) {
    expect(out.req).toBeUndefined();
    expect(out.claim).toMatchObject({ status: 'blocked', blockers: [{ kind: 'platform', signature: 'source_unavailable', ...(message ? { message } : {}) }] });
    expect(ctx.store.claims.has(out.claimId)).toBe(false);
    expect(ctx.store.sourceKeys.has(out.claimId)).toBe(false);
}

describe('claim.acquire repoSource hub', () => {
    it('a cell that names hubSource gets repoSource hub with the digest, no token and no key; key and digest are recorded with the claim', async () => {
        const ctx = setup();
        const c = await ctx.connect([...FEATURES, 'hubSource']);
        const { claim, req, claimId } = await ctx.acquire(c, 'setup:hub', () => ({ repoSource: PRIMARY, repos: [member()] }));
        expect(claim.status).not.toBe('blocked');
        expect(req.body).toMatchObject({ repoSource: 'hub', repoSourceSha256: PRIMARY.sha256, repoSourceSize: PRIMARY.size });
        expect(req.body.repoToken).toBeUndefined();
        expect(req.body.repos).toEqual([{ ...memberRepo, repo: expect.any(Object), repoSource: 'hub', repoSourceSha256: MEMBER.sha256, repoSourceSize: MEMBER.size }]);
        expect(JSON.stringify(req)).not.toContain('sources/');
        expect(ctx.store.sourceKeys.get(claimId)).toEqual({
            primary: { key: PRIMARY.key, sha256: PRIMARY.sha256, size: PRIMARY.size },
            billing: { key: MEMBER.key, sha256: MEMBER.sha256, size: MEMBER.size },
        });
        expect(await ctx.store.claimSourceKey('cell-a', claimId, 'primary')).toBe(PRIMARY.key);
        expect(await ctx.store.claimSourceKey('cell-a', claimId, 'billing')).toBe(MEMBER.key);
        expect(await ctx.store.claimSourceKey('cell-b', claimId, 'primary')).toBeNull();
        expect(await ctx.store.claimSourceKey('cell-a', claimId, 'ledger')).toBeNull();
        expect(JSON.stringify(ctx.logs)).not.toContain('sources/');
    });

    it('a cell without hubSource is refused source_unavailable; nothing is recorded or sent', async () => {
        const ctx = setup();
        const c = await ctx.connect(FEATURES);
        refusedBeforeSending(ctx, await ctx.acquire(c, 'setup:old', () => ({ repoSource: PRIMARY })), 'the cell is too old to download from the hub');
    });

    it("a key of another org, outside the hub's prefix, of another commit, or with a malformed scope segment is refused before anything is sent", async () => {
        const ctx = setup();
        const c = await ctx.connect([...FEATURES, 'hubSource']);
        const bad = [
            { ...PRIMARY, key: keyOf(S1, SHA, 'org-b') },
            { ...PRIMARY, key: `other/sources/org-a/${S1}/${SHA}.tar.gz` },
            { ...PRIMARY, key: keyOf(S1, 'b'.repeat(40)) },
            { ...PRIMARY, key: `rt/sources/org-a/claim-1/primary.tar.gz` },
            // The scope segment is the product's 32 lowercase hex: a repository id (the old key), short, upper case, a path.
            { ...PRIMARY, key: keyOf('repo-1', SHA) },
            { ...PRIMARY, key: keyOf(S1.slice(1), SHA) },
            { ...PRIMARY, key: keyOf('A'.repeat(32), SHA) },
            { ...PRIMARY, key: `rt/sources/org-a/${S1}/../${S2}/${SHA}.tar.gz` },
        ];
        for (const [i, source] of bad.entries()) refusedBeforeSending(ctx, await ctx.acquire(c, `setup:bad-${i}`, () => ({ repoSource: source })), "the source object is not this claim's");
        // A member's key must be of the member's commit, not the claim's.
        refusedBeforeSending(ctx, await ctx.acquire(c, 'setup:bad-member', () => ({ repoToken: 'ghs_primary_token_app', repos: [member({ ...MEMBER, key: keyOf(S2, SHA) })] })));
    });

    it('a source ticket sent as a token (a worker older than repoSource) is refused; it never reaches the cell', async () => {
        const ctx = setup();
        const c = await ctx.connect([...FEATURES, 'hubSource']);
        const ticket = 'kodus-source:v1.sealed-ticket-body';
        refusedBeforeSending(ctx, await ctx.acquire(c, 'setup:ticket', () => ({ repoToken: ticket })), 'the worker is too old for a source ticket');
        refusedBeforeSending(ctx, await ctx.acquire(c, 'setup:ticket-member', () => ({ repoToken: 'ghs_primary_token_app', repos: [{ ...memberRepo, repoToken: ticket }] })), 'the worker is too old for a source ticket');
        expect(c.sock.sent.some((m) => m.type === 'claim.acquire')).toBe(false);
        expect(JSON.stringify(ctx.logs)).not.toContain('sealed-ticket-body');
    });

    it('a hub with no source store refuses a staged source before recording or sending, even to a cell that names hubSource', async () => {
        const ctx = setup({ sourceStore: null });
        const c = await ctx.connect([...FEATURES, 'hubSource']);
        refusedBeforeSending(ctx, await ctx.acquire(c, 'setup:no-store', () => ({ repoSource: PRIMARY })), 'this hub has no source store to serve the repository from');
        refusedBeforeSending(ctx, await ctx.acquire(c, 'setup:no-store-member', () => ({ repoToken: 'ghs_primary_token_app', repos: [member()] })));
        // A claim with tokens only still goes through.
        const { req } = await ctx.acquire(c, 'setup:no-store-token', () => ({ repoToken: 'ghs_primary_token_app' }));
        expect(req.body.repoToken).toBe('ghs_primary_token_app');
    });

    it('a claim with a token sends it as before and records no source keys', async () => {
        const ctx = setup();
        const c = await ctx.connect([...FEATURES, 'hubSource']);
        const { req, claimId } = await ctx.acquire(c, 'setup:token', () => ({ repoToken: 'ghs_primary_token_app' }));
        expect(req.body.repoToken).toBe('ghs_primary_token_app');
        expect(req.body.repoSource).toBeUndefined();
        expect(req.body.repoSourceSha256).toBeUndefined();
        expect(ctx.store.sourceKeys.has(claimId)).toBe(false);
    });
});
