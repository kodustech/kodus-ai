import { createHash } from 'crypto';

import { SOURCE_AUTHORIZE_PATH, SOURCE_REDEEM_PATH, SOURCE_SCOPE_HEADER } from '@libs/runtime/run/source-ticket';

import { S3RequestError, UploadBodyError } from '../../shared/evidence/s3-object-client';
import { SOURCE_REUSE_MAX_AGE_MS } from '../../shared/evidence/source-objects';
import { ProductSourceStager } from './source-stager';

const TICKET = 'kodus-source:v1:sealed';
const SHA = 'a'.repeat(40);
const input = { ticket: TICKET, sha: SHA, organizationId: 'org-a', repositoryId: 'repo-1', repositoryName: 'acme/app', repo: 'primary' };
const IDENTITY = { ticket: TICKET, sha: SHA, organizationId: 'org-a', repositoryId: 'repo-1', repositoryName: 'acme/app' };
/** The product's source scope of the repository (opaque, 32 hex). */
const SCOPE = '0123456789abcdef'.repeat(2);
const OTHER_SCOPE = 'f'.repeat(32);
const KEY = `rt/sources/org-a/${SCOPE}/${SHA}.tar.gz`;
const NOW = Date.parse('2026-12-10T12:00:00Z');
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

const streamOf = (chunks: Uint8Array[]) =>
    new ReadableStream<Uint8Array>({
        start(c) {
            for (const x of chunks) c.enqueue(x);
            c.close();
        },
    });

type Obj = { body: Buffer; meta: Record<string, string>; lastModified: Date; etag: string };

class FakeS3 {
    readonly objects = new Map<string, Obj>();
    uploads = 0;
    copies = 0;
    failUpload?: () => Error;
    async head(key: string) {
        const o = this.objects.get(key);
        return o ? { contentLength: o.body.length, contentType: 'application/gzip', etag: o.etag, meta: o.meta, lastModified: o.lastModified } : null;
    }
    async putStreamMultipart(key: string, body: ReadableStream<Uint8Array>, _ct: string, opts: { maxBytes?: number }) {
        this.uploads++;
        const parts: Buffer[] = [];
        let n = 0;
        try {
            for await (const c of body as unknown as AsyncIterable<Uint8Array>) {
                n += c.byteLength;
                if (opts.maxBytes !== undefined && n > opts.maxBytes) throw new S3RequestError('put', 413, 'TooLarge');
                parts.push(Buffer.from(c));
            }
        } catch (e) {
            if (e instanceof S3RequestError) throw e;
            throw new UploadBodyError(e);
        }
        if (this.failUpload) throw this.failUpload();
        const all = Buffer.concat(parts);
        if (!all.length) throw new S3RequestError('put', 400, 'EmptyBody');
        const etag = `"e${this.uploads}"`;
        this.objects.set(key, { body: all, meta: {}, lastModified: new Date(NOW), etag });
        return { size: all.length, sha256: sha256(all.toString()), etag };
    }
    async copy(src: string, dest: string, opts: { meta?: Record<string, string>; ifMatch?: string }) {
        this.copies++;
        const o = this.objects.get(src);
        if (!o || (opts.ifMatch && opts.ifMatch !== o.etag)) return false;
        this.objects.set(dest, { ...o, meta: opts.meta ?? {} });
        return true;
    }
}

const authorized = (scope: unknown = SCOPE) => new Response(JSON.stringify(scope === null ? {} : { scope }), { status: 200, headers: { 'content-type': 'application/json' } });

