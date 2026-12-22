import { inspect } from 'util';

import { BaselineScreenshotSchema, UploadGrantSchema } from '@libs/runtime/protocol/messages';

import { evidenceKey, InvalidEvidenceKeyError } from './evidence';
import { evidenceObjectKey, evidenceStagingKey, loadS3EvidenceConfig, presignEvidenceRead, presignEvidenceUpload, s3ObjectLocation } from './evidence-s3';

const STEP = '0b9c8d7e-6f50-4a1b-9c2d-3e4f5a6b7c8d';
const NOW = new Date('2026-11-07T12:00:00Z');
const SECRET = 'not-a-real-secret-key-0000000000000000000';

const env = (over: Record<string, string> = {}) => ({
    RUNTIME_EVIDENCE_S3_BUCKET: 'kodus-evidence',
    RUNTIME_EVIDENCE_S3_REGION: 'us-east-1',
    RUNTIME_EVIDENCE_S3_ACCESS_KEY_ID: 'AKIDEVIDENCE',
    RUNTIME_EVIDENCE_S3_SECRET_ACCESS_KEY: SECRET,
    ...over,
});

const minio = () =>
    loadS3EvidenceConfig(
        env({ RUNTIME_EVIDENCE_S3_ENDPOINT: 'http://minio:9000', RUNTIME_EVIDENCE_S3_PUBLIC_ENDPOINT: 'http://localhost:9000', RUNTIME_EVIDENCE_S3_FORCE_PATH_STYLE: '1', RUNTIME_EVIDENCE_S3_PREFIX: 'rt' }),
        'RUNTIME_',
    );

