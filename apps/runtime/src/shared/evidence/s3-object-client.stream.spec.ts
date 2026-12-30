import { createHash } from 'crypto';

import { S3ObjectClient, S3RequestError, UploadBodyError } from './s3-object-client';
import { isSourceKeyOf, sourceObjectKey, sourcesPrefixOf } from './source-objects';

// The streamed calls the source path uses: a multipart upload of a body of unknown length (parts bounded, the
// digest computed on the way, aborted on any failure), and a GET whose body is handed on unread.

const cfg = {
    bucket: 'runtime-bucket',
    region: 'us-east-1',
    endpoint: 'http://s3.local',
    publicEndpoint: 'http://s3.local',
    forcePathStyle: true,
    prefix: 'rt/',
    credentials: { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'secret' },
};

const streamOf = (chunks: string[]) =>
    new ReadableStream<Uint8Array>({
        start(c) {
            for (const s of chunks) c.enqueue(new TextEncoder().encode(s));
            c.close();
        },
    });

type Seen = { method: string; url: URL; body: string; headers: Record<string, string> };

/** A fake S3 for the multipart calls; `fail` answers a call by its op instead. */
function fakeS3(fail: (s: Seen) => Response | undefined = () => undefined) {
    const seen: Seen[] = [];
    const fetch = (async (url: string, init: any) => {
        const s: Seen = { method: init.method, url: new URL(url), body: init.body ? Buffer.from(init.body).toString() : '', headers: init.headers };
        seen.push(s);
        const failed = fail(s);
        if (failed) return failed;
        const q = s.url.searchParams;
        if (s.method === 'POST' && q.has('uploads')) return new Response('<InitiateMultipartUploadResult><UploadId>up-1</UploadId></InitiateMultipartUploadResult>', { status: 200 });
        if (s.method === 'PUT' && q.has('partNumber')) return new Response(null, { status: 200, headers: { etag: `"p${q.get('partNumber')}"` } });
        if (s.method === 'POST' && q.has('uploadId')) return new Response('<CompleteMultipartUploadResult><ETag>&quot;whole-2&quot;</ETag></CompleteMultipartUploadResult>', { status: 200 });
        if (s.method === 'DELETE' && q.has('uploadId')) return new Response(null, { status: 204 });
        return new Response(null, { status: 500 });
    }) as any;
    return { seen, client: new S3ObjectClient(cfg, { fetch }) };
}

const parts = (seen: Seen[]) => seen.filter((s) => s.method === 'PUT' && s.url.searchParams.has('partNumber'));
const aborts = (seen: Seen[]) => seen.filter((s) => s.method === 'DELETE');

