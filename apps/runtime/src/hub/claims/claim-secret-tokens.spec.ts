import { execFileSync } from 'child_process';
import { chmodSync, copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import type { IncomingMessage, ServerResponse } from 'http';
import { createServer, type Server } from 'https';
import type { AddressInfo } from 'net';
import { tmpdir } from 'os';
import { join } from 'path';
import type { TLSSocket } from 'tls';

import { CLAIM_ENVIRONMENT_POLICY, CLAIM_ORG_POLICY, CLAIM_TOKEN_MAX_REFS, CLAIM_TOKEN_MAX_SECONDS, CLAIM_TOKEN_SLACK_SECONDS, ClaimSecretTokenError, ClaimSecretTokenNotReachedError, claimTokenTtlSeconds, hubClaimTokensConfig, loadOpenBaoClaimTokensConfig, OpenBaoClaimModelOutdatedError, OpenBaoClaimSecretTokens, processAccessorStore, startClaimSecretTokens, type ClaimTokenAccessorStore } from './claim-secret-tokens';

const dir = mkdtempSync(join(tmpdir(), 'claim-tokens-'));
const file = (name: string, value: string, mode = 0o600) => {
    const p = join(dir, name);
    writeFileSync(p, `${value}\n`);
    chmodSync(p, mode);
    return p;
};
const roleIdFile = file('hub-role-id', 'synthetic-role-id');
const secretIdFile = file('hub-secret-id', 'synthetic-secret-id');
const config = { address: 'https://runtime-openbao:8200', mount: 'runtime-kv', roleIdFile, secretIdFile, timeoutMs: 1000, sweepEveryMs: 300_000 };

interface Call {
    method: string;
    path: string;
    token?: string;
    body?: any;
}

const ACCESSOR = 'auth_token_0a1b2c3d';

/** A fake OpenBao that answers the calls the hub makes: login, the auth mounts, the claim entity and its alias, mint, revoke. */
function fakeBao(over: (c: Call) => { status: number; body?: unknown } | undefined = () => undefined) {
    const calls: Call[] = [];
    const entities = new Map<string, { id: string; metadata: Record<string, string>; aliases: Array<{ name: string; mount_accessor: string }> }>();
    let n = 0;
    const send = async (method: string, path: string, token?: string, body?: unknown) => {
        const call = { method, path, token, body } as Call;
        calls.push(call);
        const custom = over(call);
        if (custom) return { status: custom.status, body: JSON.stringify(custom.body ?? {}) };
        const b = body as any;
        if (path === '/v1/auth/approle/login') return { status: 200, body: JSON.stringify({ auth: { client_token: 'hub-session-token', lease_duration: 3600 } }) };
        if (path === '/v1/sys/auth') return { status: 200, body: JSON.stringify({ data: { 'token/': { accessor: ACCESSOR, type: 'token' }, 'approle/': { accessor: 'auth_approle_99', type: 'approle' } } }) };
        if (path === '/v1/identity/entity') {
            const existing = entities.get(b.name);
            entities.set(b.name, { id: existing?.id ?? `entity-${entities.size + 1}`, metadata: b.metadata, aliases: existing?.aliases ?? [] });
            return existing ? { status: 204, body: '' } : { status: 200, body: JSON.stringify({ data: { id: entities.get(b.name)!.id, name: b.name } }) };
        }
        if (path.startsWith('/v1/identity/entity/name/')) {
            const e = entities.get(path.slice('/v1/identity/entity/name/'.length));
            return e ? { status: 200, body: JSON.stringify({ data: { id: e.id, metadata: e.metadata, aliases: e.aliases } }) } : { status: 404, body: '{}' };
        }
        if (path === '/v1/identity/entity-alias') {
            const e = [...entities.values()].find((x) => x.id === b.canonical_id)!;
            e.aliases.push({ name: b.name, mount_accessor: b.mount_accessor });
            return { status: 200, body: JSON.stringify({ data: { id: `alias-${b.name}` } }) };
        }
        if (path === '/v1/auth/token/create/runtime-claim') return { status: 200, body: JSON.stringify({ auth: { client_token: `s.claimToken${++n}00000000000`, accessor: `accessor-${n}`, lease_duration: 3600 } }) };
        if (path === '/v1/auth/token/revoke-accessor') return { status: 204, body: '' };
        return { status: 404, body: '{}' };
    };
    return { calls, send, entities };
}

const REF = (i: number) => `${i.toString(16).padStart(8, '0')}-aaaa-4aaa-aaaa-aaaaaaaaaaaa-v1`;

describe('claim secret tokens', () => {
    it("writes no policy: binds the token to the org's entity, by metadata, and creates it with the static org policy alone", async () => {
        const bao = fakeBao();
        let t = 1_000;
        const tokens = new OpenBaoClaimSecretTokens(config, () => t, bao.send);
        const token = await tokens.mint({ organizationId: 'org-a', claimId: 'claim-1', ttlSeconds: 7500 });
        expect(token).toMatch(/^s\.claimToken1/);
        expect(bao.calls.filter((c) => c.path.startsWith('/v1/sys/policies') || c.path.startsWith('/v1/sys/policy'))).toHaveLength(0);
        const entity = bao.calls.find((c) => c.path === '/v1/identity/entity')!;
        expect(entity.token).toBe('hub-session-token');
        // Only the parameters the hub policy allows: a name under runtime-claim- and metadata.
        expect(entity.body).toEqual({ name: 'runtime-claim-org-org-a', metadata: { org: 'org-a' } });
        const alias = bao.calls.find((c) => c.path === '/v1/identity/entity-alias')!;
        expect(alias.body).toEqual({ name: 'runtime-claim-org-org-a', canonical_id: 'entity-1', mount_accessor: ACCESSOR });
        const create = bao.calls.find((c) => c.path === '/v1/auth/token/create/runtime-claim')!;
        expect(create.body).toMatchObject({ policies: [CLAIM_ORG_POLICY], entity_alias: 'runtime-claim-org-org-a', ttl: '7500s', explicit_max_ttl: '7500s', no_default_policy: true, renewable: false });
        // A second claim of the same org reuses the entity and the hub's session.
        t += 1_000;
        await tokens.mint({ organizationId: 'org-a', claimId: 'claim-2', ttlSeconds: 600 });
        expect(bao.calls.filter((c) => c.path === '/v1/identity/entity')).toHaveLength(1);
        expect(bao.calls.filter((c) => c.path === '/v1/auth/approle/login')).toHaveLength(1);
        // After ten minutes the entity is ensured again (the store may have been re-initialized); its alias is not duplicated.
        t += 11 * 60_000;
        await tokens.mint({ organizationId: 'org-a', claimId: 'claim-3', ttlSeconds: 600 });
        expect(bao.calls.filter((c) => c.path === '/v1/identity/entity')).toHaveLength(2);
        expect(bao.calls.filter((c) => c.path === '/v1/identity/entity-alias')).toHaveLength(1);
    });

    it('binds an environment grant to an entity naming exactly its pinned refs, under the static environment policy', async () => {
        const bao = fakeBao();
        const tokens = new OpenBaoClaimSecretTokens(config, () => 0, bao.send);
        await tokens.mint({ organizationId: 'org-a', claimId: 'claim-1', ttlSeconds: 600, environment: { id: 'env-1', refs: [REF(2), REF(1), REF(2)] } });
        const entity = bao.calls.find((c) => c.path === '/v1/identity/entity')!;
        expect(entity.body.name).toMatch(/^runtime-claim-env-[a-f0-9]{64}$/);
        expect(entity.body.metadata).toEqual({ org: 'org-a', env: 'env-1', ref_0: REF(1), ref_1: REF(2) });
        const create = bao.calls.find((c) => c.path === '/v1/auth/token/create/runtime-claim')!;
        expect(create.body).toMatchObject({ policies: [CLAIM_ENVIRONMENT_POLICY], entity_alias: entity.body.name });
        expect(bao.calls.filter((c) => c.path.startsWith('/v1/sys/policies'))).toHaveLength(0);
    });

    it('refuses a grant with more refs than the environment policy has slots, before any call', async () => {
        const bao = fakeBao();
        const tokens = new OpenBaoClaimSecretTokens(config, () => 0, bao.send);
        const refs = Array.from({ length: CLAIM_TOKEN_MAX_REFS + 1 }, (_, i) => REF(i));
        await expect(tokens.mint({ organizationId: 'org-a', claimId: 'claim-1', ttlSeconds: 600, environment: { id: 'env-1', refs } })).rejects.toMatchObject({ code: 'binding_refs_too_many' });
        expect(bao.calls).toHaveLength(0);
        await tokens.mint({ organizationId: 'org-a', claimId: 'claim-1', ttlSeconds: 600, environment: { id: 'env-1', refs: refs.slice(1) } });
    });

    it('takes an alias another replica created for the same entity, and refuses one bound elsewhere', async () => {
        const raced = fakeBao((c) => (c.path === '/v1/identity/entity-alias' ? { status: 400 } : undefined));
        const tokens = new OpenBaoClaimSecretTokens(config, () => 0, raced.send);
        // The alias write fails and the entity still has none: no token.
        await expect(tokens.mint({ organizationId: 'org-a', claimId: 'c', ttlSeconds: 600 })).rejects.toMatchObject({ code: 'entity_alias_400' });
        expect(raced.calls.filter((c) => c.path === '/v1/auth/token/create/runtime-claim')).toHaveLength(0);
        let first = true;
        const other = fakeBao((c) => {
            if (c.path !== '/v1/identity/entity-alias' || !first) return undefined;
            first = false;
            other.entities.get('runtime-claim-org-org-a')!.aliases.push({ name: 'runtime-claim-org-org-a', mount_accessor: ACCESSOR });
            return { status: 400 };
        });
        await new OpenBaoClaimSecretTokens(config, () => 0, other.send).mint({ organizationId: 'org-a', claimId: 'c', ttlSeconds: 600 });
    });

    it('refuses a token mount accessor that is not one', async () => {
        const bao = fakeBao((c) => (c.path === '/v1/sys/auth' ? { status: 200, body: { data: { 'token/': { accessor: 'auth_approle_x/../' } } } } : undefined));
        await expect(new OpenBaoClaimSecretTokens(config, () => 0, bao.send).mint({ organizationId: 'org-a', claimId: 'c', ttlSeconds: 600 })).rejects.toMatchObject({ code: 'auth_mounts_malformed' });
    });

    it('caps the ttl at what the token role allows and never below a minute', async () => {
        const bao = fakeBao();
        const tokens = new OpenBaoClaimSecretTokens(config, () => 0, bao.send);
        await tokens.mint({ organizationId: 'org-a', claimId: 'c1', ttlSeconds: 10 * 3600 });
        await tokens.mint({ organizationId: 'org-a', claimId: 'c2', ttlSeconds: 1 });
        const ttls = bao.calls.filter((c) => c.path === '/v1/auth/token/create/runtime-claim').map((c) => c.body.ttl);
        expect(ttls).toEqual([`${CLAIM_TOKEN_MAX_SECONDS}s`, '60s']);
    });

    it('refuses an org id that could change the policy text or the path', async () => {
        const bao = fakeBao();
        const tokens = new OpenBaoClaimSecretTokens(config, () => 0, bao.send);
        for (const org of ['', 'org"{', 'org/../other', 'org a', 'a'.repeat(65), '*', '+']) {
            await expect(tokens.mint({ organizationId: org, claimId: 'c', ttlSeconds: 600 })).rejects.toMatchObject({ code: 'org_id_refused' });
        }
        expect(bao.calls).toHaveLength(0);
    });

    it('revokes every token of a claim by accessor, once, and a second revoke does nothing', async () => {
        const bao = fakeBao();
        const tokens = new OpenBaoClaimSecretTokens(config, () => 0, bao.send);
        await tokens.mint({ organizationId: 'org-a', claimId: 'claim-1', ttlSeconds: 600 });
        await tokens.mint({ organizationId: 'org-a', claimId: 'claim-1', ttlSeconds: 600 });
        await tokens.mint({ organizationId: 'org-b', claimId: 'claim-2', ttlSeconds: 600 });
        await tokens.revoke('claim-1');
        await tokens.revoke('claim-1');
        const revokes = bao.calls.filter((c) => c.path === '/v1/auth/token/revoke-accessor');
        expect(revokes.map((c) => c.body.accessor)).toEqual(['accessor-1', 'accessor-2']);
        // The accessor is what travels, never a token.
        expect(JSON.stringify(revokes)).not.toContain('s.claimToken');
    });

    it('a revoke that fails is reported without the token', async () => {
        const bao = fakeBao((c) => (c.path === '/v1/auth/token/revoke-accessor' ? { status: 500 } : undefined));
        const tokens = new OpenBaoClaimSecretTokens(config, () => 0, bao.send);
        await tokens.mint({ organizationId: 'org-a', claimId: 'claim-1', ttlSeconds: 600 });
        await expect(tokens.revoke('claim-1')).rejects.toMatchObject({ code: 'revoke_failed_1' });
    });

    it("logs in again once when the hub's own token was refused", async () => {
        let refused = false;
        const bao = fakeBao((c) => {
            if (c.path === '/v1/identity/entity' && !refused) {
                refused = true;
                return { status: 403 };
            }
            return undefined;
        });
        const tokens = new OpenBaoClaimSecretTokens(config, () => 0, bao.send);
        await tokens.mint({ organizationId: 'org-a', claimId: 'claim-1', ttlSeconds: 600 });
        expect(bao.calls.filter((c) => c.path === '/v1/auth/approle/login')).toHaveLength(2);
    });

    it('fails with a fixed code and no token or credential in the error when OpenBao refuses', async () => {
        const bao = fakeBao((c) => (c.path === '/v1/auth/token/create/runtime-claim' ? { status: 400, body: { errors: ['synthetic-secret-id leaked here'] } } : undefined));
        const tokens = new OpenBaoClaimSecretTokens(config, () => 0, bao.send);
        const err = await tokens.mint({ organizationId: 'org-a', claimId: 'claim-1', ttlSeconds: 600 }).catch((e) => e);
        expect(err).toBeInstanceOf(ClaimSecretTokenError);
        expect(err.code).toBe('token_create_400');
        expect(String(err.message)).not.toContain('synthetic');
    });

    it('refuses a credential file others can read', async () => {
        const loose = file('loose-secret-id', 'synthetic-secret-id', 0o644);
        const tokens = new OpenBaoClaimSecretTokens({ ...config, secretIdFile: loose }, () => 0, fakeBao().send);
        await expect(tokens.mint({ organizationId: 'org-a', claimId: 'c', ttlSeconds: 600 })).rejects.toMatchObject({ code: 'credential_file_refused' });
    });
});

describe('a claim token outlives neither its claim nor the replica that minted it', () => {
    /** The accessor rows as Postgres keeps them, shared by every replica, with the claims' states. */
    function sharedStore(liveClaims: Set<string>): ClaimTokenAccessorStore & { rows: Array<{ claimId: string; accessor: string; expiresAt: Date }> } {
        const rows: Array<{ claimId: string; accessor: string; expiresAt: Date }> = [];
        return {
            rows,
            add: async (r) => void rows.push({ claimId: r.claimId, accessor: r.accessor, expiresAt: r.expiresAt }),
            ofClaim: async (claimId) => rows.filter((r) => r.claimId === claimId).map((r) => r.accessor),
            remove: async (claimId, accessors) => {
                for (let i = rows.length - 1; i >= 0; i--) if (rows[i].claimId === claimId && accessors.includes(rows[i].accessor)) rows.splice(i, 1);
            },
            ended: async (now, limit) =>
                rows.filter((r) => r.expiresAt <= now || !liveClaims.has(r.claimId)).slice(0, limit).map((r) => ({ claimId: r.claimId, accessor: r.accessor, expired: r.expiresAt <= now })),
            claimLive: async (claimId) => liveClaims.has(claimId),
        };
    }

    it('a token minted by one hub replica is revoked when the claim ends on another', async () => {
        const bao = fakeBao();
        const store = sharedStore(new Set(['claim-1']));
        const minter = new OpenBaoClaimSecretTokens(config, () => 0, bao.send, store);
        await minter.mint({ organizationId: 'org-a', claimId: 'claim-1', ttlSeconds: 600 });
        expect(store.rows).toEqual([{ claimId: 'claim-1', accessor: 'accessor-1', expiresAt: new Date(600_000) }]);
        await new OpenBaoClaimSecretTokens(config, () => 0, bao.send, store).revoke('claim-1');
        expect(bao.calls.filter((c) => c.path === '/v1/auth/token/revoke-accessor').map((c) => c.body.accessor)).toEqual(['accessor-1']);
        expect(store.rows).toEqual([]);
    });

    it('a hub that restarts revokes the tokens of claims that ended meanwhile, keeps live ones, and drops expired rows', async () => {
        const bao = fakeBao();
        const live = new Set(['claim-live', 'claim-ended', 'claim-old']);
        const store = sharedStore(live);
        let t = 0;
        const before = new OpenBaoClaimSecretTokens(config, () => t, bao.send, store);
        await before.mint({ organizationId: 'org-a', claimId: 'claim-live', ttlSeconds: 3600 });
        await before.mint({ organizationId: 'org-a', claimId: 'claim-ended', ttlSeconds: 3600 });
        await before.mint({ organizationId: 'org-a', claimId: 'claim-old', ttlSeconds: 60 });
        // The process dies; meanwhile claim-ended ends (on no replica able to revoke) and claim-old's token expires.
        live.delete('claim-ended');
        t = 120_000;
        const after = new OpenBaoClaimSecretTokens(config, () => t, bao.send, store);
        expect(await after.sweep()).toEqual({ revoked: 1, failed: 0 });
        expect(bao.calls.filter((c) => c.path === '/v1/auth/token/revoke-accessor').map((c) => c.body.accessor)).toEqual(['accessor-2']);
        expect(store.rows.map((r) => r.claimId)).toEqual(['claim-live']);
    });

    it('a revoke that failed stays recorded and the next sweep ends it', async () => {
        let down = true;
        const bao = fakeBao((c) => (c.path === '/v1/auth/token/revoke-accessor' && down ? { status: 500 } : undefined));
        const live = new Set(['claim-1']);
        const store = sharedStore(live);
        const tokens = new OpenBaoClaimSecretTokens(config, () => 0, bao.send, store);
        await tokens.mint({ organizationId: 'org-a', claimId: 'claim-1', ttlSeconds: 600 });
        live.delete('claim-1');
        await expect(tokens.revoke('claim-1')).rejects.toMatchObject({ code: 'revoke_failed_1' });
        expect(store.rows).toHaveLength(1);
        down = false;
        expect(await tokens.sweep()).toEqual({ revoked: 1, failed: 0 });
        expect(store.rows).toHaveLength(0);
    });

    it('a mint racing with the release of its claim ends revoked', async () => {
        const bao = fakeBao();
        const live = new Set(['claim-1']);
        const store = sharedStore(live);
        const tokens = new OpenBaoClaimSecretTokens(config, () => 0, bao.send, store);
        // The claim ends while its token is being created: the revoke finds no accessor row yet, then the mint records one.
        const add = store.add;
        store.add = async (r) => {
            live.delete('claim-1');
            await tokens.revoke('claim-1');
            await add(r);
        };
        await expect(tokens.mint({ organizationId: 'org-a', claimId: 'claim-1', ttlSeconds: 600 })).rejects.toMatchObject({ code: 'claim_ended' });
        expect(bao.calls.filter((c) => c.path === '/v1/auth/token/revoke-accessor').map((c) => c.body.accessor)).toEqual(['accessor-1']);
        expect(store.rows).toEqual([]);
    });

    it('a mint whose claim liveness cannot be read keeps the token recorded, for the sweep', async () => {
        const bao = fakeBao();
        const store = sharedStore(new Set(['claim-1']));
        store.claimLive = async () => Promise.reject(new Error('database down'));
        await expect(new OpenBaoClaimSecretTokens(config, () => 0, bao.send, store).mint({ organizationId: 'org-a', claimId: 'claim-1', ttlSeconds: 600 })).resolves.toMatch(/^s\.claimToken/);
        expect(store.rows).toHaveLength(1);
    });

    it('sweeps the tokens of ended claims on an interval, not only at start, and stops with the hub', async () => {
        jest.useFakeTimers();
        try {
            const sweep = jest.fn(async () => ({ revoked: 0, failed: 0 }));
            const started = await startClaimSecretTokens({ checkModel: async () => undefined, sweep }, { log: () => undefined, sweepEveryMs: 60_000 });
            expect(sweep).toHaveBeenCalledTimes(1);
            await jest.advanceTimersByTimeAsync(60_000);
            expect(sweep).toHaveBeenCalledTimes(2);
            await jest.advanceTimersByTimeAsync(120_000);
            expect(sweep).toHaveBeenCalledTimes(4);
            started.stop();
            await jest.advanceTimersByTimeAsync(600_000);
            expect(sweep).toHaveBeenCalledTimes(4);
            expect(jest.getTimerCount()).toBe(0);
        } finally {
            jest.useRealTimers();
        }
    });

    it('a slow sweep is never run twice at once', async () => {
        jest.useFakeTimers();
        try {
            let finish: () => void = () => undefined;
            const sweep = jest.fn(() => new Promise<{ revoked: number; failed: number }>((resolve) => (finish = () => resolve({ revoked: 0, failed: 0 }))));
            const started = await startClaimSecretTokens({ checkModel: async () => undefined, sweep }, { log: () => undefined, sweepEveryMs: 60_000 });
            await jest.advanceTimersByTimeAsync(180_000);
            expect(sweep).toHaveBeenCalledTimes(1);
            finish();
            await jest.advanceTimersByTimeAsync(60_000);
            expect(sweep).toHaveBeenCalledTimes(2);
            started.stop();
        } finally {
            jest.useRealTimers();
        }
    });

    it('a token whose accessor cannot be recorded is revoked at once and never handed out', async () => {
        const bao = fakeBao();
        const store = { ...processAccessorStore(), add: async () => Promise.reject(new Error('database down')) };
        await expect(new OpenBaoClaimSecretTokens(config, () => 0, bao.send, store).mint({ organizationId: 'org-a', claimId: 'c', ttlSeconds: 600 })).rejects.toMatchObject({ code: 'accessor_unrecorded' });
        expect(bao.calls.filter((c) => c.path === '/v1/auth/token/revoke-accessor').map((c) => c.body.accessor)).toEqual(['accessor-1']);
    });
});

describe('an OpenBao store still on the old per-org policy model', () => {
    // A store initialized before the static claim policies: the hub policy writes sys/policies/acl/runtime-org-* and holds no
    // identity grant nor sys/auth, so every call of the current model answers 403 and no claim would ever get secrets.
    const oldModel = () => fakeBao((c) => (c.path === '/v1/sys/auth' || c.path.startsWith('/v1/identity/') ? { status: 403, body: { errors: ['1 error occurred: permission denied'] } } : undefined));
    const quiet = () => undefined;

    it('refuses to start on an OpenBao store still on the old per-org policy model', async () => {
        const bao = oldModel();
        const err = await startClaimSecretTokens(new OpenBaoClaimSecretTokens(config, () => 0, bao.send), { log: quiet }).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(OpenBaoClaimModelOutdatedError);
        // What the operator does next is in the error itself.
        expect(String((err as Error).message)).toContain('docs/runtime/sandbox.md');
        expect(String((err as Error).message)).toContain('scripts/runtime/openbao-apply-roles.sh');
        expect(bao.calls.filter((c) => c.path === '/v1/auth/token/create/runtime-claim')).toHaveLength(0);
    });

    it('a mint on such a store fails with that cause, not a bare 403, and creates no token', async () => {
        const bao = oldModel();
        const err = await new OpenBaoClaimSecretTokens(config, () => 0, bao.send).mint({ organizationId: 'org-a', claimId: 'c', ttlSeconds: 600 }).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(OpenBaoClaimModelOutdatedError);
        expect(err).toMatchObject({ code: 'openbao_old_claim_model' });
        expect(bao.calls.filter((c) => c.path === '/v1/auth/token/create/runtime-claim')).toHaveLength(0);
    });

    it('starts on the current model; an unreachable store at start only warns, and the first mint checks again', async () => {
        const current = fakeBao();
        await expect(startClaimSecretTokens(new OpenBaoClaimSecretTokens(config, () => 0, current.send), { log: quiet })).resolves.toBeDefined();
        expect(current.calls.map((c) => c.path)).toEqual(expect.arrayContaining(['/v1/sys/auth', '/v1/identity/entity/name/runtime-claim-preflight']));

        let reachable = false;
        const flaky = fakeBao((c) => (!reachable && c.path === '/v1/sys/auth' ? { status: 503 } : undefined));
        const logs: Array<{ level: string; msg: string }> = [];
        // One immediate resend of the 503 (CLAIM_TOKEN_RETRY_DELAYS_MS waits about 16 s), then the store counts as unreachable.
        const tokens = new OpenBaoClaimSecretTokens({ ...config, retryDelaysMs: [0] }, () => 0, flaky.send);
        await expect(startClaimSecretTokens(tokens, { log: (level, msg) => void logs.push({ level, msg }) })).resolves.toBeDefined();
        expect(logs).toContainEqual({ level: 'warn', msg: 'claim.secrets.model_unchecked' });
        reachable = true;
        await expect(tokens.mint({ organizationId: 'org-a', claimId: 'c', ttlSeconds: 600 })).resolves.toMatch(/^s\.claimToken/);
        expect(flaky.calls.filter((c) => c.path === '/v1/identity/entity/name/runtime-claim-preflight')).toHaveLength(2);
    });
});

describe('the hub module with OpenBao off', () => {
    it('starts with no claim token and contacts no OpenBao when secrets are off', async () => {
        const { MODULE_METADATA } = await import('@nestjs/common/constants');
        const { CLAIM_SECRET_TOKENS, RuntimeHubModule } = await import('../runtime-hub.module');
        const provider = (Reflect.getMetadata(MODULE_METADATA.PROVIDERS, RuntimeHubModule) as any[]).find((p) => p.provide === CLAIM_SECRET_TOKENS);
        const logger = { write: jest.fn() };
        const saved = process.env.RUNTIME_OPENBAO_ADDR;
        delete process.env.RUNTIME_OPENBAO_ADDR;
        try {
            // No product secrets pool: no secrets at all. A pool without RUNTIME_OPENBAO_ADDR: secrets without a token (warned).
            await expect(provider.useFactory({}, logger, null)).resolves.toBeNull();
            await expect(provider.useFactory({}, logger, {})).resolves.toBeNull();
            expect(logger.write).toHaveBeenCalledWith('warn', expect.stringContaining('RUNTIME_OPENBAO_ADDR is not set'));
        } finally {
            if (saved !== undefined) process.env.RUNTIME_OPENBAO_ADDR = saved;
        }
    });
});

describe('the ttl of a claim token', () => {
    const now = new Date('2026-12-05T10:00:00Z');
    it("is the claim's ceiling plus the slack", () => {
        expect(claimTokenTtlSeconds(new Date('2026-12-05T12:00:00Z'), now)).toBe(120 * 60 + CLAIM_TOKEN_SLACK_SECONDS);
    });
    it('never past what the token role allows, and at least a minute plus the slack', () => {
        expect(claimTokenTtlSeconds(new Date('2026-12-06T12:00:00Z'), now)).toBe(CLAIM_TOKEN_MAX_SECONDS);
        expect(claimTokenTtlSeconds(new Date('2026-12-05T09:00:00Z'), now)).toBe(60 + CLAIM_TOKEN_SLACK_SECONDS);
    });
});

describe('loadOpenBaoClaimTokensConfig', () => {
    it('is absent without an address and refuses a plain http one', () => {
        expect(loadOpenBaoClaimTokensConfig({})).toBeUndefined();
        expect(() => loadOpenBaoClaimTokensConfig({ RUNTIME_OPENBAO_ADDR: 'http://runtime-openbao:8200', RUNTIME_OPENBAO_ROLE_ID_FILE: 'a', RUNTIME_OPENBAO_SECRET_ID_FILE: 'b' })).toThrow('https origin');
        expect(() => loadOpenBaoClaimTokensConfig({ RUNTIME_OPENBAO_ADDR: 'https://runtime-openbao:8200' })).toThrow('ROLE_ID_FILE');
    });
    it('reads the hub files and the mount', () => {
        expect(loadOpenBaoClaimTokensConfig({ RUNTIME_OPENBAO_ADDR: 'https://runtime-openbao:8200/', RUNTIME_OPENBAO_ROLE_ID_FILE: 'r', RUNTIME_OPENBAO_SECRET_ID_FILE: 's' })).toEqual({
            address: 'https://runtime-openbao:8200', mount: 'runtime-kv', roleIdFile: 'r', secretIdFile: 's', timeoutMs: 5000, sweepEveryMs: 300_000,
        });
    });
    it('reads the claim token sweep interval, within bounds', () => {
        const base = { RUNTIME_OPENBAO_ADDR: 'https://runtime-openbao:8200', RUNTIME_OPENBAO_ROLE_ID_FILE: 'r', RUNTIME_OPENBAO_SECRET_ID_FILE: 's' };
        expect(loadOpenBaoClaimTokensConfig({ ...base, RUNTIME_OPENBAO_CLAIM_TOKEN_SWEEP_SECONDS: '60' })?.sweepEveryMs).toBe(60_000);
        expect(() => loadOpenBaoClaimTokensConfig({ ...base, RUNTIME_OPENBAO_CLAIM_TOKEN_SWEEP_SECONDS: '5' })).toThrow('RUNTIME_OPENBAO_CLAIM_TOKEN_SWEEP_SECONDS');
        expect(() => loadOpenBaoClaimTokensConfig({ ...base, RUNTIME_OPENBAO_CLAIM_TOKEN_SWEEP_SECONDS: '7200' })).toThrow('RUNTIME_OPENBAO_CLAIM_TOKEN_SWEEP_SECONDS');
        expect(() => loadOpenBaoClaimTokensConfig({ ...base, RUNTIME_OPENBAO_CLAIM_TOKEN_SWEEP_SECONDS: 'often' })).toThrow('RUNTIME_OPENBAO_CLAIM_TOKEN_SWEEP_SECONDS');
    });
    it('refuses a mount the shipped policies do not name: they hard-code runtime-kv', () => {
        const base = { RUNTIME_OPENBAO_ADDR: 'https://runtime-openbao:8200', RUNTIME_OPENBAO_ROLE_ID_FILE: 'r', RUNTIME_OPENBAO_SECRET_ID_FILE: 's' };
        expect(() => loadOpenBaoClaimTokensConfig({ ...base, RUNTIME_OPENBAO_MOUNT: 'other-kv' })).toThrow('RUNTIME_OPENBAO_MOUNT must be runtime-kv');
        expect(() => loadOpenBaoClaimTokensConfig({ ...base, RUNTIME_OPENBAO_MOUNT: 'runtime-kv2' })).toThrow('RUNTIME_OPENBAO_MOUNT must be runtime-kv');
        expect(loadOpenBaoClaimTokensConfig({ ...base, RUNTIME_OPENBAO_MOUNT: ' runtime-kv ' })?.mount).toBe('runtime-kv');
        expect(loadOpenBaoClaimTokensConfig({ ...base, RUNTIME_OPENBAO_MOUNT: '' })?.mount).toBe('runtime-kv');
    });
});

describe('the hub presents its client certificate to OpenBao (mTLS, client_cert_required)', () => {
    /** A self-signed P-256 certificate for `cn` (SAN = cn), written as PEM files. */
    const selfSigned = (cn: string) => {
        const key = join(dir, `${cn}.key`);
        const cert = join(dir, `${cn}.pem`);
        execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-keyout', key, '-out', cert, '-days', '1', '-subj', `/CN=${cn}`, '-addext', `subjectAltName=DNS:${cn}`], { stdio: 'ignore' });
        chmodSync(key, 0o600);
        return { cert, key, certPem: readFileSync(cert, 'utf8'), keyPem: readFileSync(key, 'utf8') };
    };
    const server = selfSigned('localhost');
    const client = selfSigned('runtime-hub-openbao-client');
    let bao: Server;
    let origin = '';
    const peers: string[] = [];

    beforeAll(async () => {
        // Like the prod listener: a client without a certificate from the client CA does not finish the handshake.
        bao = createServer({ cert: server.certPem, key: server.keyPem, ca: client.certPem, requestCert: true, rejectUnauthorized: true }, (req, res) => {
            peers.push(String((req.socket as TLSSocket).getPeerCertificate().subject?.CN ?? ''));
            res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ auth: { client_token: 'hub-session-token', lease_duration: 3600 }, data: { 'token/': { accessor: ACCESSOR } } }));
        });
        await new Promise<void>((resolve) => bao.listen(0, '127.0.0.1', resolve));
        origin = `https://localhost:${(bao.address() as AddressInfo).port}`;
    });
    afterAll(() => new Promise<void>((resolve) => bao.close(() => resolve())));

    const env = (extra: Record<string, string> = {}) => ({
        RUNTIME_OPENBAO_ADDR: origin, RUNTIME_OPENBAO_ROLE_ID_FILE: roleIdFile, RUNTIME_OPENBAO_SECRET_ID_FILE: secretIdFile, RUNTIME_OPENBAO_CA_FILE: server.cert, ...extra,
    });

    it('takes the client certificate and key files, both or neither (read again on each request)', () => {
        expect(loadOpenBaoClaimTokensConfig(env())).not.toHaveProperty('clientCertFile');
        const cfg = loadOpenBaoClaimTokensConfig(env({ RUNTIME_OPENBAO_CLIENT_CERT_FILE: client.cert, RUNTIME_OPENBAO_CLIENT_KEY_FILE: client.key }));
        expect(cfg?.clientCertFile).toBe(client.cert);
        expect(cfg?.clientKeyFile).toBe(client.key);
        expect(() => loadOpenBaoClaimTokensConfig(env({ RUNTIME_OPENBAO_CLIENT_CERT_FILE: client.cert }))).toThrow('RUNTIME_OPENBAO_CLIENT_CERT_FILE and RUNTIME_OPENBAO_CLIENT_KEY_FILE');
        expect(() => loadOpenBaoClaimTokensConfig(env({ RUNTIME_OPENBAO_CLIENT_KEY_FILE: client.key }))).toThrow('RUNTIME_OPENBAO_CLIENT_CERT_FILE and RUNTIME_OPENBAO_CLIENT_KEY_FILE');
    });

    it('presents the certificate on every call, and without one the store refuses the handshake', async () => {
        const withCert = new OpenBaoClaimSecretTokens(loadOpenBaoClaimTokensConfig(env({ RUNTIME_OPENBAO_CLIENT_CERT_FILE: client.cert, RUNTIME_OPENBAO_CLIENT_KEY_FILE: client.key }))!);
        await withCert.checkModel();
        expect(peers.length).toBeGreaterThanOrEqual(2);
        expect(new Set(peers)).toEqual(new Set(['runtime-hub-openbao-client']));

        const without = new OpenBaoClaimSecretTokens({ ...loadOpenBaoClaimTokensConfig(env())!, retryDelaysMs: [0] });
        await expect(without.checkModel()).rejects.toMatchObject({ code: 'unreachable' });
    });
});

