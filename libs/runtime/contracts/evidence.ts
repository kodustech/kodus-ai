import { createHash, createHmac, timingSafeEqual } from 'crypto';

// Evidence lives in the cell object store at {orgId}/{runId}/{side}/{stepId}/{type}
// (§8). The key is always built here, on the server, from the Run the caller
// was authorized for; nothing in it comes from the VM or the client except the
// step id, the side and the type, each checked against a closed set.
// The URL is read by the evidence server on an isolated origin, which only
// accepts this short HMAC token (RT-16).

export const EVIDENCE_SIDES = ['base', 'pr', 'setup'] as const;
export type EvidenceSide = (typeof EVIDENCE_SIDES)[number];

/** Screenshots and pixel diffs of one round: at most 10 (design table), numbered from 0. */
export const EVIDENCE_MAX_SCREENSHOTS = 10;

/**
 * What a browser probe round needs past the probe's own time (ADR-071): the
 * runner container's start and close (the cell's StartGrace, 40 s) and the
 * uploads of up to 60 MB of artifacts. The hub waits this much longer for
 * its result, and its upload grants live this much longer.
 */
export const BROWSER_ROUND_GRACE_MS = 120_000;

/**
 * What a cell uploads with a grant (EVIDENCE-CAPTURE-DESIGN): service logs,
 * database effects, an exec cast, and the browser runner's artifacts.
 * `output` is not one: the worker writes it from the step result itself.
 */
// prettier-ignore
export const EVIDENCE_UPLOAD_TYPES = [
    'logs', 'db', 'cast',
    'screenshot-0', 'screenshot-1', 'screenshot-2', 'screenshot-3', 'screenshot-4', 'screenshot-5', 'screenshot-6', 'screenshot-7', 'screenshot-8', 'screenshot-9',
    'video', 'trace', 'har',
    'pixeldiff-0', 'pixeldiff-1', 'pixeldiff-2', 'pixeldiff-3', 'pixeldiff-4', 'pixeldiff-5', 'pixeldiff-6', 'pixeldiff-7', 'pixeldiff-8', 'pixeldiff-9',
] as const;
export type EvidenceUploadType = (typeof EVIDENCE_UPLOAD_TYPES)[number];

/** `input`: a file the dev's agent sent into an env session (env_upload), kept for the cell to read. */
/** `suite-artifact`: a file of a failed spec of an e2e suite run, written by the worker (docs/runtime/e2e-suites.md section 7); a cell never gets a grant for it. */
export type EvidenceType = 'output' | 'screenshot' | 'proxy_log' | 'app_log' | 'input' | 'suite-artifact' | EvidenceUploadType;
/** Every type a key may name: the worker's own and the uploaded ones. */
export const EVIDENCE_TYPES: readonly EvidenceType[] = [...new Set<EvidenceType>(['output', 'screenshot', 'video', 'trace', 'har', 'proxy_log', 'app_log', 'input', 'suite-artifact', ...EVIDENCE_UPLOAD_TYPES])];

/** The only content types evidence is stored as; an upload of any other is refused. */
export const EVIDENCE_CONTENT_TYPES = ['application/json', 'text/plain', 'image/png', 'video/webm', 'application/zip'] as const;
export type EvidenceContentType = (typeof EVIDENCE_CONTENT_TYPES)[number];

/**
 * A suite artifact's content type: the worker writes it itself (a cell never gets a grant for it), so it may be a type a cell cannot
 * upload and the protocol schema does not list. Cypress records `.mp4`.
 */
export type SuiteArtifactContentType = EvidenceContentType | 'video/mp4';

const KIB = 1_024;
const MIB = 1_024 * KIB;

/** Each upload type's content type and byte ceiling (design table "What is captured"). A grant never asks more. */
export function evidenceUploadLimit(type: EvidenceUploadType): { contentType: EvidenceContentType; maxBytes: number } {
    if (type.startsWith('screenshot-') || type.startsWith('pixeldiff-')) return { contentType: 'image/png', maxBytes: 2 * MIB };
    switch (type) {
        case 'logs':
            return { contentType: 'text/plain', maxBytes: 256 * KIB };
        case 'db':
            return { contentType: 'application/json', maxBytes: 64 * KIB };
        case 'cast':
            // asciicast v2 is newline-delimited JSON; stored as text so it is never parsed as one document.
            return { contentType: 'text/plain', maxBytes: 512 * KIB };
        case 'video':
            return { contentType: 'video/webm', maxBytes: 20 * MIB };
        case 'trace':
            return { contentType: 'application/zip', maxBytes: 20 * MIB };
        case 'har':
            return { contentType: 'application/json', maxBytes: 10 * MIB };
    }
    throw new InvalidEvidenceKeyError('invalid upload type');
}

/** The most artifact bytes one suite run keeps, all specs and shards together (docs/runtime/e2e-suites.md section 7). */
export const SUITE_ARTIFACT_BUDGET_BYTES = 200 * MIB;