describe('S3ObjectClient.putStreamMultipart', () => {
    it('uploads the body in parts of the part size, the last one shorter, and returns its digest and size', async () => {
        const { seen, client } = fakeS3();
        const out = await client.putStreamMultipart('rt/sources/o/r/x.tar.gz', streamOf(['abcd', 'efghij', 'k']), 'application/gzip', { partBytes: 4, meta: { a: 'b' } });
        expect(out).toEqual({ size: 11, sha256: createHash('sha256').update('abcdefghijk').digest('hex'), etag: '"whole-2"' });
        expect(seen[0]).toMatchObject({ method: 'POST' });
        expect(seen[0].headers).toMatchObject({ 'content-type': 'application/gzip', 'x-amz-meta-a': 'b' });
        expect(parts(seen).map((p) => [p.url.searchParams.get('partNumber'), p.url.searchParams.get('uploadId'), p.body])).toEqual([
            ['1', 'up-1', 'abcd'],
            ['2', 'up-1', 'efgh'],
            ['3', 'up-1', 'ijk'],
        ]);
        const complete = seen.find((s) => s.method === 'POST' && s.url.searchParams.has('uploadId'))!;
        expect(complete.body).toContain('<Part><PartNumber>1</PartNumber><ETag>&quot;p1&quot;</ETag></Part>');
        expect(complete.body).toContain('<PartNumber>3</PartNumber>');
        expect(aborts(seen)).toHaveLength(0);
    });

    it('a part S3 refuses aborts the upload and throws its status', async () => {
        const { seen, client } = fakeS3((s) => (s.url.searchParams.get('partNumber') === '2' ? new Response('<Error><Code>SlowDown</Code></Error>', { status: 503 }) : undefined));
        await expect(client.putStreamMultipart('k', streamOf(['abcd', 'efgh', 'ij']), 'application/gzip', { partBytes: 4 })).rejects.toMatchObject({ status: 503, code: 'SlowDown' });
        expect(aborts(seen).map((a) => a.url.searchParams.get('uploadId'))).toEqual(['up-1']);
        expect(seen.some((s) => s.method === 'POST' && s.url.searchParams.has('uploadId'))).toBe(false);
    });

    it('a body that fails while it is read aborts the upload (UploadBodyError)', async () => {
        const { seen, client } = fakeS3();
        let n = 0;
        const body = new ReadableStream<Uint8Array>({
            pull(c) {
                if (n++ === 0) c.enqueue(new TextEncoder().encode('abcdef'));
                else c.error(new Error('socket hang up'));
            },
        });
        await expect(client.putStreamMultipart('k', body, 'application/gzip', { partBytes: 4 })).rejects.toBeInstanceOf(UploadBodyError);
        expect(aborts(seen)).toHaveLength(1);
    });

    it('a body past maxBytes is refused TooLarge and aborted; an empty body is EmptyBody and aborted', async () => {
        const big = fakeS3();
        await expect(big.client.putStreamMultipart('k', streamOf(['abcd', 'efgh']), 'application/gzip', { partBytes: 4, maxBytes: 6 })).rejects.toMatchObject({ status: 413, code: 'TooLarge' });
        expect(aborts(big.seen)).toHaveLength(1);
        const empty = fakeS3();
        await expect(empty.client.putStreamMultipart('k', streamOf([]), 'application/gzip')).rejects.toMatchObject({ status: 400, code: 'EmptyBody' });
        expect(aborts(empty.seen)).toHaveLength(1);
    });

    it('a multipart start S3 refuses cancels the body: the download ends with it, no upload to abort', async () => {
        const { seen, client } = fakeS3((s) => (s.url.searchParams.has('uploads') ? new Response('<Error><Code>SlowDown</Code></Error>', { status: 503 }) : undefined));
        let cancelled = 0;
        const body = new ReadableStream<Uint8Array>({
            pull() {
                // Stays open, as a download that still waits for bytes.
            },
            cancel() {
                cancelled++;
            },
        });
        await expect(client.putStreamMultipart('k', body, 'application/gzip')).rejects.toMatchObject({ status: 503, code: 'SlowDown' });
        expect(cancelled).toBe(1);
        expect(aborts(seen)).toHaveLength(0);
    });

    it('one chunk of several parts is split into parts of the part size, the rest kept for the next', async () => {
        const { seen, client } = fakeS3();
        const out = await client.putStreamMultipart('k', streamOf(['abcdefghij', 'kl']), 'application/gzip', { partBytes: 4 });
        expect(out.size).toBe(12);
        expect(parts(seen).map((p) => p.body)).toEqual(['abcd', 'efgh', 'ijkl']);
    });

    it('a complete that answers 200 with an error aborts', async () => {
        const { seen, client } = fakeS3((s) => (s.method === 'POST' && s.url.searchParams.has('uploadId') ? new Response('<Error><Code>InvalidPart</Code></Error>', { status: 200 }) : undefined));
        await expect(client.putStreamMultipart('k', streamOf(['ab']), 'application/gzip')).rejects.toBeInstanceOf(S3RequestError);
        expect(aborts(seen)).toHaveLength(1);
    });

    it('never holds more than two parts: the next part waits for the one uploading', async () => {
        let uploading = 0;
        let most = 0;
        const fetch = (async (url: string, init: any) => {
            const u = new URL(url);
            if (init.method === 'POST' && u.searchParams.has('uploads')) return new Response('<UploadId>up-1</UploadId>', { status: 200 });
            if (init.method === 'PUT') {
                uploading++;
                most = Math.max(most, uploading);
                await new Promise((r) => setTimeout(r, 5));
                uploading--;
                return new Response(null, { status: 200, headers: { etag: '"p"' } });
            }
            return new Response('<ETag>"w"</ETag>', { status: 200 });
        }) as any;
        const client = new S3ObjectClient(cfg, { fetch });
        await client.putStreamMultipart('k', streamOf(['aaaa', 'bbbb', 'cccc', 'dddd', 'eeee']), 'application/gzip', { partBytes: 4 });
        expect(most).toBe(1);
    });
});

describe('S3ObjectClient streams', () => {
    it('getStream hands on the body, reads null on 404 and refuses a stated length past the bound', async () => {
        let answer = () => new Response('tarball', { status: 200, headers: { 'content-length': '7' } });
        const client = new S3ObjectClient(cfg, { fetch: (async () => answer()) as any });
        const got = await client.getStream('k', { maxBytes: 100 });
        expect(got?.contentLength).toBe(7);
        expect(await new Response(got!.body).text()).toBe('tarball');
        await expect(client.getStream('k', { maxBytes: 3 })).rejects.toMatchObject({ status: 413 });
        answer = () => new Response('<Error><Code>NoSuchKey</Code></Error>', { status: 404 });
        expect(await client.getStream('k')).toBeNull();
        answer = () => new Response('<Error><Code>AccessDenied</Code></Error>', { status: 403 });
        await expect(client.getStream('k')).rejects.toBeInstanceOf(S3RequestError);
    });

    it('head reads Last-Modified and the metadata', async () => {
        const client = new S3ObjectClient(cfg, {
            fetch: (async () => new Response(null, { status: 200, headers: { 'content-length': '2', 'last-modified': 'Thu, 10 Dec 2026 12:00:00 GMT', 'x-amz-meta-sha256': 'ab' } })) as any,
        });
        expect(await client.head('k')).toMatchObject({ contentLength: 2, lastModified: new Date('2026-12-10T12:00:00Z'), meta: { sha256: 'ab' } });
    });
});

