import { execFileSync } from 'child_process';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import type { IncomingMessage, ServerResponse } from 'http';
import { createServer as createHttpsServer } from 'https';
import { createServer, type Server } from 'net';
import { tmpdir } from 'os';
import { join } from 'path';

import { RuntimeSecretVaultUnavailableError } from '../domain/secrets';
import { loadOpenBaoSecretVaultConfig, OpenBaoNotReachedError, OpenBaoSecretVault } from '../infrastructure/openbao-secret-vault.adapter';

// OpenBao down or refusing (docs/runtime/sandbox.md "Secrets: OpenBao"): the API answers 503, and the operator
// sees why in one JSON log line on stdout, with the operation and a fixed cause, never the value or a credential.
// Synthetic values only.
const VALUE = 'npm_synthetic_value_5be2a04c91';
const ROLE_ID = 'synthetic-role-id-3f1c';
const SECRET_ID = 'synthetic-secret-id-77ad';

describe('OpenBaoSecretVault when OpenBao is unavailable', () => {
    let dir: string;
    let closed: Server;
    let address: string;

    beforeAll(async () => {
        dir = mkdtempSync(join(tmpdir(), 'bao-vault-spec-'));
        writeFileSync(join(dir, 'role-id'), ROLE_ID, { mode: 0o600 });
        writeFileSync(join(dir, 'secret-id'), SECRET_ID, { mode: 0o600 });
        // A port that accepts and then closes every connection: the TLS handshake never completes.
        closed = createServer((s) => s.destroy());
        await new Promise<void>((r) => closed.listen(0, '127.0.0.1', r));
        address = `https://127.0.0.1:${(closed.address() as { port: number }).port}`;
    });
    afterAll(async () => {
        rmSync(dir, { recursive: true, force: true });
        await new Promise((r) => closed.close(r));
    });

    const vault = () => {
        const logger = { error: jest.fn(), warn: jest.fn(), log: jest.fn() };
        const v = new OpenBaoSecretVault({ address, mount: 'runtime-kv', roleIdFile: join(dir, 'role-id'), secretIdFile: join(dir, 'secret-id'), timeoutMs: 2_000, retryDelaysMs: [0] }, Date.now, logger);
        return { v, logger };
    };

    it.each([
        ['write', (v: OpenBaoSecretVault) => v.write('org-a', 'npm_token', { value: VALUE, hosts: ['npm.corp.example'] })],
        ['setHosts', (v: OpenBaoSecretVault) => v.setHosts('org-a', 'npm_token', ['npm.corp.example'])],
        ['delete', (v: OpenBaoSecretVault) => v.delete('org-a', 'npm_token')],
        ['writeEnvironment', (v: OpenBaoSecretVault) => v.writeEnvironment('org-a', 'env-1', '0b8f2d5e-8c1d-4f55-9a1e-3c2a6f0d9b11', 1, VALUE)],
    ])('%s fails with the store unavailable and logs the operation and a fixed cause', async (operation, call) => {
        const { v, logger } = vault();
        await expect(call(v)).rejects.toBeInstanceOf(RuntimeSecretVaultUnavailableError);
        expect(logger.error).toHaveBeenCalledTimes(1);
        expect(logger.error.mock.calls[0][0]).toMatchObject({
            message: 'runtime.secrets.vault_unavailable',
            metadata: { operation, organizationId: 'org-a', cause: 'unreachable' },
        });
        const logged = JSON.stringify(logger.error.mock.calls);
        for (const never of [VALUE, ROLE_ID, SECRET_ID]) expect(logged).not.toContain(never);
    });

    it('a credential file another user can read is refused, and the log says so without the path', async () => {
        writeFileSync(join(dir, 'open-secret-id'), SECRET_ID, { mode: 0o644 });
        const logger = { error: jest.fn(), warn: jest.fn(), log: jest.fn() };
        const v = new OpenBaoSecretVault({ address, mount: 'runtime-kv', roleIdFile: join(dir, 'role-id'), secretIdFile: join(dir, 'open-secret-id'), timeoutMs: 2_000, retryDelaysMs: [0] }, Date.now, logger);
        await expect(v.write('org-a', 'npm_token', { value: VALUE, hosts: ['npm.corp.example'] })).rejects.toBeInstanceOf(RuntimeSecretVaultUnavailableError);
        expect(logger.error.mock.calls[0][0]).toMatchObject({ metadata: { operation: 'write', cause: 'credential file refused' } });
        expect(JSON.stringify(logger.error.mock.calls)).not.toContain(dir);
    });
});

