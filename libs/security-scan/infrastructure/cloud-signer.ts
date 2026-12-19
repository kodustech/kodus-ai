import { createPublicKey } from 'node:crypto';
import { createLogger } from '@libs/core/log/logger';
import {
    loadOpenBaoSecretVaultConfig,
    OpenBaoSecretVault,
    type BaoResponse,
} from '@libs/runtime/api/infrastructure/openbao-secret-vault.adapter';

export const CLOUD_SIGNER_TOKEN = Symbol('CLOUD_SIGNER_TOKEN');

/** A fixed cause, never backend text: the API answers 503 with its own message. */
export class CloudSignerUnavailableError extends Error {}

export type PublicJwk = JsonWebKey & { kid: string; alg: 'RS256'; use: 'sig' };

/**
 * Signs the OIDC assertions a cloud connection presents to AWS, Google Cloud
 * and Azure. The private key of each connection lives in OpenBao's transit
 * engine and never leaves it: Kodus holds no key material, in Mongo or in
 * memory, and publishes the public half from OpenBao itself.
 */
export interface CloudSigner {
    readonly configured: boolean;
    /** A new non-exportable signing key for this connection. */
    create(id: string): Promise<void>;
    /** A JWT (RS256) over these claims, under the connection's current key version. */
    jwt(id: string, claims: Record<string, unknown>): Promise<string>;
    /** The public keys a provider verifies with: every version still allowed to verify. */
    publicKeys(id: string): Promise<PublicJwk[]>;
    /** Destroys the connection's key, every version. */
    remove(id: string): Promise<void>;
}

const CONNECTION_ID = /^c_[a-f0-9]{32}$/;
const CACHE_MS = 5 * 60_000;

type Request = (
    method: string,
    path: string,
    body?: unknown,
    idempotent?: boolean,
) => Promise<BaoResponse>;

type Logger = {
    error(args: {
        message: string;
        context: string;
        metadata?: Record<string, unknown>;
    }): void;
};

export class OpenBaoCloudSigner implements CloudSigner {
    readonly configured = true;
    private readonly keys = new Map<
        string,
        { at: number; latest: number; jwks: PublicJwk[] }
    >();

