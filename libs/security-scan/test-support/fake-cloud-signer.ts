import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import type { CloudSigner, PublicJwk } from '../infrastructure/cloud-signer';

/** OpenBao's transit stand-in for tests: one RSA key per connection, kept in memory. */
export function fakeCloudSigner(): CloudSigner & { ids(): string[] } {
    const keys = new Map<
        string,
        { publicKey: KeyObject; privateKey: KeyObject }
    >();
    const key = (id: string) => {
        const pair = keys.get(id);
        if (!pair) throw new Error('no key');
        return pair;
    };
    return {
        configured: true,
        ids: () => [...keys.keys()],
        async create(id) {
            keys.set(id, generateKeyPairSync('rsa', { modulusLength: 2048 }));
        },
        async jwt(id, claims) {
            const encode = (v: object) =>
                Buffer.from(JSON.stringify(v)).toString('base64url');
            const signed =
                encode({ alg: 'RS256', typ: 'JWT', kid: id + '.v1' }) +
                '.' +
                encode(claims);
            return (
                signed +
                '.' +
                sign(
                    'RSA-SHA256',
                    Buffer.from(signed),
                    key(id).privateKey,
                ).toString('base64url')
            );
        },
        async publicKeys(id) {
            const jwk = key(id).publicKey.export({ format: 'jwk' });
            return [
                {
                    kty: 'RSA',
                    n: jwk.n,
                    e: jwk.e,
                    kid: id + '.v1',
                    alg: 'RS256',
                    use: 'sig',
                } as PublicJwk,
            ];
        },
        async remove(id) {
            keys.delete(id);
        },
    };
}
