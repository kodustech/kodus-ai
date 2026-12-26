import { readFileSync, statSync } from 'fs';
import { request as httpsRequest } from 'https';

import { createLogger } from '@libs/core/log/logger';

import { RuntimeSecretVaultUnavailableError, type RuntimeSecretVaultPort } from '../domain/secrets';

/**
 * The API's side of OpenBao (docker/openbao): an AppRole whose policy can
 * create, update, patch and delete org secrets under
 * <mount>/data/orgs/<org>/secrets/<id>, create and destroy environment
 * credentials under <mount>/data/runtime/<org>/<env>/<ref>-v<N> (and list
 * their names, to purge an org), and read none. Requests carry no
 * value in a URL, and no backend text crosses back: a failure is a fixed
 * RuntimeSecretVaultUnavailableError, logged once (JSON, stdout) as
 * runtime.secrets.vault_unavailable with the operation and that fixed cause.
 */
export interface OpenBaoSecretVaultConfig {
    /** https origin, e.g. https://runtime-openbao:8200. */
    address: string;
    mount: string;
    /** PEM of the CA that signs OpenBao's certificate; undefined: the system roots. */
    ca?: string;
    roleIdFile: string;
    secretIdFile: string;
    timeoutMs: number;
    /**
     * Waits before sending a request again through a restart or an HA failover: a connection error, 5xx or 429.
     * Their sum covers the Postgres HA lock's 15 s TTL. Default RETRY_DELAYS_MS.
     */
    retryDelaysMs?: readonly number[];
    /**
     * The client certificate and key presented to an OpenBao that requires one (client_cert_required: prod, Cloud
     * behind a public load balancer). Read on each request, so a renewed pair is used at once. Both or neither.
     */
    clientCertFile?: string;
    clientKeyFile?: string;
}

/** 0.25 + 0.5 + 1 + 2 + 4 + 8 s: about 16 s, past the HA lock TTL, then the store is unavailable. */
export const RETRY_DELAYS_MS: readonly number[] = [250, 500, 1_000, 2_000, 4_000, 8_000];

/** The request never left: no TLS connection opened (refused, reset or timed out while connecting). Safe to send again. */
export class OpenBaoNotReachedError extends RuntimeSecretVaultUnavailableError {
    constructor() {
        super('unreachable');
    }
}

/**
 * API_RUNTIME_OPENBAO_* (or another prefix: Deep Scan reads API_DEEP_SCAN_OPENBAO_* with its own AppRole); undefined
 * when the address is not set (the screen says no store is configured).
 */
export function loadOpenBaoSecretVaultConfig(env: NodeJS.ProcessEnv = process.env, prefix = 'API_RUNTIME_OPENBAO'): OpenBaoSecretVaultConfig | undefined {
    const read = (name: string) => env[`${prefix}_${name}`]?.trim();
    const address = read('ADDR');
    if (!address) return undefined;
    const url = new URL(address);
    if (url.protocol !== 'https:' || url.pathname.replace(/\/$/, '') !== '' || url.search || url.username || url.password) {
        throw new Error(`${prefix}_ADDR must be an https origin`);
    }
    const roleIdFile = read('ROLE_ID_FILE');
    const secretIdFile = read('SECRET_ID_FILE');
    if (!roleIdFile || !secretIdFile) throw new Error(`${prefix}_ROLE_ID_FILE and ${prefix}_SECRET_ID_FILE are required with ${prefix}_ADDR`);
    const mount = read('MOUNT') || 'runtime-kv';
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(mount)) throw new Error(`${prefix}_MOUNT is not a mount name`);
    const caFile = read('CA_FILE');
    const clientCertFile = read('CLIENT_CERT_FILE');
    const clientKeyFile = read('CLIENT_KEY_FILE');
    if (!clientCertFile !== !clientKeyFile) throw new Error(`${prefix}_CLIENT_CERT_FILE and ${prefix}_CLIENT_KEY_FILE go together`);
    if (clientCertFile && clientKeyFile) readClientPair(clientCertFile, clientKeyFile);
    return {
        address: url.origin,
        mount,
        ...(caFile ? { ca: readFileSync(caFile, 'utf8') } : {}),
        roleIdFile,
        secretIdFile,
        timeoutMs: 5_000,
        ...(clientCertFile && clientKeyFile ? { clientCertFile, clientKeyFile } : {}),
    };
}