// A restart or an HA failover (the Postgres lock's 15 s TTL): the hub sends again, within a bound, a request OpenBao
// never got (no connection, 503 sealed or standby, 429). Anything else is not resent: a token create that may have
// landed would leave a second token no claim knows to revoke.
describe('claim secret tokens through a failover', () => {
    /** Answers by path, in order; a path with none left (or none given) gets the fake OpenBao's. */
    const scripted = (answers: Record<string, Array<'not_reached' | 'lost' | number>>) => {
        const bao = fakeBao();
        const paths: string[] = [];
        const send = async (method: string, path: string, token?: string, body?: unknown) => {
            paths.push(path);
            const next = answers[path]?.shift();
            if (next === 'not_reached') throw new ClaimSecretTokenNotReachedError();
            if (next === 'lost') throw new ClaimSecretTokenError('unreachable');
            if (typeof next === 'number') return { status: next, body: '{}' };
            return bao.send(method, path, token, body);
        };
        return { paths, tokens: new OpenBaoClaimSecretTokens({ ...config, retryDelaysMs: [0, 0, 0] }, Date.now, send) };
    };

    it('no connection, 503 and 429 are sent again, and the token is minted', async () => {
        const { paths, tokens } = scripted({
            '/v1/auth/approle/login': ['not_reached', 503],
            '/v1/identity/entity': [429],
            '/v1/auth/token/create/runtime-claim': ['not_reached'],
        });
        await expect(tokens.mint({ organizationId: 'org-a', claimId: 'claim-1', ttlSeconds: 600 })).resolves.toMatch(/^s\.claimToken/);
        expect(paths.filter((p) => p === '/v1/auth/approle/login')).toHaveLength(3);
        expect(paths.filter((p) => p === '/v1/identity/entity')).toHaveLength(2);
        expect(paths.filter((p) => p === '/v1/auth/token/create/runtime-claim')).toHaveLength(2);
    });

    it('gives up after the bound with the code unreachable', async () => {
        const { paths, tokens } = scripted({ '/v1/auth/approle/login': ['not_reached', 'not_reached', 'not_reached', 'not_reached', 'not_reached'] });
        await expect(tokens.mint({ organizationId: 'org-a', claimId: 'claim-1', ttlSeconds: 600 })).rejects.toMatchObject({ code: 'unreachable' });
        expect(paths).toHaveLength(4);
    });

    it('a token create that may have landed (lost after sending, 500) is not sent again', async () => {
        for (const answer of ['lost', 500] as const) {
            const { paths, tokens } = scripted({ '/v1/auth/token/create/runtime-claim': [answer] });
            await expect(tokens.mint({ organizationId: 'org-a', claimId: 'claim-1', ttlSeconds: 600 })).rejects.toBeInstanceOf(ClaimSecretTokenError);
            expect(paths.filter((p) => p === '/v1/auth/token/create/runtime-claim')).toHaveLength(1);
        }
    });
});

