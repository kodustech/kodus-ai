import { createPublicKey, randomUUID, verify } from 'node:crypto';
import {
    loadOpenBaoSecretVaultConfig,
    OpenBaoSecretVault,
} from '@libs/runtime/api/infrastructure/openbao-secret-vault.adapter';
import { createCloudSigner } from './cloud-signer';

/**
 * Against a real OpenBao with docker/openbao/policies/kodus-deep-scan.hcl and
 * the kodus-deep-scan AppRole (opt-in: API_DEEP_SCAN_OPENBAO_ADDR and its
 * _CA_FILE, _ROLE_ID_FILE, _SECRET_ID_FILE set, as scripts/runtime/dev-openbao.sh
 * writes them). It proves the transit calls and the policy, not a stand-in.
 */
const env = process.env;
const enabled = !!env.API_DEEP_SCAN_OPENBAO_ADDR;
const run = enabled ? describe : describe.skip;

const decode = (part: string) =>
    JSON.parse(Buffer.from(part, 'base64url').toString());
const verifies = (token: string, jwk: JsonWebKey) => {
    const [header, body, signature] = token.split('.');
    return verify(
        'RSA-SHA256',
        Buffer.from(header + '.' + body),
        createPublicKey({ format: 'jwk', key: jwk as never }),
        Buffer.from(signature, 'base64url'),
    );
};

run('OpenBao cloud signer', () => {
    const id = () => 'c_' + randomUUID().replaceAll('-', '');
    const vault = () =>
        new OpenBaoSecretVault(
            loadOpenBaoSecretVaultConfig(env, 'API_DEEP_SCAN_OPENBAO')!,
        );

    it('signs RS256 assertions a provider verifies with the published key, and never exposes the private key', async () => {
        const signer = createCloudSigner(env);
        const connection = id();
        await signer.create(connection);
        try {
            const keys = await signer.publicKeys(connection);
            expect(keys).toHaveLength(1);
            expect(keys[0]).toMatchObject({
                kty: 'RSA',
                alg: 'RS256',
                use: 'sig',
                kid: connection + '.v1',
            });
            expect(keys[0]).not.toHaveProperty('d');
            const token = await signer.jwt(connection, {
                sub: connection,
                aud: 'sts.amazonaws.com',
            });
            expect(decode(token.split('.')[0])).toEqual({
                alg: 'RS256',
                typ: 'JWT',
                kid: connection + '.v1',
            });
            expect(decode(token.split('.')[1])).toEqual({
                sub: connection,
                aud: 'sts.amazonaws.com',
            });
            expect(verifies(token, keys[0])).toBe(true);
            // The key is not exportable, and the AppRole has no export path either.
            const exported = await vault().request(
                'GET',
                `/v1/deep-scan-transit/export/signing-key/cloud-${connection}`,
            );
            expect(exported.status).toBe(403);
            const backup = await vault().request(
                'GET',
                `/v1/deep-scan-transit/backup/cloud-${connection}`,
            );
            expect(backup.status).toBe(403);
        } finally {
            await signer.remove(connection);
        }
    });

    it('keeps verifying assertions signed before a rotation, and signs with the newest version after it', async () => {
        const connection = id();
        const before = createCloudSigner(env);
        await before.create(connection);
        try {
            const old = await before.jwt(connection, { sub: connection });
            const rotated = await vault().request(
                'POST',
                `/v1/deep-scan-transit/keys/cloud-${connection}/rotate`,
            );
            expect([200, 204]).toContain(rotated.status);
            const after = createCloudSigner(env);
            const keys = await after.publicKeys(connection);
            expect(keys.map((k) => k.kid).sort()).toEqual([
                connection + '.v1',
                connection + '.v2',
            ]);
            const fresh = await after.jwt(connection, { sub: connection });
            expect(decode(fresh.split('.')[0]).kid).toBe(connection + '.v2');
            const byKid = (token: string) =>
                keys.find((k) => k.kid === decode(token.split('.')[0]).kid)!;
            expect(verifies(old, byKid(old))).toBe(true);
            expect(verifies(fresh, byKid(fresh))).toBe(true);
        } finally {
            await createCloudSigner(env).remove(connection);
        }
    });

    it('destroys the key on remove, and the AppRole reaches no key outside cloud connections', async () => {
        const signer = createCloudSigner(env);
        const connection = id();
        await signer.create(connection);
        await signer.remove(connection);
        await expect(
            createCloudSigner(env).publicKeys(connection),
        ).rejects.toThrow();
        await expect(signer.jwt(connection, {})).rejects.toThrow();
        // Removing again is not an error.
        await signer.remove(connection);
        const other = await vault().request(
            'POST',
            '/v1/deep-scan-transit/keys/other-key',
            { type: 'rsa-2048' },
        );
        expect(other.status).toBe(403);
        const kv = await vault().request(
            'GET',
            '/v1/runtime-kv/data/orgs/x/secrets/y',
        );
        expect(kv.status).toBe(403);
    });
});
