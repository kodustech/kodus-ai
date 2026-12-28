import { createHash } from 'crypto';

import { EMPTY_SHA256, sha256Hex, signRequest } from '@libs/runtime/contracts/sigv4';
import { EVIDENCE_S3_STAGING, s3ObjectLocation, type S3EvidenceConfig } from '@libs/runtime/contracts/evidence-s3';

// The few S3 calls the runtime-worker makes on its evidence bucket, signed
// with SigV4 (libs/runtime/contracts/sigv4.ts) over fetch: no SDK. Errors
// name the operation and the status only, never a URL, a key's signature or
// a credential.

export interface S3ObjectHead {
    contentLength: number;
    contentType: string;
    etag: string;
    /** x-amz-meta-* headers, names without the prefix. */
    meta: Record<string, string>;
    /** Last-Modified, when S3 sent a readable one. */
    lastModified?: Date;
}

export interface S3Object extends S3ObjectHead {
    body: Buffer;
}

export class S3RequestError extends Error {
    constructor(
        readonly op: string,
        readonly status: number,
        readonly code?: string,
    ) {
        super(`s3 ${op} failed: ${status}${code ? ` ${code}` : ''}`);
    }
}

type Fetch = typeof fetch;

const escapeXml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
const unescapeXml = (s: string) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');

const codeOf = (xml: string) => /<Code>([^<]{1,64})<\/Code>/.exec(xml)?.[1];

const metaHeaders = (meta: Record<string, string>) => Object.fromEntries(Object.entries(meta).map(([k, v]) => [`x-amz-meta-${k}`, v]));

/** The smallest part S3 takes (but the last), and the part size a streamed upload buffers: at most two parts are in memory. */
export const MULTIPART_MIN_PART_BYTES = 5 * 1024 * 1024;
export const MULTIPART_PART_BYTES = 8 * 1024 * 1024;

/** A streamed upload's own body failed while it was read (the source's error, not S3's): `cause` is that error. */
export class UploadBodyError extends Error {
    constructor(cause: unknown) {
        super('the upload body failed while it was read', { cause });
    }
}

/** What a streamed multipart upload wrote: its byte count, the SHA-256 (hex) of those bytes and the object's ETag. */
export interface StreamedUpload {
    size: number;
    sha256: string;
    etag: string;
}

export class S3ObjectClient {
    constructor(
        private readonly cfg: S3EvidenceConfig,
        private readonly opts: { fetch?: Fetch; timeoutMs?: number; now?: () => Date; log?: (fields: Record<string, unknown>) => void } = {},
    ) {}

    /** A cleanup after a failed upload that failed too (a cancel, an abort): logged by op and error, never the key. */
    private cleanupFailed(op: string, e: unknown) {
        this.opts.log?.({ msg: 's3.cleanup_failed', op, error: e instanceof S3RequestError ? e.message : e instanceof Error ? e.name : 'unknown' });
    }

    private async call(
        op: string,
        method: string,
        objectKey: string,
        init: { headers?: Record<string, string>; body?: Buffer; query?: Record<string, string>; timeoutMs?: number; signal?: AbortSignal } = {},
    ): Promise<Response> {
        const loc = s3ObjectLocation(this.cfg, objectKey);
        const signed = signRequest({
            method,
            ...loc,
            query: init.query,
            headers: init.headers,
            region: this.cfg.region,
            credentials: this.cfg.credentials,
            now: this.opts.now?.() ?? new Date(),
            payloadHash: init.body ? sha256Hex(init.body) : EMPTY_SHA256,
        });
        const res = await (this.opts.fetch ?? fetch)(signed.url, {
            method,
            headers: signed.headers,
            ...(init.body ? { body: new Uint8Array(init.body) } : {}),
            redirect: 'manual',
            signal: init.signal
                ? AbortSignal.any([init.signal, AbortSignal.timeout(init.timeoutMs ?? this.opts.timeoutMs ?? 30_000)])
                : AbortSignal.timeout(init.timeoutMs ?? this.opts.timeoutMs ?? 30_000),
        } as RequestInit).catch((e: Error) => {
            throw new S3RequestError(op, 0, e.name === 'TimeoutError' ? 'Timeout' : 'NetworkError');
        });
        return res;
    }

