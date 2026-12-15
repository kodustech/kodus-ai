import { NotFoundException, ServiceUnavailableException } from '@nestjs/common';

import { evidenceImageTokenHash, type EvidenceImageLink } from '@libs/runtime-publish/domain/evidence-image-link';
import { InMemoryEvidenceImageLinkStore } from '@libs/runtime-publish/testing';
import { InvalidEvidenceKeyError } from '@libs/runtime/contracts/evidence';

import { signedEvidenceUrlOf } from '../application/evidence-url';
import { GetPublicEvidenceImageUseCase } from '../application/use-cases/public-evidence-image.use-case';
import type { EvidenceObjectReader } from '../domain/evidence-object';
import { HttpEvidenceObjectReader } from '../infrastructure/http-evidence-object.reader';

const NOW = new Date('2026-12-08T12:00:00.000Z');
const STEP = '22222222-2222-4222-8222-222222222222';
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('rest-of-png')]);
const TOKEN_A = 'A'.repeat(43);
const TOKEN_B = 'B'.repeat(43);
const KEY_A = `org-a/run-a/pr/${STEP}/screenshot-0`;
const KEY_B = `org-b/run-b/pr/${STEP}/screenshot-0`;

const link = (token: string, patch: Partial<EvidenceImageLink> = {}): EvidenceImageLink => ({
    tokenHash: evidenceImageTokenHash(token),
    organizationId: 'org-a',
    runId: 'run-a',
    evidenceKey: KEY_A,
    contentType: 'image/png',
    expiresAt: '2026-12-20T00:00:00.000Z',
    createdAt: '2026-12-08T11:00:00.000Z',
    ...patch,
});

/** The evidence store: the bytes of each key, and every key read. */
class FakeObjects implements EvidenceObjectReader {
    readonly reads: string[] = [];
    constructor(private readonly objects: Record<string, Buffer>) {}
    async read(key: string) {
        this.reads.push(key);
        return this.objects[key] ?? null;
    }
}

async function setup(links: EvidenceImageLink[], objects: Record<string, Buffer> = { [KEY_A]: PNG, [KEY_B]: Buffer.concat([PNG, Buffer.from('org-b')]) }) {
    const store = new InMemoryEvidenceImageLinkStore();
    await store.insert(links);
    const reader = new FakeObjects(objects);
    const findLive = jest.spyOn(store, 'findLive');
    return { useCase: new GetPublicEvidenceImageUseCase(store, reader, () => NOW), reader, findLive };
}