/** The client pair, as files hold it now; a pair that does not read is a configuration error, never a log of its path. */
function readClientPair(certFile: string, keyFile: string): { cert: Buffer; key: Buffer } {
    try {
        return { cert: readFileSync(certFile), key: readFileSync(keyFile) };
    } catch {
        throw new RuntimeSecretVaultUnavailableError('client certificate refused');
    }
}

const ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,95}$/;

/** A file the installer wrote for this process only: regular, not readable by group or others. */
function readCredential(path: string): string {
    try {
        const st = statSync(path);
        if (st.isFile() && (st.mode & 0o077) === 0 && st.size <= 4096) return readFileSync(path, 'utf8').trim();
    } catch {
        // The file system's error names the path: a fixed error instead.
    }
    throw new RuntimeSecretVaultUnavailableError('credential file refused');
}

export interface BaoResponse {
    status: number;
    body: string;
}

/** The part of the API logger this adapter uses (createLogger). */
type VaultLogger = { error(args: { message: string; context: string; metadata?: Record<string, unknown> }): void };

type Send = (method: string, path: string, token: string | undefined, contentType?: string, body?: unknown) => Promise<BaoResponse>;

export class OpenBaoSecretVault implements RuntimeSecretVaultPort {
    readonly configured = true;
    private token?: { value: string; renewAt: number };

    constructor(
        private readonly config: OpenBaoSecretVaultConfig,
        private readonly now: () => number = Date.now,
        private readonly logger: VaultLogger = createLogger(OpenBaoSecretVault.name),
        private readonly send: Send = (m, p, t, c, b) => this.https(m, p, t, c, b),
    ) {}

    write(organizationId: string, secretId: string, secret: { value: string; hosts: string[] }) {
        return this.logged('write', organizationId, async () => {
            // The injector refuses a record that is not exactly these four fields, for this org and id.
            const res = await this.authed('POST', this.dataPath(organizationId, secretId), 'application/json', {
                data: { value: secret.value, hosts: secret.hosts, organizationId, secretId },
            });
            if (res.status !== 200 && res.status !== 204) throw new RuntimeSecretVaultUnavailableError(`write answered ${res.status}`);
        });
    }

    writeEnvironment(organizationId: string, environmentId: string, ref: string, version: number, value: string) {
        return this.logged('writeEnvironment', organizationId, async () => {
            const secretId = ref + '-v' + version;
            // Check-and-set 0: a second copy of a write that landed is refused, so this one is resent only when
            // OpenBao never got it.
            const res = await this.authed('POST', this.environmentPath('data', organizationId, environmentId, secretId), 'application/json', {
                options: { cas: 0 }, data: { organizationId, environmentId, secretId, value, expiresAt: '9999-12-31T23:59:59Z' },
            }, false);
            if (res.status !== 200) throw new RuntimeSecretVaultUnavailableError(`environment write answered ${res.status}`);
        });
    }

    deleteEnvironment(organizationId: string, environmentId: string, ref: string, version: number) {
        return this.logged('deleteEnvironment', organizationId, async () => {
            const res = await this.authed('DELETE', this.environmentPath('metadata', organizationId, environmentId, ref + '-v' + version));
            // 404: already gone, which is what a delete wants.
            if (res.status !== 204 && res.status !== 200 && res.status !== 404) throw new RuntimeSecretVaultUnavailableError(`delete answered ${res.status}`);
        });
    }

    purgeEnvironments(organizationId: string): Promise<number> {
        return this.logged('purgeEnvironments', organizationId, async () => {
            const base = `/v1/${this.config.mount}/metadata/runtime/${this.segment(organizationId)}`;
            let destroyed = 0;
            for (const environment of await this.list(base)) {
                if (!environment.endsWith('/')) continue;
                const environmentId = environment.slice(0, -1);
                for (const key of await this.list(`${base}/${this.segment(environmentId)}`)) {
                    if (key.endsWith('/')) continue;
                    const res = await this.authed('DELETE', `${base}/${this.segment(environmentId)}/${this.segment(key)}`);
                    if (res.status !== 204 && res.status !== 200 && res.status !== 404) throw new RuntimeSecretVaultUnavailableError(`delete answered ${res.status}`);
                    destroyed++;
                }
            }
            return destroyed;
        });
    }

