import { createReadStream, createWriteStream } from 'fs';
import { mkdtemp, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { Readable } from 'stream';

import { SOURCE_REDEEM_PATH } from '@libs/runtime/run/source-ticket';

import { SOURCE_MAX_BYTES, sourceObjectKey } from '../../shared/evidence/source-objects';
import type { S3ObjectClient } from '../../shared/evidence/s3-object-client';
import { failureName, neverReached, PRODUCT_CONNECT_RETRY_MS } from '../agent/product-call';

// A repository whose download token is a source ticket (an org connected to
// GitHub with a personal token, which never leaves the product): the worker
// redeems the ticket at the product for the commit's tarball and puts it in
// the Runtime bucket under a key of the claim; the hub serves that object to
// the claim's cell (/cells/source). The ticket is opened only by the product;
// here it is sent once per redemption and never logged, stored or returned.

export interface SourceStageInput {
    /** The opened download token, a source ticket (isSourceTicket). */
    ticket: string;
    /** The commit, 40 hex. */
    sha: string;
    organizationId: string;
    claimId: string;
    /** `primary` or the member's alias. */
    repo: string;
}

/** Where the object is, or why there is none (short, no ticket, no URL). */
export type SourceStageOutcome = { key: string } | { failed: string };

export interface SourceStager {
    /** Never throws: every failure is a `failed` outcome. */
    stage(input: SourceStageInput): Promise<SourceStageOutcome>;
}

type Fetch = typeof fetch;

export interface ProductSourceStagerOptions {
    /** The product's base URL (RUNTIME_LLM_GATEWAY_URL, as every worker call to the product). */
    productBaseUrl: string;
    s3: Pick<S3ObjectClient, 'head' | 'putStream'>;
    /** The bucket prefix of the Runtime store ('' or ending in '/'). */
    prefix: string;
    fetch?: Fetch;
    sleep?: (ms: number) => Promise<void>;
    connectRetryDelaysMs?: readonly number[];
    /** Ceiling of one tarball (SOURCE_MAX_BYTES). */
    maxBytes?: number;
    /** Ceiling of one redemption, from the request to the last byte, and of the put. */
    timeoutMs?: number;
    tmpDir?: string;
    /** Warnings: why a stage failed or a cleanup did not finish (ids and reasons, never the ticket or the key). */
    log?: (fields: Record<string, unknown>) => void;
}

/** Ten minutes: 2 GiB at a few MB/s, the hub's relay has the same bound. */
export const SOURCE_STAGE_TIMEOUT_MS = 10 * 60_000;

class TooLarge extends Error {}

export class ProductSourceStager implements SourceStager {
    private readonly url: string;

    constructor(private readonly opts: ProductSourceStagerOptions) {
        this.url = `${opts.productBaseUrl.replace(/\/+$/, '')}/${SOURCE_REDEEM_PATH}`;
    }

    async stage(input: SourceStageInput): Promise<SourceStageOutcome> {
        const failed = (why: string): SourceStageOutcome => {
            this.warn({ msg: 'source.stage_failed', organizationId: input.organizationId, claimId: input.claimId, repo: input.repo, why });
            return { failed: why };
        };
        let key: string;
        try {
            key = sourceObjectKey(this.opts.prefix, input.organizationId, input.claimId, input.repo);
        } catch (e) {
            const why = `the source object has no valid key (${failureName(e)})`;
            return failed(why);
        }
        // Another round of the same claim (a capacity wait asks again) reuses the object: the claim's commit does not change,
        // and the ticket may have expired since.
        try {
            const head = await this.opts.s3.head(key);
            if (head && head.contentLength > 0) return { key };
        } catch (e) {
            // Unreadable: redeem again, the put tells whether the store is there.
            this.warn({ msg: 'source.stage_head_failed', claimId: input.claimId, repo: input.repo, error: failureName(e) });
        }
        let dir: string;
        try {
            dir = await mkdtemp(join(this.opts.tmpDir ?? tmpdir(), 'kodus-source-'));
        } catch (e) {
            const why = `no room for the source on the worker (${failureName(e)})`;
            return failed(why);
        }
        const deadline = AbortSignal.timeout(this.opts.timeoutMs ?? SOURCE_STAGE_TIMEOUT_MS);
        try {
            const res = await this.redeem(input, deadline);
            if ('failed' in res) return failed(res.failed);
            const file = join(dir, 'source.tar.gz');
            let bytes: number;
            try {
                bytes = await this.toFile(res.body, file, this.opts.maxBytes ?? SOURCE_MAX_BYTES);
            } catch (e) {
                const why = e instanceof TooLarge ? 'the source is larger than the 2 GiB limit' : `the source download stopped (${failureName(e)})`;
                return failed(why);
            }
            if (bytes === 0) return failed('the product answered an empty source');
            try {
                await this.opts.s3.putStream(key, Readable.toWeb(createReadStream(file)) as ReadableStream<Uint8Array>, bytes, 'application/gzip', { timeoutMs: this.opts.timeoutMs ?? SOURCE_STAGE_TIMEOUT_MS });
            } catch (e) {
                const why = `the source store refused the source (${failureName(e)})`;
                return failed(why);
            }
            return { key };
        } finally {
            await rm(dir, { recursive: true, force: true }).catch((e) => this.warn({ msg: 'source.stage_cleanup_failed', claimId: input.claimId, error: failureName(e) }));
        }
    }

    private warn(fields: Record<string, unknown>) {
        this.opts.log?.(fields);
    }

    /** The product's answer body, sent again only while the request never reached it. */
    private async redeem(input: SourceStageInput, signal: AbortSignal): Promise<{ body: ReadableStream<Uint8Array> } | { failed: string }> {
        const doFetch = this.opts.fetch ?? fetch;
        const delays = this.opts.connectRetryDelaysMs ?? PRODUCT_CONNECT_RETRY_MS;
        const sleep = this.opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
        for (let attempt = 0; ; attempt++) {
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
                if (neverReached(e) && attempt < delays.length && !signal.aborted) {
                    await sleep(delays[attempt]);
                    continue;
                }
                return { failed: `the product did not answer (${failureName(e)})` };
            }
            if (!res.ok || !res.body) {
                await res.body?.cancel().catch((e) => this.warn({ msg: 'source.stage_cleanup_failed', claimId: input.claimId, error: failureName(e) }));
                return { failed: refusalOf(res.status) };
            }
            return { body: res.body };
        }
    }

    private async toFile(body: ReadableStream<Uint8Array>, file: string, maxBytes: number): Promise<number> {
        const out = createWriteStream(file, { mode: 0o600 });
        let bytes = 0;
        const reader = body.getReader();
        try {
            for (;;) {
                const { done, value } = await reader.read();
                if (done) break;
                bytes += value.byteLength;
                if (bytes > maxBytes) throw new TooLarge();
                if (!out.write(value)) await new Promise<void>((r) => out.once('drain', () => r()));
            }
        } catch (e) {
            await reader.cancel().catch((err) => this.warn({ msg: 'source.stage_cleanup_failed', error: failureName(err) }));
            out.destroy();
            throw e;
        }
        await new Promise<void>((resolve, reject) => out.end((err?: Error | null) => (err ? reject(err) : resolve())));
        return bytes;
    }
}

/** What a refusal of the product says, by its status only (the body may echo the request). */
function refusalOf(status: number): string {
    if (status === 401 || status === 403) return 'the product refused the source ticket (expired or not valid)';
    if (status === 404) return 'the forge has no such repository or commit for this organization';
    if (status === 400) return 'the product refused the source request';
    return `the product answered ${status} for the source`;
}
