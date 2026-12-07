import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { createServer, type Server } from 'net';
import { tmpdir } from 'os';
import { join } from 'path';

import { RuntimeSecretVaultUnavailableError } from '../domain/secrets';
import { OpenBaoSecretVault } from '../infrastructure/openbao-secret-vault.adapter';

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
        const v = new OpenBaoSecretVault({ address, mount: 'runtime-kv', roleIdFile: join(dir, 'role-id'), secretIdFile: join(dir, 'secret-id'), timeoutMs: 2_000 }, Date.now, logger);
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
        const v = new OpenBaoSecretVault({ address, mount: 'runtime-kv', roleIdFile: join(dir, 'role-id'), secretIdFile: join(dir, 'open-secret-id'), timeoutMs: 2_000 }, Date.now, logger);
        await expect(v.write('org-a', 'npm_token', { value: VALUE, hosts: ['npm.corp.example'] })).rejects.toBeInstanceOf(RuntimeSecretVaultUnavailableError);
        expect(logger.error.mock.calls[0][0]).toMatchObject({ metadata: { operation: 'write', cause: 'credential file refused' } });
        expect(JSON.stringify(logger.error.mock.calls)).not.toContain(dir);
    });
});