    /** The key names under a KV v2 metadata folder (names only: the API's policy lists, never reads a value). */
    private async list(path: string): Promise<string[]> {
        const res = await this.authed('GET', `${path}?list=true`);
        if (res.status === 404) return [];
        if (res.status !== 200) throw new RuntimeSecretVaultUnavailableError(`list answered ${res.status}`);
        let keys: unknown;
        try {
            keys = JSON.parse(res.body)?.data?.keys;
        } catch {
            keys = undefined;
        }
        if (!Array.isArray(keys) || keys.some((k) => typeof k !== 'string')) throw new RuntimeSecretVaultUnavailableError('list malformed');
        return keys as string[];
    }

    private environmentPath(kind: 'data' | 'metadata', organizationId: string, environmentId: string, secretId: string) {
        return `/v1/${this.config.mount}/${kind}/runtime/${this.segment(organizationId)}/${this.segment(environmentId)}/${this.segment(secretId)}`;
    }

    setHosts(organizationId: string, secretId: string, hosts: string[]) {
        return this.logged('setHosts', organizationId, async () => {
            const res = await this.authed('PATCH', this.dataPath(organizationId, secretId), 'application/merge-patch+json', { data: { hosts } });
            if (res.status !== 200 && res.status !== 204) throw new RuntimeSecretVaultUnavailableError(`patch answered ${res.status}`);
        });
    }

    delete(organizationId: string, secretId: string) {
        return this.logged('delete', organizationId, async () => {
            const res = await this.authed('DELETE', `/v1/${this.config.mount}/metadata/orgs/${this.segment(organizationId)}/secrets/${this.segment(secretId)}`);
            // 404: already gone, which is what a delete wants.
            if (res.status !== 204 && res.status !== 200 && res.status !== 404) throw new RuntimeSecretVaultUnavailableError(`delete answered ${res.status}`);
        });
    }

    /**
     * One request under this AppRole, for a path its policy grants outside the KV layout above (Deep Scan's transit
     * keys). The same login, resends and fixed errors; the caller reads the status and the body.
     */
    request(method: string, path: string, body?: unknown, idempotent = true): Promise<BaoResponse> {
        return this.authed(method, path, body === undefined ? undefined : 'application/json', body, idempotent);
    }

    /** One log line per failed operation: its name, the org, and the adapter's own fixed cause (never backend text, a value or a path). */
    private async logged<T>(operation: string, organizationId: string, fn: () => Promise<T>): Promise<T> {
        try {
            return await fn();
        } catch (e) {
            if (e instanceof RuntimeSecretVaultUnavailableError) {
                this.logger.error({ message: 'runtime.secrets.vault_unavailable', context: OpenBaoSecretVault.name, metadata: { operation, organizationId, cause: e.message } });
            }
            throw e;
        }
    }

    private dataPath(organizationId: string, secretId: string) {
        return `/v1/${this.config.mount}/data/orgs/${this.segment(organizationId)}/secrets/${this.segment(secretId)}`;
    }

    private segment(id: string) {
        if (!ID.test(id)) throw new RuntimeSecretVaultUnavailableError('id refused');
        return encodeURIComponent(id);
    }

    private async authed(method: string, path: string, contentType?: string, body?: unknown, idempotent = true): Promise<BaoResponse> {
        let res = await this.call(method, path, await this.login(), contentType, body, idempotent);
        if (res.status === 403 || res.status === 401) {
            // The token was revoked or the role rotated: one fresh login.
            this.token = undefined;
            res = await this.call(method, path, await this.login(), contentType, body, idempotent);
        }
        return res;
    }

