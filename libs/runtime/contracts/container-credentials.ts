import type { AwsCredentials } from './sigv4';

// The credentials of an IAM role, for the evidence bucket when no static key is
// set (no RUNTIME_EVIDENCE_S3_ACCESS_KEY_ID in the worker, no
// API_RUNTIME_EVIDENCE_S3_ACCESS_KEY_ID in the API): an ECS task's, from the
// container credential endpoint ECS gives every task with a role, or, opted in,
// the EC2 instance's (IMDSv2). Kept in memory, read again 15 minutes before
// they expire. No SDK, like sigv4.ts.

/** The task metadata address ECS serves the relative URI on. */
const ECS_CREDENTIALS_HOST = 'http://169.254.170.2';
/** Hosts a full URI may name: the container credential addresses (ECS, EKS Pod Identity) and loopback, as the AWS SDKs allow. */
const FULL_URI_HOSTS = new Set(['169.254.170.2', '169.254.170.23', '[fd00:ec2::23]', '127.0.0.1', 'localhost', '[::1]']);
const REFRESH_BEFORE_MS = 15 * 60_000;
const RETRY_MS = 30_000;
const READ_TIMEOUT_MS = 5_000;

type Env = Record<string, string | undefined>;

/** Where this process reads its role's credentials; undefined outside a container with a role. */
export function containerCredentialsUrl(env: Env): string | undefined {
    const relative = env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI?.trim();
    if (relative) return `${ECS_CREDENTIALS_HOST}${relative.startsWith('/') ? '' : '/'}${relative}`;
    const full = env.AWS_CONTAINER_CREDENTIALS_FULL_URI?.trim();
    if (!full) return undefined;
    let u: URL;
    try {
        u = new URL(full);
    } catch {
        throw new Error('AWS_CONTAINER_CREDENTIALS_FULL_URI must be a URL');
    }
    if (!FULL_URI_HOSTS.has(u.hostname) || (u.protocol !== 'http:' && u.protocol !== 'https:')) {
        throw new Error('AWS_CONTAINER_CREDENTIALS_FULL_URI must name a container credential or loopback address');
    }
    return u.toString();
}

export interface RefreshingCredentials extends AwsCredentials {
    /** Reads the role's credentials the first time it is called; resolves once that read succeeded, rejects when it failed. Await it before the process serves. */
    ready(): Promise<void>;
}

interface Deps {
    fetch: (url: string, init: { method?: 'GET' | 'PUT'; headers: Record<string, string>; redirect: 'error'; signal: AbortSignal }) => Promise<Response>;
    now: () => Date;
    /** Runs `fn` after `ms`; the default timer does not keep the process alive. */
    schedule: (fn: () => Promise<void>, ms: number) => void;
}

const defaults: Deps = {
    fetch: (url, init) => fetch(url, init),
    now: () => new Date(),
    schedule: (fn, ms) => setTimeout(() => void fn(), ms).unref(),
};

/** A role's answer: the container endpoint and IMDS both give these fields. */
interface RoleAnswer {
    AccessKeyId?: string;
    SecretAccessKey?: string;
    Token?: string;
    Expiration?: string;
}

/**
 * Credentials whose fields read the role's current ones. The secret and the
 * token are not enumerable (JSON, spread and inspect never show them), like
 * hiddenCredentials. A field read before the first answer throws: nothing is
 * signed with no credential.
 */
