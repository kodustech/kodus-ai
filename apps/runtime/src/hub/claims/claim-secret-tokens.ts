import { createHash } from 'crypto';
import { readFileSync, statSync } from 'fs';
import { request as httpsRequest } from 'https';

import { requireEnvInt } from '@libs/runtime/contracts/env-int';
import { parsedJson } from '@libs/runtime/contracts/json-text';

import { settled, settledCleanup } from '../../shared/observability/degrade';

/**
 * The token a claim's secrets are read with (docs/runtime/sandbox.md "Secrets: OpenBao"). The hub mints one per claim
 * whose acquire carries secrets, its policy reading that claim's org alone, and revokes it when the claim ends. The
 * cell holds no standing identity on the shared store, so a compromised cell reads what its own claims' orgs hold, for
 * the claim's lifetime, and nothing else. A token lives in memory only: never in Postgres, never in a log. Its accessor
 * (which cannot be used as a token) is recorded with the claim (ClaimTokenAccessorStore), so any replica revokes it, and
 * the sweep (at start, then every RUNTIME_OPENBAO_CLAIM_TOKEN_SWEEP_SECONDS) revokes those of claims that ended meanwhile.
 */
export interface ClaimSecretTokens {
    /** A token whose policy reads `organizationId`'s secrets and that ends after `ttlSeconds` (revoked earlier by `revoke`). */
    mint(input: { organizationId: string; claimId: string; ttlSeconds: number; environment?: { id: string; refs: string[] } }): Promise<string>;
    /** Best effort: ends every token minted for the claim, whichever replica minted it. The TTL is the backstop. */
    revoke(claimId: string): Promise<void>;
}

/** The accessors of the tokens minted for claims (runtime.runtime_claim_token_accessors): never a token. */
export interface ClaimTokenAccessorStore {
    add(row: { claimId: string; organizationId: string; accessor: string; expiresAt: Date }): Promise<void>;
    ofClaim(claimId: string): Promise<string[]>;
    remove(claimId: string, accessors: readonly string[]): Promise<void>;
    /** Accessors whose claim left its live states (or is gone), and those whose token already expired (`expired`). */
    ended(now: Date, limit: number): Promise<Array<{ claimId: string; accessor: string; expired: boolean }>>;
    /** The claim is still in a live state (re-read after `add`: a release may have revoked before the row existed). */
    claimLive(claimId: string): Promise<boolean>;
}

/** A store for one process alone (a hub without Postgres in tests): a restart forgets it, and the TTL is the backstop. */
export function processAccessorStore(): ClaimTokenAccessorStore {
    const rows = new Map<string, Map<string, Date>>();
    return {
        add: async (r) => void rows.set(r.claimId, (rows.get(r.claimId) ?? new Map()).set(r.accessor, r.expiresAt)),
        ofClaim: async (claimId) => [...(rows.get(claimId)?.keys() ?? [])],
        remove: async (claimId, accessors) => {
            const m = rows.get(claimId);
            for (const a of accessors) m?.delete(a);
            if (m && !m.size) rows.delete(claimId);
        },
        ended: async (now, limit) =>
            [...rows.entries()].flatMap(([claimId, m]) => [...m.entries()].filter(([, at]) => at <= now).map(([accessor]) => ({ claimId, accessor, expired: true }))).slice(0, limit),
        // It knows no claim state: the claim's own revoke and the TTL end the token.
        claimLive: async () => true,
    };
}

/** What a token outlives its claim's ceiling by (clock skew between the hub and OpenBao, a step that ends at the ceiling). */
export const CLAIM_TOKEN_SLACK_SECONDS = 5 * 60;
/** The token role's own cap (docker/openbao/config/initialize.hcl runtime-claim token_explicit_max_ttl). */
export const CLAIM_TOKEN_MAX_SECONDS = 6 * 60 * 60;
/** The static, templated policies a claim token carries (docker/openbao/policies): the token role allows these two alone. */
export const CLAIM_ORG_POLICY = 'kodus-runtime-claim-org';
export const CLAIM_ENVIRONMENT_POLICY = 'kodus-runtime-claim-environment';
/** The names of the identity entities (and their token-mount aliases) claim tokens are bound to. */
export const CLAIM_TOKEN_ENTITY_PREFIX = 'runtime-claim-';
/** Environment credentials one claim token may read: the ref_<i> slots of CLAIM_ENVIRONMENT_POLICY (an entity holds 64 metadata pairs). */
export const CLAIM_TOKEN_MAX_REFS = 60;