describe('GET /runtime/public/evidence/:token', () => {
    it('serves the stored image with its stored content type and a cache age bounded by a day', async () => {
        const t = await setup([link(TOKEN_A)]);
        const out = await t.useCase.execute(TOKEN_A);
        expect(out.body.equals(PNG)).toBe(true);
        expect(out.contentType).toBe('image/png');
        expect(out.maxAgeSeconds).toBe(86_400);
        expect(t.reader.reads).toEqual([KEY_A]);
    });

    it('caps the cache age at the link expiry', async () => {
        const t = await setup([link(TOKEN_A, { expiresAt: '2026-12-08T12:10:00.000Z' })]);
        expect((await t.useCase.execute(TOKEN_A)).maxAgeSeconds).toBe(600);
    });

    it('an unknown token is 404', async () => {
        const t = await setup([link(TOKEN_A)]);
        await expect(t.useCase.execute('C'.repeat(43))).rejects.toBeInstanceOf(NotFoundException);
        expect(t.reader.reads).toEqual([]);
    });

    it('a malformed token is 404 without a database read', async () => {
        const t = await setup([link(TOKEN_A)]);
        for (const bad of ['', 'short', TOKEN_A + 'x', '../' + TOKEN_A.slice(3), undefined]) {
            await expect(t.useCase.execute(bad)).rejects.toBeInstanceOf(NotFoundException);
        }
        expect(t.findLive).not.toHaveBeenCalled();
    });

    it('an expired link is 404', async () => {
        const t = await setup([link(TOKEN_A, { expiresAt: '2026-12-08T11:59:59.000Z' })]);
        await expect(t.useCase.execute(TOKEN_A)).rejects.toBeInstanceOf(NotFoundException);
        expect(t.reader.reads).toEqual([]);
    });

    it.each([
        ['a log', `org-a/run-a/pr/${STEP}/logs`],
        ['a HAR', `org-a/run-a/pr/${STEP}/har`],
        ['a trace', `org-a/run-a/pr/${STEP}/trace`],
        ['the app output', `org-a/run-a/pr/${STEP}/output`],
        ['an input', `org-a/run-a/pr/${STEP}/input`],
        ['a video', `org-a/run-a/pr/${STEP}/video`],
    ])('a link to %s is refused, never read', async (_what, evidenceKey) => {
        const t = await setup([link(TOKEN_A, { evidenceKey })], { [evidenceKey]: PNG });
        await expect(t.useCase.execute(TOKEN_A)).rejects.toBeInstanceOf(NotFoundException);
        expect(t.reader.reads).toEqual([]);
    });

    it('a non-image stored content type is refused', async () => {
        const t = await setup([link(TOKEN_A, { contentType: 'text/html' as any })]);
        await expect(t.useCase.execute(TOKEN_A)).rejects.toBeInstanceOf(NotFoundException);
        expect(t.reader.reads).toEqual([]);
    });

    it('bytes that are not an image of the stored type are refused', async () => {
        const t = await setup([link(TOKEN_A)], { [KEY_A]: Buffer.from('<html><script>alert(1)</script>') });
        await expect(t.useCase.execute(TOKEN_A)).rejects.toBeInstanceOf(NotFoundException);
    });

    it('an object the store no longer has is 404', async () => {
        const t = await setup([link(TOKEN_A)], {});
        await expect(t.useCase.execute(TOKEN_A)).rejects.toBeInstanceOf(NotFoundException);
    });

    describe('security: a token serves only the exact key of its own org', () => {
        it("org A's token reads org A's key only, and org B's token org B's", async () => {
            const t = await setup([link(TOKEN_A), link(TOKEN_B, { organizationId: 'org-b', runId: 'run-b', evidenceKey: KEY_B })]);
            await t.useCase.execute(TOKEN_A);
            const b = await t.useCase.execute(TOKEN_B);
            expect(t.reader.reads).toEqual([KEY_A, KEY_B]);
            expect(b.body.toString()).toContain('org-b');
        });

        it("a row of org A that names org B's key (a tampered or buggy row) is never served", async () => {
            const t = await setup([link(TOKEN_A, { evidenceKey: KEY_B })]);
            await expect(t.useCase.execute(TOKEN_A)).rejects.toBeInstanceOf(NotFoundException);
            expect(t.reader.reads).toEqual([]);
        });

        it("a row of org A that names another Run's key is never served", async () => {
            const t = await setup([link(TOKEN_A, { evidenceKey: `org-a/run-other/pr/${STEP}/screenshot-0` })]);
            await expect(t.useCase.execute(TOKEN_A)).rejects.toBeInstanceOf(NotFoundException);
            expect(t.reader.reads).toEqual([]);
        });

        it('the token is found by its hash: the raw token is not a key of the store', async () => {
            const t = await setup([link(TOKEN_A)]);
            await t.useCase.execute(TOKEN_A);
            expect(t.findLive).toHaveBeenCalledWith(evidenceImageTokenHash(TOKEN_A), NOW);
        });
    });
});

