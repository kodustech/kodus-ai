import {
    createPrivateKey,
    generateKeyPair,
    hkdfSync,
    randomUUID,
    sign,
} from 'node:crypto';
import { promisify } from 'node:util';
import { ServiceUnavailableException } from '@nestjs/common';
import type { CloudConfig } from '../domain/cloud-connection';

function passphrase(id: string) {
    const key = process.env.API_CRYPTO_KEY;
    if (!key || !/^[0-9a-f]{64}$/i.test(key))
        throw new ServiceUnavailableException('Cloud signing is unavailable.');
    return Buffer.from(
        hkdfSync(
            'sha256',
            Buffer.from(key, 'hex'),
            id,
            'kodus/cloud/oidc/v1',
            32,
        ),
    );
}

export async function newIdentity(id: string) {
    const base = process.env.API_FRONTEND_URL;
    if (!base || !URL.canParse(base) || new URL(base).protocol !== 'https:')
        throw new ServiceUnavailableException(
            'Cloud setup requires a public HTTPS dashboard.',
        );
    const issuer = new URL(base).origin + '/api/proxy/api/cloud-identity/' + id;
    const { publicKey, privateKey } = await promisify(generateKeyPair)('rsa', {
        modulusLength: 2048,
    });
    const jwk = {
        ...publicKey.export({ format: 'jwk' }),
        kid: randomUUID(),
        alg: 'RS256',
        use: 'sig',
    };
    const encrypted = privateKey
        .export({
            format: 'pem',
            type: 'pkcs8',
            cipher: 'aes-256-cbc',
            passphrase: passphrase(id),
        })
        .toString();
    return { issuer, jwk, encrypted };
}
export type Identity = Awaited<ReturnType<typeof newIdentity>>;
export function audience(config: CloudConfig) {
    if (config.provider === 'gcp') return 'https:' + config.audience;
    return config.provider === 'aws'
        ? 'sts.amazonaws.com'
        : 'api://AzureADTokenExchange';
}
export function assertion(id: string, identity: Identity, config: CloudConfig) {
    const now = Math.floor(Date.now() / 1000);
    const encode = (v: object) =>
        Buffer.from(JSON.stringify(v)).toString('base64url');
    const payload =
        encode({ alg: 'RS256', typ: 'JWT', kid: identity.jwk.kid }) +
        '.' +
        encode({
            iss: identity.issuer,
            sub: id,
            aud: audience(config),
            iat: now,
            nbf: now - 30,
            exp: now + 300,
            jti: randomUUID(),
        });
    const key = createPrivateKey({
        key: identity.encrypted,
        passphrase: passphrase(id),
    });
    return (
        payload +
        '.' +
        sign('RSA-SHA256', Buffer.from(payload), key).toString('base64url')
    );
}