/** The ttl a claim ending at `hardExpiresAt` needs: its ceiling plus the slack, within what the role allows. */
export function claimTokenTtlSeconds(hardExpiresAt: Date, now: Date): number {
    const untilCeiling = Math.ceil((hardExpiresAt.getTime() - now.getTime()) / 1000);
    return Math.min(CLAIM_TOKEN_MAX_SECONDS, Math.max(60, untilCeiling) + CLAIM_TOKEN_SLACK_SECONDS);
}

/** The KV v2 mount the static claim policies read (docker/openbao/policies/kodus-runtime-claim-*.hcl). */
export const CLAIM_SECRETS_MOUNT = 'runtime-kv';

export interface OpenBaoClaimTokensConfig {
    /** https origin, e.g. https://runtime-openbao:8200. */
    address: string;
    /** Always CLAIM_SECRETS_MOUNT: RUNTIME_OPENBAO_MOUNT may only repeat it. */
    mount: string;
    /** PEM of the CA that signs OpenBao's certificate; undefined: the system roots. */
    ca?: string;
    /** The hub's AppRole (kodus-runtime-hub): it mints and revokes, and reads no secret. */
    roleIdFile: string;
    secretIdFile: string;
    timeoutMs: number;
    /** How often the hub revokes the tokens of claims that ended without their revoke (RUNTIME_OPENBAO_CLAIM_TOKEN_SWEEP_SECONDS). */
    sweepEveryMs: number;
    /** Waits before sending again a request OpenBao never got (no connection, 503, 429). Default CLAIM_TOKEN_RETRY_DELAYS_MS. */
    retryDelaysMs?: readonly number[];
    /**
     * The client certificate and key the hub presents to an OpenBao listener that requires one (client_cert_required:
     * prod, Cloud). Read on each request, so a renewed pair is used at once. Both or neither.
     */
    clientCertFile?: string;
    clientKeyFile?: string;
}

/** The claim token sweep's default interval: a token outlives its ended claim by at most this (plus a sweep's duration). */
export const CLAIM_TOKEN_SWEEP_DEFAULT_SECONDS = 5 * 60;

/** 0.25 + 0.5 + 1 + 2 + 4 + 8 s: about 16 s, past the Postgres HA lock's 15 s TTL; then the mint fails `unreachable`. */
export const CLAIM_TOKEN_RETRY_DELAYS_MS: readonly number[] = [250, 500, 1_000, 2_000, 4_000, 8_000];

/**
 * The hub's claim tokens: on whenever its OpenBao is configured. An environment's own secrets and test accounts need them
 * with or without the organization secrets (RUNTIME_PRODUCT_SECRETS_READ_URL); a hub with those and no OpenBao says so.
 */
export function hubClaimTokensConfig(orgSecrets: boolean, warn: (message: string) => void, env: NodeJS.ProcessEnv = process.env): OpenBaoClaimTokensConfig | undefined {
    const openBao = loadOpenBaoClaimTokensConfig(env);
    if (!openBao && orgSecrets) warn('RUNTIME_OPENBAO_ADDR is not set: a cell that holds no OpenBao identity gets claims without the secrets token, and its injector refuses their secrets.');
    return openBao;
}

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
    // The claim policies (docker/openbao/policies) hard-code the mount: a token minted for another would read nothing.
    const mount = env.RUNTIME_OPENBAO_MOUNT?.trim() || CLAIM_SECRETS_MOUNT;
    if (mount !== CLAIM_SECRETS_MOUNT) throw new Error(`RUNTIME_OPENBAO_MOUNT must be ${CLAIM_SECRETS_MOUNT} (or unset): the shipped claim policies read that mount only`);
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
        sweepEveryMs: requireEnvInt('RUNTIME_OPENBAO_CLAIM_TOKEN_SWEEP_SECONDS', env.RUNTIME_OPENBAO_CLAIM_TOKEN_SWEEP_SECONDS, CLAIM_TOKEN_SWEEP_DEFAULT_SECONDS, 30, 3600) * 1000,
        ...(clientCertFile && clientKeyFile ? { clientCertFile, clientKeyFile } : {}),
    };
}

