import { execFile } from 'child_process';
import { copyFileSync, mkdtempSync, readFileSync, writeFileSync } from 'fs';
import { request } from 'https';
import { tmpdir } from 'os';
import { join } from 'path';
import { promisify } from 'util';

import { loadOpenBaoClaimTokensConfig, OpenBaoClaimSecretTokens } from '../../../../apps/runtime/src/hub/claims/claim-secret-tokens';

// The break-glass admin AppRole of OpenBao as shipped (docker/openbao), driven through scripts/runtime/openbao-admin.sh:
// a leaked hub secret id is rotated and revoked, a leaked claim token is revoked by accessor, the policies are re-applied
// on an existing store, and the admin itself reads no secret. Opt-in like claim-secret-tokens.integration.spec.ts, plus
// RUNTIME_IT_OPENBAO_DIR (the AppRoles' files the Go test TestHoldOpenBaoForExternalTests writes). Synthetic values only.
const run = promisify(execFile);
const DIR = process.env.RUNTIME_IT_OPENBAO_DIR;
const ADDR = process.env.RUNTIME_IT_OPENBAO_ADDR;
const CA = process.env.RUNTIME_IT_OPENBAO_CA_FILE;
const enabled = process.env.SKIP_INTEGRATION !== 'true' && !!DIR && !!ADDR && !!CA;
const SCRIPT = join(__dirname, '..', '..', '..', '..', 'scripts', 'runtime', 'openbao-admin.sh');

function call(method: string, path: string, token: string | undefined, body?: unknown): Promise<{ status: number; body: any }> {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    return new Promise((resolve, reject) => {
        const req = request(new URL(path, ADDR), { method, ca: readFileSync(CA!, 'utf8'), headers: { ...(token ? { 'X-Vault-Token': token } : {}), ...(payload ? { 'Content-Type': 'application/json' } : {}) } }, (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (c: Buffer) => chunks.push(c));
            res.on('end', () => {
                const text = Buffer.concat(chunks).toString('utf8');
                let parsed: unknown = text;
                try {
                    parsed = text ? JSON.parse(text) : undefined;
                } catch {
                    // not JSON
                }
                resolve({ status: res.statusCode ?? 0, body: parsed });
            });
        });
        req.on('error', reject);
        if (payload) req.write(payload);
        req.end();
    });
}

const login = (role: string, secretIdFile = join(DIR!, `${role}-secret-id`)) =>
    call('POST', '/v1/auth/approle/login', undefined, { role_id: readFileSync(join(DIR!, `${role}-role-id`), 'utf8').trim(), secret_id: readFileSync(secretIdFile, 'utf8').trim() });

const admin = (...args: string[]) =>
    run('bash', [SCRIPT, ...args], {
        env: { ...process.env, BAO_ADDR: ADDR, BAO_CACERT: CA, BAO_ADMIN_ROLE_ID_FILE: join(DIR!, 'admin-role-id'), BAO_ADMIN_SECRET_ID_FILE: join(DIR!, 'admin-secret-id') },
    });