const SUITE_ARTIFACT_KINDS: Record<string, { contentType: SuiteArtifactContentType; maxBytes: number }> = {
    png: { contentType: 'image/png', maxBytes: 2 * MIB },
    webm: { contentType: 'video/webm', maxBytes: 20 * MIB },
    mp4: { contentType: 'video/mp4', maxBytes: 20 * MIB },
    zip: { contentType: 'application/zip', maxBytes: 20 * MIB },
    log: { contentType: 'text/plain', maxBytes: 256 * KIB },
    txt: { contentType: 'text/plain', maxBytes: 256 * KIB },
    json: { contentType: 'application/json', maxBytes: 1 * MIB },
};

/** The content type and byte ceiling of a suite artifact by its file extension; undefined for a kind the evidence does not hold (no extension, an unknown one). */
export function suiteArtifactLimit(path: string): { contentType: SuiteArtifactContentType; maxBytes: number } | undefined {
    const ext = /\.([A-Za-z0-9]+)$/.exec(path)?.[1]?.toLowerCase();
    return ext ? SUITE_ARTIFACT_KINDS[ext] : undefined;
}

/**
 * The key of one artifact of a suite run: the evidence key of the run, where the "step" is derived from the shard, the spec and the
 * file, so the same file is the same object (a replay overwrites it) and the key stays the canonical five parts every store
 * and the organization purge already handle.
 */
