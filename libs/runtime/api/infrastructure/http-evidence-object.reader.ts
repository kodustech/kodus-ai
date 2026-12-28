import { ServiceUnavailableException } from '@nestjs/common';

import { signEvidenceUrl } from '@libs/runtime/contracts/evidence';
import { presignEvidenceRead } from '@libs/runtime/contracts/evidence-s3';

import type { EvidenceObjectReader } from '../domain/evidence-object';
import type { RuntimeApiConfig } from '../domain/ports';

/** A signed read URL lives this long: the API uses it at once, server side. */
const READ_URL_TTL_SECONDS = 60;
const READ_TIMEOUT_MS = 10_000;

type Fetch = (url: string, init: { method: 'GET'; redirect: 'error'; signal: AbortSignal }) => Promise<Response>;

/**
 * The bytes of one evidence key, read by the API itself: a presigned GET of
 * the bucket on the endpoint this process calls (API_RUNTIME_EVIDENCE_S3_ENDPOINT),
 * or a signed URL of the worker's evidence server (API_RUNTIME_EVIDENCE_SERVER_URL,
 * else API_RUNTIME_EVIDENCE_BASE_URL). The URL never leaves the
 * API, redirects are refused, and the body is cut off past `maxBytes`.
 */
export class HttpEvidenceObjectReader implements EvidenceObjectReader {
    constructor(
        private readonly config: Pick<RuntimeApiConfig, 'evidenceStore' | 'evidenceS3' | 'evidenceBaseUrl' | 'evidenceServerUrl' | 'evidenceSigningSecret'>,
        private readonly fetchFn: Fetch = (url, init) => fetch(url, init),
        private readonly now: () => Date = () => new Date(),
    ) {}

    private urlOf(key: string): string {
        const now = this.now();
        if (this.config.evidenceStore === 's3') {
            if (!this.config.evidenceS3) throw new ServiceUnavailableException('Runtime evidence bucket is not configured');
            return presignEvidenceRead(this.config.evidenceS3, { key, ttlSeconds: READ_URL_TTL_SECONDS, now, server: true }).url;
        }
        // The origin browsers get (evidenceBaseUrl) can be one this process cannot reach, such as its own loopback.
        const baseUrl = this.config.evidenceServerUrl ?? this.config.evidenceBaseUrl;
        if (!baseUrl || !this.config.evidenceSigningSecret) throw new ServiceUnavailableException('Runtime evidence server is not configured');
        return signEvidenceUrl({ baseUrl, key, secret: this.config.evidenceSigningSecret, ttlSeconds: READ_URL_TTL_SECONDS, now }).url;
    }

    async read(key: string, maxBytes: number): Promise<Buffer | null> {
        const url = this.urlOf(key);
        const res = await this.fetchFn(url, { method: 'GET', redirect: 'error', signal: AbortSignal.timeout(READ_TIMEOUT_MS) }).catch(() => {
            // Refused, unresolvable or timed out: the store is down, not the request wrong.
            throw new ServiceUnavailableException('Runtime evidence store did not answer');
        });
        if (res.status === 404 || res.status === 403) {
            await res.body?.cancel().catch(() => undefined);
            return null;
        }
        if (!res.ok) {
            await res.body?.cancel().catch(() => undefined);
            throw new ServiceUnavailableException('Runtime evidence store did not answer');
        }
        const declared = Number(res.headers.get('content-length'));
        if (Number.isFinite(declared) && declared > maxBytes) {
            await res.body?.cancel().catch(() => undefined);
            return null;
        }
        if (!res.body) return Buffer.alloc(0);
        const chunks: Buffer[] = [];
        let total = 0;
        const reader = res.body.getReader();
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            total += value.byteLength;
            if (total > maxBytes) {
                await reader.cancel().catch(() => undefined);
                return null;
            }
            chunks.push(Buffer.from(value));
        }
        return Buffer.concat(chunks);
    }
}
