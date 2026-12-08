import {
    EVIDENCE_MAX_TTL_SECONDS,
    EVIDENCE_UPLOAD_MAX_TTL_SECONDS,
    evidenceKey,
    evidenceUploadLimit,
    InvalidEvidenceKeyError,
    isEvidenceUploadType,
    type EvidenceSide,
    type EvidenceUploadType,
    type SignedEvidenceUrl,
    type UploadGrant,
} from './evidence';
import { containerCredentials, containerCredentialsUrl, instanceRoleCredentials } from './container-credentials';
import { type AwsCredentials, presignPost, presignUrl } from './sigv4';

// Evidence in an S3-compatible bucket (RUNTIME_EVIDENCE_STORE=s3 in the
// runtime-worker, API_RUNTIME_EVIDENCE_STORE=s3 in the API), shared by the
// runtime-worker (writes, upload grants, its own reads) and the API (read
// URLs). The object key is the evidence key {orgId}/{runId}/{side}/{stepId}/{type}
// under an optional prefix. A cell never writes that key: its presigned
// POST goes to a staging key ({prefix}.uploads/{key}), whose signed policy
// bounds its type and size; the worker takes the upload into the evidence key
// once it checked its size, type and canaries again (S3EvidenceStore.takeUpload).
// A read is signed for a canonical evidence key only, never a staging one.

/** Staging prefix of cell uploads; `.` is not in an org id, so it never collides with an evidence key. */
export const EVIDENCE_S3_STAGING = '.uploads/';

export interface S3EvidenceConfig {
    bucket: string;
    region: string;
    /** Where this process calls the store (<prefix>EVIDENCE_S3_ENDPOINT; AWS when unset). */
    endpoint: string;
    /** Where cells and browsers reach it (<prefix>EVIDENCE_S3_PUBLIC_ENDPOINT; the endpoint when unset). Presigned URLs name this host. */
    publicEndpoint: string;
    /** bucket in the path (MinIO, most self-hosted stores) instead of the host name. */
    forcePathStyle: boolean;
    /** '' or a path ending in '/'. */
    prefix: string;
    /** Never enumerable past the access key id: a logged or serialized config carries no secret. */
    credentials: AwsCredentials;
}

type Env = Record<string, string | undefined>;

const BUCKET = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
const REGION = /^[a-z0-9-]{2,32}$/;
const PREFIX = /^(?:[A-Za-z0-9_-][A-Za-z0-9_.-]*\/)*$/;

/** Credentials whose secret and token are not enumerable: JSON, spread and inspect never show them. */
export function hiddenCredentials(c: AwsCredentials): AwsCredentials {
    const out = { accessKeyId: c.accessKeyId } as AwsCredentials;
    Object.defineProperty(out, 'secretAccessKey', { value: c.secretAccessKey, enumerable: false });
    if (c.sessionToken) Object.defineProperty(out, 'sessionToken', { value: c.sessionToken, enumerable: false });
    return out;
}

function endpointOf(name: string, raw: string): string {
    let u: URL;
    try {
        u = new URL(raw);
    } catch {
        throw new Error(`${name} must be a URL`);
    }
    if ((u.protocol !== 'https:' && u.protocol !== 'http:') || u.username || u.password || u.search || u.hash) {
        throw new Error(`${name} must be an http(s) URL without credentials, query or fragment`);
    }
    return `${u.origin}${u.pathname.replace(/\/+$/, '')}`;
}

/**
 * Whose variables a process reads: the Runtime's own apps read RUNTIME_EVIDENCE_S3_*, the product backend
 * (API, product worker) API_RUNTIME_EVIDENCE_S3_*. Each process names its own prefix; the names after it are the same.
 */
export type EvidenceS3EnvPrefix = 'RUNTIME_' | 'API_RUNTIME_';

/**
 * <prefix>EVIDENCE_S3_*: validated at boot; a missing bucket or credential stops the process. With no key, an ECS
 * task signs with its role's credentials, and a VM with <prefix>EVIDENCE_S3_INSTANCE_ROLE with its EC2 instance
 * role's: the process awaits credentialsReady(config.credentials) before serving.
 */