    private async login(): Promise<string> {
        if (this.token && this.now() < this.token.renewAt) return this.token.value;
        const res = await this.call('POST', '/v1/auth/approle/login', undefined, 'application/json', {
            role_id: readCredential(this.config.roleIdFile),
            secret_id: readCredential(this.config.secretIdFile),
        });
        if (res.status !== 200) throw new RuntimeSecretVaultUnavailableError(`login answered ${res.status}`);
        let auth: { client_token?: unknown; lease_duration?: unknown } | undefined;
        try {
            auth = JSON.parse(res.body)?.auth;
        } catch {
            auth = undefined;
        }
        if (typeof auth?.client_token !== 'string' || !auth.client_token) throw new RuntimeSecretVaultUnavailableError('login returned no token');
        const leaseSeconds = typeof auth.lease_duration === 'number' && auth.lease_duration > 0 ? auth.lease_duration : 3600;
        this.token = { value: auth.client_token, renewAt: this.now() + (leaseSeconds * 1000 * 2) / 3 };
        return this.token.value;
    }

    /**
     * One request, sent again within retryDelaysMs on a connection error, 5xx or 429 (a restart, a failover, a
     * standby with no active node). Not idempotent: only what OpenBao never got (no connection, 503, 429).
     */
    private async call(method: string, path: string, token: string | undefined, contentType?: string, body?: unknown, idempotent = true): Promise<BaoResponse> {
        const delays = this.config.retryDelaysMs ?? RETRY_DELAYS_MS;
        const again = (status: number) => status === 429 || status === 503 || (idempotent && status >= 500 && status <= 599);
        for (let attempt = 0; ; attempt++) {
            let res: BaoResponse | undefined;
            try {
                res = await this.send(method, path, token, contentType, body);
            } catch (e) {
                const retryable = e instanceof OpenBaoNotReachedError || (idempotent && e instanceof RuntimeSecretVaultUnavailableError && e.message === 'unreachable');
                if (!retryable || attempt >= delays.length) throw e;
            }
            if (res && (!again(res.status) || attempt >= delays.length)) return res;
            await new Promise((r) => setTimeout(r, delays[attempt]));
        }
    }

    private https(method: string, path: string, token: string | undefined, contentType?: string, body?: unknown): Promise<BaoResponse> {
        const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
        const url = new URL(path, this.config.address);
        const { clientCertFile, clientKeyFile } = this.config;
        // A pair that does not read throws its fixed error here, inside the caller's await.
        const pair = clientCertFile && clientKeyFile ? readClientPair(clientCertFile, clientKeyFile) : undefined;
        return new Promise((resolve, reject) => {
            const req = httpsRequest(
                url,
                {
                    method,
                    ca: this.config.ca,
                    ...(pair ?? {}),
                    minVersion: 'TLSv1.2',
                    timeout: this.config.timeoutMs,
                    agent: false,
                    headers: {
                        'X-Vault-Request': 'true',
                        Accept: 'application/json',
                        ...(token ? { 'X-Vault-Token': token } : {}),
                        ...(payload ? { 'Content-Type': contentType ?? 'application/json', 'Content-Length': payload.length } : {}),
                    },
                },
                (res) => {
                    const chunks: Buffer[] = [];
                    let size = 0;
                    res.on('data', (c: Buffer) => {
                        size += c.length;
                        if (size <= 256 * 1024) chunks.push(c);
                    });
                    res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
                    res.on('error', () => reject(new RuntimeSecretVaultUnavailableError('response failed')));
                },
            );
            // Until TLS is up, nothing of the request reached OpenBao: such a failure may be sent again.
            let connected = false;
            req.on('socket', (socket) => socket.once('secureConnect', () => (connected = true)));
            req.on('timeout', () => req.destroy(new Error('timeout')));
            // The transport's own error text may carry request bytes: never pass it on.
            req.on('error', () => reject(connected ? new RuntimeSecretVaultUnavailableError('unreachable') : new OpenBaoNotReachedError()));
            if (payload) req.write(payload);
            req.end();
        });
    }
}

/** No store configured: the screen lists nothing it could not have written, and every write is refused. */
export class UnconfiguredSecretVault implements RuntimeSecretVaultPort {
    readonly configured = false;
    async write(): Promise<void> {
        throw new RuntimeSecretVaultUnavailableError('not configured');
    }
    async setHosts(): Promise<void> {
        throw new RuntimeSecretVaultUnavailableError('not configured');
    }
    async delete(): Promise<void> {
        throw new RuntimeSecretVaultUnavailableError('not configured');
    }
}
