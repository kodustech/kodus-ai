import { sourceLinkCommit } from '@libs/runtime/protocol/messages';
import { SOURCE_AUTHORIZE_PATH, SOURCE_LINK_PATH, SOURCE_REDEEM_PATH, SOURCE_SCOPE_HEADER } from '@libs/runtime/run/source-ticket';

import {
    type HubSource,
    type LinkSource,
    SOURCE_MAX_BYTES,
    SOURCE_META_SHA256,
    SOURCE_META_SIZE,
    SOURCE_REUSE_MAX_AGE_MS,
    isSourceScope,
    isSourceKeyable,
    sourceObjectKey,
} from '../../shared/evidence/source-objects';
import { S3RequestError, type S3ObjectClient, type S3ObjectHead, UploadBodyError } from '../../shared/evidence/s3-object-client';
import { failureName, unwrapProductBody } from '../agent/product-call';

// A repository whose download token is a source ticket (an org connected to
// GitHub with a personal token, which never leaves the product). Per
// repository: (a) the product authorizes the ticket for the identity the
// worker expects (org, repository id and/or name) and answers the source
// scope, an opaque digest of org, team, connection, host and repository that
// only the product computes; (b) an object under
// `sources/<org>/<scope>/<sha>.tar.gz` staged in the last 12 h, with its
// digest, is reused (only after (a) succeeded: the ticket of this claim is
// what authorizes the reuse); (c) otherwise the worker redeems the ticket for
// the commit's tarball and streams it into the Runtime bucket (a multipart
// upload, no file on the worker), hashing it on the way, after checking the
// answer carries the same scope (x-kodus-source-scope). The hub serves the
// object to the claim's cell (/cells/source) with the digest, which the cell
// checks. The ticket is opened only by the product; here it is sent in the
// authorize and the redeem and never logged, stored or returned.

export interface SourceStageInput {
    /** The opened download token, a source ticket (isSourceTicket). */
    ticket: string;
    /** The full commit. */
    sha: string;
    organizationId: string;
    /** The repository's id, when the worker has it (a Run, a setup, a suite); the product checks it against the ticket's. */
    repositoryId?: string;
    /** The repository's full name (owner/name); the product checks it, case-insensitive. At least one of the two. */
    repositoryName?: string;
    /** `primary` or the member's alias: only for what a failure says and logs. */
    repo: string;
}

/** What the worker expects the ticket to be for, sent with it in the authorize and the redeem (the product answers 403 on a mismatch). */
type ExpectedIdentity = { ticket: string; sha: string; organizationId: string; repositoryId?: string; repositoryName?: string };

/** The two blockers a stage that failed is (platform kind): the ticket expired, or anything else on the way. */
export type SourceFailureSignature = 'source_unavailable' | 'source_expired';

/** The object and its digest, or why there is none (short, no ticket, no URL, no key). */
export type SourceStageOutcome = { source: HubSource; reused?: boolean } | { failed: string; signature: SourceFailureSignature };

/** The forge's own signed archive URL for the cell (no bytes through the hub), or why there is none (short, never the URL). */
export type SourceLinkOutcome = { link: LinkSource } | { none: string };

export interface SourceStager {
    /** Never throws: every failure is a `failed` outcome. */
    stage(input: SourceStageInput): Promise<SourceStageOutcome>;
    /**
     * The forge's own signed archive URL of the commit, asked of the product with the ticket (POST .../source-tarball/link),
     * so the cell downloads from the forge. Never throws: anything but a valid link is `none`, and the caller stages.
     */
    link?(input: SourceStageInput): Promise<SourceLinkOutcome>;
}