export function loadS3EvidenceConfig(env: Env, prefix: EvidenceS3EnvPrefix): S3EvidenceConfig {
    const name = (rest: string) => `${prefix}EVIDENCE_S3_${rest}`;
    const read = (rest: string) => env[name(rest)];
    const bucket = read('BUCKET')?.trim() ?? '';
    if (!BUCKET.test(bucket)) throw new Error(`${name('BUCKET')} must be a bucket name (3 to 63 of a-z, 0-9, . and -)`);
    const region = read('REGION')?.trim() || 'us-east-1';
    if (!REGION.test(region)) throw new Error(`${name('REGION')} is not a region name`);
    const accessKeyId = read('ACCESS_KEY_ID')?.trim();
    const secretAccessKey = read('SECRET_ACCESS_KEY')?.trim();
    const instanceRole = ['1', 'true'].includes((read('INSTANCE_ROLE') ?? '').trim().toLowerCase());
    if (instanceRole && (accessKeyId || secretAccessKey)) {
        throw new Error(`${name('INSTANCE_ROLE')} and a static ${name('ACCESS_KEY_ID')} are exclusive: set one`);
    }
    // No key: the task role's credentials (ECS), or the EC2 instance role's when opted in; read at boot (credentialsReady) and refreshed before they expire.
    const role =
        accessKeyId || secretAccessKey ? undefined : containerCredentialsUrl(env) ? containerCredentials(env) : instanceRole ? instanceRoleCredentials() : undefined;
    if (!role && (!accessKeyId || !secretAccessKey)) {
        throw new Error(
            `${name('ACCESS_KEY_ID')} and ${name('SECRET_ACCESS_KEY')} are required outside a container with an IAM role (or ${name('INSTANCE_ROLE')} on an EC2 instance with one)`,
        );
    }
    const endpoint = endpointOf(name('ENDPOINT'), read('ENDPOINT')?.trim() || `https://s3.${region}.amazonaws.com`);
    const rawPublic = read('PUBLIC_ENDPOINT')?.trim();
    const publicEndpoint = rawPublic ? endpointOf(name('PUBLIC_ENDPOINT'), rawPublic) : endpoint;
    let keyPrefix = read('PREFIX')?.trim() ?? '';
    if (keyPrefix && !keyPrefix.endsWith('/')) keyPrefix += '/';
    if (!PREFIX.test(keyPrefix) || keyPrefix.split('/').some((s) => s === '.' || s === '..')) throw new Error(`${name('PREFIX')} may hold only A-Z a-z 0-9 _ . - and / segments`);
    const flag = (read('FORCE_PATH_STYLE') ?? '').trim().toLowerCase();
    return {
        bucket,
        region,
        endpoint,
        publicEndpoint,
        forcePathStyle: flag === '1' || flag === 'true',
        prefix: keyPrefix,
        credentials: role ?? hiddenCredentials({ accessKeyId: accessKeyId!, secretAccessKey: secretAccessKey!, sessionToken: read('SESSION_TOKEN')?.trim() || undefined }),
    };
}

/** The object of an evidence key. */
export const evidenceObjectKey = (cfg: Pick<S3EvidenceConfig, 'prefix'>, key: string) => `${cfg.prefix}${key}`;
/** Where a cell's presigned POST of that key lands, before the worker takes it. */
export const evidenceStagingKey = (cfg: Pick<S3EvidenceConfig, 'prefix'>, key: string) => `${cfg.prefix}${EVIDENCE_S3_STAGING}${key}`;

/** origin and raw path of one object, on the server endpoint or the one cells and browsers reach. */
export function s3ObjectLocation(cfg: S3EvidenceConfig, objectKey: string, opts: { public?: boolean } = {}): { origin: string; path: string } {
    const u = new URL(opts.public ? cfg.publicEndpoint : cfg.endpoint);
    const base = u.pathname.replace(/\/+$/, '');
    if (cfg.forcePathStyle) return { origin: u.origin, path: `${base}/${cfg.bucket}/${objectKey}` };
    return { origin: `${u.protocol}//${cfg.bucket}.${u.host}`, path: `${base}/${objectKey}` };
}

/** The bucket's own URL (the target of a presigned POST), on the endpoint cells reach. */
function s3BucketLocation(cfg: S3EvidenceConfig): { origin: string; path: string } {
    const u = new URL(cfg.publicEndpoint);
    const base = u.pathname.replace(/\/+$/, '');
    if (cfg.forcePathStyle) return { origin: u.origin, path: `${base}/${cfg.bucket}` };
    return { origin: `${u.protocol}//${cfg.bucket}.${u.host}`, path: `${base}/` };
}

