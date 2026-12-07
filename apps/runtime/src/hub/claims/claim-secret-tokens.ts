import { createHash } from 'crypto';
import { readFileSync, statSync } from 'fs';
import { request as httpsRequest } from 'https';

/**
 * The token a claim's secrets are read with (docs/runtime/sandbox.md "Secrets: OpenBao"). The hub mints one per claim
 * whose acquire carries secrets, its policy reading that claim's org alone, and revokes it when the claim ends. The
 * cell holds no standing identity on the shared store, so a compromised cell reads what its own claims' orgs hold, for
 * the claim's lifetime, and nothing else. Tokens live in memory only: never in Postgres, never in a log.
 */
export interface ClaimSecretTokens {
    /** A token whose policy reads `organizationId`'s secrets and that ends after `ttlSeconds` (revoked earlier by `revoke`). */
    mint(input: { organizationId: string; claimId: string; ttlSeconds: number; environment?: { id: string; refs: string[] } }): Promise<string>;
    /** Best effort: ends every token minted for the claim. The TTL is the backstop. */
    revoke(claimId: string): Promise<void>;
}

/** What a token outlives its claim's ceiling by (clock skew between the hub and OpenBao, a step that ends at the ceiling). */
export const CLAIM_TOKEN_SLACK_SECONDS = 5 * 60;
/** The token role's own cap (docker/openbao/config/initialize.hcl runtime-claim token_explicit_max_ttl). */
export const CLAIM_TOKEN_MAX_SECONDS = 6 * 60 * 60;

/** The ttl a claim ending at `hardExpiresAt` needs: its ceiling plus the slack, within what the role allows. */
export function claimTokenTtlSeconds(hardExpiresAt: Date, now: Date): number {
    const untilCeiling = Math.ceil((hardExpiresAt.getTime() - now.getTime()) / 1000);
    return Math.min(CLAIM_TOKEN_MAX_SECONDS, Math.max(60, untilCeiling) + CLAIM_TOKEN_SLACK_SECONDS);
}

export interface OpenBaoClaimTokensConfig {
    /** https origin, e.g. https://runtime-openbao:8200. */
    address: string;
    mount: string;
    /** PEM of the CA that signs OpenBao's certificate; undefined: the system roots. */
    ca?: string;
    /** The hub's AppRole (kodus-runtime-hub): it mints and revokes, and reads no secret. */
    roleIdFile: string;
    secretIdFile: string;
    timeoutMs: number;
    /** Waits before sending again a request OpenBao never got (no connection, 503, 429). Default CLAIM_TOKEN_RETRY_DELAYS_MS. */
    retryDelaysMs?: readonly number[];
    /**
     * The client certificate and key presented to an OpenBao that requires one (Cloud). Read on each request, so a
     * renewed pair is used at once. Both or neither.
     */
    clientCertFile?: string;
    clientKeyFile?: string;
}

/** 0.25 + 0.5 + 1 + 2 + 4 + 8 s: about 16 s, past the Postgres HA lock's 15 s TTL; then the mint fails `unreachable`. */
export const CLAIM_TOKEN_RETRY_DELAYS_MS: readonly number[] = [250, 500, 1_000, 2_000, 4_000, 8_000];

/** RUNTIME_OPENBAO_* of the hub; undefined when the address is not set (claims then carry no secret token). */
export function loadOpenBaoClaimTokensConfig(env: NodeJS.ProcessEnv = process.env): OpenBaoClaimTokensConfig | undefined {
    const address = env.RUNTIME_OPENBAO_ADDR?.trim();
    if (!address) return undefined;
    const url = new URL(address);
    if (url.protocol !== 'https:' || url.pathname.replace(/\/$/, '') !== '' || url.search || url.username || url.password) {
        throw new Error('RUNTIME_OPENBAO_ADDR must be an https origin');
    }
    const roleIdFile = env.RUNTIME_OPENBAO_ROLE_ID_FILE?.trim();
    const secretIdFile = env.RUNTIME_OPENBAO_SECRET_ID_FILE?.trim();
    if (!roleIdFile || !secretIdFile) throw new Error('RUNTIME_OPENBAO_ROLE_ID_FILE and RUNTIME_OPENBAO_SECRET_ID_FILE are required with RUNTIME_OPENBAO_ADDR');
    const mount = env.RUNTIME_OPENBAO_MOUNT?.trim() || 'runtime-kv';
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(mount)) throw new Error('RUNTIME_OPENBAO_MOUNT is not a mount name');
    const caFile = env.RUNTIME_OPENBAO_CA_FILE?.trim();
    const clientCertFile = env.RUNTIME_OPENBAO_CLIENT_CERT_FILE?.trim();
    const clientKeyFile = env.RUNTIME_OPENBAO_CLIENT_KEY_FILE?.trim();
    if (!clientCertFile !== !clientKeyFile) throw new Error('RUNTIME_OPENBAO_CLIENT_CERT_FILE and RUNTIME_OPENBAO_CLIENT_KEY_FILE go together');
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

