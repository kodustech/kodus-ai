import { Inject, Injectable, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import {
    ErasableUser,
    ExternalErasureResult,
    IExternalProcessorEraser,
} from '@libs/data-deletion/domain/contracts/external-eraser.contract';

import { FETCH_IMPL, FetchLike, defaultFetch, ensureOk } from './fetch-like';

const PAGE = 1_000;
const DELETE_BATCH = 1_000;
/** Bounds the listing, as Langfuse asks; Kodus traces start after this. */
const FROM = '2024-01-01T00:00:00Z';

/**
 * Deletes the organization's Langfuse traces. Review traces carry the
 * organization id as their user id (`review-observability.ts`), and hold
 * prompts and outputs, so customer code.
 *
 * Langfuse Cloud removed the trace listing on 2026-11-16: traces are found
 * through `GET /v2/observations` by user id (cursor pages of up to 1,000,
 * grouped by trace id), then deleted with `DELETE /traces`, which also
 * deletes their observations and scores.
 */
@Injectable()
export class LangfuseTracesEraser implements IExternalProcessorEraser {
    readonly processor = 'langfuse';

    private readonly fetchImpl: FetchLike;

    constructor(
        private readonly config: ConfigService,
        @Optional()
        @Inject(FETCH_IMPL)
        fetchImpl?: FetchLike,
    ) {
        this.fetchImpl = fetchImpl ?? defaultFetch;
    }

    async eraseOrganization(input: {
        organizationId: string;
        users: ErasableUser[];
    }): Promise<ExternalErasureResult> {
        const publicKey = this.config.get<string>('LANGFUSE_PUBLIC_KEY');
        const secretKey = this.config.get<string>('LANGFUSE_SECRET_KEY');
        if (!publicKey || !secretKey) {
            return {
                processor: this.processor,
                status: 'not_configured',
                count: 0,
            };
        }
        const base = (
            this.config.get<string>('LANGFUSE_BASE_URL') ??
            'https://cloud.langfuse.com'
        ).replace(/\/$/, '');
        const headers = {
            'Authorization': `Basic ${Buffer.from(`${publicKey}:${secretKey}`).toString('base64')}`,
            'Content-Type': 'application/json',
        };

        const traceIds = new Set<string>();
        let cursor: string | undefined;
        do {
            const query = new URLSearchParams({
                userId: input.organizationId,
                fields: 'core',
                limit: String(PAGE),
                fromStartTime: FROM,
                toStartTime: new Date(Date.now() + 3_600_000).toISOString(),
                ...(cursor ? { cursor } : {}),
            });
            const listed = await this.fetchImpl(
                `${base}/api/public/v2/observations?${query}`,
                { method: 'GET', headers },
            );
            await ensureOk(listed, 'Langfuse observation listing');
            const page = await listed.json();
            for (const row of page?.data ?? []) {
                if (row?.traceId) traceIds.add(row.traceId);
            }
            cursor = page?.meta?.cursor || undefined;
        } while (cursor);

        const ids = [...traceIds];
        for (let i = 0; i < ids.length; i += DELETE_BATCH) {
            const removed = await this.fetchImpl(`${base}/api/public/traces`, {
                method: 'DELETE',
                headers,
                body: JSON.stringify({
                    traceIds: ids.slice(i, i + DELETE_BATCH),
                }),
            });
            await ensureOk(removed, 'Langfuse trace delete');
        }
        const count = ids.length;
        return { processor: this.processor, status: 'purged', count };
    }

    /** Langfuse holds no per-user data: traces are keyed by organization. */
    async eraseUser(): Promise<ExternalErasureResult> {
        return { processor: this.processor, status: 'purged', count: 0 };
    }
}
