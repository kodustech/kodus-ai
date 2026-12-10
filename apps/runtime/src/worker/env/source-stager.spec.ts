import { mkdtempSync, readdirSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { SOURCE_REDEEM_PATH } from '@libs/runtime/run/source-ticket';

import { ProductSourceStager } from './source-stager';

const TICKET = 'kodus-source:v1:sealed';
const SHA = 'a'.repeat(40);
const input = { ticket: TICKET, sha: SHA, organizationId: 'org-a', claimId: 'claim-0123', repo: 'primary' };

const streamOf = (chunks: Uint8Array[]) =>
    new ReadableStream<Uint8Array>({
        start(c) {
            for (const x of chunks) c.enqueue(x);
            c.close();
        },
    });

class FakeS3 {
    readonly objects = new Map<string, Buffer>();
    heads = 0;
    async head(key: string) {
        this.heads++;
        const o = this.objects.get(key);
        return o ? { contentLength: o.length, contentType: 'application/gzip', etag: '"e"', meta: {} } : null;
    }
    async putStream(key: string, body: ReadableStream<Uint8Array>, length: number) {
        const parts: Buffer[] = [];
        for await (const c of body as unknown as AsyncIterable<Uint8Array>) parts.push(Buffer.from(c));
        const all = Buffer.concat(parts);
        if (all.length !== length) throw new Error('length mismatch');
        this.objects.set(key, all);
    }
}

const setup = (answer: (url: string, init: RequestInit) => Promise<Response>, opts: { maxBytes?: number } = {}) => {
    const s3 = new FakeS3();
    const calls: Array<{ url: string; body: any }> = [];
    const tmp = mkdtempSync(join(tmpdir(), 'stager-spec-'));
    const stager = new ProductSourceStager({
        productBaseUrl: 'https://api.example/',
        s3: s3 as any,
        prefix: 'rt/',
        fetch: (async (url: string, init: RequestInit) => {
            calls.push({ url, body: JSON.parse(String(init.body)) });
            return answer(url, init);
        }) as any,
        sleep: async () => undefined,
        tmpDir: tmp,
        ...opts,
    });
    return { s3, calls, stager, tmp };
};

describe('ProductSourceStager', () => {
    it('redeems the ticket for the commit and puts the tarball under the claim key', async () => {
        const { s3, calls, stager, tmp } = setup(async () => new Response(streamOf([Buffer.from('gz-1'), Buffer.from('gz-2')]), { status: 200 }));
        const out = await stager.stage(input);
        expect(out).toEqual({ key: 'rt/sources/org-a/claim-0123/primary.tar.gz' });
        expect(calls).toEqual([{ url: `https://api.example/${SOURCE_REDEEM_PATH}`, body: { ticket: TICKET, sha: SHA } }]);
        expect(s3.objects.get('rt/sources/org-a/claim-0123/primary.tar.gz')?.toString()).toBe('gz-1gz-2');
        expect(readdirSync(tmp)).toEqual([]);
    });

    it('another round of the claim reuses the object without redeeming again', async () => {
        const { s3, calls, stager } = setup(async () => new Response(streamOf([Buffer.from('gz')]), { status: 200 }));
        s3.objects.set('rt/sources/org-a/claim-0123/primary.tar.gz', Buffer.from('gz'));
        expect(await stager.stage(input)).toEqual({ key: 'rt/sources/org-a/claim-0123/primary.tar.gz' });
        expect(calls).toHaveLength(0);
    });

    it.each([
        [401, 'refused the source ticket'],
        [403, 'refused the source ticket'],
        [404, 'no such repository or commit'],
        [502, 'answered 502'],
    ])('a %s from the product is a failure that names no ticket', async (status, words) => {
        const { s3, stager } = setup(async () => new Response(`{"echo":"${TICKET}"}`, { status }));
        const out = await stager.stage(input);
        expect(out).toEqual({ failed: expect.stringContaining(words) });
        expect(JSON.stringify(out)).not.toContain(TICKET);
        expect(s3.objects.size).toBe(0);
    });

    it('a tarball past the ceiling is refused and nothing is stored', async () => {
        const { s3, stager, tmp } = setup(async () => new Response(streamOf([Buffer.alloc(600), Buffer.alloc(600)]), { status: 200 }), { maxBytes: 1000 });
        expect(await stager.stage(input)).toEqual({ failed: expect.stringContaining('2 GiB') });
        expect(s3.objects.size).toBe(0);
        expect(readdirSync(tmp)).toEqual([]);
    });

    it('a request that never reached the product is sent again', async () => {
        let n = 0;
        const { calls, stager } = setup(async () => {
            if (n++ === 0) throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
            return new Response(streamOf([Buffer.from('gz')]), { status: 200 });
        });
        expect(await stager.stage(input)).toEqual({ key: 'rt/sources/org-a/claim-0123/primary.tar.gz' });
        expect(calls).toHaveLength(2);
    });

    it('a store that refuses the put is a failure', async () => {
        const { s3, stager } = setup(async () => new Response(streamOf([Buffer.from('gz')]), { status: 200 }));
        s3.putStream = async () => {
            throw new Error('s3 put failed: 403');
        };
        expect(await stager.stage(input)).toEqual({ failed: expect.stringContaining('source store refused') });
    });
});