describe('loadS3EvidenceConfig', () => {
    it('defaults to AWS virtual-hosted URLs in the region, with no prefix', () => {
        const c = loadS3EvidenceConfig(env({ RUNTIME_EVIDENCE_S3_REGION: 'sa-east-1' }), 'RUNTIME_');
        expect(c).toMatchObject({ bucket: 'kodus-evidence', region: 'sa-east-1', endpoint: 'https://s3.sa-east-1.amazonaws.com', publicEndpoint: 'https://s3.sa-east-1.amazonaws.com', forcePathStyle: false, prefix: '' });
        expect(s3ObjectLocation(c, 'a/b')).toEqual({ origin: 'https://kodus-evidence.s3.sa-east-1.amazonaws.com', path: '/a/b' });
    });

    it('takes a MinIO endpoint, path style, a public endpoint and a prefix', () => {
        const c = minio();
        expect(c.prefix).toBe('rt/');
        expect(s3ObjectLocation(c, 'rt/a')).toEqual({ origin: 'http://minio:9000', path: '/kodus-evidence/rt/a' });
        expect(s3ObjectLocation(c, 'rt/a', { public: true })).toEqual({ origin: 'http://localhost:9000', path: '/kodus-evidence/rt/a' });
    });

    it('never shows the secret: not in JSON, a spread or inspect', () => {
        const c = loadS3EvidenceConfig(env({ RUNTIME_EVIDENCE_S3_SESSION_TOKEN: 'session-token-value' }), 'RUNTIME_');
        expect(c.credentials.secretAccessKey).toBe(SECRET);
        expect(c.credentials.sessionToken).toBe('session-token-value');
        for (const shown of [JSON.stringify(c), JSON.stringify({ ...c.credentials }), inspect(c, { depth: 5 })]) {
            expect(shown).not.toContain(SECRET);
            expect(shown).not.toContain('session-token-value');
        }
    });

    it('refuses a missing bucket or credential, a bad prefix and an endpoint with credentials', () => {
        expect(() => loadS3EvidenceConfig(env({ RUNTIME_EVIDENCE_S3_BUCKET: '' }), 'RUNTIME_')).toThrow('BUCKET');
        expect(() => loadS3EvidenceConfig(env({ RUNTIME_EVIDENCE_S3_SECRET_ACCESS_KEY: '' }), 'RUNTIME_')).toThrow('SECRET_ACCESS_KEY');
        expect(() => loadS3EvidenceConfig(env({ RUNTIME_EVIDENCE_S3_PREFIX: '../x' }), 'RUNTIME_')).toThrow('PREFIX');
        expect(() => loadS3EvidenceConfig(env({ RUNTIME_EVIDENCE_S3_PREFIX: 'a b' }), 'RUNTIME_')).toThrow('PREFIX');
        expect(() => loadS3EvidenceConfig(env({ RUNTIME_EVIDENCE_S3_ENDPOINT: 'https://u:p@s3.example.com' }), 'RUNTIME_')).toThrow('ENDPOINT');
    });

    it("with no key, signs with the task role's credentials (ECS), never a static key", () => {
        const c = loadS3EvidenceConfig(
            env({ RUNTIME_EVIDENCE_S3_ACCESS_KEY_ID: '', RUNTIME_EVIDENCE_S3_SECRET_ACCESS_KEY: '', AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: '/v2/credentials/abc' }),
            'RUNTIME_',
        );
        expect(typeof (c.credentials as { ready?: unknown }).ready).toBe('function');
    });

    it("with no key and RUNTIME_EVIDENCE_S3_INSTANCE_ROLE, signs with the EC2 instance role's credentials", () => {
        const c = loadS3EvidenceConfig(env({ RUNTIME_EVIDENCE_S3_ACCESS_KEY_ID: '', RUNTIME_EVIDENCE_S3_SECRET_ACCESS_KEY: '', RUNTIME_EVIDENCE_S3_INSTANCE_ROLE: 'true' }), 'RUNTIME_');
        expect(typeof (c.credentials as { ready?: unknown }).ready).toBe('function');
    });

    it('never falls back to the instance role unasked: on ECS on EC2 that is the host role, not the task role', () => {
        expect(() => loadS3EvidenceConfig(env({ RUNTIME_EVIDENCE_S3_ACCESS_KEY_ID: '', RUNTIME_EVIDENCE_S3_SECRET_ACCESS_KEY: '', RUNTIME_EVIDENCE_S3_INSTANCE_ROLE: 'false' }), 'RUNTIME_')).toThrow('ACCESS_KEY_ID');
    });

    it('a static key and the instance role together is refused, not one silently chosen', () => {
        expect(() => loadS3EvidenceConfig(env({ RUNTIME_EVIDENCE_S3_INSTANCE_ROLE: 'true' }), 'RUNTIME_')).toThrow('RUNTIME_EVIDENCE_S3_INSTANCE_ROLE');
    });

    it('with no key and no task role, still refuses to start', () => {
        expect(() => loadS3EvidenceConfig(env({ RUNTIME_EVIDENCE_S3_ACCESS_KEY_ID: '', RUNTIME_EVIDENCE_S3_SECRET_ACCESS_KEY: '' }), 'RUNTIME_')).toThrow('ACCESS_KEY_ID');
    });

    it("the product backend reads its own API_RUNTIME_EVIDENCE_S3_* names, never the Runtime's", () => {
        const api = loadS3EvidenceConfig(
            {
                API_RUNTIME_EVIDENCE_S3_BUCKET: 'product-evidence',
                API_RUNTIME_EVIDENCE_S3_REGION: 'sa-east-1',
                API_RUNTIME_EVIDENCE_S3_ACCESS_KEY_ID: 'AKIDREADONLY',
                API_RUNTIME_EVIDENCE_S3_SECRET_ACCESS_KEY: SECRET,
                API_RUNTIME_EVIDENCE_S3_PREFIX: 'ev',
            },
            'API_RUNTIME_',
        );
        expect(api).toMatchObject({ bucket: 'product-evidence', region: 'sa-east-1', prefix: 'ev/' });
        expect(api.credentials.accessKeyId).toBe('AKIDREADONLY');
        // The Runtime's names set and the product's unset: no fallback, the product stops naming its own variable.
        expect(() => loadS3EvidenceConfig(env(), 'API_RUNTIME_')).toThrow('API_RUNTIME_EVIDENCE_S3_BUCKET');
    });
});

