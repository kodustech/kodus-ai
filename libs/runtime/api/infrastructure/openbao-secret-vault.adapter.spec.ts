import { execFileSync } from 'child_process';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'fs';
import { createServer, type Server } from 'https';
import type { AddressInfo } from 'net';
import { tmpdir } from 'os';
import { join } from 'path';
import type { TLSSocket } from 'tls';

import { loadOpenBaoSecretVaultConfig, OpenBaoSecretVault } from './openbao-secret-vault.adapter';

const dir = mkdtempSync(join(tmpdir(), 'openbao-vault-'));
const file = (name: string, value: string) => {
    const p = join(dir, name);
    writeFileSync(p, `${value}\n`);
    chmodSync(p, 0o600);
    return p;
};
/** A self-signed P-256 certificate for `cn` (SAN = cn), written as PEM files. */
const selfSigned = (cn: string) => {
    const key = join(dir, `${cn}.key`);
    const cert = join(dir, `${cn}.pem`);
    execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-keyout', key, '-out', cert, '-days', '1', '-subj', `/CN=${cn}`, '-addext', `subjectAltName=DNS:${cn}`], { stdio: 'ignore' });
    chmodSync(key, 0o600);
    return { cert, key, certPem: readFileSync(cert, 'utf8'), keyPem: readFileSync(key, 'utf8') };
};

describe('the API presents its client certificate to OpenBao (mTLS, client_cert_required)', () => {
    const roleIdFile = file('api-role-id', 'synthetic-role-id');
    const secretIdFile = file('api-secret-id', 'synthetic-secret-id');
    const server = selfSigned('localhost');
    const client = selfSigned('kodus-api-openbao-client');
    let bao: Server;
    let origin = '';
    const peers: string[] = [];

    beforeAll(async () => {
        // Like the prod listener: a client without a certificate from the client CA does not finish the handshake.
        bao = createServer({ cert: server.certPem, key: server.keyPem, ca: client.certPem, requestCert: true, rejectUnauthorized: true }, (req, res) => {
            peers.push((req.socket as TLSSocket).getPeerCertificate().subject?.CN ?? '');
            if (req.url === '/v1/auth/approle/login') return void res.writeHead(200).end(JSON.stringify({ auth: { client_token: 'api-session-token', lease_duration: 3600 } }));
            res.writeHead(204).end();
        });
        await new Promise<void>((resolve) => bao.listen(0, '127.0.0.1', resolve));
        origin = `https://localhost:${(bao.address() as AddressInfo).port}`;
    });
    afterAll(() => new Promise<void>((resolve) => bao.close(() => resolve())));

    const env = (extra: Record<string, string> = {}) => ({
        API_RUNTIME_OPENBAO_ADDR: origin, API_RUNTIME_OPENBAO_ROLE_ID_FILE: roleIdFile, API_RUNTIME_OPENBAO_SECRET_ID_FILE: secretIdFile, API_RUNTIME_OPENBAO_CA_FILE: server.cert, ...extra,
    });

    it('takes the client certificate and key files, both or neither (read again on each request)', () => {
        expect(loadOpenBaoSecretVaultConfig(env())).not.toHaveProperty('clientCertFile');
        const cfg = loadOpenBaoSecretVaultConfig(env({ API_RUNTIME_OPENBAO_CLIENT_CERT_FILE: client.cert, API_RUNTIME_OPENBAO_CLIENT_KEY_FILE: client.key }));
        expect(cfg?.clientCertFile).toBe(client.cert);
        expect(cfg?.clientKeyFile).toBe(client.key);
        expect(() => loadOpenBaoSecretVaultConfig(env({ API_RUNTIME_OPENBAO_CLIENT_CERT_FILE: client.cert }))).toThrow('API_RUNTIME_OPENBAO_CLIENT_CERT_FILE and API_RUNTIME_OPENBAO_CLIENT_KEY_FILE');
        expect(() => loadOpenBaoSecretVaultConfig(env({ API_RUNTIME_OPENBAO_CLIENT_KEY_FILE: client.key }))).toThrow('API_RUNTIME_OPENBAO_CLIENT_CERT_FILE and API_RUNTIME_OPENBAO_CLIENT_KEY_FILE');
    });

    it('presents the certificate on every call, and without one the store refuses the handshake', async () => {
        const withCert = new OpenBaoSecretVault(loadOpenBaoSecretVaultConfig(env({ API_RUNTIME_OPENBAO_CLIENT_CERT_FILE: client.cert, API_RUNTIME_OPENBAO_CLIENT_KEY_FILE: client.key }))!);
        await withCert.delete('org-1', 'secret-1');
        expect(peers).toEqual(['kodus-api-openbao-client', 'kodus-api-openbao-client']);

        const without = new OpenBaoSecretVault({ ...loadOpenBaoSecretVaultConfig(env())!, retryDelaysMs: [0] });
        await expect(without.delete('org-1', 'secret-1')).rejects.toThrow('unreachable');
    });
});