    private static head(res: Response): S3ObjectHead {
        const modified = res.headers.get('last-modified');
        const lastModified = modified ? new Date(modified) : undefined;
        return {
            ...(lastModified && !Number.isNaN(lastModified.getTime()) ? { lastModified } : {}),
            contentLength: Number(res.headers.get('content-length') ?? '0'),
            contentType: (res.headers.get('content-type') ?? 'application/octet-stream').split(';')[0].trim().toLowerCase(),
            etag: res.headers.get('etag') ?? '',
            meta: Object.fromEntries([...res.headers.entries()].filter(([k]) => k.startsWith('x-amz-meta-')).map(([k, v]) => [k.slice('x-amz-meta-'.length), v])),
        };
    }

    /** Frees the connection of an answer whose status already decided the result: a body that fails to cancel changes nothing. */
    private static async discard(res: Response): Promise<void> {
        await res.body?.cancel().catch(() => undefined);
    }

    private static async fail(op: string, res: Response): Promise<never> {
        // The status is the error: an unreadable body only loses the S3 error code.
        const text = await res.text().catch(() => '');
        throw new S3RequestError(op, res.status, codeOf(text));
    }

    async head(objectKey: string): Promise<S3ObjectHead | null> {
        const res = await this.call('head', 'HEAD', objectKey);
        if (res.status === 404) return null;
        if (!res.ok) return S3ObjectClient.fail('head', res);
        return S3ObjectClient.head(res);
    }

    /** The object, or null; `ifMatch` (an ETag) also reads null when it changed since (412). */
    async get(objectKey: string, opts: { ifMatch?: string; maxBytes?: number } = {}): Promise<S3Object | null> {
        const res = await this.call('get', 'GET', objectKey, opts.ifMatch ? { headers: { 'if-match': opts.ifMatch } } : {});
        if (res.status === 404 || res.status === 412) {
            await S3ObjectClient.discard(res);
            return null;
        }
        if (!res.ok) return S3ObjectClient.fail('get', res);
        const head = S3ObjectClient.head(res);
        if (opts.maxBytes !== undefined && head.contentLength > opts.maxBytes) {
            await S3ObjectClient.discard(res);
            throw new S3RequestError('get', 413, 'TooLarge');
        }
        const body = Buffer.from(await res.arrayBuffer());
        if (opts.maxBytes !== undefined && body.length > opts.maxBytes) throw new S3RequestError('get', 413, 'TooLarge');
        return { ...head, contentLength: body.length, body };
    }

    /**
     * The object's body as a stream, or null when there is none; past `maxBytes` (its stated length) it is refused
     * unread. The caller reads or cancels the body, and bounds what it reads itself.
     */
    async getStream(objectKey: string, opts: { maxBytes?: number; timeoutMs?: number } = {}): Promise<{ contentLength: number; body: ReadableStream<Uint8Array> } | null> {
        const res = await this.call('get', 'GET', objectKey, opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {});
        if (res.status === 404) {
            await S3ObjectClient.discard(res);
            return null;
        }
        if (!res.ok) return S3ObjectClient.fail('get', res);
        const contentLength = Number(res.headers.get('content-length') ?? '-1');
        if (opts.maxBytes !== undefined && contentLength > opts.maxBytes) {
            await S3ObjectClient.discard(res);
            throw new S3RequestError('get', 413, 'TooLarge');
        }
        if (!res.body) throw new S3RequestError('get', res.status, 'NoBody');
        return { contentLength, body: res.body };
    }