(enabled ? describe : describe.skip)('break-glass admin AppRole on a real OpenBao (integration)', () => {
    jest.setTimeout(120_000);
    const work = mkdtempSync(join(tmpdir(), 'openbao-admin-'));

    it('the admin logs in, and reads no secret, writes none, and has no sudo', async () => {
        const res = await login('admin');
        expect(res.status).toBe(200);
        const token = res.body.auth.client_token as string;
        const api = (await login('api')).body.auth.client_token as string;
        expect((await call('POST', '/v1/runtime-kv/data/orgs/org-admin-it/secrets/npm', api, { data: { value: 'synthetic-admin-it', hosts: ['x.example'], organizationId: 'org-admin-it', secretId: 'npm' } })).status).toBe(200);
        for (const [method, path] of [
            ['GET', '/v1/runtime-kv/data/orgs/org-admin-it/secrets/npm'],
            ['LIST', '/v1/runtime-kv/metadata/orgs'],
            ['GET', '/v1/sys/auth/token'],
            ['POST', '/v1/sys/auth/userpass'],
            ['POST', '/v1/sys/mounts/other'],
            ['POST', '/v1/identity/entity'],
            ['POST', '/v1/auth/token/create'],
        ] as const) {
            const r = await call(method, path, token, method === 'GET' || method === 'LIST' ? undefined : { type: 'kv', name: 'x' });
            expect({ method, path, status: r.status }).toEqual({ method, path, status: 403 });
            expect(JSON.stringify(r.body ?? '')).not.toContain('synthetic-admin-it');
        }
    });

    it('re-applies the shipped policies on an existing store, idempotently', async () => {
        await expect(admin('apply')).resolves.toMatchObject({ stdout: expect.stringContaining('applied') });
        const { stdout } = await admin('apply');
        expect(stdout).toContain('0 legacy policies removed');
        const token = (await login('admin')).body.auth.client_token as string;
        const role = await call('GET', '/v1/auth/token/roles/runtime-claim', token);
        expect(role.status).toBe(200);
        expect([...role.body.data.allowed_policies].sort()).toEqual(['kodus-runtime-claim-environment', 'kodus-runtime-claim-org']);
        expect(role.body.data.allowed_policies_glob ?? []).toEqual([]);
    });

    it('rotates a leaked hub secret id: the new one logs in, and after the revoke the old one does not', async () => {
        const out = join(work, 'hub-secret-id.new');
        const old = join(work, 'hub-secret-id.old');
        copyFileSync(join(DIR!, 'hub-secret-id'), old);
        const rotated = await admin('rotate-secret-id', 'kodus-runtime-hub', out);
        // Nothing secret on the terminal.
        expect(rotated.stdout + rotated.stderr).not.toContain(readFileSync(out, 'utf8').trim());
        expect((await login('hub', out)).status).toBe(200);
        expect((await login('hub', old)).status).toBe(200);
        await admin('revoke-other-secret-ids', 'kodus-runtime-hub', `${out}.accessor`);
        expect((await login('hub', old)).status).not.toBe(200);
        expect((await login('hub', out)).status).toBe(200);
        // The other specs of this run log in as the hub with the directory's file.
        writeFileSync(join(DIR!, 'hub-secret-id'), readFileSync(out));
    });

    it('a leaked claim token ends when the admin revokes its accessor', async () => {
        const hubCfg = loadOpenBaoClaimTokensConfig({ RUNTIME_OPENBAO_ADDR: ADDR, RUNTIME_OPENBAO_CA_FILE: CA, RUNTIME_OPENBAO_ROLE_ID_FILE: join(DIR!, 'hub-role-id'), RUNTIME_OPENBAO_SECRET_ID_FILE: join(DIR!, 'hub-secret-id') })!;
        let accessor = '';
        // The hub's own transport, watched for the accessor the mint answers (the claim token cannot look itself up).
        const send = async (method: string, path: string, token: string | undefined, body?: unknown) => {
            const r = await call(method, path, token, body);
            if (path === '/v1/auth/token/create/runtime-claim' && r.status === 200) accessor = r.body.auth.accessor;
            return { status: r.status, body: typeof r.body === 'string' ? r.body : JSON.stringify(r.body ?? {}) };
        };
        const token = await new OpenBaoClaimSecretTokens(hubCfg, Date.now, send).mint({ organizationId: 'org-admin-it', claimId: 'claim-admin-it', ttlSeconds: 600 });
        expect(accessor).not.toBe('');
        expect((await call('GET', '/v1/runtime-kv/data/orgs/org-admin-it/secrets/npm', token)).status).toBe(200);
        await admin('revoke-token-accessor', accessor);
        expect((await call('GET', '/v1/runtime-kv/data/orgs/org-admin-it/secrets/npm', token)).status).toBe(403);
    });
});