/** The client pair, as the files hold it now; one that does not read is a fixed error, never its path. The key's text never reaches a log. */
function readClientPair(certFile: string, keyFile: string): { cert: Buffer; key: Buffer } {
    try {
        return { cert: readFileSync(certFile), key: readFileSync(keyFile) };
    } catch {
        throw new ClaimSecretTokenError('client_certificate_refused');
    }
}

/** The org segment of a store path and an entity's metadata: what the API writes and the injector reads. */
const ORG_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
/** How long an entity this process ensured is trusted to still exist (the store may have been re-initialized). */
const ENTITY_TRUST_MS = 10 * 60_000;
/** The token mount's accessor as sys/auth names it. */
const TOKEN_MOUNT_ACCESSOR = /^auth_token_[A-Za-z0-9]{1,64}$/;

export class ClaimSecretTokenError extends Error {
    constructor(readonly code: string) {
        super(`claim secret token: ${code}`);
        this.name = 'ClaimSecretTokenError';
    }
}

/** Where the operator reads why, and the script that brings an old store to the current claim-token model. */
export const OPENBAO_OLD_MODEL_HELP =
    'OpenBao is still on the old per-org claim policy model (the hub policy writes sys/policies/acl/runtime-org-* and may not touch claim identity entities nor read sys/auth), ' +
    'so no claim could get its secrets. Run scripts/runtime/openbao-apply-roles.sh as the ops-admin AppRole, or re-create a store that has none; see docs/runtime/sandbox.md "Operating OpenBao".';