    constructor(
        private readonly request: Request,
        private readonly mount: string,
        private readonly now: () => number = Date.now,
        private readonly logger: Logger = createLogger(OpenBaoCloudSigner.name),
    ) {
        if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(mount))
            throw new Error(
                'API_DEEP_SCAN_OPENBAO_TRANSIT_MOUNT is not a mount name',
            );
    }

    create(id: string) {
        return this.logged('create', id, async () => {
            const res = await this.request('POST', this.path('keys', id), {
                type: 'rsa-2048',
                exportable: false,
                allow_plaintext_backup: false,
            });
            if (res.status !== 200 && res.status !== 204)
                throw new CloudSignerUnavailableError(
                    `create answered ${res.status}`,
                );
        });
    }

    jwt(id: string, claims: Record<string, unknown>) {
        return this.logged('sign', id, async () => {
            const { latest } = await this.read(id);
            const kid = kidOf(id, latest);
            const encode = (v: object) =>
                Buffer.from(JSON.stringify(v)).toString('base64url');
            const signed =
                encode({ alg: 'RS256', typ: 'JWT', kid }) +
                '.' +
                encode(claims);
            const res = await this.request(
                'POST',
                this.path('sign', id) + '/sha2-256',
                {
                    input: Buffer.from(signed).toString('base64'),
                    signature_algorithm: 'pkcs1v15',
                    key_version: latest,
                },
            );
            if (res.status !== 200)
                throw new CloudSignerUnavailableError(
                    `sign answered ${res.status}`,
                );
            const signature = parse(res.body)?.data?.signature;
            const match =
                typeof signature === 'string' &&
                /^vault:v(\d+):([A-Za-z0-9+/]+={0,2})$/.exec(signature);
            if (!match || Number(match[1]) !== latest)
                throw new CloudSignerUnavailableError('sign malformed');
            return (
                signed +
                '.' +
                Buffer.from(match[2], 'base64').toString('base64url')
            );
        });
    }

    publicKeys(id: string) {
        return this.logged('read', id, async () => (await this.read(id)).jwks);
    }

    remove(id: string) {
        return this.logged('remove', id, async () => {
            this.keys.delete(id);
            // Transit refuses to delete a key until its config allows it.
            const allow = await this.request(
                'POST',
                this.path('keys', id) + '/config',
                { deletion_allowed: true },
            );
            // A key already gone answers 400 here (OpenBao 2.7): a read tells "gone" from a refusal.
            if (allow.status === 400 || allow.status === 404) {
                const read = await this.request('GET', this.path('keys', id));
                if (read.status === 404) return;
            }
            if (allow.status !== 200 && allow.status !== 204)
                throw new CloudSignerUnavailableError(
                    `config answered ${allow.status}`,
                );
            const res = await this.request('DELETE', this.path('keys', id));
            if (res.status !== 200 && res.status !== 204 && res.status !== 404)
                throw new CloudSignerUnavailableError(
                    `delete answered ${res.status}`,
                );
        });
    }

    private async read(id: string) {
        const cached = this.keys.get(id);
        if (cached && this.now() - cached.at < CACHE_MS) return cached;
        const res = await this.request('GET', this.path('keys', id));
        if (res.status !== 200)
            throw new CloudSignerUnavailableError(
                `read answered ${res.status}`,
            );
        const data = parse(res.body)?.data;
        const latest = data?.latest_version;
        const oldest = data?.min_decryption_version ?? 1;
        if (
            data?.type !== 'rsa-2048' ||
            data?.exportable !== false ||
            !Number.isInteger(latest) ||
            !Number.isInteger(oldest) ||
            !data?.keys ||
            typeof data.keys !== 'object'
        )
            throw new CloudSignerUnavailableError('read malformed');
        const jwks: PublicJwk[] = [];
        for (const [version, key] of Object.entries(
            data.keys as Record<string, { public_key?: unknown }>,
        )) {
            const n = Number(version);
            if (!Number.isInteger(n) || n < oldest) continue;
            if (typeof key?.public_key !== 'string')
                throw new CloudSignerUnavailableError('read malformed');
            const jwk = createPublicKey(key.public_key).export({
                format: 'jwk',
            });
            if (jwk.kty !== 'RSA')
                throw new CloudSignerUnavailableError('read malformed');
            jwks.push({
                kty: jwk.kty,
                n: jwk.n,
                e: jwk.e,
                kid: kidOf(id, n),
                alg: 'RS256',
                use: 'sig',
            });
        }
        if (!jwks.some((k) => k.kid === kidOf(id, latest)))
            throw new CloudSignerUnavailableError('read malformed');
        const entry = { at: this.now(), latest, jwks };
        this.keys.set(id, entry);
        return entry;
    }

    private path(kind: 'keys' | 'sign', id: string) {
        if (!CONNECTION_ID.test(id))
            throw new CloudSignerUnavailableError('id refused');
        return `/v1/${this.mount}/${kind}/cloud-${id}`;
    }

    private async logged<T>(
        operation: string,
        id: string,
        fn: () => Promise<T>,
    ) {
        try {
            return await fn();
        } catch (e) {
            const cause =
                e instanceof CloudSignerUnavailableError
                    ? e.message
                    : e instanceof Error && e.name !== 'Error'
                      ? e.name
                      : 'vault unavailable';
            this.logger.error({
                message: 'deep_scan.cloud_signer.unavailable',
                context: OpenBaoCloudSigner.name,
                metadata: { operation, connectionId: id, cause },
            });
            throw new CloudSignerUnavailableError(cause);
        }
    }
}

/** No store configured: cloud connections cannot be created or used. */
export class UnconfiguredCloudSigner implements CloudSigner {
    readonly configured = false;
    async create(): Promise<void> {
        throw new CloudSignerUnavailableError('not configured');
    }
    async jwt(): Promise<string> {
        throw new CloudSignerUnavailableError('not configured');
    }
    async publicKeys(): Promise<PublicJwk[]> {
        throw new CloudSignerUnavailableError('not configured');
    }
    async remove(): Promise<void> {
        throw new CloudSignerUnavailableError('not configured');
    }
}

/** API_DEEP_SCAN_OPENBAO_*: its own AppRole (kodus-deep-scan), which only signs with transit keys. */
export function createCloudSigner(
    env: NodeJS.ProcessEnv = process.env,
): CloudSigner {
    const config = loadOpenBaoSecretVaultConfig(env, 'API_DEEP_SCAN_OPENBAO');
    if (!config) return new UnconfiguredCloudSigner();
    const vault = new OpenBaoSecretVault(config);
    return new OpenBaoCloudSigner(
        (method, path, body, idempotent) =>
            vault.request(method, path, body, idempotent),
        env.API_DEEP_SCAN_OPENBAO_TRANSIT_MOUNT?.trim() || 'deep-scan-transit',
    );
}

function kidOf(id: string, version: number) {
    return id + '.v' + version;
}

function parse(body: string): any {
    try {
        return JSON.parse(body);
    } catch {
        return undefined;
    }
}