/** How long the product may take to resolve a link (one call to the forge's API, no download). */
export const SOURCE_LINK_TIMEOUT_MS = 20_000;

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
    /** Warnings: why a stage failed or a try is retried (ids and reasons, never the ticket, the scope or the key). */
    log?: (fields: Record<string, unknown>) => void;
    /** Ask the product for the forge's signed archive URL before staging (RUNTIME_SOURCE_LINK, default on). */
    links?: boolean;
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
    private readonly redeemUrl: string;
    private readonly authorizeUrl: string;
    private readonly linkUrl: string;

    constructor(private readonly opts: ProductSourceStagerOptions) {
        const base = opts.productBaseUrl.replace(/\/+$/, '');
        this.redeemUrl = `${base}/${SOURCE_REDEEM_PATH}`;
        this.authorizeUrl = `${base}/${SOURCE_AUTHORIZE_PATH}`;
        this.linkUrl = `${base}/${SOURCE_LINK_PATH}`;
    }

    /**
     * One call: the product checks the ticket and the expected identity as for a redeem, then answers the forge's signed
     * archive URL or `{ url: null, reason }`. Only an URL of the allowed shape pinned to this commit is a link; any other
     * answer, a refusal or no answer is `none` (the caller stages, which reports a real refusal). The URL is never logged.
     */
    async link(input: SourceStageInput): Promise<SourceLinkOutcome> {
        if (this.opts.links === false) return { none: 'links_off' };
        if (!input.repositoryId && !input.repositoryName) return { none: 'no_repository_identity' };
        const ids = { organizationId: input.organizationId, repositoryId: input.repositoryId, repo: input.repo };
        const failed = (why: string): SourceLinkOutcome => {
            this.opts.log?.({ msg: 'source.link_failed', ...ids, why });
            return { none: why };
        };
        const identity: ExpectedIdentity = {
            ticket: input.ticket,
            sha: input.sha,
            organizationId: input.organizationId,
            ...(input.repositoryId ? { repositoryId: input.repositoryId } : {}),
            ...(input.repositoryName ? { repositoryName: input.repositoryName } : {}),
        };
        const res = await this.post(this.linkUrl, identity, 'application/json', AbortSignal.timeout(SOURCE_LINK_TIMEOUT_MS));
        if ('failed' in res) return failed('product_unreachable');
        if (res.status !== 200) {
            await this.drop(res, identity);
            return failed(`product_status_${res.status}`);
        }
        const read = await res.json().then(
            (json: unknown) => ({ body: unwrapProductBody(json) }),
            (e: unknown) => ({ unreadable: failureName(e) }),
        );
        if ('unreadable' in read) return failed(`product_answer_unreadable:${read.unreadable}`);
        const body = read.body;
        const url = (body as { url?: unknown } | null)?.url;
        if (url === null) {
            const reason = (body as { reason?: unknown }).reason;
            return { none: typeof reason === 'string' && /^[A-Za-z0-9_:.-]{1,64}$/.test(reason) ? reason : 'no_link' };
        }
        if (typeof url !== 'string' || url.length > 2_048 || sourceLinkCommit(url) !== input.sha) return failed('product_answered_a_link_not_allowed');
        this.opts.log?.({ msg: 'source.linked', ...ids });
        return { link: { kind: 'link', url } };
    }

    private now() {
        return this.opts.now?.() ?? Date.now();
    }

    async stage(input: SourceStageInput): Promise<SourceStageOutcome> {
        const started = this.now();
        const out = await this.stageOnce(input);
        // One line per staged repository: how long the stage took, whether the product-authorized object was reused, its size.
        if ('source' in out) this.opts.log?.({ msg: 'source.staged', organizationId: input.organizationId, repositoryId: input.repositoryId, repo: input.repo, reused: out.reused === true, bytes: out.source.size, ms: this.now() - started });
        return out;
    }

    private async stageOnce(input: SourceStageInput): Promise<SourceStageOutcome> {
        const ids = { organizationId: input.organizationId, repositoryId: input.repositoryId, repo: input.repo };
        const failed = (f: Pick<Failure, 'failed' | 'signature'>): SourceStageOutcome => {
            this.opts.log?.({ msg: 'source.stage_failed', ...ids, signature: f.signature, why: f.failed });
            return { failed: f.failed, signature: f.signature };
        };
        if (!input.repositoryId && !input.repositoryName) return failed(unavailable('the repository has neither an id nor a name to check the ticket against'));
        // A part that could not make a key (an org id outside the key alphabet, a sha that is not a full commit) fails before any request.
        if (!isSourceKeyable(input.organizationId, input.sha)) return failed(unavailable('the source object has no valid key (an org id or a commit outside the key alphabet)'));
        const identity: ExpectedIdentity = {
            ticket: input.ticket,
            sha: input.sha,
            organizationId: input.organizationId,
            ...(input.repositoryId ? { repositoryId: input.repositoryId } : {}),
            ...(input.repositoryName ? { repositoryName: input.repositoryName } : {}),
        };
        const timeoutMs = this.opts.timeoutMs ?? SOURCE_STAGE_TIMEOUT_MS;
        const deadlineAt = this.now() + timeoutMs;
        const deadline = AbortSignal.timeout(timeoutMs);
        // (a) Every stage, a reuse included, is authorized by the product first: the scope comes only from there.
        const auth = await this.retrying(ids, () => this.authorize(identity, deadline), deadline, deadlineAt);
        if ('failed' in auth) return failed(auth);
        // Every part is checked: the org and the commit above, the scope by authorize (isSourceScope).
        const key = sourceObjectKey({ prefix: this.opts.prefix }, { orgId: input.organizationId, scope: auth.scope, sha: input.sha });
        // (b) Another claim of the commit in the same scope (another round, the other side, a later Run) reuses the object.
        try {
            const reuse = reusableSource(await this.opts.s3.head(key), this.now());
            if (reuse) return { source: { kind: 'hub', key, ...reuse }, reused: true };
        } catch (e) {
            // Unreadable: stage again, the upload tells whether the store is there.
            this.opts.log?.({ msg: 'source.stage_head_failed', ...ids, error: failureName(e) });
        }
        // (c) Redeem and stream, refusing an answer of another scope.
        const out = await this.retrying(ids, () => this.once(identity, input, key, auth.scope, deadline, deadlineAt), deadline, deadlineAt);
        return 'failed' in out ? failed(out) : out;
    }

    /** Up to 3 tries of a step that failed on the way, within the stage's deadline. */
    private async retrying<T extends object>(ids: Record<string, unknown>, step: () => Promise<T | Failure>, deadline: AbortSignal, deadlineAt: number): Promise<T | Failure> {
        const delays = this.opts.retryDelaysMs ?? SOURCE_STAGE_RETRY_MS;
        const sleep = this.opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
        for (let attempt = 0; ; attempt++) {
            const out = await step();
            if (!('failed' in out)) return out;
            const pause = Math.max(delays[attempt] ?? 0, out.retryAfterMs ?? 0);
            if (!out.retry || attempt >= delays.length || deadline.aborted || this.now() + pause >= deadlineAt) return out;
            this.opts.log?.({ msg: 'source.stage_retry', ...ids, attempt: attempt + 1, why: out.failed });
            await sleep(pause);
        }
    }

    /** The product's source scope for the ticket and the expected identity, without any call to the forge. */
    private async authorize(identity: ExpectedIdentity, signal: AbortSignal): Promise<{ scope: string } | Failure> {
        const res = await this.post(this.authorizeUrl, identity, 'application/json', signal);
        if ('failed' in res) return res;
        if (res.status !== 200) {
            await this.drop(res, identity);
            return refusalOf(res, 'authorize');
        }
        let body: unknown;
        try {
            body = unwrapProductBody(await res.json());
        } catch (e) {
            this.opts.log?.({ msg: 'source.authorize_unreadable', organizationId: identity.organizationId, repositoryId: identity.repositoryId, error: failureName(e) });
            body = null;
        }
        const scope = (body as { scope?: unknown } | null)?.scope;
        return isSourceScope(scope) ? { scope } : unavailable('the product answered no valid source scope');
    }

    /** One redemption streamed into the store. */
    private async once(identity: ExpectedIdentity, input: SourceStageInput, key: string, scope: string, signal: AbortSignal, deadlineAt: number): Promise<{ source: HubSource } | Failure> {
        const res = await this.redeem(identity, scope, signal);
        if ('failed' in res) return res;
        const { contentType } = res;
        let up: { size: number; sha256: string; etag: string };
        try {
            up = await this.opts.s3.putStreamMultipart(key, res.body, contentType, {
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
            pinned = await this.opts.s3.copy(key, key, { contentType, meta, ...(up.etag ? { ifMatch: up.etag } : {}), timeoutMs: Math.max(1, deadlineAt - this.now()), signal });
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

    /** The product's answer body, of the authorized scope, or why there is none. */
    private async redeem(identity: ExpectedIdentity, scope: string, signal: AbortSignal): Promise<{ body: ReadableStream<Uint8Array>; contentType: string } | Failure> {
        const res = await this.post(this.redeemUrl, identity, 'application/gzip, application/zip', signal);
        if ('failed' in res) return res;
        if (!res.ok || !res.body) {
            await this.drop(res, identity);
            return refusalOf(res, 'redeem');
        }
        // A tarball of another scope (another org, connection, host or repository) is never stored: no upload starts.
        if (res.headers.get(SOURCE_SCOPE_HEADER) !== scope) {
            await this.drop(res, identity);
            return unavailable('the product answered a source of another scope than the one it authorized');
        }
        // A zip where the platform serves no tarball (Azure Repos); the cell reads either by its leading bytes.
        return { body: res.body, contentType: res.headers.get('content-type')?.startsWith('application/zip') ? 'application/zip' : 'application/gzip' };
    }

    private async post(url: string, identity: ExpectedIdentity, accept: string, signal: AbortSignal): Promise<Response | Failure> {
        const doFetch = this.opts.fetch ?? fetch;
        try {
            return await doFetch(url, { method: 'POST', headers: { 'content-type': 'application/json', accept }, body: JSON.stringify(identity), redirect: 'manual', signal });
        } catch (e) {
            const why = unavailable(`the product did not answer (${failureName(e)})`, !signal.aborted);
            return why;
        }
    }

    /** Releases an answer that is not used (its body may echo the request: never read). */
    private async drop(res: Response, identity: ExpectedIdentity): Promise<void> {
        await res.body?.cancel().catch((e) => this.opts.log?.({ msg: 'source.stage_cleanup_failed', organizationId: identity.organizationId, repositoryId: identity.repositoryId, error: failureName(e) }));
    }
}

/** What a refusal of the product says, by its status only (the body may echo the request). */
function refusalOf(res: Response, step: 'authorize' | 'redeem'): Failure {
    const status = res.status;
    if (status === 410) return { failed: 'the source ticket expired before it was redeemed', signature: 'source_expired', retry: false };
    if (status === 401) return unavailable('the product refused the source ticket (not valid)');
    if (status === 403) return unavailable('the ticket is not of this repository, or the repository is no longer connected to the organization');
    if (status === 404) return unavailable(step === 'authorize' ? 'the connection has no such repository for this organization' : 'the forge has no such repository or commit for this organization');
    if (status === 400) return unavailable('the product refused the source request');
    if (status >= 500) {
        const after = Number(res.headers.get('retry-after'));
        return unavailable(`the product answered ${status} for the source`, true, Number.isFinite(after) && after > 0 ? Math.min(after * 1000, MAX_RETRY_AFTER_MS) : undefined);
    }
    return unavailable(`the product answered ${status} for the source`);
}