describe('source object keys', () => {
    const SHA = 'a'.repeat(40);
    const SCOPE = '0123456789abcdef'.repeat(2);
    it("are the commit's under the org's folder and the product's scope, and refuse a part that could leave it", () => {
        expect(sourceObjectKey({ prefix: 'rt/' }, { orgId: 'org-a', scope: SCOPE, sha: SHA })).toBe(`rt/sources/org-a/${SCOPE}/${SHA}.tar.gz`);
        expect(sourcesPrefixOf({ prefix: 'rt/' }, 'org-a')).toBe('rt/sources/org-a/');
        expect(() => sourceObjectKey({ prefix: '' }, { orgId: 'org/../b', scope: SCOPE, sha: SHA })).toThrow();
        expect(() => sourceObjectKey({ prefix: '' }, { orgId: 'org-a', scope: '../x', sha: SHA })).toThrow();
        expect(() => sourceObjectKey({ prefix: '' }, { orgId: 'org-a', scope: 'repo-1', sha: SHA })).toThrow();
        expect(() => sourceObjectKey({ prefix: '' }, { orgId: 'org-a', scope: SCOPE.toUpperCase(), sha: SHA })).toThrow();
        expect(() => sourceObjectKey({ prefix: '' }, { orgId: 'org-a', scope: SCOPE, sha: 'HEAD' })).toThrow();
    });

    it('two orgs, or two scopes, never name the same object', () => {
        const p = { prefix: 'rt/' };
        const keys = new Set([
            sourceObjectKey(p, { orgId: 'org-a', scope: SCOPE, sha: SHA }),
            sourceObjectKey(p, { orgId: 'org-b', scope: SCOPE, sha: SHA }),
            sourceObjectKey(p, { orgId: 'org-a', scope: 'f'.repeat(32), sha: SHA }),
        ]);
        expect(keys.size).toBe(3);
    });

    it("a key is the org's only under its folder and that prefix, with a 32-hex scope and a full commit", () => {
        const p = { prefix: 'rt/' };
        expect(isSourceKeyOf(p, 'org-a', `rt/sources/org-a/${SCOPE}/${SHA}.tar.gz`)).toBe(true);
        expect(isSourceKeyOf({ prefix: '' }, 'org-a', `sources/org-a/${SCOPE}/${SHA}.tar.gz`)).toBe(true);
        const sha256 = 'b'.repeat(64);
        expect(isSourceKeyOf(p, 'org-a', sourceObjectKey(p, { orgId: 'org-a', scope: SCOPE, sha: sha256 }))).toBe(true);
        expect(isSourceKeyOf(p, 'org-a', `rt/sources/org-a/${SCOPE}/${sha256.slice(0, 52)}.tar.gz`)).toBe(false);
        expect(isSourceKeyOf(p, 'org-a', `rt/sources/org-b/${SCOPE}/${SHA}.tar.gz`)).toBe(false);
        expect(isSourceKeyOf(p, 'org-a', `other/sources/org-a/${SCOPE}/${SHA}.tar.gz`)).toBe(false);
        expect(isSourceKeyOf(p, 'org-a', `rt/sources/org-a/../x/${SHA}.tar.gz`)).toBe(false);
        expect(isSourceKeyOf(p, 'org-a', `rt/sources/org-a/${SCOPE}/claim/${SHA}.tar.gz`)).toBe(false);
        expect(isSourceKeyOf(p, 'org-a', `rt/sources/org-a/${SCOPE}/primary.tar.gz`)).toBe(false);
        // A scope segment that is not the product's 32 lowercase hex: a repository id, too short, upper case.
        expect(isSourceKeyOf(p, 'org-a', `rt/sources/org-a/repo-1/${SHA}.tar.gz`)).toBe(false);
        expect(isSourceKeyOf(p, 'org-a', `rt/sources/org-a/${SCOPE.slice(1)}/${SHA}.tar.gz`)).toBe(false);
        expect(isSourceKeyOf(p, 'org-a', `rt/sources/org-a/${SCOPE.toUpperCase()}/${SHA}.tar.gz`)).toBe(false);
    });
});