/** The store answers the current model's calls with 403: the hub refuses to start rather than hand out claims without secrets. */
export class OpenBaoClaimModelOutdatedError extends ClaimSecretTokenError {
    constructor() {
        super('openbao_old_claim_model');
        this.name = 'OpenBaoClaimModelOutdatedError';
        this.message = OPENBAO_OLD_MODEL_HELP;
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

/**
 * The identity entity a claim token is bound to, and the metadata its static policy reads: `org` alone for the org's
 * secrets (CLAIM_ORG_POLICY), or `org`, `env` and one `ref_<i>` per pinned credential (CLAIM_ENVIRONMENT_POLICY). The
 * name is derived from that content, so the same grant always lands on the same entity with the same metadata.
 */
export function claimTokenEntity(organizationId: string, environment?: { id: string; refs: string[] }): { name: string; policy: string; metadata: Record<string, string> } {
    if (!environment) return { name: `${CLAIM_TOKEN_ENTITY_PREFIX}org-${organizationId}`, policy: CLAIM_ORG_POLICY, metadata: { org: organizationId } };
    const refs = [...new Set(environment.refs)].sort();
    const digest = createHash('sha256').update(JSON.stringify([organizationId, environment.id, refs])).digest('hex');
    return {
        name: `${CLAIM_TOKEN_ENTITY_PREFIX}env-${digest}`,
        policy: CLAIM_ENVIRONMENT_POLICY,
        metadata: { org: organizationId, env: environment.id, ...Object.fromEntries(refs.map((ref, i) => [`ref_${i}`, ref])) },
    };
}

/**
 * OpenBao's token auth: the hub's AppRole ensures the claim's identity entity (metadata only, aliased on the token mount)
 * and creates the token through the runtime-claim role bound to it (orphan, not renewable, no default policy, one of the
 * two static claim policies). The hub writes no policy. The accessor, which cannot be used as a token, is what the hub
 * keeps to revoke it.
 */
export class OpenBaoClaimSecretTokens implements ClaimSecretTokens {
    private session?: { value: string; renewAt: number };
    private tokenAccessor?: string;
    private readonly entityEnsuredAt = new Map<string, number>();
    private modelChecked = false;

    constructor(
        private readonly config: OpenBaoClaimTokensConfig,
        private readonly now: () => number = Date.now,
        private readonly send: (method: string, path: string, token: string | undefined, body?: unknown) => Promise<BaoResponse> = (m, p, t, b) => this.https(m, p, t, b),
        private readonly accessors: ClaimTokenAccessorStore = processAccessorStore(),
    ) {}

    async mint(input: { organizationId: string; claimId: string; ttlSeconds: number; environment?: { id: string; refs: string[] } }): Promise<string> {
        if (!ORG_ID.test(input.organizationId)) throw new ClaimSecretTokenError('org_id_refused');
        const ttl = Math.min(CLAIM_TOKEN_MAX_SECONDS, Math.max(60, Math.floor(input.ttlSeconds)));
        const grant = input.environment;
        if (grant && (!ORG_ID.test(grant.id) || !ORG_ID.test(input.claimId) || !grant.refs.length || grant.refs.some(ref => !/^[a-f0-9-]{36}-v[1-9][0-9]*$/.test(ref)))) throw new ClaimSecretTokenError('binding_ref_refused');
        // The environment policy has CLAIM_TOKEN_MAX_REFS slots: past them a credential would be silently unreadable.
        if (grant && new Set(grant.refs).size > CLAIM_TOKEN_MAX_REFS) throw new ClaimSecretTokenError('binding_refs_too_many');
        await this.checkModel();
        const entity = claimTokenEntity(input.organizationId, grant);
        await this.ensureEntity(entity.name, entity.metadata);
        const res = await this.authed('POST', '/v1/auth/token/create/runtime-claim', {
            policies: [entity.policy],
            entity_alias: entity.name,
            ttl: `${ttl}s`,
            explicit_max_ttl: `${ttl}s`,
            no_default_policy: true,
            renewable: false,
            display_name: 'runtime-claim',
        });
        if (res.status !== 200) throw new ClaimSecretTokenError(`token_create_${res.status}`);
        const auth = parseAuth(res.body);
        if (typeof auth?.client_token !== 'string' || !auth.client_token || typeof auth.accessor !== 'string' || !auth.accessor) throw new ClaimSecretTokenError('token_create_malformed');
        try {
            await this.accessors.add({ claimId: input.claimId, organizationId: input.organizationId, accessor: auth.accessor, expiresAt: new Date(this.now() + ttl * 1000) });
        } catch {
            // A token no replica could revoke is not handed out: it ends now, and the claim starts without it.
            let code = 'accessor_unrecorded';
            try {
                await this.revokeAccessor(auth.accessor);
            } catch {
                code = 'accessor_unrecorded_unrevoked';
            }
            throw new ClaimSecretTokenError(code);
        }
        // The claim may have ended while the token was created: its revoke found no row then, so this one ends it now.
        // Unreadable, the row stays and the sweep ends the token if the claim did end.
        const scope = { claimId: input.claimId };
        const live = await settled(this.accessors.claimLive(input.claimId), 'claim_token_liveness', scope, true);
        if (!live) {
            // Recorded: if the revoke fails, the next sweep revokes it.
            const accessor: string = auth.accessor;
            await settledCleanup(
                (async () => {
                    await this.revokeAccessor(accessor);
                    await this.accessors.remove(input.claimId, [accessor]);
                })(),
                'claim_token_ended_revoke',
                scope,
            );
            throw new ClaimSecretTokenError('claim_ended');
        }
        return auth.client_token;
    }

    /**
     * The store runs the current claim-token model: the hub may read a claim entity (404 for one that does not exist)
     * and the auth mounts. A store initialized before the static claim policies answers both with 403
     * (OpenBaoClaimModelOutdatedError); any other failure is a ClaimSecretTokenError and the next mint checks again.
     */
    async checkModel(): Promise<void> {
        if (this.modelChecked) return;
        const probe = await this.authed('GET', `/v1/identity/entity/name/${CLAIM_TOKEN_ENTITY_PREFIX}preflight`);
        if (probe.status === 403) throw new OpenBaoClaimModelOutdatedError();
        if (probe.status !== 200 && probe.status !== 404) throw new ClaimSecretTokenError(`model_check_${probe.status}`);
        await this.tokenMountAccessor();
        this.modelChecked = true;
    }

    /** The entity exists with this metadata and an alias of the same name on the token mount (once per ten minutes). */
    private async ensureEntity(name: string, metadata: Record<string, string>): Promise<void> {
        const ensured = this.entityEnsuredAt.get(name);
        if (ensured !== undefined && this.now() - ensured <= ENTITY_TRUST_MS) return;
        const accessor = await this.tokenMountAccessor();
        const write = await this.authed('POST', '/v1/identity/entity', { name, metadata });
        if (write.status !== 200 && write.status !== 204) throw new ClaimSecretTokenError(`entity_write_${write.status}`);
        let entity = await this.readEntity(name);
        if (!entity.aliased(accessor)) {
            const alias = await this.authed('POST', '/v1/identity/entity-alias', { name, canonical_id: entity.id, mount_accessor: accessor });
            if (alias.status !== 200 && alias.status !== 204) {
                // Another replica may have aliased it first: what counts is that the alias is this entity's.
                entity = await this.readEntity(name);
                if (!entity.aliased(accessor)) throw new ClaimSecretTokenError(`entity_alias_${alias.status}`);
            }
        }
        this.entityEnsuredAt.set(name, this.now());
    }

    private async readEntity(name: string): Promise<{ id: string; aliased: (accessor: string) => boolean }> {
        const res = await this.authed('GET', `/v1/identity/entity/name/${name}`);
        if (res.status !== 200) throw new ClaimSecretTokenError(`entity_read_${res.status}`);
        const data = parseData(res.body) as { id?: unknown; aliases?: unknown } | undefined;
        if (typeof data?.id !== 'string' || !data.id) throw new ClaimSecretTokenError('entity_read_malformed');
        const aliases = Array.isArray(data.aliases) ? (data.aliases as Array<{ name?: unknown; mount_accessor?: unknown }>) : [];
        return { id: data.id, aliased: (accessor) => aliases.some((a) => a?.name === name && a?.mount_accessor === accessor) };
    }

    /** The token mount's accessor (sys/auth), which an entity alias on that mount names. */
    private async tokenMountAccessor(): Promise<string> {
        if (this.tokenAccessor) return this.tokenAccessor;
        const res = await this.authed('GET', '/v1/sys/auth');
        if (res.status === 403) throw new OpenBaoClaimModelOutdatedError();
        if (res.status !== 200) throw new ClaimSecretTokenError(`auth_mounts_${res.status}`);
        const accessor = (parseData(res.body) as Record<string, { accessor?: unknown }> | undefined)?.['token/']?.accessor;
        if (typeof accessor !== 'string' || !TOKEN_MOUNT_ACCESSOR.test(accessor)) throw new ClaimSecretTokenError('auth_mounts_malformed');
        this.tokenAccessor = accessor;
        return accessor;
    }

    async revoke(claimId: string): Promise<void> {
        const accessors = await this.accessors.ofClaim(claimId);
        if (!accessors.length) return;
        const done: string[] = [];
        let failed = 0;
        for (const accessor of accessors) {
            try {
                await this.revokeAccessor(accessor);
                done.push(accessor);
            } catch {
                failed++;
            }
        }
        // What could not be revoked stays recorded: the next sweep tries again.
        await this.accessors.remove(claimId, done);
        if (failed > 0) throw new ClaimSecretTokenError(`revoke_failed_${failed}`);
    }

    /**
     * The tokens of claims that ended without their revoke (a hub that restarted, a replica that died, a revoke that
     * failed) end now; the rows of tokens that expired on their own are dropped. Run at hub start and on an interval
     * (startClaimSecretTokens). Returns how many it
     * revoked and how many it could not.
     */
    async sweep(limit = 1_000): Promise<{ revoked: number; failed: number }> {
        const rows = await this.accessors.ended(new Date(this.now()), limit);
        let revoked = 0;
        let failed = 0;
        const done = new Map<string, string[]>();
        for (const row of rows) {
            if (!row.expired) {
                try {
                    await this.revokeAccessor(row.accessor);
                    revoked++;
                } catch {
                    failed++;
                    continue;
                }
            }
            done.set(row.claimId, [...(done.get(row.claimId) ?? []), row.accessor]);
        }
        for (const [claimId, accessors] of done) await this.accessors.remove(claimId, accessors);
        return { revoked, failed };
    }

    private async revokeAccessor(accessor: string): Promise<void> {
        const res = await this.authed('POST', '/v1/auth/token/revoke-accessor', { accessor });
        // 400 (or 403): the token is already gone, which is what a revoke wants.
        if (res.status !== 200 && res.status !== 204 && res.status !== 400 && res.status !== 403) throw new ClaimSecretTokenError(`revoke_${res.status}`);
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

type HubLog = (level: 'info' | 'warn', msg: string, fields?: Record<string, unknown>) => void;

const errorCode = (e: unknown) => (e instanceof Error && 'code' in e ? String((e as { code: unknown }).code) : 'error');

/**
 * At hub start: a store still on the old per-org policy model stops the hub (OpenBaoClaimModelOutdatedError, with what
 * to run); a store that cannot be reached is only logged, and the first mint checks again. Then the tokens of claims
 * that ended while no replica could revoke them end, now and every `sweepEveryMs` (one sweep at a time; the timer does
 * not hold the process open). `stop` ends the timer (module destroy).
 */
export async function startClaimSecretTokens(
    tokens: Pick<OpenBaoClaimSecretTokens, 'checkModel' | 'sweep'>,
    opts: { log: HubLog; sweepEveryMs?: number },
): Promise<{ stop(): void }> {
    try {
        await tokens.checkModel();
    } catch (e) {
        if (e instanceof OpenBaoClaimModelOutdatedError) throw e;
        opts.log('warn', 'claim.secrets.model_unchecked', { code: errorCode(e) });
    }
    let running = false;
    const sweepOnce = () => {
        if (running) return;
        running = true;
        void tokens
            .sweep()
            .then(
                (r) => void ((r.revoked || r.failed) && opts.log(r.failed ? 'warn' : 'info', 'claim.secrets.tokens_swept', r)),
                (e: unknown) => opts.log('warn', 'claim.secrets.tokens_unswept', { code: errorCode(e) }),
            )
            .finally(() => (running = false));
    };
    sweepOnce();
    const timer = setInterval(sweepOnce, opts.sweepEveryMs ?? CLAIM_TOKEN_SWEEP_DEFAULT_SECONDS * 1000);
    timer.unref();
    return { stop: () => clearInterval(timer) };
}

/** A field of a JSON object body; undefined when the body is not JSON or not an object. */
function bodyField(body: string, key: 'data' | 'auth'): unknown {
    const parsed = parsedJson(body);
    return parsed.ok && parsed.value !== null && typeof parsed.value === 'object' ? (parsed.value as Record<string, unknown>)[key] : undefined;
}

function parseData(body: string): unknown {
    return bodyField(body, 'data');
}

function parseAuth(body: string): { client_token?: unknown; accessor?: unknown; lease_duration?: unknown } | undefined {
    return bodyField(body, 'auth') as { client_token?: unknown; accessor?: unknown; lease_duration?: unknown } | undefined;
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