describe('presigned evidence URLs', () => {
    const at = { organizationId: 'org-1', runId: 'run-1', side: 'pr' as const, stepId: STEP };

    const policyOf = (g: { form?: Record<string, string> }) => JSON.parse(Buffer.from(g.form!.policy, 'base64').toString('utf8'));

    it('a grant is a presigned POST of the staging key: its content type and its size ceiling are in the signed policy, and the cell protocol accepts it', () => {
        for (const [cfg, url] of [
            [minio(), 'http://localhost:9000/kodus-evidence'],
            [loadS3EvidenceConfig(env(), 'RUNTIME_'), 'https://kodus-evidence.s3.us-east-1.amazonaws.com/'],
        ] as const) {
            const g = presignEvidenceUpload(cfg, { ...at, type: 'screenshot-0', ttlSeconds: 600, now: NOW });
            const staging = evidenceStagingKey(cfg, evidenceKey({ ...at, type: 'screenshot-0' }));
            expect(g).toMatchObject({ type: 'screenshot-0', contentType: 'image/png', maxBytes: 2 * 1024 * 1024, expiresAt: '2026-11-07T12:10:00.000Z', url });
            expect(staging).toContain('.uploads/org-1/run-1/pr/');
            expect(g.form).toMatchObject({ 'key': staging, 'Content-Type': 'image/png', 'x-amz-algorithm': 'AWS4-HMAC-SHA256', 'x-amz-date': '20261107T120000Z' });
            const policy = policyOf(g);
            expect(policy.expiration).toBe('2026-11-07T12:10:00.000Z');
            expect(policy.conditions).toEqual(
                expect.arrayContaining([
                    { bucket: 'kodus-evidence' },
                    { key: staging },
                    { 'Content-Type': 'image/png' },
                    // The store refuses a body past the type's ceiling before it lands: a cell cannot store more with this grant.
                    ['content-length-range', 0, 2 * 1024 * 1024],
                ]),
            );
            expect(UploadGrantSchema.safeParse(g).success).toBe(true);
        }
    });

    it("binds each type's own ceiling, not one for all", () => {
        expect(policyOf(presignEvidenceUpload(minio(), { ...at, type: 'cast', ttlSeconds: 600, now: NOW })).conditions).toContainEqual(['content-length-range', 0, 512 * 1024]);
        expect(policyOf(presignEvidenceUpload(minio(), { ...at, type: 'video', ttlSeconds: 600, now: NOW })).conditions).toContainEqual(['content-length-range', 0, 20 * 1024 * 1024]);
    });

    it('a grant lives at most 15 minutes', () => {
        const g = presignEvidenceUpload(minio(), { ...at, type: 'video', ttlSeconds: 99_999, now: NOW });
        expect(policyOf(g).expiration).toBe('2026-11-07T12:15:00.000Z');
        expect(g.expiresAt).toBe('2026-11-07T12:15:00.000Z');
    });

    it('a read is never signed for anything but an evidence key: not the staging prefix a cell writes, not a bare object', () => {
        const cfg = minio();
        const key = evidenceKey({ ...at, type: 'screenshot-0' });
        for (const bad of [`.uploads/${key}`, `${key}/x`, 'org-1/run-1', `org-1/../run-1/pr/${STEP}/screenshot-0`, '']) {
            expect(() => presignEvidenceRead(cfg, { key: bad, ttlSeconds: 60, now: NOW })).toThrow(InvalidEvidenceKeyError);
            expect(() => presignEvidenceRead(cfg, { key: bad, ttlSeconds: 60, now: NOW, server: true })).toThrow(InvalidEvidenceKeyError);
        }
    });

    it('a read is a presigned GET of the evidence key: attachment, its type, no cache, at most 5 minutes', () => {
        const cfg = minio();
        const key = evidenceKey({ ...at, type: 'screenshot-0' });
        const r = presignEvidenceRead(cfg, { key, ttlSeconds: 3_600, now: NOW });
        const u = new URL(r.url);
        expect(u.origin).toBe('http://localhost:9000');
        expect(u.pathname).toBe(`/kodus-evidence/${evidenceObjectKey(cfg, key)}`);
        expect(u.searchParams.get('X-Amz-Expires')).toBe('300');
        expect(u.searchParams.get('response-content-type')).toBe('image/png');
        expect(u.searchParams.get('response-content-disposition')).toBe(`attachment; filename="pr-${STEP}-screenshot-0.png"`);
        expect(u.searchParams.get('response-cache-control')).toBe('private, no-store');
        expect(r.expiresAt).toBe('2026-11-07T12:05:00.000Z');
        // The cell reads a baseline screenshot with the same URL shape.
        expect(BaselineScreenshotSchema.safeParse({ step: 0, screenshot: 0, url: r.url }).success).toBe(true);
    });

    it('the protocol takes a bucket URL with no query only for a form grant; a PUT grant and a read URL still carry their signature in the query', () => {
        const g = presignEvidenceUpload(minio(), { ...at, type: 'logs', ttlSeconds: 600, now: NOW });
        const { form, ...put } = g;
        expect(UploadGrantSchema.safeParse(put).success).toBe(false);
        expect(UploadGrantSchema.safeParse({ ...g, form: { ...form, 'bad name': 'x' } }).success).toBe(false);
        expect(BaselineScreenshotSchema.safeParse({ step: 0, screenshot: 0, url: g.url }).success).toBe(false);
    });

    it('a type the worker does not know is served as bytes', () => {
        const r = presignEvidenceRead(minio(), { key: evidenceKey({ ...at, type: 'proxy_log' }), ttlSeconds: 60, now: NOW });
        expect(new URL(r.url).searchParams.get('response-content-type')).toBe('application/octet-stream');
    });
});
