import { randomUUID } from 'crypto';

import { type ClaimSecret, decodeFrame, PROTOCOL_VERSION } from '@libs/runtime/protocol';
import { InMemoryRunStreamStore } from '@libs/runtime/run/testing';
import { RuntimeMetrics } from '@libs/runtime/telemetry';

import { createCa } from './ca/x509';
import { CellCredential, CellHub } from './cell-hub';
import { ClaimSecretTokenError, type ClaimSecretTokens } from './claims/claim-secret-tokens';
import type { OrgSecretRefs } from './claims/org-secret-refs';
import type { HubLogLine } from './hub-types';
import { InMemoryHubStore } from './testing';

// The org's secrets reach a claim by reference (docs/runtime/sandbox.md
// "Secrets: OpenBao"): id, name and hosts in claim.acquire and
// sandbox.acquire, to a cell that names the feature secrets, never to the PR
// side of a fork, to a sandbox only when its caller asked.

class FakeSocket {
    sent: any[] = [];
    send(d: string) {
        const r = decodeFrame(d);
        if ('code' in r) throw new Error(`hub sent an invalid frame: ${r.code} ${r.message}`);
        this.sent.push(r.message);
    }
    close() {}
    last(type: string) {
        return [...this.sent].reverse().find((m) => m.type === type);
    }
}

const frame = (type: string, body: unknown, extra: Record<string, unknown> = {}) => JSON.stringify({ v: PROTOCOL_VERSION, id: randomUUID(), cellId: 'cell-a', type, body, ...extra });
const CRED: CellCredential = { cellId: 'cell-a', owner: 'kodus' };
const CA = createCa('secrets spec CA');
const SHA = 'a'.repeat(40);
const tick = () => new Promise((r) => setImmediate(r));
const SECRETS: ClaimSecret[] = [{ id: 'npm_token', name: 'NPM_TOKEN', hosts: ['npm.corp.example'] }];