/** `calls`: the redemptions; `auths`: the authorizations (the product's answer of each: `answer`, `authorize`). */
const setup = (answer: (n: number) => Promise<Response>, opts: { maxBytes?: number; authorize?: (n: number) => Promise<Response>; s3?: FakeS3 } = {}) => {
    const { authorize = async () => authorized(), s3 = new FakeS3(), ...rest } = opts;
    const calls: Array<{ url: string; body: any }> = [];
    const auths: Array<{ url: string; body: any }> = [];
    const sleeps: number[] = [];
    const logs: Array<Record<string, unknown>> = [];
    const stager = new ProductSourceStager({
        productBaseUrl: 'https://api.example/',
        s3: s3 as any,
        prefix: 'rt/',
        fetch: (async (url: string, init: RequestInit) => {
            if (url.endsWith(`/${SOURCE_AUTHORIZE_PATH}`)) {
                auths.push({ url, body: JSON.parse(String(init.body)) });
                return authorize(auths.length);
            }
            calls.push({ url, body: JSON.parse(String(init.body)) });
            return answer(calls.length);
        }) as any,
        sleep: async (ms) => {
            sleeps.push(ms);
        },
        now: () => NOW,
        log: (f) => logs.push(f),
        ...rest,
    });
    return { s3, calls, auths, stager, sleeps, logs };
};

const ok = (s = 'gz-1gz-2', scope: string | null = SCOPE) =>
    new Response(streamOf([Buffer.from(s.slice(0, 4)), Buffer.from(s.slice(4))]), { status: 200, headers: scope === null ? {} : { [SOURCE_SCOPE_HEADER]: scope } });

