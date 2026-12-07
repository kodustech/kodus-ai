import { execFileSync } from 'child_process';
import { chmodSync, copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import type { IncomingMessage, ServerResponse } from 'http';
import { createServer as createHttpsServer } from 'https';
import { tmpdir } from 'os';
import { join } from 'path';

import { CLAIM_TOKEN_MAX_SECONDS, CLAIM_TOKEN_SLACK_SECONDS, ClaimSecretTokenError, ClaimSecretTokenNotReachedError, claimTokenTtlSeconds, loadOpenBaoClaimTokensConfig, OpenBaoClaimSecretTokens, orgReadPolicy } from './claim-secret-tokens';

const dir = mkdtempSync(join(tmpdir(), 'claim-tokens-'));
const file = (name: string, value: string, mode = 0o600) => {
    const p = join(dir, name);
    writeFileSync(p, `${value}\n`);
    chmodSync(p, mode);
    return p;
};
const roleIdFile = file('hub-role-id', 'synthetic-role-id');
const secretIdFile = file('hub-secret-id', 'synthetic-secret-id');
const config = { address: 'https://runtime-openbao:8200', mount: 'runtime-kv', roleIdFile, secretIdFile, timeoutMs: 1000 };

interface Call {
    method: string;
    path: string;
    token?: string;
    body?: any;
}

/** A fake OpenBao that answers the three calls the hub makes. */
function fakeBao(over: (c: Call) => { status: number; body?: unknown } | undefined = () => undefined) {
    const calls: Call[] = [];
    let n = 0;
    const send = async (method: string, path: string, token?: string, body?: unknown) => {
        const call = { method, path, token, body } as Call;
        calls.push(call);
        const custom = over(call);
        if (custom) return { status: custom.status, body: JSON.stringify(custom.body ?? {}) };
        if (path === '/v1/auth/approle/login') return { status: 200, body: JSON.stringify({ auth: { client_token: 'hub-session-token', lease_duration: 3600 } }) };
        if (path.startsWith('/v1/sys/policies/acl/')) return { status: 204, body: '' };
        if (path === '/v1/auth/token/create/runtime-claim') return { status: 200, body: JSON.stringify({ auth: { client_token: `s.claimToken${++n}00000000000`, accessor: `accessor-${n}`, lease_duration: 3600 } }) };
        if (path === '/v1/auth/token/revoke-accessor') return { status: 204, body: '' };
        return { status: 404, body: '{}' };
    };
    return { calls, send };
}

describe('claim secret tokens', () => {
    it('writes the org policy once and creates a non-renewable token of that policy alone, with the ttl asked', async () => {
        const bao = fakeBao();
        let t = 1_000;
        const tokens = new OpenBaoClaimSecretTokens(config, () => t, bao.send);
        const token = await tokens.mint({ organizationId: 'org-a', claimId: 'claim-1', ttlSeconds: 7500 });
        expect(token).toMatch(/^s\.claimToken1/);
        const policyWrite = bao.calls.find((c) => c.path === '/v1/sys/policies/acl/runtime-org-org-a')!;
        expect(policyWrite.method).toBe('PUT');
        expect(policyWrite.token).toBe('hub-session-token');
        expect(policyWrite.body.policy).toBe(orgReadPolicy('runtime-kv', 'org-a'));
        expect(policyWrite.body.policy).toBe('path "runtime-kv/data/orgs/org-a/secrets/+" {\n  capabilities = ["read"]\n}\n');
        const create = bao.calls.find((c) => c.path === '/v1/auth/token/create/runtime-claim')!;
        expect(create.body).toMatchObject({ policies: ['runtime-org-org-a'], ttl: '7500s', explicit_max_ttl: '7500s', no_default_policy: true, renewable: false });
        // A second claim of the same org reuses the policy and the hub's session.
        t += 1_000;
        await tokens.mint({ organizationId: 'org-a', claimId: 'claim-2', ttlSeconds: 600 });
        expect(bao.calls.filter((c) => c.path.startsWith('/v1/sys/policies/acl/'))).toHaveLength(1);
        expect(bao.calls.filter((c) => c.path === '/v1/auth/approle/login')).toHaveLength(1);
        // After ten minutes the policy is written again (the store may have been re-initialized).
        t += 11 * 60_000;
        await tokens.mint({ organizationId: 'org-a', claimId: 'claim-3', ttlSeconds: 600 });
        expect(bao.calls.filter((c) => c.path.startsWith('/v1/sys/policies/acl/'))).toHaveLength(2);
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

    it('a revoke that fails is reported without the token and the claim keeps nothing to retry with', async () => {
        const bao = fakeBao((c) => (c.path === '/v1/auth/token/revoke-accessor' ? { status: 500 } : undefined));
        const tokens = new OpenBaoClaimSecretTokens(config, () => 0, bao.send);
        await tokens.mint({ organizationId: 'org-a', claimId: 'claim-1', ttlSeconds: 600 });
        await expect(tokens.revoke('claim-1')).rejects.toMatchObject({ code: 'revoke_failed_1' });
    });

    it("logs in again once when the hub's own token was refused", async () => {
        let refused = false;
        const bao = fakeBao((c) => {
            if (c.path.startsWith('/v1/sys/policies/acl/') && !refused) {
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
            address: 'https://runtime-openbao:8200', mount: 'runtime-kv', roleIdFile: 'r', secretIdFile: 's', timeoutMs: 5000,
        });
    });
});

// A restart or an HA failover (the Postgres lock's 15 s TTL): the hub sends again, within a bound, a request OpenBao
// never got (no connection, 503 sealed or standby, 429). Anything else is not resent: a token create that may have
// landed would leave a second token no claim knows to revoke.
describe('claim secret tokens through a failover', () => {
    const scripted = (answers: Array<'not_reached' | 'lost' | number>) => {
        const bao = fakeBao();
        const paths: string[] = [];
        const send = async (method: string, path: string, token?: string, body?: unknown) => {
            paths.push(path);
            const next = answers.shift();
            if (next === 'not_reached') throw new ClaimSecretTokenNotReachedError();
            if (next === 'lost') throw new ClaimSecretTokenError('unreachable');
            if (typeof next === 'number') return { status: next, body: '{}' };
            return bao.send(method, path, token, body);
        };
        return { paths, tokens: new OpenBaoClaimSecretTokens({ ...config, retryDelaysMs: [0, 0, 0] }, Date.now, send) };
    };

    it('no connection, 503 and 429 are sent again, and the token is minted', async () => {
        const { paths, tokens } = scripted(['not_reached', 503, 'skip' as never, 429, 'skip' as never, 'not_reached']);
        await expect(tokens.mint({ organizationId: 'org-a', claimId: 'claim-1', ttlSeconds: 600 })).resolves.toMatch(/^s\.claimToken/);
        expect(paths.filter((p) => p === '/v1/auth/approle/login')).toHaveLength(3);
        expect(paths.filter((p) => p === '/v1/sys/policies/acl/runtime-org-org-a')).toHaveLength(2);
        expect(paths.filter((p) => p === '/v1/auth/token/create/runtime-claim')).toHaveLength(2);
    });

    it('gives up after the bound with the code unreachable', async () => {
        const { paths, tokens } = scripted(['not_reached', 'not_reached', 'not_reached', 'not_reached', 'not_reached']);
        await expect(tokens.mint({ organizationId: 'org-a', claimId: 'claim-1', ttlSeconds: 600 })).rejects.toMatchObject({ code: 'unreachable' });
        expect(paths).toHaveLength(4);
    });

    it('a token create that may have landed (lost after sending, 500) is not sent again', async () => {
        for (const answer of ['lost', 500] as const) {
            const { paths, tokens } = scripted(['skip' as never, 'skip' as never, answer]);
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
    const server = createHttpsServer(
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
            else if (req.url === '/v1/auth/token/create/runtime-claim') res.writeHead(200).end(JSON.stringify({ auth: { client_token: `s.claimToken${++n}00000000000`, accessor: `accessor-${n}`, lease_duration: 3600 } }));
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