/** The client pair, as the files hold it now; one that does not read is a fixed error, never its path. */
function readClientPair(certFile: string, keyFile: string): { cert: Buffer; key: Buffer } {
    try {
        return { cert: readFileSync(certFile), key: readFileSync(keyFile) };
    } catch {
        throw new ClaimSecretTokenError('client_certificate_refused');
    }
}

/** The org segment of a store path and of a policy name: what the API writes and the injector reads. */
const ORG_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
/** How long a policy this process wrote is trusted to still exist (the store may have been re-initialized). */
const POLICY_TRUST_MS = 10 * 60_000;

export class ClaimSecretTokenError extends Error {
    constructor(readonly code: string) {
        super(`claim secret token: ${code}`);
        this.name = 'ClaimSecretTokenError';
    }
}

/** The request never left: no TLS connection opened. Safe to send again. */
export class ClaimSecretTokenNotReachedError extends ClaimSecretTokenError {
    constructor() {
        super('unreachable');
    }
}

interface BaoResponse {
    status: number;
    body: string;
}

/** The policy runtime-org-<org>: read on that org's secrets, and nothing else. The hub writes this exact text. */
export function orgReadPolicy(mount: string, organizationId: string): string {
    return `path "${mount}/data/orgs/${organizationId}/secrets/+" {\n  capabilities = ["read"]\n}\n`;
}

/**
 * OpenBao's token auth: the hub's AppRole writes the org's policy (once per org, again after 10 minutes) and creates
 * the token through the runtime-claim role (orphan, not renewable, no default policy, only runtime-org-* policies).
 * The accessor, which cannot be used as a token, is what the hub keeps to revoke it.
 */
export class OpenBaoClaimSecretTokens implements ClaimSecretTokens {
    private session?: { value: string; renewAt: number };
    private readonly policyWrittenAt = new Map<string, number>();
    private readonly accessors = new Map<string, string[]>();

    constructor(
        private readonly config: OpenBaoClaimTokensConfig,
        private readonly now: () => number = Date.now,
        private readonly send: (method: string, path: string, token: string | undefined, body?: unknown) => Promise<BaoResponse> = (m, p, t, b) => this.https(m, p, t, b),
    ) {}

    async mint(input: { organizationId: string; claimId: string; ttlSeconds: number; environment?: { id: string; refs: string[] } }): Promise<string> {
        if (!ORG_ID.test(input.organizationId)) throw new ClaimSecretTokenError('org_id_refused');
        const ttl = Math.min(CLAIM_TOKEN_MAX_SECONDS, Math.max(60, Math.floor(input.ttlSeconds)));
        const grant = input.environment;
        if (grant && (!ORG_ID.test(grant.id) || !ORG_ID.test(input.claimId) || !grant.refs.length || grant.refs.some(ref => !/^[a-f0-9-]{36}-v[1-9][0-9]*$/.test(ref)))) throw new ClaimSecretTokenError('binding_ref_refused');
        const policy = grant ? `runtime-binding-${createHash('sha256').update(JSON.stringify([input.organizationId, grant.id, [...new Set(grant.refs)].sort()])).digest('hex')}` : `runtime-org-${input.organizationId}`;
        const written = this.policyWrittenAt.get(policy);
        if (grant || written === undefined || this.now() - written > POLICY_TRUST_MS) {
            const res = await this.authed('PUT', `/v1/sys/policies/acl/${policy}`, { policy: grant ? [...new Set(grant.refs)].map(ref => `path "${this.config.mount}/data/runtime/${input.organizationId}/${grant.id}/${ref}" { capabilities = ["read"] }`).join('\n') : orgReadPolicy(this.config.mount, input.organizationId) });
            if (res.status !== 200 && res.status !== 204) throw new ClaimSecretTokenError(`policy_write_${res.status}`);
            if (!grant) this.policyWrittenAt.set(policy, this.now());
        }
        const res = await this.authed('POST', '/v1/auth/token/create/runtime-claim', {
            policies: [policy],
            ttl: `${ttl}s`,
            explicit_max_ttl: `${ttl}s`,
            no_default_policy: true,
            renewable: false,
            display_name: 'runtime-claim',
        });
        if (res.status !== 200) throw new ClaimSecretTokenError(`token_create_${res.status}`);
        const auth = parseAuth(res.body);
        if (typeof auth?.client_token !== 'string' || !auth.client_token || typeof auth.accessor !== 'string' || !auth.accessor) throw new ClaimSecretTokenError('token_create_malformed');
        this.accessors.set(input.claimId, [...(this.accessors.get(input.claimId) ?? []), auth.accessor]);
        return auth.client_token;
    }

