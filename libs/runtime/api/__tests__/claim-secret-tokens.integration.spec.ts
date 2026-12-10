import { readFileSync } from 'fs';
import { request } from 'https';

import { loadOpenBaoClaimTokensConfig, OpenBaoClaimSecretTokens } from '../../../../apps/runtime/src/hub/claims/claim-secret-tokens';
import { loadOpenBaoSecretVaultConfig, OpenBaoSecretVault } from '../infrastructure/openbao-secret-vault.adapter';

// The hub's per-claim token against a real OpenBao as shipped (docker/openbao: the runtime-claim token role, the hub
// AppRole, the org policies the hub writes): the token minted for org A reads A's secrets and gets 403 on B's, it
// cannot write or mint, and revoking by accessor ends it. Opt-in: RUNTIME_IT_OPENBAO_ADDR with _CA_FILE and the
// role and secret id files of both AppRoles (scripts/runtime/dev-openbao.sh writes them; the Go test
// TestHoldOpenBaoForExternalTests starts one: apps/runtime-cell, -tags dockersmoke, KGR_HOLD_OPENBAO=<file>).
// Synthetic values only.

const env = {
    API_RUNTIME_OPENBAO_ADDR: process.env.RUNTIME_IT_OPENBAO_ADDR,
    API_RUNTIME_OPENBAO_CA_FILE: process.env.RUNTIME_IT_OPENBAO_CA_FILE,
    API_ROLE_ID_FILE: process.env.RUNTIME_IT_OPENBAO_ROLE_ID_FILE,
    API_SECRET_ID_FILE: process.env.RUNTIME_IT_OPENBAO_SECRET_ID_FILE,
    HUB_ROLE_ID_FILE: process.env.RUNTIME_IT_OPENBAO_HUB_ROLE_ID_FILE,
    HUB_SECRET_ID_FILE: process.env.RUNTIME_IT_OPENBAO_HUB_SECRET_ID_FILE,
};
const enabled = process.env.SKIP_INTEGRATION !== 'true' && Object.values(env).every(Boolean);

function get(path: string, token: string): Promise<{ status: number; body: string }> {
    return call('GET', path, token);
}

function call(method: string, path: string, token: string | undefined, body?: unknown): Promise<{ status: number; body: string }> {
    const url = new URL(path, env.API_RUNTIME_OPENBAO_ADDR);
    const payload = body === undefined ? undefined : JSON.stringify(body);
    return new Promise((resolve, reject) => {
        const req = request(url, { method, ca: readFileSync(env.API_RUNTIME_OPENBAO_CA_FILE!, 'utf8'), headers: { ...(token ? { 'X-Vault-Token': token } : {}), ...(payload ? { 'Content-Type': 'application/json' } : {}) } }, (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (c: Buffer) => chunks.push(c));
            res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
        });
        req.on('error', reject);
        if (payload) req.write(payload);
        req.end();
    });
}

async function hubLogin(): Promise<string> {
    const res = await call('POST', '/v1/auth/approle/login', undefined, { role_id: readFileSync(env.HUB_ROLE_ID_FILE!, 'utf8').trim(), secret_id: readFileSync(env.HUB_SECRET_ID_FILE!, 'utf8').trim() });
    return JSON.parse(res.body).auth.client_token;
}

