import { SOURCE_REDEEM_PATH } from '@libs/runtime/run/source-ticket';

import {
    type HubSource,
    SOURCE_MAX_BYTES,
    SOURCE_META_SHA256,
    SOURCE_META_SIZE,
    SOURCE_REUSE_MAX_AGE_MS,
    sourceObjectKey,
} from '../../shared/evidence/source-objects';
import { S3RequestError, type S3ObjectClient, type S3ObjectHead, UploadBodyError } from '../../shared/evidence/s3-object-client';
import { failureName } from '../agent/product-call';

// A repository whose download token is a source ticket (an org connected to
// GitHub with a personal token, which never leaves the product): the worker
// redeems the ticket at the product for the commit's tarball and streams it
// into the Runtime bucket (a multipart upload, no file on the worker) under
// the commit's key, hashing it on the way; the hub serves that object to the
// claim's cell (/cells/source) with the digest, which the cell checks. An
// object of the commit staged in the last 12 h, with its digest, is reused.
// The ticket is opened only by the product; here it is sent once per
// redemption and never logged, stored or returned.

export interface SourceStageInput {
    /** The opened download token, a source ticket (isSourceTicket). */
    ticket: string;
    /** The commit, 40 hex. */
    sha: string;
    organizationId: string;
    repositoryId: string;
    /** `primary` or the member's alias: only for what a failure says and logs. */
    repo: string;
}

/** The two blockers a stage that failed is (platform kind): the ticket expired, or anything else on the way. */
export type SourceFailureSignature = 'source_unavailable' | 'source_expired';

/** The object and its digest, or why there is none (short, no ticket, no URL, no key). */
export type SourceStageOutcome = { source: HubSource } | { failed: string; signature: SourceFailureSignature };

export interface SourceStager {
    /** Never throws: every failure is a `failed` outcome. */
    stage(input: SourceStageInput): Promise<SourceStageOutcome>;
}

type Fetch = typeof fetch;

export interface ProductSourceStagerOptions {
    /** The product's base URL (RUNTIME_LLM_GATEWAY_URL, as every worker call to the product). */
    productBaseUrl: string;
    s3: Pick<S3ObjectClient, 'head' | 'putStreamMultipart' | 'copy'>;
    /** The bucket prefix of the Runtime store ('' or ending in '/'). */
    prefix: string;
    fetch?: Fetch;
    sleep?: (ms: number) => Promise<void>;
    now?: () => number;
    /** The pauses between the tries of a stage that failed on the way (5xx, network, a body cut short): 3 tries in all. */
    retryDelaysMs?: readonly number[];
    /** Ceiling of one tarball (SOURCE_MAX_BYTES). */
    maxBytes?: number;
    /** Ceiling of one stage, every try included, from the first request to the last part. */
    timeoutMs?: number;
    /** The multipart part size (tests); the client's default otherwise. */
    partBytes?: number;
    /** Warnings: why a stage failed or a try is retried (ids and reasons, never the ticket or the key). */
    log?: (fields: Record<string, unknown>) => void;
}

/** Ten minutes: 2 GiB at a few MB/s, the hub's relay has the same bound. */
export const SOURCE_STAGE_TIMEOUT_MS = 10 * 60_000;

/** 3 tries: the pauses between them. */
export const SOURCE_STAGE_RETRY_MS: readonly number[] = [2_000, 8_000];

/** The longest a product's Retry-After (503 busy) is waited before the next try. */
const MAX_RETRY_AFTER_MS = 30_000;

type Failure = { failed: string; signature: SourceFailureSignature; retry: boolean; retryAfterMs?: number };

const unavailable = (failed: string, retry = false, retryAfterMs?: number): Failure => ({ failed, signature: 'source_unavailable', retry, ...(retryAfterMs ? { retryAfterMs } : {}) });

/** An object the commit's key already holds, written in the last 12 h with its digest: its digest and size. */
export function reusableSource(head: S3ObjectHead | null, nowMs: number): { sha256: string; size: number } | null {
    if (!head?.lastModified) return null;
    const sha256 = head.meta[SOURCE_META_SHA256];
    const size = Number(head.meta[SOURCE_META_SIZE]);
    if (!sha256 || !/^[0-9a-f]{64}$/.test(sha256) || !Number.isSafeInteger(size) || size <= 0 || size !== head.contentLength) return null;
    const age = nowMs - head.lastModified.getTime();
    return age >= 0 && age < SOURCE_REUSE_MAX_AGE_MS ? { sha256, size } : null;
}

export class ProductSourceStager implements SourceStager {
    private readonly url: string;

    constructor(private readonly opts: ProductSourceStagerOptions) {
        this.url = `${opts.productBaseUrl.replace(/\/+$/, '')}/${SOURCE_REDEEM_PATH}`;
    }

    private now() {
        return this.opts.now?.() ?? Date.now();
    }