/** The key itself when it is a canonical evidence key ({org}/{run}/{side}/{step}/{type}), else InvalidEvidenceKeyError: never a staging upload. */
function canonicalReadKey(key: string): string {
    const parts = String(key ?? '').split('/');
    if (parts.length !== 5) throw new InvalidEvidenceKeyError('evidence key has five parts');
    const [organizationId, runId, side, stepId, type] = parts;
    if (evidenceKey({ organizationId, runId, side, stepId, type }) !== key) throw new InvalidEvidenceKeyError('evidence key is not canonical');
    return key;
}

const EXT: Record<string, string> = { 'application/json': 'json', 'text/plain': 'txt', 'image/png': 'png', 'video/webm': 'webm', 'video/mp4': 'mp4', 'application/zip': 'zip' };

/** The content type an evidence type is served as; anything the worker does not type is bytes. */
export function evidenceServedType(type: string): string {
    if (type === 'output') return 'application/json';
    if (isEvidenceUploadType(type)) return evidenceUploadLimit(type).contentType;
    return 'application/octet-stream';
}

/**
 * A read URL of one evidence key (at most 5 minutes, §7): a presigned GET
 * whose response is always an attachment of the type's content type, never
 * cached. The signature covers those overrides, so the URL cannot ask for
 * another type or an inline disposition.
 */
export function presignEvidenceRead(
    cfg: S3EvidenceConfig,
    /** `server`: the URL names the endpoint this process calls (<prefix>EVIDENCE_S3_ENDPOINT), for a read the server makes itself; default the public one. */
    input: { key: string; ttlSeconds: number; now?: Date; server?: boolean },
): SignedEvidenceUrl {
    // A cell writes the staging prefix: a read URL of it would serve bytes no worker checked.
    const [, , side, stepId, type] = canonicalReadKey(input.key).split('/');
    const ttl = Math.min(Math.max(1, Math.floor(input.ttlSeconds)), EVIDENCE_MAX_TTL_SECONDS);
    const now = input.now ?? new Date();
    const served = evidenceServedType(type ?? '');
    const loc = s3ObjectLocation(cfg, evidenceObjectKey(cfg, input.key), { public: !input.server });
    const url = presignUrl({
        method: 'GET',
        ...loc,
        query: {
            'response-cache-control': 'private, no-store',
            'response-content-disposition': `attachment; filename="${side}-${stepId}-${type}.${EXT[served] ?? 'bin'}"`,
            'response-content-type': served,
        },
        region: cfg.region,
        credentials: cfg.credentials,
        now,
        expiresSeconds: ttl,
    });
    return { url, expiresAt: new Date(Math.floor(now.getTime() / 1000) * 1000 + ttl * 1000).toISOString() };
}

/**
 * One upload grant as a presigned POST to the staging key (EVIDENCE-CAPTURE-DESIGN
 * "Transport and storage"): the signed policy pins the key and content type
 * and bounds the body to the type's ceiling (`content-length-range`), so the
 * store refuses a larger upload before storing it. A presigned PUT cannot
 * bound the size, and a cell is untrusted. The worker still checks the size
 * and type when it takes the upload, before reading it.
 */
export function presignEvidenceUpload(
    cfg: S3EvidenceConfig,
    input: { organizationId: string; runId: string; side: EvidenceSide; stepId: string; type: EvidenceUploadType; ttlSeconds: number; now?: Date },
): UploadGrant {
    const key = evidenceKey({ organizationId: input.organizationId, runId: input.runId, side: input.side, stepId: input.stepId, type: input.type });
    const { contentType, maxBytes } = evidenceUploadLimit(input.type);
    const ttl = Math.min(Math.max(1, Math.floor(input.ttlSeconds)), EVIDENCE_UPLOAD_MAX_TTL_SECONDS);
    const now = input.now ?? new Date();
    const post = presignPost({
        ...s3BucketLocation(cfg),
        bucket: cfg.bucket,
        key: evidenceStagingKey(cfg, key),
        fields: { 'Content-Type': contentType },
        conditions: [['content-length-range', 0, maxBytes]],
        region: cfg.region,
        credentials: cfg.credentials,
        now,
        expiresSeconds: ttl,
    });
    return { type: input.type, url: post.url, form: post.fields, contentType, maxBytes, expiresAt: new Date(Math.floor(now.getTime() / 1000) * 1000 + ttl * 1000).toISOString() };
}