function setup(refs: OrgSecretRefs | undefined, features: string[], secretTokens?: ClaimSecretTokens) {
    const logs: HubLogLine[] = [];
    const store = new InMemoryHubStore();
    const hub = new CellHub(store, new InMemoryRunStreamStore(), new RuntimeMetrics(), {
        replicaId: 'r1',
        replicaUrl: 'http://hub',
        ca: CA,
        log: (l) => logs.push(l),
        ...(refs ? { secrets: refs } : {}),
        ...(secretTokens ? { secretTokens } : {}),
    });
    const connect = async () => {
        const sock = new FakeSocket();
        const h = hub.attach(sock, CRED);
        await h.onMessage(frame('hello', { versions: [1], driver: 'docker-gvisor', isolation: 'sandboxed-container', regions: ['local'], owner: 'kodus', features }));
        return { sock, ...h };
    };
    /** The body the cell got for one claim, which it then answers ready. */
    const sent = async (start: () => Promise<unknown>, type: 'claim.acquire' | 'sandbox.acquire') => {
        const c = await connect();
        const p = start();
        await tick();
        await tick();
        const req = c.sock.last(type);
        await c.onMessage(frame('ack', {}, { re: req.id }));
        await c.onMessage(frame('claim.ready', { manifest: { services: [], expose: [], imageId: 'img-1', seedSha: 'none' }, observer: { id: 'obs-1', state: 'ready' } }, { claimId: req.claimId }));
        await p;
        return req.body;
    };
    const run = (side: 'base' | 'pr' | 'setup', forkPullRequest = false) =>
        sent(
            () =>
                hub.acquire('cell-a', {
                    organizationId: 'org-a',
                    environmentId: 'shop',
                    imageId: 'img-1',
                    ref: { side, sha: SHA },
                    consumer: side === 'setup' ? 'setup' : 'runtime',
                    idempotencyKey: `k-${side}-${forkPullRequest}`,
                    expose: [],
                    repo: { provider: 'github', fullName: 'acme/shop', apiBase: 'https://api.github.com' },
                    repoToken: 'tok',
                    ...(forkPullRequest ? { forkPullRequest: true } : {}),
                }),
            'claim.acquire',
        );
    const preview = (side: 'base' | 'pr', opts: { previewSecrets?: boolean; forkPullRequest?: boolean } = {}) =>
        sent(
            () =>
                hub.acquire('cell-a', {
                    organizationId: 'org-a',
                    environmentId: 'shop',
                    imageId: 'img-1',
                    ref: { side, sha: SHA },
                    consumer: 'preview',
                    idempotencyKey: `preview-${side}-${randomUUID()}`,
                    expose: [],
                    repo: { provider: 'github', fullName: 'acme/shop', apiBase: 'https://api.github.com' },
                    repoToken: 'tok',
                    ...opts,
                }),
            'claim.acquire',
        );
    const sandbox = (secrets?: boolean) =>
        sent(() => hub.acquireSandbox('cell-a', { organizationId: 'org-a', idempotencyKey: `sandbox:${randomUUID()}`, ...(secrets ? { secrets } : {}) }), 'sandbox.acquire');
    /** A base claim that is acquired, ready, then released: its id. */
    const runAndRelease = async () => {
        const c = await connect();
        const p = hub.acquire('cell-a', {
            organizationId: 'org-a',
            environmentId: 'shop',
            imageId: 'img-1',
            ref: { side: 'base', sha: SHA },
            consumer: 'runtime',
            idempotencyKey: `k-release-${randomUUID()}`,
            expose: [],
            repo: { provider: 'github', fullName: 'acme/shop', apiBase: 'https://api.github.com' },
            repoToken: 'tok',
        });
        await tick();
        await tick();
        const req = c.sock.last('claim.acquire');
        await c.onMessage(frame('ack', {}, { re: req.id }));
        await c.onMessage(frame('claim.ready', { manifest: { services: [], expose: [], imageId: 'img-1', seedSha: 'none' }, observer: { id: 'obs-1', state: 'ready' } }, { claimId: req.claimId }));
        await p;
        const rel = hub.release({ organizationId: 'org-a', claimId: req.claimId });
        await tick();
        const relFrame = c.sock.last('claim.release');
        if (relFrame) await c.onMessage(frame('ack', {}, { re: relFrame.id }));
        await rel;
        return req.claimId as string;
    };
    let lastSocket: FakeSocket | undefined;
    /** A Run claim that carries one environment credential (a probe binding): the hub mints its token before sending. */
    const runWithBinding = async (binding: Record<string, unknown> | Array<Record<string, unknown>> = { consumer: 'probe', name: 'api', ref: randomUUID(), version: 1 }) => {
        lastSocket = (await connect()).sock;
        return hub.acquire('cell-a', {
            organizationId: 'org-a',
            environmentId: 'shop',
            imageId: 'img-1',
            ref: { side: 'base', sha: SHA },
            consumer: 'runtime',
            idempotencyKey: `k-binding-${randomUUID()}`,
            expose: [],
            repo: { provider: 'github', fullName: 'acme/shop', apiBase: 'https://api.github.com' },
            repoToken: 'tok',
            environmentBindings: (Array.isArray(binding) ? binding : [binding]) as never,
        });
    };
    return { run, preview, sandbox, logs, runAndRelease, runWithBinding, store, dispatched: (type: string) => lastSocket?.last(type) };
}

const refs = (secrets: ClaimSecret[] = SECRETS): OrgSecretRefs & { asked: string[] } => {
    const asked: string[] = [];
    return { asked, secretsOf: async (org) => (asked.push(org), secrets) };
};

