import type { AwsCredentials } from './sigv4';

// The credentials of an ECS task's IAM role, for the evidence bucket when no
// static key is set (RUNTIME_EVIDENCE_S3_ACCESS_KEY_ID unset): read from the
// container credential endpoint ECS gives every task with a role, kept in
// memory, and read again 15 minutes before they expire. No SDK, like sigv4.ts.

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
    fetch: (url: string, init: { headers: Record<string, string>; redirect: 'error'; signal: AbortSignal }) => Promise<Response>;
    now: () => Date;
    /** Runs `fn` after `ms`; the default timer does not keep the process alive. */
    schedule: (fn: () => Promise<void>, ms: number) => void;
}

const defaults: Deps = {
    fetch: (url, init) => fetch(url, init),
    now: () => new Date(),
    schedule: (fn, ms) => setTimeout(() => void fn(), ms).unref(),
};

/**
 * Credentials whose fields read the role's current ones. The secret and the
 * token are not enumerable (JSON, spread and inspect never show them), like
 * hiddenCredentials. A field read before the first answer throws: nothing is
 * signed with no credential.
 */
export function containerCredentials(env: Env, deps: Partial<Deps> = {}): RefreshingCredentials {
    const d = { ...defaults, ...deps };
    const url = containerCredentialsUrl(env);
    if (!url) throw new Error('no container credentials: AWS_CONTAINER_CREDENTIALS_RELATIVE_URI or _FULL_URI is unset');
    const token = env.AWS_CONTAINER_AUTHORIZATION_TOKEN?.trim();
    let current: { accessKeyId: string; secretAccessKey: string; sessionToken?: string } | undefined;

    const read = async (): Promise<number> => {
        const res = await d.fetch(url, { headers: token ? { Authorization: token } : {}, redirect: 'error', signal: AbortSignal.timeout(READ_TIMEOUT_MS) });
        if (!res.ok) throw new Error(`container credentials answered ${res.status}`);
        const body = (await res.json()) as { AccessKeyId?: string; SecretAccessKey?: string; Token?: string; Expiration?: string };
        if (!body.AccessKeyId || !body.SecretAccessKey) throw new Error('container credentials answered without a key');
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
                throw new Error(`could not read the container credentials: ${e instanceof Error ? e.message : 'unknown error'}`);
            },
        ));

    const held = () => {
        if (!current) throw new Error('container credentials not loaded yet');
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

/** Waits for credentials that are read at boot (the task role's); static ones are ready at once. */
export async function credentialsReady(c: AwsCredentials): Promise<void> {
    const ready = (c as Partial<RefreshingCredentials>).ready;
    if (typeof ready === 'function') await ready.call(c);
}