// An HA failover: until the standby takes the lock (up to its 15 s TTL) the address refuses connections, resets them
// or answers 5xx/429. Those are sent again after a short wait, within a bound. A write that may already have been
// applied is resent only when doing it twice is harmless: the environment credential write (check-and-set 0) is
// resent only when OpenBao never got it (no connection, 503, 429).
describe('OpenBaoSecretVault resends through a failover, within a bound', () => {
    let dir: string;
    beforeAll(() => {
        dir = mkdtempSync(join(tmpdir(), 'bao-vault-retry-'));
        writeFileSync(join(dir, 'role-id'), ROLE_ID, { mode: 0o600 });
        writeFileSync(join(dir, 'secret-id'), SECRET_ID, { mode: 0o600 });
    });
    afterAll(() => rmSync(dir, { recursive: true, force: true }));

    type Answer = { status: number; body?: string } | 'not_connected' | 'lost_after_send';
    const LOGIN = { status: 200, body: JSON.stringify({ auth: { client_token: 'synthetic-client-token', lease_duration: 3600 } }) };
    const scripted = (answers: Answer[]) => {
        const paths: string[] = [];
        const send = async (_method: string, path: string) => {
            paths.push(path);
            const next = answers.shift();
            if (!next) throw new Error('no scripted answer left');
            if (next === 'not_connected') throw new OpenBaoNotReachedError();
            if (next === 'lost_after_send') throw new RuntimeSecretVaultUnavailableError('unreachable');
            return { status: next.status, body: next.body ?? '' };
        };
        const logger = { error: jest.fn(), warn: jest.fn(), log: jest.fn() };
        const v = new OpenBaoSecretVault(
            { address: 'https://bao.example:8200', mount: 'runtime-kv', roleIdFile: join(dir, 'role-id'), secretIdFile: join(dir, 'secret-id'), timeoutMs: 1_000, retryDelaysMs: [0, 0, 0] },
            Date.now,
            logger,
            send,
        );
        return { v, paths, logger };
    };
    const write = (v: OpenBaoSecretVault) => v.write('org-a', 'npm_token', { value: VALUE, hosts: ['npm.corp.example'] });
    const writeEnvironment = (v: OpenBaoSecretVault) => v.writeEnvironment('org-a', 'env-1', '0b8f2d5e-8c1d-4f55-9a1e-3c2a6f0d9b11', 1, VALUE);

    it('no connection, a reset after sending, 503, 500 and 429 are sent again, and the write lands', async () => {
        const { v, paths, logger } = scripted(['not_connected', { status: 503 }, LOGIN, 'lost_after_send', { status: 500 }, { status: 429 }, { status: 204 }]);
        await expect(write(v)).resolves.toBeUndefined();
        expect(paths.filter((p) => p.endsWith('/approle/login'))).toHaveLength(3);
        expect(paths.filter((p) => p.includes('/secrets/'))).toHaveLength(4);
        expect(logger.error).not.toHaveBeenCalled();
    });

    it('gives up after the bound, with the store unavailable, logged once', async () => {
        const { v, paths, logger } = scripted(['not_connected', 'not_connected', 'not_connected', 'not_connected', 'not_connected']);
        await expect(write(v)).rejects.toBeInstanceOf(RuntimeSecretVaultUnavailableError);
        expect(paths).toHaveLength(4);
        expect(logger.error).toHaveBeenCalledTimes(1);
        expect(logger.error.mock.calls[0][0]).toMatchObject({ metadata: { operation: 'write', cause: 'unreachable' } });
    });

    it('a 4xx answer is the store refusing, not a failover: not sent again', async () => {
        const { v, paths } = scripted([LOGIN, { status: 400 }]);
        await expect(write(v)).rejects.toBeInstanceOf(RuntimeSecretVaultUnavailableError);
        expect(paths).toHaveLength(2);
    });

    it('the environment credential write is resent only when OpenBao never got it', async () => {
        const never = scripted([LOGIN, 'not_connected', { status: 503 }, { status: 429 }, { status: 200 }]);
        await expect(writeEnvironment(never.v)).resolves.toBeUndefined();
        expect(never.paths).toHaveLength(5);
        const lost = scripted([LOGIN, 'lost_after_send']);
        await expect(writeEnvironment(lost.v)).rejects.toBeInstanceOf(RuntimeSecretVaultUnavailableError);
        expect(lost.paths).toHaveLength(2);
        const failed = scripted([LOGIN, { status: 500 }]);
        await expect(writeEnvironment(failed.v)).rejects.toBeInstanceOf(RuntimeSecretVaultUnavailableError);
        expect(failed.paths).toHaveLength(2);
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

// Cloud's OpenBao is behind a public load balancer and answers only a client certificate of its client CA: the API
// presents API_RUNTIME_OPENBAO_CLIENT_CERT_FILE / _KEY_FILE, read again on each request, so a renewed pair is used at once.
(hasOpenssl ? describe : describe.skip)('OpenBaoSecretVault presents its client certificate', () => {
    let bao: Awaited<ReturnType<typeof mtlsServer>>;
    beforeAll(async () => {
        bao = await mtlsServer('api', (req, res) => {
            req.resume();
            if (req.url === '/v1/auth/approle/login') res.writeHead(200).end(JSON.stringify({ auth: { client_token: 'synthetic-client-token', lease_duration: 3600 } }));
            else res.writeHead(204).end();
        });
        writeFileSync(join(bao.dir, 'role-id'), ROLE_ID, { mode: 0o600 });
        writeFileSync(join(bao.dir, 'secret-id'), SECRET_ID, { mode: 0o600 });
    });
    afterAll(() => bao.close());

    const vault = (withPair: boolean) =>
        new OpenBaoSecretVault(
            {
                address: bao.address, mount: 'runtime-kv', ca: bao.serverCa, roleIdFile: join(bao.dir, 'role-id'), secretIdFile: join(bao.dir, 'secret-id'), timeoutMs: 2_000, retryDelaysMs: [0],
                ...(withPair ? { clientCertFile: bao.pair.cert, clientKeyFile: bao.pair.key } : {}),
            },
            Date.now,
            { error: jest.fn() },
        );
    const write = (v: OpenBaoSecretVault) => v.write('org-a', 'npm_token', { value: VALUE, hosts: ['npm.corp.example'] });

    it('no certificate, or one of another CA, is refused at the handshake; its own is accepted, and a renewed pair is used', async () => {
        await expect(write(vault(false))).rejects.toBeInstanceOf(RuntimeSecretVaultUnavailableError);
        bao.present('stranger');
        await expect(write(vault(true))).rejects.toBeInstanceOf(RuntimeSecretVaultUnavailableError);
        bao.present('api');
        const v = vault(true);
        await expect(write(v)).resolves.toBeUndefined();
        bao.present('stranger');
        await expect(write(v)).rejects.toBeInstanceOf(RuntimeSecretVaultUnavailableError);
        bao.present('api');
        await expect(write(v)).resolves.toBeUndefined();
    });

    it('API_RUNTIME_OPENBAO_CLIENT_CERT_FILE and _KEY_FILE go together and must load', () => {
        const base = { API_RUNTIME_OPENBAO_ADDR: bao.address, API_RUNTIME_OPENBAO_ROLE_ID_FILE: 'r', API_RUNTIME_OPENBAO_SECRET_ID_FILE: 's' };
        const cert = join(bao.dir, 'api.pem');
        const key = join(bao.dir, 'api.key');
        expect(loadOpenBaoSecretVaultConfig({ ...base, API_RUNTIME_OPENBAO_CLIENT_CERT_FILE: cert, API_RUNTIME_OPENBAO_CLIENT_KEY_FILE: key })).toMatchObject({ clientCertFile: cert, clientKeyFile: key });
        expect(() => loadOpenBaoSecretVaultConfig({ ...base, API_RUNTIME_OPENBAO_CLIENT_CERT_FILE: cert })).toThrow(/go together/);
        expect(() => loadOpenBaoSecretVaultConfig({ ...base, API_RUNTIME_OPENBAO_CLIENT_CERT_FILE: join(bao.dir, 'missing.pem'), API_RUNTIME_OPENBAO_CLIENT_KEY_FILE: key })).toThrow(/client certificate/);
    });
});