    async revoke(claimId: string): Promise<void> {
        const accessors = this.accessors.get(claimId);
        if (!accessors?.length) return;
        this.accessors.delete(claimId);
        let failed = 0;
        for (const accessor of accessors) {
            try {
                const res = await this.authed('POST', '/v1/auth/token/revoke-accessor', { accessor });
                // 400 (or 403): the token is already gone, which is what a revoke wants.
                if (res.status !== 200 && res.status !== 204 && res.status !== 400 && res.status !== 403) failed++;
            } catch {
                failed++;
            }
        }
        if (failed > 0) throw new ClaimSecretTokenError(`revoke_failed_${failed}`);
    }

    private async authed(method: string, path: string, body?: unknown): Promise<BaoResponse> {
        let res = await this.call(method, path, await this.login(), body);
        if (res.status === 403 || res.status === 401) {
            // The hub's own token expired or its role was rotated: one fresh login.
            this.session = undefined;
            res = await this.call(method, path, await this.login(), body);
        }
        return res;
    }

    /**
     * One request, sent again within retryDelaysMs only when OpenBao never got it: no connection, 503 (sealed, a
     * standby with no active node), 429. A token create that may have landed is never sent twice: the second token
     * would be one no claim knows to revoke.
     */
    private async call(method: string, path: string, token: string | undefined, body?: unknown): Promise<BaoResponse> {
        const delays = this.config.retryDelaysMs ?? CLAIM_TOKEN_RETRY_DELAYS_MS;
        for (let attempt = 0; ; attempt++) {
            let res: BaoResponse | undefined;
            try {
                res = await this.send(method, path, token, body);
            } catch (e) {
                if (!(e instanceof ClaimSecretTokenNotReachedError) || attempt >= delays.length) throw e;
            }
            if (res && ((res.status !== 503 && res.status !== 429) || attempt >= delays.length)) return res;
            await new Promise((r) => setTimeout(r, delays[attempt]));
        }
    }

    private async login(): Promise<string> {
        if (this.session && this.now() < this.session.renewAt) return this.session.value;
        const res = await this.call('POST', '/v1/auth/approle/login', undefined, {
            role_id: readCredential(this.config.roleIdFile),
            secret_id: readCredential(this.config.secretIdFile),
        });
        if (res.status !== 200) throw new ClaimSecretTokenError(`login_${res.status}`);
        const auth = parseAuth(res.body);
        if (typeof auth?.client_token !== 'string' || !auth.client_token) throw new ClaimSecretTokenError('login_malformed');
        const lease = typeof auth.lease_duration === 'number' && auth.lease_duration > 0 ? auth.lease_duration : 3600;
        this.session = { value: auth.client_token, renewAt: this.now() + (lease * 1000 * 2) / 3 };
        return this.session.value;
    }

    private https(method: string, path: string, token: string | undefined, body?: unknown): Promise<BaoResponse> {
        const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
        const url = new URL(path, this.config.address);
        const { clientCertFile, clientKeyFile } = this.config;
        let pair: { cert: Buffer; key: Buffer } | undefined;
        try {
            pair = clientCertFile && clientKeyFile ? readClientPair(clientCertFile, clientKeyFile) : undefined;
        } catch (e) {
            return Promise.reject(e);
        }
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
                        ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': payload.length } : {}),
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
                    res.on('error', () => reject(new ClaimSecretTokenError('response_failed')));
                },
            );
            // Until TLS is up, nothing of the request reached OpenBao: such a failure may be sent again.
            let connected = false;
            req.on('socket', (socket) => socket.once('secureConnect', () => (connected = true)));
            req.on('timeout', () => req.destroy(new Error('timeout')));
            // The transport's own error text may carry request bytes: never pass it on.
            req.on('error', () => reject(connected ? new ClaimSecretTokenError('unreachable') : new ClaimSecretTokenNotReachedError()));
            if (payload) req.write(payload);
            req.end();
        });
    }
}

function parseAuth(body: string): { client_token?: unknown; accessor?: unknown; lease_duration?: unknown } | undefined {
    try {
        return JSON.parse(body)?.auth;
    } catch {
        return undefined;
    }
}

/** A file the installer wrote for this process only: regular, not readable by group or others. */
function readCredential(path: string): string {
    try {
        const st = statSync(path);
        if (st.isFile() && (st.mode & 0o077) === 0 && st.size <= 4096) return readFileSync(path, 'utf8').trim();
    } catch {
        // The file system's error names the path: a fixed error instead.
        throw new ClaimSecretTokenError('credential_file_refused');
    }
    throw new ClaimSecretTokenError('credential_file_refused');
}