    /**
     * A body of unknown length streamed into one object with a multipart upload: parts of `partBytes` (8 MiB; S3 takes
     * 5 MiB at least, but the last), one uploading while the next fills, so at most two parts are in memory and nothing
     * goes to disk. The SHA-256 and byte count of what was read come back with the object's ETag. Past `maxBytes`
     * (S3RequestError 413 TooLarge), an empty body (400 EmptyBody), the body's own failure (UploadBodyError) or any
     * S3 failure: the upload is aborted (no part is left billed) and the error thrown; the body is cancelled.
     */
    async putStreamMultipart(
        objectKey: string,
        body: ReadableStream<Uint8Array>,
        contentType: string,
        opts: { partBytes?: number; maxBytes?: number; timeoutMs?: number; signal?: AbortSignal; meta?: Record<string, string> } = {},
    ): Promise<StreamedUpload> {
        const partBytes = opts.partBytes ?? MULTIPART_PART_BYTES;
        const callOpts = { ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}), ...(opts.signal ? { signal: opts.signal } : {}) };
        let uploadId: string;
        try {
            uploadId = await this.createMultipart(objectKey, contentType, opts.meta ?? {}, callOpts);
        } catch (e) {
            // No upload to abort, but the body is the caller's open download: it ends here, not at its own timeout.
            await body.cancel().catch((err) => this.cleanupFailed('cancel_body', err));
            throw e;
        }
        const hash = createHash('sha256');
        const parts: Array<{ partNumber: number; etag: string }> = [];
        let size = 0;
        let pending: Buffer[] = [];
        let pendingBytes = 0;
        let inflight: Promise<void> | undefined;
        // The first part that failed: kept here (never an unhandled rejection while the body is read), thrown at the next part or the end.
        let partFailure: { error: unknown } | undefined;
        const settle = async () => {
            if (inflight) await inflight;
            if (partFailure) throw partFailure.error;
        };
        const reader = body.getReader();
        const send = async (part: Buffer) => {
            // The part before this one is done first: one uploads while the next fills.
            await settle();
            const partNumber = parts.length + 1;
            parts.push({ partNumber, etag: '' });
            inflight = this.uploadPart(objectKey, uploadId, partNumber, part, callOpts).then(
                (etag) => {
                    parts[partNumber - 1].etag = etag;
                },
                (error) => {
                    partFailure ??= { error };
                },
            );
        };
        try {
            for (;;) {
                let chunk: Awaited<ReturnType<typeof reader.read>>;
                try {
                    chunk = await reader.read();
                } catch (e) {
                    throw new UploadBodyError(e);
                }
                if (chunk.done) break;
                const value = chunk.value;
                size += value.byteLength;
                if (opts.maxBytes !== undefined && size > opts.maxBytes) throw new S3RequestError('put', 413, 'TooLarge');
                hash.update(value);
                pending.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
                pendingBytes += value.byteLength;
                if (pendingBytes >= partBytes) {
                    // One copy per filled buffer, then views of it: a chunk of many parts is never copied again per part.
                    const all = Buffer.concat(pending, pendingBytes);
                    let offset = 0;
                    while (pendingBytes - offset >= partBytes) {
                        await send(all.subarray(offset, offset + partBytes));
                        offset += partBytes;
                    }
                    const rest = all.subarray(offset);
                    pending = rest.length ? [rest] : [];
                    pendingBytes = rest.length;
                }
            }
            if (size === 0) throw new S3RequestError('put', 400, 'EmptyBody');
            if (pendingBytes) await send(Buffer.concat(pending, pendingBytes));
            pending = [];
            await settle();
            const etag = await this.completeMultipart(objectKey, uploadId, parts, callOpts);
            return { size, sha256: hash.digest('hex'), etag };
        } catch (e) {
            await reader.cancel().catch((err) => this.cleanupFailed('cancel_body', err));
            // Its failure, if any, is already in partFailure: only its end is waited for.
            if (inflight) await inflight;
            // Its own short bound, never the caller's signal (which may be what ended the upload).
            await this.abortMultipart(objectKey, uploadId).catch((err) => this.cleanupFailed('abort_multipart', err));
            throw e;
        }
    }

    private async createMultipart(objectKey: string, contentType: string, meta: Record<string, string>, o: { timeoutMs?: number; signal?: AbortSignal }): Promise<string> {
        const res = await this.call('create_multipart', 'POST', objectKey, { query: { uploads: '' }, headers: { 'content-type': contentType, ...metaHeaders(meta) }, ...o });
        if (!res.ok) return S3ObjectClient.fail('create_multipart', res);
        const id = /<UploadId>([^<]{1,1024})<\/UploadId>/.exec(await res.text())?.[1];
        if (!id) throw new S3RequestError('create_multipart', res.status, 'NoUploadId');
        return unescapeXml(id);
    }

    private async uploadPart(objectKey: string, uploadId: string, partNumber: number, body: Buffer, o: { timeoutMs?: number; signal?: AbortSignal }): Promise<string> {
        const res = await this.call('upload_part', 'PUT', objectKey, { query: { partNumber: String(partNumber), uploadId }, body, ...o });
        if (!res.ok) return S3ObjectClient.fail('upload_part', res);
        await S3ObjectClient.discard(res);
        const etag = res.headers.get('etag');
        if (!etag) throw new S3RequestError('upload_part', res.status, 'NoETag');
        return etag;
    }

    private async completeMultipart(objectKey: string, uploadId: string, parts: Array<{ partNumber: number; etag: string }>, o: { timeoutMs?: number; signal?: AbortSignal }): Promise<string> {
        const xml = Buffer.from(
            `<CompleteMultipartUpload xmlns="http://s3.amazonaws.com/doc/2006-03-01/">${parts.map((p) => `<Part><PartNumber>${p.partNumber}</PartNumber><ETag>${escapeXml(p.etag)}</ETag></Part>`).join('')}</CompleteMultipartUpload>`,
        );
        const res = await this.call('complete_multipart', 'POST', objectKey, { query: { uploadId }, headers: { 'content-type': 'application/xml' }, body: xml, ...o });
        if (!res.ok) return S3ObjectClient.fail('complete_multipart', res);
        // A complete can fail after S3 has sent 200: the error is then in the body.
        const text = await res.text();
        if (/<Error>/.test(text)) throw new S3RequestError('complete_multipart', 200, codeOf(text));
        const etag = /<ETag>([^<]{1,256})<\/ETag>/.exec(text)?.[1];
        return etag ? unescapeXml(etag) : '';
    }

    /** Drops an upload's parts; an upload already gone (404) is a success. */
    async abortMultipart(objectKey: string, uploadId: string): Promise<void> {
        const res = await this.call('abort_multipart', 'DELETE', objectKey, { query: { uploadId } });
        if (!res.ok && res.status !== 404) return S3ObjectClient.fail('abort_multipart', res);
        await S3ObjectClient.discard(res);
    }

    async put(objectKey: string, body: Buffer, contentType: string, meta: Record<string, string> = {}): Promise<void> {
        const headers = { 'content-type': contentType, ...metaHeaders(meta) };
        const res = await this.call('put', 'PUT', objectKey, { headers, body });
        if (!res.ok) return S3ObjectClient.fail('put', res);
        await S3ObjectClient.discard(res);
    }

    /**
     * Server-side copy, with the destination's content type set (metadata
     * REPLACE). With `ifMatch`, only the source version with that ETag is
     * copied: false when it changed or is gone.
     */
    async copy(sourceKey: string, destKey: string, opts: { contentType: string; ifMatch?: string; meta?: Record<string, string>; timeoutMs?: number; signal?: AbortSignal }): Promise<boolean> {
        const headers: Record<string, string> = {
            'x-amz-copy-source': `/${this.cfg.bucket}/${sourceKey.split('/').map(encodeURIComponent).join('/')}`,
            'x-amz-metadata-directive': 'REPLACE',
            'content-type': opts.contentType,
            ...(opts.ifMatch ? { 'x-amz-copy-source-if-match': opts.ifMatch } : {}),
            ...metaHeaders(opts.meta ?? {}),
        };
        const res = await this.call('copy', 'PUT', destKey, { headers, ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}), ...(opts.signal ? { signal: opts.signal } : {}) });
        if (res.status === 404 || res.status === 412) {
            await S3ObjectClient.discard(res);
            return false;
        }
        if (!res.ok) return S3ObjectClient.fail('copy', res);
        // A copy can fail after S3 has sent 200: the error is then in the body.
        const text = await res.text();
        if (/<Error>/.test(text)) {
            const code = codeOf(text);
            if (code === 'PreconditionFailed' || code === 'NoSuchKey') return false;
            throw new S3RequestError('copy', 200, code);
        }
        return true;
    }

    /** Creates the bucket; true when it was created, false when this account already owns it. */
    async createBucket(): Promise<boolean> {
        const body =
            this.cfg.region === 'us-east-1'
                ? undefined
                : Buffer.from(`<CreateBucketConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><LocationConstraint>${this.cfg.region}</LocationConstraint></CreateBucketConfiguration>`);
        const res = await this.call('create_bucket', 'PUT', '', body ? { body } : {});
        // An unreadable body cannot prove BucketAlreadyOwnedByYou: a 409 then throws.
        const text = await res.text().catch(() => '');
        if (res.ok) return true;
        if (res.status === 409 && /BucketAlreadyOwnedByYou/.test(text)) return false;
        throw new S3RequestError('create_bucket', res.status, codeOf(text));
    }

    /**
     * The evidence retention as the bucket's lifecycle (§11): the prefix
     * expires after `days`, the staging prefix of cell uploads and the staged
     * repository archives (`sources/`, source-objects.ts) after one day.
     * Replaces the bucket's lifecycle configuration.
     */
    async putEvidenceLifecycle(days = 30): Promise<void> {
        const rule = (id: string, prefix: string, d: number) =>
            `<Rule><ID>${id}</ID><Filter><Prefix>${prefix}</Prefix></Filter><Status>Enabled</Status><Expiration><Days>${d}</Days></Expiration></Rule>`;
        const xml = Buffer.from(
            `<LifecycleConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/">` +
                rule('kody-runtime-evidence', this.cfg.prefix, days) +
                rule('kody-runtime-evidence-uploads', `${this.cfg.prefix}${EVIDENCE_S3_STAGING}`, 1) +
                rule('kody-runtime-sources', `${this.cfg.prefix}sources/`, 1) +
                `</LifecycleConfiguration>`,
        );
        const res = await this.call('put_lifecycle', 'PUT', '', {
            query: { lifecycle: '' },
            headers: { 'content-type': 'application/xml', 'content-md5': createHash('md5').update(xml).digest('base64') },
            body: xml,
        });
        if (!res.ok) return S3ObjectClient.fail('put_lifecycle', res);
        await S3ObjectClient.discard(res);
    }

    /**
     * One page (at most 1000) of the keys under `prefix`, with the token of the next page when the listing was
     * truncated (ListObjectsV2). The prefix is an object key prefix, so it carries the bucket's configured prefix.
     */
    async list(prefix: string, continuationToken?: string): Promise<{ keys: string[]; next?: string }> {
        const res = await this.call('list', 'GET', '', {
            query: { 'list-type': '2', prefix, ...(continuationToken ? { 'continuation-token': continuationToken } : {}) },
        });
        if (!res.ok) return S3ObjectClient.fail('list', res);
        const xml = await res.text();
        const keys = [...xml.matchAll(/<Key>([^<]*)<\/Key>/g)].map((m) => unescapeXml(m[1]));
        const next = /<IsTruncated>true<\/IsTruncated>/.test(xml) ? /<NextContinuationToken>([^<]+)<\/NextContinuationToken>/.exec(xml)?.[1] : undefined;
        return { keys, ...(next ? { next: unescapeXml(next) } : {}) };
    }

    /**
     * DeleteObjects: up to 1000 keys in one call. A key S3 reports as failed throws with its code (never the key):
     * the caller retries the whole purge, which is idempotent. A key that is already gone is a success.
     */
    async deleteMany(objectKeys: string[]): Promise<void> {
        if (!objectKeys.length) return;
        if (objectKeys.length > 1000) throw new S3RequestError('delete_objects', 400, 'TooManyKeys');
        const xml = Buffer.from(
            `<Delete xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Quiet>true</Quiet>${objectKeys.map((k) => `<Object><Key>${escapeXml(k)}</Key></Object>`).join('')}</Delete>`,
        );
        const res = await this.call('delete_objects', 'POST', '', {
            query: { delete: '' },
            headers: { 'content-type': 'application/xml', 'content-md5': createHash('md5').update(xml).digest('base64') },
            body: xml,
        });
        if (!res.ok) return S3ObjectClient.fail('delete_objects', res);
        // A 200 can carry per-key errors in the body.
        const text = await res.text();
        if (/<Error>/.test(text)) throw new S3RequestError('delete_objects', 200, codeOf(text));
    }

    async delete(objectKey: string): Promise<void> {
        const res = await this.call('delete', 'DELETE', objectKey);
        if (!res.ok && res.status !== 404) return S3ObjectClient.fail('delete', res);
        await S3ObjectClient.discard(res);
    }
}