const hasOpenssl = (() => {
    try {
        execFileSync('openssl', ['version'], { stdio: 'ignore' });
        return true;
    } catch {
        return false;
    }
})();

/** A self-signed CA (no ca given) or a leaf it signs, for 127.0.0.1, made with openssl under dir. */
function opensslCert(dir: string, name: string, ca: string | undefined, usage: 'serverAuth' | 'clientAuth'): void {
    const run = (args: string[]) => execFileSync('openssl', args, { cwd: dir, stdio: 'ignore' });
    if (ca === undefined) {
        run(['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-keyout', `${name}.key`, '-out', `${name}.pem`, '-days', '1', '-subj', `/CN=${name}`, '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign']);
        return;
    }
    writeFileSync(join(dir, `${name}.ext`), `basicConstraints=CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=${usage}\nsubjectAltName=IP:127.0.0.1\n`);
    run(['req', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-keyout', `${name}.key`, '-out', `${name}.csr`, '-subj', `/CN=${name}`]);
    run(['x509', '-req', '-in', `${name}.csr`, '-CA', `${ca}.pem`, '-CAkey', `${ca}.key`, '-CAcreateserial', '-days', '1', '-extfile', `${name}.ext`, '-out', `${name}.pem`]);
}

/**
 * An OpenBao stand-in that requires a client certificate of clients-ca: the material (server-ca, server, clients-ca,
 * a client leaf named `client`, and `stranger` from another CA) and the server, which answers handler.
 */
async function mtlsServer(client: string, handler: (req: IncomingMessage, res: ServerResponse) => void) {
    const dir = mkdtempSync(join(tmpdir(), 'bao-mtls-'));
    opensslCert(dir, 'server-ca', undefined, 'serverAuth');
    opensslCert(dir, 'server', 'server-ca', 'serverAuth');
    opensslCert(dir, 'clients-ca', undefined, 'clientAuth');
    opensslCert(dir, client, 'clients-ca', 'clientAuth');
    opensslCert(dir, 'other-ca', undefined, 'clientAuth');
    opensslCert(dir, 'stranger', 'other-ca', 'clientAuth');
    const server = createServer(
        { key: readFileSync(join(dir, 'server.key')), cert: readFileSync(join(dir, 'server.pem')), ca: readFileSync(join(dir, 'clients-ca.pem')), requestCert: true, rejectUnauthorized: true },
        handler,
    );
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const pair = { cert: join(dir, 'presented.pem'), key: join(dir, 'presented.key') };
    return {
        dir,
        address: `https://127.0.0.1:${(server.address() as { port: number }).port}`,
        serverCa: readFileSync(join(dir, 'server-ca.pem'), 'utf8'),
        pair,
        /** Puts a leaf's pair where the client reads it, as a renewal does. */
        present: (name: string) => {
            copyFileSync(join(dir, `${name}.pem`), pair.cert);
            copyFileSync(join(dir, `${name}.key`), pair.key);
        },
        close: async () => {
            await new Promise((r) => server.close(r));
            rmSync(dir, { recursive: true, force: true });
        },
    };
}

// Cloud's OpenBao is behind a public load balancer and answers only a client certificate of its client CA: the hub
// presents RUNTIME_OPENBAO_CLIENT_CERT_FILE / _KEY_FILE, read again on each request, so a renewed pair is used at once.
(hasOpenssl ? describe : describe.skip)('claim secret tokens present the hub client certificate', () => {
    let bao: Awaited<ReturnType<typeof mtlsServer>>;
    beforeAll(async () => {
        let n = 0;
        bao = await mtlsServer('hub', (req, res) => {
            req.resume();
            if (req.url === '/v1/auth/approle/login') res.writeHead(200).end(JSON.stringify({ auth: { client_token: 'hub-session-token', lease_duration: 3600 } }));
            // The current claim-token model: the auth mounts, no preflight entity, every claim entity already aliased.
            else if (req.url === '/v1/sys/auth') res.writeHead(200).end(JSON.stringify({ data: { 'token/': { accessor: ACCESSOR } } }));
            else if (req.url === '/v1/identity/entity/name/runtime-claim-preflight') res.writeHead(404).end('{}');
            else if (req.method === 'GET' && req.url?.startsWith('/v1/identity/entity/name/')) {
                const name = req.url.slice('/v1/identity/entity/name/'.length);
                res.writeHead(200).end(JSON.stringify({ data: { id: `entity-${name}`, aliases: [{ name, mount_accessor: ACCESSOR }] } }));
            } else if (req.url === '/v1/auth/token/create/runtime-claim') res.writeHead(200).end(JSON.stringify({ auth: { client_token: `s.claimToken${++n}00000000000`, accessor: `accessor-${n}`, lease_duration: 3600 } }));
            else res.writeHead(204).end();
        });
    });
    afterAll(() => bao.close());

    const tokens = (withPair: boolean) =>
        new OpenBaoClaimSecretTokens({ ...config, address: bao.address, ca: bao.serverCa, retryDelaysMs: [0], ...(withPair ? { clientCertFile: bao.pair.cert, clientKeyFile: bao.pair.key } : {}) });
    const mint = (t: OpenBaoClaimSecretTokens) => t.mint({ organizationId: 'org-a', claimId: 'claim-1', ttlSeconds: 600 });

    it('no certificate, or one of another CA, is refused at the handshake; its own is accepted, and a renewed pair is used', async () => {
        await expect(mint(tokens(false))).rejects.toBeInstanceOf(ClaimSecretTokenError);
        bao.present('stranger');
        await expect(mint(tokens(true))).rejects.toBeInstanceOf(ClaimSecretTokenError);
        bao.present('hub');
        const t = tokens(true);
        await expect(mint(t)).resolves.toMatch(/^s\.claimToken/);
        bao.present('stranger');
        await expect(t.mint({ organizationId: 'org-b', claimId: 'claim-2', ttlSeconds: 600 })).rejects.toBeInstanceOf(ClaimSecretTokenError);
        bao.present('hub');
        await expect(t.mint({ organizationId: 'org-b', claimId: 'claim-3', ttlSeconds: 600 })).resolves.toMatch(/^s\.claimToken/);
    });

    it('RUNTIME_OPENBAO_CLIENT_CERT_FILE and _KEY_FILE go together and must load', () => {
        const base = { RUNTIME_OPENBAO_ADDR: bao.address, RUNTIME_OPENBAO_ROLE_ID_FILE: 'r', RUNTIME_OPENBAO_SECRET_ID_FILE: 's' };
        const cert = join(bao.dir, 'hub.pem');
        const key = join(bao.dir, 'hub.key');
        expect(loadOpenBaoClaimTokensConfig({ ...base, RUNTIME_OPENBAO_CLIENT_CERT_FILE: cert, RUNTIME_OPENBAO_CLIENT_KEY_FILE: key })).toMatchObject({ clientCertFile: cert, clientKeyFile: key });
        expect(() => loadOpenBaoClaimTokensConfig({ ...base, RUNTIME_OPENBAO_CLIENT_KEY_FILE: key })).toThrow(/go together/);
        expect(() => loadOpenBaoClaimTokensConfig({ ...base, RUNTIME_OPENBAO_CLIENT_CERT_FILE: join(bao.dir, 'missing.pem'), RUNTIME_OPENBAO_CLIENT_KEY_FILE: key })).toThrow(/client_certificate_refused/);
    });
});

// Dev, 2026-12-23: a hub with OpenBao and no organization secrets started with no claim tokens and no word of it, so every
// Run of an environment with a secret for the app was blocked.
describe('hubClaimTokensConfig', () => {
    const vault = { RUNTIME_OPENBAO_ADDR: 'https://runtime-openbao:8200', RUNTIME_OPENBAO_ROLE_ID_FILE: roleIdFile, RUNTIME_OPENBAO_SECRET_ID_FILE: secretIdFile };

    it.each([true, false])('is on with OpenBao configured (organization secrets: %s)', (orgSecrets) => {
        const warn = jest.fn();
        expect(hubClaimTokensConfig(orgSecrets, warn, vault)).toMatchObject({ address: 'https://runtime-openbao:8200' });
        expect(warn).not.toHaveBeenCalled();
    });

    it('is off without OpenBao, and warns only a hub that holds organization secrets', () => {
        const warn = jest.fn();
        expect(hubClaimTokensConfig(false, warn, {})).toBeUndefined();
        expect(warn).not.toHaveBeenCalled();
        expect(hubClaimTokensConfig(true, warn, {})).toBeUndefined();
        expect(warn).toHaveBeenCalledWith('RUNTIME_OPENBAO_ADDR is not set: a cell that holds no OpenBao identity gets claims without the secrets token, and its injector refuses their secrets.');
    });
});