    async stage(input: SourceStageInput): Promise<SourceStageOutcome> {
        const ids = { organizationId: input.organizationId, repositoryId: input.repositoryId, repo: input.repo };
        const failed = (f: Pick<Failure, 'failed' | 'signature'>): SourceStageOutcome => {
            this.opts.log?.({ msg: 'source.stage_failed', ...ids, signature: f.signature, why: f.failed });
            return { failed: f.failed, signature: f.signature };
        };
        let key: string;
        try {
            key = sourceObjectKey({ prefix: this.opts.prefix }, { orgId: input.organizationId, repositoryId: input.repositoryId, sha: input.sha });
        } catch (e) {
            const why = unavailable(`the source object has no valid key (${failureName(e)})`);
            return failed(why);
        }
        // Another claim of the commit (another round, the other side, a later Run) reuses the object: the ticket may have expired since.
        try {
            const reuse = reusableSource(await this.opts.s3.head(key), this.now());
            if (reuse) return { source: { kind: 'hub', key, ...reuse } };
        } catch (e) {
            // Unreadable: stage again, the upload tells whether the store is there.
            this.opts.log?.({ msg: 'source.stage_head_failed', ...ids, error: failureName(e) });
        }
        const timeoutMs = this.opts.timeoutMs ?? SOURCE_STAGE_TIMEOUT_MS;
        const deadlineAt = this.now() + timeoutMs;
        const deadline = AbortSignal.timeout(timeoutMs);
        const delays = this.opts.retryDelaysMs ?? SOURCE_STAGE_RETRY_MS;
        const sleep = this.opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
        for (let attempt = 0; ; attempt++) {
            const out = await this.once(input, key, deadline, deadlineAt);
            if ('source' in out) return out;
            const pause = Math.max(delays[attempt] ?? 0, out.retryAfterMs ?? 0);
            if (!out.retry || attempt >= delays.length || deadline.aborted || this.now() + pause >= deadlineAt) return failed(out);
            this.opts.log?.({ msg: 'source.stage_retry', ...ids, attempt: attempt + 1, why: out.failed });
            await sleep(pause);
        }
    }

    /** One redemption streamed into the store. */
    private async once(input: SourceStageInput, key: string, signal: AbortSignal, deadlineAt: number): Promise<{ source: HubSource } | Failure> {
        const res = await this.redeem(input, signal);
        if ('failed' in res) return res;
        let up: { size: number; sha256: string; etag: string };
        try {
            up = await this.opts.s3.putStreamMultipart(key, res.body, 'application/gzip', {
                maxBytes: this.opts.maxBytes ?? SOURCE_MAX_BYTES,
                signal,
                timeoutMs: Math.max(1, deadlineAt - this.now()),
                ...(this.opts.partBytes ? { partBytes: this.opts.partBytes } : {}),
            });
        } catch (e) {
            if (e instanceof S3RequestError && e.code === 'TooLarge') return unavailable('the source is larger than the 2 GiB limit');
            if (e instanceof S3RequestError && e.code === 'EmptyBody') return unavailable('the product answered an empty source');
            if (e instanceof UploadBodyError) return unavailable(`the source download stopped (${failureName(e.cause)})`, true);
            const transient = e instanceof S3RequestError && (e.status === 0 || e.status >= 500);
            return unavailable(`the source store refused the source (${failureName(e)})`, transient);
        }
        // The digest goes on the object for a later claim's reuse: a copy onto itself, pinned to the version just written.
        const meta = { [SOURCE_META_SHA256]: up.sha256, [SOURCE_META_SIZE]: String(up.size) };
        let pinned = false;
        try {
            pinned = await this.opts.s3.copy(key, key, { contentType: 'application/gzip', meta, ...(up.etag ? { ifMatch: up.etag } : {}), timeoutMs: Math.max(1, deadlineAt - this.now()), signal });
        } catch (e) {
            // The object is whole and its digest known: only a later reuse is lost.
            this.opts.log?.({ msg: 'source.stage_meta_failed', organizationId: input.organizationId, repositoryId: input.repositoryId, repo: input.repo, error: failureName(e) });
            return { source: { kind: 'hub', key, sha256: up.sha256, size: up.size } };
        }
        if (pinned) return { source: { kind: 'hub', key, sha256: up.sha256, size: up.size } };
        // Another worker wrote the commit's object since: the cell will read that one, so its digest is the one to send.
        try {
            const theirs = reusableSource(await this.opts.s3.head(key), this.now());
            if (theirs) return { source: { kind: 'hub', key, ...theirs } };
        } catch (e) {
            const why = unavailable(`the source object changed while it was staged (${failureName(e)})`, true);
            return why;
        }
        return unavailable('the source object changed while it was staged', true);
    }

    /** The product's answer body, or why there is none. */
    private async redeem(input: SourceStageInput, signal: AbortSignal): Promise<{ body: ReadableStream<Uint8Array> } | Failure> {
        const doFetch = this.opts.fetch ?? fetch;
        let res: Response;
        try {
            res = await doFetch(this.url, {
                method: 'POST',
                headers: { 'content-type': 'application/json', accept: 'application/gzip' },
                body: JSON.stringify({ ticket: input.ticket, sha: input.sha }),
                redirect: 'manual',
                signal,
            });
        } catch (e) {
            const why = unavailable(`the product did not answer (${failureName(e)})`, !signal.aborted);
            return why;
        }
        if (!res.ok || !res.body) {
            await res.body?.cancel().catch((e) => this.opts.log?.({ msg: 'source.stage_cleanup_failed', organizationId: input.organizationId, repositoryId: input.repositoryId, repo: input.repo, error: failureName(e) }));
            return refusalOf(res);
        }
        return { body: res.body };
    }
}

/** What a refusal of the product says, by its status only (the body may echo the request). */
function refusalOf(res: Response): Failure {
    const status = res.status;
    if (status === 410) return { failed: 'the source ticket expired before it was redeemed', signature: 'source_expired', retry: false };
    if (status === 401) return unavailable('the product refused the source ticket (not valid)');
    if (status === 403) return unavailable('the repository is no longer connected to the organization');
    if (status === 404) return unavailable('the forge has no such repository or commit for this organization');
    if (status === 400) return unavailable('the product refused the source request');
    if (status >= 500) {
        const after = Number(res.headers.get('retry-after'));
        return unavailable(`the product answered ${status} for the source`, true, Number.isFinite(after) && after > 0 ? Math.min(after * 1000, MAX_RETRY_AFTER_MS) : undefined);
    }
    return unavailable(`the product answered ${status} for the source`);
}