export function suiteArtifactKey(input: { organizationId: string; suiteRunId: string; side: 'base' | 'pr'; shard: number; spec: string; name: string }): string {
    const h = createHash('sha256').update(JSON.stringify(['suite-artifact', input.shard, input.spec, input.name])).digest();
    // A version-5 shaped uuid from the first 16 bytes, the shape every evidence key's step id has.
    const b = Buffer.from(h.subarray(0, 16));
    b[6] = (b[6] & 0x0f) | 0x50;
    b[8] = (b[8] & 0x3f) | 0x80;
    const x = b.toString('hex');
    const stepId = `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
    return evidenceKey({ organizationId: input.organizationId, runId: input.suiteRunId, side: input.side, stepId, type: 'suite-artifact' });
}

export const isEvidenceUploadType = (t: string): t is EvidenceUploadType => (EVIDENCE_UPLOAD_TYPES as readonly string[]).includes(t);
export const isEvidenceContentType = (t: string): t is EvidenceContentType => (EVIDENCE_CONTENT_TYPES as readonly string[]).includes(t);

/**
 * How long evidence is kept (§11): the file store's sweep and the S3 bucket's
 * lifecycle rule both delete an object this many days after it was written.
 * A public link to an evidence image (libs/runtime-publish/domain/evidence-image-link.ts)
 * never outlives it.
 */
export const EVIDENCE_RETENTION_DAYS = 30;

/** Evidence URLs live at most 5 minutes (§7). */
export const EVIDENCE_MAX_TTL_SECONDS = 300;

const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;
const STEP_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class InvalidEvidenceKeyError extends Error {}

export function evidenceKey(input: {
    organizationId: string;
    runId: string;
    side: string;
    stepId: string;
    type: string;
}): string {
    const { organizationId, runId, side, stepId, type } = input;
    if (!SAFE_ID.test(organizationId) || !SAFE_ID.test(runId)) throw new InvalidEvidenceKeyError('invalid run');
    if (!STEP_ID.test(stepId)) throw new InvalidEvidenceKeyError('stepId must be a uuid');
    if (!(EVIDENCE_SIDES as readonly string[]).includes(side)) throw new InvalidEvidenceKeyError('invalid side');
    if (!(EVIDENCE_TYPES as readonly string[]).includes(type)) throw new InvalidEvidenceKeyError('invalid type');
    return `${organizationId}/${runId}/${side}/${stepId.toLowerCase()}/${type}`;
}

/** `{id}/`: the prefix of every key of an organization (or, for a Run id, of a Run); the id from the same closed set a key's is. */
export function evidenceOrganizationPrefix(id: string): string {
    if (!SAFE_ID.test(id)) throw new InvalidEvidenceKeyError('invalid prefix');
    return `${id}/`;
}

const sign = (secret: string, key: string, exp: number) =>
    createHmac('sha256', secret).update(`evidence\n${key}\n${exp}`).digest('base64url');

export interface SignedEvidenceUrl {
    url: string;
    expiresAt: string;
}

export function signEvidenceUrl(input: {
    baseUrl: string;
    key: string;
    secret: string;
    ttlSeconds: number;
    now?: Date;
}): SignedEvidenceUrl {
    if (!input.secret || input.secret.length < 32) throw new Error('evidence signing secret must have at least 32 characters');
    const ttl = Math.min(Math.max(1, Math.floor(input.ttlSeconds)), EVIDENCE_MAX_TTL_SECONDS);
    const exp = Math.floor((input.now ?? new Date()).getTime() / 1000) + ttl;
    const url = new URL(`${input.baseUrl.replace(/\/+$/, '')}/${input.key}`);
    // Nothing else goes in the URL: the evidence server always answers as an
    // attachment, whatever a parameter would ask (the signature covers the key and exp only).
    url.searchParams.set('exp', String(exp));
    url.searchParams.set('sig', sign(input.secret, input.key, exp));
    return { url: url.toString(), expiresAt: new Date(exp * 1000).toISOString() };
}

/** What the evidence server checks before serving the exact key. */
export function verifyEvidenceSignature(input: {
    key: string;
    exp: number;
    sig: string;
    secret: string;
    now?: Date;
}): boolean {
    const nowSec = Math.floor((input.now ?? new Date()).getTime() / 1000);
    if (!Number.isInteger(input.exp) || input.exp <= nowSec || input.exp - nowSec > EVIDENCE_MAX_TTL_SECONDS) return false;
    const expected = Buffer.from(sign(input.secret, input.key, input.exp));
    const given = Buffer.from(String(input.sig ?? ''));
    return expected.length === given.length && timingSafeEqual(expected, given);
}

/**
 * Upload grants (EVIDENCE-CAPTURE-DESIGN "Transport and storage"): the worker
 * signs one per artifact with the probe step; the cell PUTs (S3: POSTs) that artifact to
 * the evidence store with it. A grant is bound to the exact key (org, Run,
 * side, step, type), one content type, a byte ceiling, a nonce (single use)
 * and a short expiry. Its signature is domain-separated from a read URL's,
 * so neither can stand in for the other.
 */
export const EVIDENCE_UPLOAD_MAX_TTL_SECONDS = 900;

export interface UploadGrant {
    type: EvidenceUploadType;
    /**
     * Without `form`: PUT here with Content-Type `contentType` and at most `maxBytes` bytes (the evidence server, which
     * counts them). With `form`: a multipart POST here of these fields, then the file (an S3 POST policy, whose signed
     * conditions bound the size, so the store refuses a larger body before it lands).
     */
    url: string;
    form?: Record<string, string>;
    contentType: EvidenceContentType;
    maxBytes: number;
    expiresAt: string;
}

const signUpload = (secret: string, g: { key: string; contentType: string; maxBytes: number; exp: number; nonce: string }) =>
    createHmac('sha256', secret).update(`evidence-upload\n${g.key}\n${g.contentType}\n${g.maxBytes}\n${g.exp}\n${g.nonce}`).digest('base64url');

const NONCE = /^[A-Za-z0-9_-]{16,64}$/;

export function signUploadGrant(input: {
    baseUrl: string;
    organizationId: string;
    runId: string;
    side: EvidenceSide;
    stepId: string;
    type: EvidenceUploadType;
    secret: string;
    ttlSeconds: number;
    nonce: string;
    now?: Date;
}): UploadGrant {
    if (!input.secret || input.secret.length < 32) throw new Error('evidence signing secret must have at least 32 characters');
    if (!NONCE.test(input.nonce)) throw new Error('upload grant nonce must be 16 to 64 url-safe characters');
    const key = evidenceKey({ organizationId: input.organizationId, runId: input.runId, side: input.side, stepId: input.stepId, type: input.type });
    const { contentType, maxBytes } = evidenceUploadLimit(input.type);
    const ttl = Math.min(Math.max(1, Math.floor(input.ttlSeconds)), EVIDENCE_UPLOAD_MAX_TTL_SECONDS);
    const exp = Math.floor((input.now ?? new Date()).getTime() / 1000) + ttl;
    const url = new URL(`${input.baseUrl.replace(/\/+$/, '')}/${key}`);
    url.searchParams.set('exp', String(exp));
    url.searchParams.set('max', String(maxBytes));
    url.searchParams.set('nonce', input.nonce);
    url.searchParams.set('sig', signUpload(input.secret, { key, contentType, maxBytes, exp, nonce: input.nonce }));
    return { type: input.type, url: url.toString(), contentType, maxBytes, expiresAt: new Date(exp * 1000).toISOString() };
}

/**
 * What the evidence server checks before it stores an upload: the signature
 * over the exact key, the content type the request declares and the byte
 * ceiling; an expiry no further than the maximum; a type whose limits match.
 */
export function verifyUploadGrant(input: {
    key: string;
    contentType: string;
    maxBytes: number;
    exp: number;
    nonce: string;
    sig: string;
    secret: string;
    now?: Date;
}): boolean {
    const nowSec = Math.floor((input.now ?? new Date()).getTime() / 1000);
    if (!Number.isInteger(input.exp) || input.exp <= nowSec || input.exp - nowSec > EVIDENCE_UPLOAD_MAX_TTL_SECONDS) return false;
    if (!NONCE.test(String(input.nonce ?? ''))) return false;
    const type = input.key.split('/')[4] ?? '';
    if (!isEvidenceUploadType(type)) return false;
    const limit = evidenceUploadLimit(type);
    if (limit.contentType !== input.contentType || limit.maxBytes !== input.maxBytes) return false;
    const expected = Buffer.from(signUpload(input.secret, { key: input.key, contentType: input.contentType, maxBytes: input.maxBytes, exp: input.exp, nonce: input.nonce }));
    const given = Buffer.from(String(input.sig ?? ''));
    return expected.length === given.length && timingSafeEqual(expected, given);
}