describe('ProductSourceStager', () => {
    it("reads the authorized scope inside the API's { data, statusCode, type } envelope (TransformInterceptor)", async () => {
        const wrapped = async () =>
            new Response(JSON.stringify({ data: { scope: SCOPE }, statusCode: 200, type: 'object' }), { status: 200, headers: { 'content-type': 'application/json' } });
        const { s3, stager } = setup(async () => ok(), { authorize: wrapped });
        const out = await stager.stage(input);
        expect(out).toEqual({ source: { kind: 'hub', key: KEY, sha256: sha256('gz-1gz-2'), size: 8 } });
        expect(s3.objects.get(KEY)?.body.toString()).toBe('gz-1gz-2');
    });

    it("authorizes, redeems the ticket with the expected identity and streams the tarball under the org's, scope's and commit's key", async () => {
        const { s3, calls, auths, stager } = setup(async () => ok());
        const out = await stager.stage(input);
        expect(out).toEqual({ source: { kind: 'hub', key: KEY, sha256: sha256('gz-1gz-2'), size: 8 } });
        expect(auths).toEqual([{ url: `https://api.example/${SOURCE_AUTHORIZE_PATH}`, body: IDENTITY }]);
        expect(calls).toEqual([{ url: `https://api.example/${SOURCE_REDEEM_PATH}`, body: IDENTITY }]);
        expect(s3.objects.get(KEY)?.body.toString()).toBe('gz-1gz-2');
        expect(s3.objects.get(KEY)?.meta).toEqual({ sha256: sha256('gz-1gz-2'), size: '8' });
    });

    it('a repository known by name only is authorized and redeemed by its name, with no id', async () => {
        const { calls, auths, stager } = setup(async () => ok());
        const { repositoryId: _id, ...byName } = input;
        expect(await stager.stage(byName)).toEqual({ source: expect.objectContaining({ key: KEY }) });
        const { repositoryId: _i, ...expected } = IDENTITY;
        expect(auths[0].body).toEqual(expected);
        expect(calls[0].body).toEqual(expected);
    });

    it('another claim of the commit in the same scope reuses an object younger than 12 h with its digest, after the product authorized it, without redeeming', async () => {
        const { s3, calls, auths, stager, logs } = setup(async () => ok());
        s3.objects.set(KEY, { body: Buffer.from('gz'), meta: { sha256: sha256('gz'), size: '2' }, lastModified: new Date(NOW - 60_000), etag: '"x"' });
        expect(await stager.stage(input)).toEqual({ source: { kind: 'hub', key: KEY, sha256: sha256('gz'), size: 2 }, reused: true });
        expect(auths).toEqual([{ url: `https://api.example/${SOURCE_AUTHORIZE_PATH}`, body: IDENTITY }]);
        expect(calls).toHaveLength(0);
        // One success line per staged repository, with the reuse, the size and the time; never the ticket or the key.
        const staged = logs.filter((l) => l.msg === 'source.staged');
        expect(staged).toEqual([expect.objectContaining({ reused: true, bytes: 2, ms: expect.any(Number) })]);
        expect(JSON.stringify(staged)).not.toContain(TICKET);
        expect(JSON.stringify(staged)).not.toContain(KEY);
    });

    it.each([
        [403, 'source_unavailable'],
        [401, 'source_unavailable'],
        [404, 'source_unavailable'],
        [400, 'source_unavailable'],
        [410, 'source_expired'],
    ])('an authorize refused %s never reuses the object the key holds, never redeems, and is not retried', async (status, signature) => {
        const { s3, calls, auths, stager } = setup(async () => ok(), { authorize: async () => new Response(`{"echo":"${TICKET}"}`, { status }) });
        s3.objects.set(KEY, { body: Buffer.from('gz'), meta: { sha256: sha256('gz'), size: '2' }, lastModified: new Date(NOW - 60_000), etag: '"x"' });
        const out = await stager.stage(input);
        expect(out).toEqual({ failed: expect.any(String), signature });
        expect(JSON.stringify(out)).not.toContain(TICKET);
        expect(auths).toHaveLength(1);
        expect(calls).toHaveLength(0);
        expect(s3.uploads).toBe(0);
    });

    it('an authorize that fails on the way (5xx, network) is tried 3 times in all, then source_unavailable', async () => {
        const { calls, auths, stager, sleeps } = setup(async () => ok(), {
            authorize: async (n) => {
                if (n === 1) throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } });
                return new Response('', { status: 502 });
            },
        });
        expect(await stager.stage(input)).toEqual({ failed: expect.stringContaining('answered 502'), signature: 'source_unavailable' });
        expect(auths).toHaveLength(3);
        expect(sleeps).toEqual([2_000, 8_000]);
        expect(calls).toHaveLength(0);
    });

    it.each([['not hex', 'z'.repeat(32)], ['too short', 'a'.repeat(31)], ['missing', null], ['a path', '../org-b']])('an authorize whose scope is %s is source_unavailable, nothing redeemed', async (_why, scope) => {
        const { s3, calls, stager } = setup(async () => ok(), { authorize: async () => authorized(scope) });
        expect(await stager.stage(input)).toEqual({ failed: expect.stringContaining('no valid source scope'), signature: 'source_unavailable' });
        expect(calls).toHaveLength(0);
        expect(s3.objects.size).toBe(0);
    });

    it.each([
        ['without the scope header', null],
        ['of another scope', OTHER_SCOPE],
    ])('a redeem answer %s is source_unavailable: no upload starts, nothing is stored, not retried', async (_why, scope) => {
        const { s3, calls, stager } = setup(async () => ok('gz-1gz-2', scope));
        expect(await stager.stage(input)).toEqual({ failed: expect.stringContaining('another scope'), signature: 'source_unavailable' });
        expect(s3.uploads).toBe(0);
        expect(s3.objects.size).toBe(0);
        expect(calls).toHaveLength(1);
    });

    it('two orgs, or two scopes of one org, never share an object', async () => {
        const s3 = new FakeS3();
        let scope = SCOPE;
        const run = setup(async () => ok('gz-1gz-2', scope), { s3, authorize: async () => authorized(scope) });
        await run.stager.stage(input);
        // Another connection of the same org (another team, host or repository): another scope, its own object.
        scope = OTHER_SCOPE;
        expect(await run.stager.stage(input)).toEqual({ source: expect.objectContaining({ key: `rt/sources/org-a/${OTHER_SCOPE}/${SHA}.tar.gz` }) });
        // Another org whose product answers the same scope: under its own org.
        expect(await run.stager.stage({ ...input, organizationId: 'org-b' })).toEqual({ source: expect.objectContaining({ key: `rt/sources/org-b/${OTHER_SCOPE}/${SHA}.tar.gz` }) });
        expect(run.calls).toHaveLength(3);
        expect([...s3.objects.keys()].sort()).toEqual([KEY, `rt/sources/org-a/${OTHER_SCOPE}/${SHA}.tar.gz`, `rt/sources/org-b/${OTHER_SCOPE}/${SHA}.tar.gz`].sort());
    });

    it.each([
        ['older than 12 h', { meta: { sha256: sha256('gz'), size: '2' }, lastModified: new Date(NOW - SOURCE_REUSE_MAX_AGE_MS - 1) }],
        ['without its digest', { meta: {}, lastModified: new Date(NOW) }],
        ['whose size does not match', { meta: { sha256: sha256('gz'), size: '3' }, lastModified: new Date(NOW) }],
    ])('an object %s is staged again', async (_why, o) => {
        const { s3, calls, stager } = setup(async () => ok());
        s3.objects.set(KEY, { body: Buffer.from('gz'), etag: '"x"', ...o });
        expect(await stager.stage(input)).toEqual({ source: expect.objectContaining({ sha256: sha256('gz-1gz-2'), size: 8 }) });
        expect(calls).toHaveLength(1);
    });

    it('a 410 from the product is source_expired, never retried', async () => {
        const { calls, stager } = setup(async () => new Response(`{"echo":"${TICKET}"}`, { status: 410 }));
        const out = await stager.stage(input);
        expect(out).toEqual({ failed: expect.stringContaining('expired'), signature: 'source_expired' });
        expect(JSON.stringify(out)).not.toContain(TICKET);
        expect(calls).toHaveLength(1);
    });

    it.each([
        [401, 'not valid'],
        [403, 'not of this repository'],
        [404, 'no such repository or commit'],
        [400, 'refused the source request'],
    ])('a %s from the product is source_unavailable, not retried, and names no ticket', async (status, words) => {
        const { s3, calls, stager } = setup(async () => new Response(`{"echo":"${TICKET}"}`, { status }));
        const out = await stager.stage(input);
        expect(out).toEqual({ failed: expect.stringContaining(words), signature: 'source_unavailable' });
        expect(JSON.stringify(out)).not.toContain(TICKET);
        expect(calls).toHaveLength(1);
        expect(s3.objects.size).toBe(0);
    });

    it('a 5xx of the redeem is tried 3 times in all, then source_unavailable', async () => {
        const { calls, stager, sleeps } = setup(async () => new Response('', { status: 502 }));
        expect(await stager.stage(input)).toEqual({ failed: expect.stringContaining('answered 502'), signature: 'source_unavailable' });
        expect(calls).toHaveLength(3);
        expect(sleeps).toEqual([2_000, 8_000]);
    });

    it('a busy product (503) is tried again after its Retry-After', async () => {
        const { calls, stager, sleeps } = setup(async (n) => (n === 1 ? new Response('', { status: 503, headers: { 'retry-after': '5' } }) : ok()));
        expect(await stager.stage(input)).toEqual({ source: expect.objectContaining({ key: KEY }) });
        expect(calls).toHaveLength(2);
        expect(sleeps).toEqual([5_000]);
    });

    it('a network failure and a body cut short are tried again', async () => {
        const broken = () =>
            new Response(
                new ReadableStream<Uint8Array>({
                    pull(c) {
                        c.error(new Error('socket hang up'));
                    },
                }),
                { status: 200, headers: { [SOURCE_SCOPE_HEADER]: SCOPE } },
            );
        const { calls, stager } = setup(async (n) => {
            if (n === 1) throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } });
            if (n === 2) return broken();
            return ok();
        });
        expect(await stager.stage(input)).toEqual({ source: expect.objectContaining({ key: KEY, size: 8 }) });
        expect(calls).toHaveLength(3);
    });

    it('a retry that would end past the stage deadline is not made', async () => {
        const s3 = new FakeS3();
        let calls = 0;
        const stager = new ProductSourceStager({
            productBaseUrl: 'https://api.example',
            s3: s3 as any,
            prefix: 'rt/',
            fetch: (async () => {
                calls++;
                return new Response('', { status: 502 });
            }) as any,
            sleep: async () => undefined,
            now: () => NOW,
            timeoutMs: 1_000,
        });
        expect(await stager.stage(input)).toMatchObject({ signature: 'source_unavailable' });
        expect(calls).toBe(1);
    });

    it('a tarball past the ceiling is refused, not retried, and nothing is stored', async () => {
        const { s3, calls, stager } = setup(async () => new Response(streamOf([Buffer.alloc(600), Buffer.alloc(600)]), { status: 200, headers: { [SOURCE_SCOPE_HEADER]: SCOPE } }), { maxBytes: 1000 });
        expect(await stager.stage(input)).toEqual({ failed: expect.stringContaining('2 GiB'), signature: 'source_unavailable' });
        expect(s3.objects.size).toBe(0);
        expect(calls).toHaveLength(1);
    });

    it('a store that refuses (4xx) is a failure; a 5xx of the store is tried again', async () => {
        const refused = setup(async () => ok());
        refused.s3.failUpload = () => new S3RequestError('upload_part', 403, 'AccessDenied');
        expect(await refused.stager.stage(input)).toEqual({ failed: expect.stringContaining('source store refused'), signature: 'source_unavailable' });
        expect(refused.calls).toHaveLength(1);
        const flaky = setup(async () => ok());
        let n = 0;
        const put = flaky.s3.putStreamMultipart.bind(flaky.s3);
        flaky.s3.putStreamMultipart = async (...a: Parameters<FakeS3['putStreamMultipart']>) => {
            if (n++ === 0) {
                for await (const _ of a[1] as unknown as AsyncIterable<Uint8Array>) void _;
                throw new S3RequestError('upload_part', 500, 'InternalError');
            }
            return put(...a);
        };
        expect(await flaky.stager.stage(input)).toEqual({ source: expect.objectContaining({ key: KEY }) });
        expect(flaky.calls).toHaveLength(2);
    });

    it('an object another worker overwrote meanwhile: its digest is the one sent', async () => {
        const { s3, stager } = setup(async () => ok());
        s3.copy = async () => {
            s3.objects.set(KEY, { body: Buffer.from('other'), meta: { sha256: sha256('other'), size: '5' }, lastModified: new Date(NOW), etag: '"o"' });
            return false;
        };
        expect(await stager.stage(input)).toEqual({ source: { kind: 'hub', key: KEY, sha256: sha256('other'), size: 5 } });
    });

    it('no log line or outcome carries the ticket, the scope or the key', async () => {
        for (const failing of [{ authorize: async () => new Response('', { status: 502 }) }, {}]) {
            const { stager, logs } = setup(async () => (failing.authorize ? ok() : new Response('', { status: 502 })), failing);
            const out = await stager.stage(input);
            expect(logs.length).toBeGreaterThan(0);
            for (const text of [JSON.stringify(logs), JSON.stringify(out)]) {
                expect(text).not.toContain(TICKET);
                expect(text).not.toContain(SCOPE);
                expect(text).not.toContain(KEY);
            }
        }
    });

    it.each([
        ['an org id outside the key alphabet', { organizationId: '../x' }, 'no valid key'],
        ['a sha that is not a full commit', { sha: 'HEAD' }, 'no valid key'],
        ['no repository id nor name', { repositoryId: undefined, repositoryName: undefined }, 'neither an id nor a name'],
    ])('%s is source_unavailable before any request', async (_why, patch, words) => {
        const { calls, auths, stager } = setup(async () => ok());
        expect(await stager.stage({ ...input, ...patch })).toMatchObject({ signature: 'source_unavailable', failed: expect.stringContaining(words) });
        expect(auths).toHaveLength(0);
        expect(calls).toHaveLength(0);
    });
});
