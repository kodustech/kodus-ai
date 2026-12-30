import { randomUUID } from 'node:crypto';
import { ServiceUnavailableException } from '@nestjs/common';
import type { CloudConfig } from '../domain/cloud-connection';
import type { CloudSigner } from '../infrastructure/cloud-signer';

/** Kodus's own address is not public HTTPS: same 503 as before, nameable apart from AWS errors. */
export class CloudIssuerAddressError extends ServiceUnavailableException {}

/**
 * The OIDC issuer of one connection, derived from the dashboard's public URL
 * on every use and never read from the database: a stored value could point
 * discovery, and so the providers' key fetch, somewhere else.
 */
export function issuerFor(id: string) {
    const base = process.env.API_FRONTEND_URL;
    if (!base || !URL.canParse(base) || new URL(base).protocol !== 'https:')
        throw new CloudIssuerAddressError(
            'Cloud setup requires a public HTTPS dashboard.',
        );
    return new URL(base).origin + '/api/proxy/api/cloud-identity/' + id;
}

export function audience(config: CloudConfig) {
    if (config.provider === 'gcp') return 'https:' + config.audience;
    return config.provider === 'aws'
        ? 'sts.amazonaws.com'
        : 'api://AzureADTokenExchange';
}

/** A five-minute assertion for this connection, signed in OpenBao. */
export function assertion(
    id: string,
    config: CloudConfig,
    signer: CloudSigner,
) {
    const now = Math.floor(Date.now() / 1000);
    return signer.jwt(id, {
        iss: issuerFor(id),
        sub: id,
        aud: audience(config),
        iat: now,
        nbf: now - 30,
        exp: now + 300,
        jti: randomUUID(),
    });
}