(enabled ? describe : describe.skip)('the hub mints a claim token against a real OpenBao (integration)', () => {
    jest.setTimeout(60_000);
    const A = `org-a-${process.pid}`;
    const B = `org-b-${process.pid}`;
    const VALUE_A = 'synthetic-value-of-org-a';
    const VALUE_B = 'synthetic-value-of-org-b';
    const vault = () =>
        new OpenBaoSecretVault(loadOpenBaoSecretVaultConfig({ API_RUNTIME_OPENBAO_ADDR: env.API_RUNTIME_OPENBAO_ADDR, API_RUNTIME_OPENBAO_CA_FILE: env.API_RUNTIME_OPENBAO_CA_FILE, API_RUNTIME_OPENBAO_ROLE_ID_FILE: env.API_ROLE_ID_FILE, API_RUNTIME_OPENBAO_SECRET_ID_FILE: env.API_SECRET_ID_FILE })!);
    const tokens = () =>
        new OpenBaoClaimSecretTokens(loadOpenBaoClaimTokensConfig({ RUNTIME_OPENBAO_ADDR: env.API_RUNTIME_OPENBAO_ADDR, RUNTIME_OPENBAO_CA_FILE: env.API_RUNTIME_OPENBAO_CA_FILE, RUNTIME_OPENBAO_ROLE_ID_FILE: env.HUB_ROLE_ID_FILE, RUNTIME_OPENBAO_SECRET_ID_FILE: env.HUB_SECRET_ID_FILE })!);
    const dataPath = (org: string) => `/v1/runtime-kv/data/orgs/${org}/secrets/npm_token`;

    beforeAll(async () => {
        await vault().write(A, 'npm_token', { value: VALUE_A, hosts: ['npm.corp.example'] });
        await vault().write(B, 'npm_token', { value: VALUE_B, hosts: ['npm.corp.example'] });
    });
    afterAll(async () => {
        await vault().delete(A, 'npm_token').catch(() => undefined);
        await vault().delete(B, 'npm_token').catch(() => undefined);
    });

    it('a stolen hub credential cannot write a policy, give an entity one, or mint a token outside the claim policies', async () => {
        const hub = await hubLogin();
        const everything = 'path "*" { capabilities = ["create", "read", "update", "delete", "list", "sudo"] }';
        for (const name of [`runtime-org-${A}`, 'runtime-binding-x', 'kodus-runtime-claim-org', 'kodus-runtime-hub']) {
            expect((await call('PUT', `/v1/sys/policies/acl/${name}`, hub, { policy: everything })).status).toBe(403);
        }
        expect((await call('POST', '/v1/identity/entity', hub, { name: 'runtime-claim-x', policies: ['kodus-runtime-api'] })).status).toBe(403);
        expect((await call('POST', '/v1/identity/entity', hub, { name: 'kodus-runtime-api', metadata: { org: A } })).status).toBe(403);
        expect((await call('POST', '/v1/auth/token/create/runtime-claim', hub, { policies: ['kodus-runtime-hub'], entity_alias: `runtime-claim-org-${A}` })).status).not.toBe(200);
        expect((await call('POST', '/v1/auth/token/create', hub, { policies: ['kodus-runtime-hub'] })).status).toBe(403);
    });

    it("reads its own org's secret, is refused on another org's, and ends when the claim does", async () => {
        const minter = tokens();
        const token = await minter.mint({ organizationId: A, claimId: 'claim-a', ttlSeconds: 600 });
        const own = await get(dataPath(A), token);
        expect(own.status).toBe(200);
        expect(JSON.parse(own.body).data.data.value).toBe(VALUE_A);
        const other = await get(dataPath(B), token);
        expect(other.status).toBe(403);
        expect(other.body).not.toContain(VALUE_B);

        await minter.revoke('claim-a');
        expect((await get(dataPath(A), token)).status).toBe(403);
    });

    it('a second claim of the same org mints again without rewriting what it has, and each claim revokes its own', async () => {
        const minter = tokens();
        const one = await minter.mint({ organizationId: A, claimId: 'claim-1', ttlSeconds: 600 });
        const two = await minter.mint({ organizationId: A, claimId: 'claim-2', ttlSeconds: 600 });
        expect(one).not.toBe(two);
        await minter.revoke('claim-1');
        expect((await get(dataPath(A), one)).status).toBe(403);
        expect((await get(dataPath(A), two)).status).toBe(200);
        await minter.revoke('claim-2');
    });
    it('each shard receives only its pinned environment version, including across rotation', async () => {
        const id = 'a0a0a0a0-aaaa-4aaa-aaaa-aaaaaaaaaaaa';
        const envId = 'fixture-environment';
        const hub = tokens();
        const store = vault();
        const path = (v: number) => '/v1/runtime-kv/data/runtime/' + A + '/' + envId + '/' + id + '-v' + v;
        await store.writeEnvironment(A,envId,id,1,VALUE_A);
        const first = await hub.mint({organizationId:A,claimId:'old',ttlSeconds:120,environment:{id:envId,refs:[id+'-v1']}});
        await store.writeEnvironment(A,envId,id,2,VALUE_B);
        await expect(store.writeEnvironment(A,envId,id,2,VALUE_A)).rejects.toThrow();
        expect((await get(path(2),first)).status).toBe(403);
        for (const claimId of ['shard-0','shard-1']) {
            const token = await hub.mint({organizationId:A,claimId,ttlSeconds:120,environment:{id:envId,refs:[id+'-v2']}});
            const read = await get(path(2),token);
            expect(read.status).toBe(200);
            expect(JSON.parse(read.body).data.data.value === VALUE_B).toBe(true);
            expect((await get(path(1),token)).status).toBe(403);
            await hub.revoke(claimId);
            expect((await get(path(2),token)).status).toBe(403);
        }
        expect((await get(path(1),first)).status).toBe(200);
        await hub.revoke('old');
    });

    it('a rotated or removed environment credential is destroyed, and an org purge leaves none', async () => {
        const store = vault();
        const hub = tokens();
        const org = `org-purge-${process.pid}`;
        const ref = 'b0b0b0b0-bbbb-4bbb-bbbb-bbbbbbbbbbbb';
        const path = (env: string, v: number) => `/v1/runtime-kv/data/runtime/${org}/${env}/${ref}-v${v}`;
        await store.writeEnvironment(org, 'env-a', ref, 1, VALUE_A);
        await store.writeEnvironment(org, 'env-a', ref, 2, VALUE_B);
        await store.writeEnvironment(org, 'env-b', ref, 1, VALUE_A);
        const pinned = await hub.mint({ organizationId: org, claimId: 'claim-purge', ttlSeconds: 120, environment: { id: 'env-a', refs: [ref + '-v1'] } });
        expect((await get(path('env-a', 1), pinned)).status).toBe(200);
        // The rotation retires v1: the claim pinned to it reads nothing any more.
        await store.deleteEnvironment(org, 'env-a', ref, 1);
        expect((await get(path('env-a', 1), pinned)).status).toBe(404);
        await store.deleteEnvironment(org, 'env-a', ref, 1);
        expect(await store.purgeEnvironments(org)).toBe(2);
        const both = await hub.mint({ organizationId: org, claimId: 'claim-purge-2', ttlSeconds: 120, environment: { id: 'env-a', refs: [ref + '-v2'] } });
        expect((await get(path('env-a', 2), both)).status).toBe(404);
        expect(await store.purgeEnvironments(org)).toBe(0);
        await hub.revoke('claim-purge');
        await hub.revoke('claim-purge-2');
    });

});
