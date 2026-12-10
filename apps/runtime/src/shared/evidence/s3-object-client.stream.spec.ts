import { S3ObjectClient, S3RequestError } from './s3-object-client';
import { isSourceKeyOf, sourceObjectKey } from './source-objects';

// The streamed calls the source path uses: a PUT of a body of known length read as it is sent (unsigned payload,
// the length stated), and a GET whose body is handed on unread.

const cfg = {
    bucket: 'runtime-bucket',
    region: 'us-east-1',
    endpoint: 'http://s3.local',
    publicEndpoint: 'http://s3.local',
    forcePathStyle: true,
    prefix: 'rt/',
    credentials: { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'secret' },
};

const streamOf = (s: string) =>
    new ReadableStream<Uint8Array>({
        start(c) {
            c.enqueue(new TextEncoder().encode(s));
            c.close();
        },
    });

describe('S3ObjectClient streams', () => {
    it('putStream states the length, signs an unsigned payload and sends the body as a stream', async () => {
        const seen: any[] = [];
        const client = new S3ObjectClient(cfg, {
            fetch: (async (url: string, init: any) => {
                seen.push({ url, init, body: await new Response(init.body).text() });
                return new Response(null, { status: 200 });
            }) as any,
        });
        await client.putStream('rt/sources/org-a/claim-1/primary.tar.gz', streamOf('tarball'), 7, 'application/gzip');
        expect(seen).toHaveLength(1);
        expect(seen[0].url).toBe('http://s3.local/runtime-bucket/rt/sources/org-a/claim-1/primary.tar.gz');
        expect(seen[0].init).toMatchObject({ method: 'PUT', duplex: 'half' });
        expect(seen[0].init.headers).toMatchObject({ 'content-length': '7', 'x-amz-content-sha256': 'UNSIGNED-PAYLOAD', 'content-type': 'application/gzip' });
        expect(seen[0].body).toBe('tarball');
    });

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
});

describe('source object keys', () => {
    it('are the claim folder under the prefix, and refuse a part that could leave it', () => {
        expect(sourceObjectKey('rt/', 'org-a', 'claim-1', 'primary')).toBe('rt/sources/org-a/claim-1/primary.tar.gz');
        expect(() => sourceObjectKey('', 'org/../b', 'claim-1', 'primary')).toThrow();
        expect(() => sourceObjectKey('', 'org-a', 'claim-1', '../x')).toThrow();
    });

    it("a key is a claim's only when it ends in that claim's folder and repository, under a well formed prefix", () => {
        expect(isSourceKeyOf('rt/sources/org-a/claim-1/primary.tar.gz', 'org-a', 'claim-1', 'primary')).toBe(true);
        expect(isSourceKeyOf('sources/org-a/claim-1/billing.tar.gz', 'org-a', 'claim-1', 'billing')).toBe(true);
        expect(isSourceKeyOf('rt/sources/org-a/claim-2/primary.tar.gz', 'org-a', 'claim-1', 'primary')).toBe(false);
        expect(isSourceKeyOf('rt/sources/org-b/claim-1/primary.tar.gz', 'org-a', 'claim-1', 'primary')).toBe(false);
        expect(isSourceKeyOf('../sources/org-a/claim-1/primary.tar.gz', 'org-a', 'claim-1', 'primary')).toBe(false);
        expect(isSourceKeyOf('evil-sources/org-a/claim-1/primary.tar.gz', 'org-a', 'claim-1', 'primary')).toBe(false);
    });
});
