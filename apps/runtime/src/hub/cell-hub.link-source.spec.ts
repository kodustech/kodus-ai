import { randomUUID } from 'crypto';

import { decodeFrame, PROTOCOL_VERSION } from '@libs/runtime/protocol';
import { InMemoryRunStreamStore } from '@libs/runtime/run/testing';
import { RuntimeMetrics } from '@libs/runtime/telemetry';

import { createCa } from './ca/x509';
import { CellCredential, CellHub, HubLogLine } from './cell-hub';
import { claimIdFor } from './claims/claim.service';
import { InMemoryHubStore } from './testing';

// claim.acquire repoSource 'link' (feature linkSource): the worker hands the hub GitHub's own short-lived signed archive
// URL in place of a staged object. Only a cell that names linkSource gets it (repoSource 'link', repoSourceUrl), the hub
// records nothing of it and never logs it; a cell without it is refused link_source_unsupported (the worker then stages),
// and a link of another commit is refused before anything is recorded or sent.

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

const LINK = `https://codeload.github.com/acme/app/legacy.tar.gz/${SHA}?token=SIGNEDtoken123`;
const MEMBER_LINK = `https://codeload.github.com/acme/billing/legacy.tar.gz/${MEMBER_SHA}?token=SIGNEDtoken456`;

describe('claim.acquire repoSource link', () => {
    it('a cell that names linkSource gets repoSource link with the URL; nothing of it is recorded or logged', async () => {
        const ctx = setup();
        const c = await ctx.connect([...FEATURES, 'linkSource']);
        const { claim, req, claimId } = await ctx.acquire(c, 'setup:link', () => ({ repoSource: { kind: 'link', url: LINK }, repos: [member({ kind: 'link', url: MEMBER_LINK })] }));
        expect(claim.status).not.toBe('blocked');
        expect(req.body).toMatchObject({ repoSource: 'link', repoSourceUrl: LINK });
        expect(req.body.repoToken).toBeUndefined();
        expect(req.body.repoSourceSha256).toBeUndefined();
        expect(req.body.repos).toEqual([{ ...memberRepo, repo: expect.any(Object), repoSource: 'link', repoSourceUrl: MEMBER_LINK }]);
        expect(ctx.store.sourceKeys.get(claimId) ?? {}).toEqual({});
        expect(JSON.stringify(ctx.logs)).not.toContain('SIGNEDtoken');
        expect(JSON.stringify(ctx.logs)).not.toContain('codeload');
    });

    it('a cell without linkSource is refused link_source_unsupported before anything is recorded or sent', async () => {
        const ctx = setup();
        const c = await ctx.connect([...FEATURES, 'hubSource']);
        const out = await ctx.acquire(c, 'setup:old', () => ({ repoSource: { kind: 'link', url: LINK } }));
        expect(out.req).toBeUndefined();
        expect(out.claim).toMatchObject({ status: 'blocked', blockers: [{ kind: 'platform', signature: 'link_source_unsupported' }] });
        expect(ctx.store.claims.has(out.claimId)).toBe(false);
    });

    it("a link of another commit (the primary's or a member's) is refused before anything is sent", async () => {
        const ctx = setup();
        const c = await ctx.connect([...FEATURES, 'linkSource']);
        refusedBeforeSending(ctx, await ctx.acquire(c, 'setup:other', () => ({ repoSource: { kind: 'link', url: MEMBER_LINK.replace('billing', 'app') } })), "the source link is not of this claim's commit");
        refusedBeforeSending(ctx, await ctx.acquire(c, 'setup:other-member', () => ({ repoToken: 'ghs_primary_token_app', repos: [member({ kind: 'link', url: LINK.replace('acme/app', 'acme/billing') })] })), "the source link is not of this claim's commit");
    });

    it('a cell that echoes the link in a blocker has it redacted before the hub records or returns it', async () => {
        const ctx = setup();
        const c = await ctx.connect([...FEATURES, 'linkSource']);
        const claimId = claimIdFor('org-a', 'setup:echo');
        const p = ctx.hub.acquire('cell-a', {
            organizationId: 'org-a', environmentId: 'shop', imageId: 'setup', ref: { side: 'setup', sha: SHA }, consumer: 'setup', idempotencyKey: 'setup:echo',
            expose: [{ service: 'web', port: 3000, kind: 'http' }], repo: { provider: 'github', fullName: 'acme/app', apiBase: 'https://api.github.com' }, repoSource: { kind: 'link', url: LINK },
        } as any);
        await tick();
        await tick();
        const req = c.sock.sent.filter((m) => m.type === 'claim.acquire').at(-1);
        await c.onMessage(frame('cell-a', 'blocked', { kind: 'platform', signature: 'repo_fetch', message: `fetch of ${LINK} failed (token SIGNEDtoken123)` }, { re: req.id, claimId }));
        const out = (await p) as any;
        expect(JSON.stringify(out)).not.toContain('SIGNEDtoken123');
        expect(JSON.stringify(ctx.logs)).not.toContain('SIGNEDtoken123');
        const stored = ctx.store.claims.get(claimId);
        expect(stored).toMatchObject({ state: 'blocked', reason: 'cell_blocked', reasonDetail: 'repo_fetch' });
        expect(JSON.stringify(stored)).not.toContain('SIGNEDtoken123');
        expect(JSON.stringify(stored)).not.toContain('codeload');
    });
});