describe('HttpEvidenceObjectReader', () => {
    const S3 = {
        bucket: 'evidence-bucket',
        region: 'us-east-1',
        endpoint: 'http://minio.internal:9000',
        publicEndpoint: 'https://evidence.kodus.test',
        forcePathStyle: true,
        prefix: '',
        credentials: { accessKeyId: 'AKIDTEST', secretAccessKey: 'test-secret-not-real' },
    };
    const answer = (body: Buffer | null, init: ResponseInit = {}) => new Response(body ? new Uint8Array(body) : null, init);

    it('reads the exact key on the server endpoint, refusing redirects, never the public one', async () => {
        const fetchFn = jest.fn().mockResolvedValue(answer(PNG, { status: 200 }));
        const reader = new HttpEvidenceObjectReader({ evidenceStore: 's3', evidenceS3: S3 }, fetchFn, () => NOW);
        expect((await reader.read(KEY_A, 1024))?.equals(PNG)).toBe(true);
        const [url, init] = fetchFn.mock.calls[0];
        expect(url.startsWith(`http://minio.internal:9000/evidence-bucket/${KEY_A}?`)).toBe(true);
        expect(init.redirect).toBe('error');
    });

    it("never signs a read of a cell's staging upload (.uploads/): the API reads evidence keys only", async () => {
        const fetchFn = jest.fn().mockResolvedValue(answer(PNG, { status: 200 }));
        const reader = new HttpEvidenceObjectReader({ evidenceStore: 's3', evidenceS3: S3 }, fetchFn, () => NOW);
        await expect(reader.read(`.uploads/${KEY_A}`, 1024)).rejects.toBeInstanceOf(InvalidEvidenceKeyError);
        expect(() => signedEvidenceUrlOf({ evidenceStore: 's3', evidenceS3: S3, evidenceTtlSeconds: 300 }, `.uploads/${KEY_A}`, NOW)).toThrow(InvalidEvidenceKeyError);
        expect(fetchFn).not.toHaveBeenCalled();
    });

    it('answers null for a missing or a too large object, and throws when the store fails', async () => {
        const reader = (res: Response) => new HttpEvidenceObjectReader({ evidenceStore: 's3', evidenceS3: S3 }, jest.fn().mockResolvedValue(res), () => NOW);
        expect(await reader(answer(null, { status: 404 })).read(KEY_A, 1024)).toBeNull();
        expect(await reader(answer(Buffer.alloc(2048), { status: 200 })).read(KEY_A, 1024)).toBeNull();
        await expect(reader(answer(null, { status: 500 })).read(KEY_A, 1024)).rejects.toBeInstanceOf(ServiceUnavailableException);
    });

    it('reads through the evidence server of the file store with a short signed URL', async () => {
        const fetchFn = jest.fn().mockResolvedValue(answer(PNG, { status: 200 }));
        const reader = new HttpEvidenceObjectReader({ evidenceStore: 'file', evidenceBaseUrl: 'http://evidence.internal:3420', evidenceSigningSecret: 's'.repeat(32) }, fetchFn, () => NOW);
        await reader.read(KEY_A, 1024);
        expect(fetchFn.mock.calls[0][0].startsWith(`http://evidence.internal:3420/${KEY_A}?exp=`)).toBe(true);
    });

    it('reads the file store on its server-side origin when one is set, not the origin browsers get', async () => {
        const fetchFn = jest.fn().mockResolvedValue(answer(PNG, { status: 200 }));
        const reader = new HttpEvidenceObjectReader(
            { evidenceStore: 'file', evidenceBaseUrl: 'https://evidence.kodus.test', evidenceServerUrl: 'http://runtime-worker:3420', evidenceSigningSecret: 's'.repeat(32) },
            fetchFn,
            () => NOW,
        );
        await reader.read(KEY_A, 1024);
        expect(fetchFn.mock.calls[0][0].startsWith(`http://runtime-worker:3420/${KEY_A}?exp=`)).toBe(true);
    });

    it('an evidence store it cannot reach is unavailable, not an unexpected error', async () => {
        const fetchFn = jest.fn().mockRejectedValue(new TypeError('fetch failed'));
        const reader = new HttpEvidenceObjectReader({ evidenceStore: 'file', evidenceBaseUrl: 'http://127.0.0.1:3420', evidenceSigningSecret: 's'.repeat(32) }, fetchFn, () => NOW);
        await expect(reader.read(KEY_A, 1024)).rejects.toBeInstanceOf(ServiceUnavailableException);
    });
});