describe("the org's secrets on a claim", () => {
    it('a setup, a base and a PR of the repository itself get them by reference', async () => {
        const r = refs();
        const ctx = setup(r, ['secrets']);
        for (const side of ['setup', 'base', 'pr'] as const) expect((await ctx.run(side)).secrets).toEqual(SECRETS);
        expect(r.asked).toEqual(['org-a', 'org-a', 'org-a']);
    });

    it("the PR side of a fork gets none: its code is nobody's in the org", async () => {
        const ctx = setup(refs(), ['secrets']);
        expect(await ctx.run('pr', true)).not.toHaveProperty('secrets');
        expect((await ctx.run('base', true)).secrets).toEqual(SECRETS);
    });

    it('a preview gets them only when its environment is set to "same as the Run", and never on the PR side of a fork', async () => {
        const ctx = setup(refs(), ['secrets', 'preview']);
        expect(await ctx.preview('pr')).not.toHaveProperty('secrets');
        expect((await ctx.preview('pr', { previewSecrets: true })).secrets).toEqual(SECRETS);
        expect(await ctx.preview('pr', { previewSecrets: true, forkPullRequest: true })).not.toHaveProperty('secrets');
    });

    it('a cell that does not name the feature gets none (its decoder would refuse the field)', async () => {
        const ctx = setup(refs(), []);
        expect(await ctx.run('base')).not.toHaveProperty('secrets');
    });

    it('a sandbox gets them only when its caller asked', async () => {
        const ctx = setup(refs(), ['sandbox', 'secrets']);
        expect(await ctx.sandbox()).not.toHaveProperty('secrets');
        expect((await ctx.sandbox(true)).secrets).toEqual(SECRETS);
    });

    it('unreadable, the claim starts without them and the failure is logged', async () => {
        const ctx = setup({ secretsOf: async () => Promise.reject(new Error('connection refused')) }, ['secrets']);
        expect(await ctx.run('base')).not.toHaveProperty('secrets');
        expect(ctx.logs).toContainEqual(expect.objectContaining({ level: 'error', msg: 'claim.secrets.unread' }));
    });
});