function refreshing(source: string, fetchRole: (d: Deps) => Promise<RoleAnswer>, d: Deps): RefreshingCredentials {
    let current: { accessKeyId: string; secretAccessKey: string; sessionToken?: string } | undefined;

    const read = async (): Promise<number> => {
        const body = await fetchRole(d);
        if (!body.AccessKeyId || !body.SecretAccessKey) throw new Error(`${source} answered without a key`);
        current = { accessKeyId: body.AccessKeyId, secretAccessKey: body.SecretAccessKey, ...(body.Token ? { sessionToken: body.Token } : {}) };
        const expires = body.Expiration ? Date.parse(body.Expiration) : NaN;
        return Number.isFinite(expires) ? Math.max(RETRY_MS, expires - d.now().getTime() - REFRESH_BEFORE_MS) : 60 * 60_000;
    };
    const refresh = async (): Promise<void> => {
        try {
            d.schedule(refresh, await read());
        } catch {
            // The ones held stay valid until they expire; try again soon.
            d.schedule(refresh, RETRY_MS);
        }
    };
    // Started by the first ready(): no read, and no rejection nobody awaits, before the process asks for it.
    let first: Promise<void> | undefined;
    const start = () =>
        (first ??= read().then(
            (next) => d.schedule(refresh, next),
            (e: unknown) => {
                throw new Error(`could not read the ${source}: ${e instanceof Error ? e.message : 'unknown error'}`);
            },
        ));

    const held = () => {
        if (!current) throw new Error(`${source} not loaded yet`);
        return current;
    };
    const out = {} as RefreshingCredentials;
    // The key id is not a secret and may be logged before the first answer: empty then, and the secret refuses to sign.
    Object.defineProperty(out, 'accessKeyId', { get: () => current?.accessKeyId ?? '', enumerable: true });
    Object.defineProperty(out, 'secretAccessKey', { get: () => held().secretAccessKey, enumerable: false });
    Object.defineProperty(out, 'sessionToken', { get: () => held().sessionToken, enumerable: false });
    Object.defineProperty(out, 'ready', { value: start, enumerable: false });
    return out;
}

/** The credentials of the ECS task's role, from the container credential endpoint. */
export function containerCredentials(env: Env, deps: Partial<Deps> = {}): RefreshingCredentials {
    const url = containerCredentialsUrl(env);
    if (!url) throw new Error('no container credentials: AWS_CONTAINER_CREDENTIALS_RELATIVE_URI or _FULL_URI is unset');
    const token = env.AWS_CONTAINER_AUTHORIZATION_TOKEN?.trim();
    return refreshing(
        'container credentials',
        async (d) => {
            const res = await d.fetch(url, { headers: token ? { Authorization: token } : {}, redirect: 'error', signal: AbortSignal.timeout(READ_TIMEOUT_MS) });
            if (!res.ok) throw new Error(`container credentials answered ${res.status}`);
            return (await res.json()) as RoleAnswer;
        },
        { ...defaults, ...deps },
    );
}

/** The EC2 instance metadata service; IMDSv2 only (a session token on every read). */
const IMDS = 'http://169.254.169.254';
const IMDS_TOKEN_TTL_S = '21600';

/**
 * The credentials of the EC2 instance's role (RUNTIME_EVIDENCE_S3_INSTANCE_ROLE, the API's API_RUNTIME_EVIDENCE_S3_INSTANCE_ROLE): a process on a VM, the dev stack,
 * signs the same way an ECS task does in prod, with a role and no static key. Opt-in only: on ECS on EC2 the instance
 * role is the host's, not the task's.
 */
export function instanceRoleCredentials(deps: Partial<Deps> = {}): RefreshingCredentials {
    return refreshing(
        'instance role credentials',
        async (d) => {
            const call = async (path: string, init: { method?: 'GET' | 'PUT'; headers: Record<string, string> }) => {
                const res = await d.fetch(`${IMDS}${path}`, { ...init, redirect: 'error', signal: AbortSignal.timeout(READ_TIMEOUT_MS) });
                if (!res.ok) throw new Error(`instance metadata answered ${res.status} on ${path.split('/').slice(0, 4).join('/')}`);
                return res;
            };
            const session = (await (await call('/latest/api/token', { method: 'PUT', headers: { 'X-aws-ec2-metadata-token-ttl-seconds': IMDS_TOKEN_TTL_S } })).text()).trim();
            const headers = { 'X-aws-ec2-metadata-token': session };
            let role: string;
            try {
                role = (await (await call('/latest/meta-data/iam/security-credentials/', { headers })).text()).split('\n')[0].trim();
            } catch (e) {
                throw new Error(`no instance role on this machine (${e instanceof Error ? e.message : 'unknown error'})`);
            }
            if (!/^[\w+=,.@-]{1,128}$/.test(role)) throw new Error('no instance role on this machine');
            const body = (await (await call(`/latest/meta-data/iam/security-credentials/${role}`, { headers })).json()) as RoleAnswer & { Code?: string };
            if (body.Code !== undefined && body.Code !== 'Success') throw new Error(`the instance role answered ${body.Code}`);
            return body;
        },
        { ...defaults, ...deps },
    );
}

/** Waits for credentials that are read at boot (the task role's); static ones are ready at once. */
export async function credentialsReady(c: AwsCredentials): Promise<void> {
    const ready = (c as Partial<RefreshingCredentials>).ready;
    if (typeof ready === 'function') await ready.call(c);
}