// The token a cell reads a claim's secrets with (docs/runtime/sandbox.md "Secrets: OpenBao"): minted by the hub
// per claim for that claim's org, sent only to a cell that names secretToken and only with secrets, revoked when
// the claim ends. Never logged.
describe("the token a claim's secrets are read with", () => {
    const TOKEN = 's.syntheticClaimToken0123456789';
    const tokens = (over: Partial<ClaimSecretTokens> = {}): ClaimSecretTokens & { minted: { organizationId: string; claimId: string; ttlSeconds: number; environment?: { id: string; refs: string[] } }[]; revoked: string[] } => {
        const minted: { organizationId: string; claimId: string; ttlSeconds: number; environment?: { id: string; refs: string[] } }[] = [];
        const revoked: string[] = [];
        return { minted, revoked, mint: async (i) => (minted.push(i), TOKEN), revoke: async (id) => void revoked.push(id), ...over };
    };

    it('a claim with secrets gets a token minted for its own org and ending with its ceiling, and the log never has it', async () => {
        const t = tokens();
        const ctx = setup(refs(), ['secrets', 'secretToken'], t);
        const body = await ctx.run('base');
        expect(body.secretsToken).toBe(TOKEN);
        expect(t.minted).toHaveLength(1);
        expect(t.minted[0]).toMatchObject({ organizationId: 'org-a' });
        // hardExpiresAt of the round, plus the slack; the cell's own ceiling check is separate.
        const ttlMinutes = t.minted[0].ttlSeconds / 60;
        expect(ttlMinutes).toBeGreaterThan(0);
        expect(ttlMinutes).toBeLessThanOrEqual(6 * 60);
        expect(JSON.stringify(ctx.logs)).not.toContain(TOKEN);
    });

    // The vault relay (cell-vault-relay.ts) admits a cell's stream only while it holds such a claim, on any hub replica.
    it('the store records that the cell holds a live claim with secrets, until the claim ends', async () => {
        const ctx = setup(refs(), ['secrets', 'secretToken'], tokens());
        expect(await ctx.store.cellHoldsSecretClaim('cell-a')).toBe(false);
        await ctx.run('base');
        expect(await ctx.store.cellHoldsSecretClaim('cell-a')).toBe(true);
        const none = setup(refs(), ['secrets', 'secretToken'], tokens());
        await none.run('pr', true);
        expect(await none.store.cellHoldsSecretClaim('cell-a')).toBe(false);
        const released = setup(refs(), ['secrets', 'secretToken'], tokens());
        await released.runAndRelease();
        await tick();
        expect(await released.store.cellHoldsSecretClaim('cell-a')).toBe(false);
    });

    it('the token ends with the claim: revoked when it is released', async () => {
        const t = tokens();
        const ctx = setup(refs(), ['secrets', 'secretToken'], t);
        const claimId = await ctx.runAndRelease();
        await tick();
        expect(t.revoked).toEqual([claimId]);
    });

    it('a sandbox gets it only when its caller asked for secrets', async () => {
        const t = tokens();
        const ctx = setup(refs(), ['sandbox', 'secrets', 'secretToken'], t);
        expect(await ctx.sandbox()).not.toHaveProperty('secretsToken');
        expect(t.minted).toHaveLength(0);
        expect((await ctx.sandbox(true)).secretsToken).toBe(TOKEN);
        expect(t.minted).toHaveLength(1);
    });

    it('never for the PR side of a fork, a preview without secrets, or an org with no secret: nothing is minted', async () => {
        const t = tokens();
        const ctx = setup(refs(), ['secrets', 'secretToken', 'preview'], t);
        expect(await ctx.run('pr', true)).not.toHaveProperty('secretsToken');
        expect(await ctx.preview('pr')).not.toHaveProperty('secretsToken');
        expect(await ctx.preview('pr', { previewSecrets: true, forkPullRequest: true })).not.toHaveProperty('secretsToken');
        expect(t.minted).toHaveLength(0);
        const empty = setup(refs([]), ['secrets', 'secretToken'], t);
        expect(await empty.run('base')).not.toHaveProperty('secretsToken');
        expect(t.minted).toHaveLength(0);
    });

    it('a cell that does not name secretToken gets the secrets without one (its decoder would refuse the field)', async () => {
        const t = tokens();
        const ctx = setup(refs(), ['secrets'], t);
        const body = await ctx.run('base');
        expect(body.secrets).toEqual(SECRETS);
        expect(body).not.toHaveProperty('secretsToken');
        expect(t.minted).toHaveLength(0);
    });

    it('a mint that fails starts the claim with no secrets (nothing could read them) and logs it, without the token', async () => {
        const t = tokens({ mint: async () => Promise.reject(new Error('openbao unreachable')) });
        const ctx = setup(refs(), ['secrets', 'secretToken'], t);
        const body = await ctx.run('base');
        expect(body).not.toHaveProperty('secrets');
        expect(body).not.toHaveProperty('secretsToken');
        expect(ctx.logs).toContainEqual(expect.objectContaining({ level: 'error', msg: 'claim.secrets.token_unminted' }));
    });

    it('a login binding reaches a runtime claim only on a cell that names loginSessions; another cell gets the claim without it', async () => {
        jest.setTimeout(10_000);
        const login = () => ({ consumer: 'login', name: 'admin', ref: randomUUID(), version: 1, emailRef: randomUUID() });
        // A cell without the feature still gets the claim: the login is left out (its role is withheld by the worker), never the Run blocked.
        const t = tokens();
        const without = setup(refs([]), ['environmentBindings'], t);
        const probe = { consumer: 'probe', name: 'api', ref: randomUUID(), version: 1 };
        const sent = await Promise.race([without.runWithBinding([login(), probe]).then((r) => r), new Promise((r) => setTimeout(() => r('sent'), 300))]);
        expect(sent).toBe('sent');
        expect(without.dispatched('claim.acquire').body.environmentBindings).toEqual([probe]);
        expect(t.minted[0].environment?.refs).toEqual([`${probe.ref}-v1`]);
        expect(without.logs).toContainEqual(expect.objectContaining({ msg: 'claim.account_bindings_dropped', dropped: 1 }));
        // Only a login binding: the claim goes with no binding and no token at all.
        const t2 = tokens();
        const onlyLogin = setup(refs([]), ['environmentBindings'], t2);
        await Promise.race([onlyLogin.runWithBinding(login()), new Promise((r) => setTimeout(r, 300))]);
        expect(onlyLogin.dispatched('claim.acquire').body).not.toHaveProperty('environmentBindings');
        expect(t2.minted).toHaveLength(0);
        // The same cell with the feature passes the check and waits for the cell's answer, which this harness never gives.
        const withIt = setup(refs([]), ['environmentBindings', 'loginSessions'], tokens());
        const outcome = await Promise.race([withIt.runWithBinding(login()).then(() => 'answered'), new Promise((r) => setTimeout(() => r('sent'), 300))]);
        expect(outcome).toBe('sent');
    });

    it('a cell that reads no credential, or a hub that mints none, still runs the claim: every test account is left out', async () => {
        const accounts = () => [
            { consumer: 'login', name: 'admin', ref: randomUUID(), version: 1, emailRef: randomUUID() },
            { consumer: 'probe', name: 'api', ref: randomUUID(), version: 1 },
        ];
        // As the fleet's cells said on 2026-12-23: loginSessions named, environmentBindings not.
        const noVault = tokens();
        for (const ctx of [setup(refs([]), ['loginSessions'], noVault), setup(refs([]), ['environmentBindings', 'loginSessions'])]) {
            const out = await Promise.race([ctx.runWithBinding(accounts()), new Promise((r) => setTimeout(() => r('sent'), 300))]);
            expect(out).toBe('sent');
            expect(ctx.dispatched('claim.acquire').body).not.toHaveProperty('environmentBindings');
            expect(ctx.logs).toContainEqual(expect.objectContaining({ msg: 'claim.account_bindings_dropped', dropped: 2 }));
        }
        expect(noVault.minted).toHaveLength(0);
    });

    it("an app's secret the cell cannot receive blocks the claim and says why: the app is never started without it", async () => {
        const ctx = setup(refs([]), ['loginSessions'], tokens());
        const out = await ctx.runWithBinding({ consumer: 'app', name: 'PAYMENT_KEY', ref: randomUUID(), version: 1 });
        expect(out).toMatchObject({ status: 'blocked', blockers: [{ signature: 'environment_binding_unavailable', message: 'This environment has a secret for the app (Variables & Secrets), and the test machine cannot receive secrets, so the app was not started.' }] });
        expect(JSON.stringify(out)).not.toContain('PAYMENT_KEY');
        expect(ctx.dispatched('claim.acquire')).toBeUndefined();
    });

    it('a binding this kind of run may not receive is refused for that reason, not for the machine', async () => {
        const ctx = setup(refs([]), ['environmentBindings', 'loginSessions'], tokens());
        const out = await ctx.runWithBinding({ consumer: 'suite', name: 'SUITE_KEY', ref: randomUUID(), version: 1 });
        expect(out).toMatchObject({ status: 'blocked', blockers: [{ signature: 'environment_binding_unavailable', message: 'This environment has secrets or test accounts (Variables & Secrets) that this kind of run may not receive, so the app was not started.' }] });
        expect(ctx.dispatched('claim.acquire')).toBeUndefined();
    });

    it('the token of a login binding reads the password and the email entry, and the binding carries no email', async () => {
        const t = tokens();
        const ctx = setup(refs([]), ['environmentBindings', 'loginSessions'], t);
        const binding = { consumer: 'login', name: 'admin', ref: randomUUID(), version: 1, emailRef: randomUUID() };
        await Promise.race([ctx.runWithBinding(binding), new Promise((r) => setTimeout(r, 300))]);
        expect(t.minted[0].environment?.refs).toEqual([`${binding.ref}-v1`, `${binding.emailRef}-v1`]);
        expect(JSON.stringify(t.minted)).not.toContain('@');
        // What the cell is sent: the pointers and nothing else of the account (the email is read by the cell, from the vault).
        const frame = ctx.dispatched('claim.acquire');
        expect(frame.body.environmentBindings).toEqual([binding]);
        expect(JSON.stringify(frame)).not.toContain('@');
    });

    it('an environment credential whose token cannot be minted fails the claim as the store, not as an unanswered cell, and logs the code', async () => {
        const t = tokens({ mint: async () => Promise.reject(new ClaimSecretTokenError('unreachable')) });
        const ctx = setup(refs([]), ['environmentBindings'], t);
        await expect(ctx.runWithBinding()).rejects.toBeInstanceOf(ClaimSecretTokenError);
        expect(ctx.logs).toContainEqual(expect.objectContaining({ level: 'error', msg: 'claim.bindings.token_unminted', code: 'unreachable' }));
        expect(ctx.logs).toContainEqual(expect.objectContaining({ msg: 'claim.transition', to: 'failed', reason: 'secret_token_unminted' }));
        expect(ctx.logs).not.toContainEqual(expect.objectContaining({ msg: 'claim.acquire.unanswered' }));
        expect(JSON.stringify(ctx.logs)).not.toContain(TOKEN);
    });

    it('with no token minter configured (no hub identity at the store), a cell that names secretToken gets the secrets with no token', async () => {
        const ctx = setup(refs(), ['secrets', 'secretToken']);
        const body = await ctx.run('base');
        expect(body.secrets).toEqual(SECRETS);
        expect(body).not.toHaveProperty('secretsToken');
    });
});
