import { setTimeout as sleep } from 'timers/promises';

import type {
    ModelTurnRequest,
    ModelTurnResponse,
} from '@libs/runtime/contracts/model-turn';
import {
    MODEL_TURN_LIMITS,
    parseModelTurnRequest,
    parseModelTurnResponse,
} from '@libs/runtime/contracts/model-turn';
import { parseStrictJson } from '@libs/runtime/protocol/strict-json';
import { containsCanary, type CanaryVault } from '../canary/canary';
import { CanaryLeakError } from '../canary/canary';
import type { SecretOpener } from '../secrets/sealed-tokens';
import { budgetRefusal, quotaRefusal } from './http-run-plan';
import { LlmUnavailableError } from './llm-gateway';
import { degrade } from '../../shared/observability/degrade';
import { answerFailure } from './product-call';

/** The product or its model did not answer this time (a 5xx, no connection): the same turn may answer later. */
export class ModelTurnUnavailableError extends LlmUnavailableError {}

export type RuntimeRpcFetch = (
    url: string,
    init: RequestInit,
) => Promise<Response>;
export interface WorkerModelTurnClient {
    complete(call: {
        runId: string;
        runToken: string;
        request: ModelTurnRequest;
        signal?: AbortSignal;
    }): Promise<ModelTurnResponse>;
}
/** Stream the bounded product response before JSON parsing; no unbounded res.json(). */
export async function readRuntimeRpc(
    response: Response,
    maxBytes: number,
): Promise<unknown> {
    const reader = response.body?.getReader();
    if (!reader)
        throw new LlmUnavailableError('Runtime gateway returned no body');
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    try {
        while (true) {
            const next = await reader.read();
            if (next.done) break;
            bytes += next.value.byteLength;
            if (bytes > maxBytes)
                throw new LlmUnavailableError(
                    'Runtime gateway response is too large',
                );
            chunks.push(next.value);
        }
        try {
            const text = new TextDecoder('utf-8', { fatal: true }).decode(
                Buffer.concat(chunks),
            );
            return parseStrictJson(text, 32);
        } catch {
            throw new LlmUnavailableError(
                'Runtime gateway returned invalid JSON',
            );
        }
    } finally {
        // Releasing the body only; the answer or its error is already decided above.
        await reader.cancel().catch(() => undefined);
    }
}
/** Waits before asking again when the API's request limit refused a call: past its window, well inside a planning. */
const RATE_LIMIT_WAITS_MS = [1_000, 2_000, 4_000, 8_000, 16_000];
/** The longest wait a Retry-After is followed for; the caller's signal still ends it. */
const RETRY_AFTER_MAX_MS = 60_000;
/** What the refusal asks to wait, in seconds or as a date; 0 when it says nothing readable. */
export function retryAfterMs(response: Response): number {
    const said = response.headers.get('retry-after')?.trim();
    if (!said) return 0;
    const ms = /^\d+$/.test(said)
        ? Number(said) * 1_000
        : Date.parse(said) - Date.now();
    return ms > 0 ? Math.min(ms, RETRY_AFTER_MAX_MS) : 0;
}
/** A text cut in the middle of an emoji holds half a character, which some model APIs refuse: the half becomes the replacement character. */
const wellFormed = <T>(value: T): T =>
    JSON.parse(JSON.stringify(value), (_key, v: unknown) =>
        typeof v === 'string' ? v.toWellFormed() : v,
    ) as T;

/**
 * A call to the product, asked again while its request limit refuses it. That limit answers in front of the routes, with
 * text: nothing ran, so asking again is safe. A route's own 429 is JSON with a code (budget, quota) and is returned at once.
 */
export async function pastRequestLimit(
    ask: () => Promise<Response>,
    signal?: AbortSignal,
    waits: readonly number[] = RATE_LIMIT_WAITS_MS,
): Promise<Response> {
    for (const ms of waits) {
        const response = await ask();
        if (
            response.status !== 429 ||
            /json/i.test(response.headers.get('content-type') ?? 'json')
        )
            return response;
        const asked = retryAfterMs(response);
        await response.text();
        await sleep(Math.max(asked, ms) * (1 + Math.random() / 4), undefined, {
            signal,
        });
    }
    return ask();
}
export function rpcData(body: unknown): unknown {
    return body && typeof body === 'object' && 'data' in body
        ? (body as { data: unknown }).data
        : body;
}
/** One turn's time. A thinking model writes ~125 tokens a second, so a turn of 32,000 (worker-plan-client.ts) takes over four minutes. */
const TURN_TIMEOUT_MS = 290_000;

export class HttpModelTurnClient implements WorkerModelTurnClient {
    constructor(
        private readonly baseUrl: string,
        private readonly opts: {
            secrets: SecretOpener;
            canaries: CanaryVault;
            fetch?: RuntimeRpcFetch;
            timeoutMs?: number;
            /** Waits between tries when the API's request limit refuses a turn. */
            rateLimitWaitsMs?: readonly number[];
        },
    ) {}
    async complete(
        call: Parameters<WorkerModelTurnClient['complete']>[0],
    ): Promise<ModelTurnResponse> {
        const request = parseModelTurnRequest(wellFormed(call.request));
        if (request.scope.runId !== call.runId)
            throw new LlmUnavailableError('Model turn scope mismatch');
        const bait = this.opts.canaries.forRun(call);
        if (containsCanary(JSON.stringify(request), bait))
            throw new CanaryLeakError('llm_prompt');
        let token: string;
        try {
            token = this.opts.secrets.open(call.runToken, call.runId);
        } catch {
            throw new LlmUnavailableError('Invalid Run context');
        }
        // Counted from each request sent, so waiting for the API's request limit takes nothing from the model's own time.
        const turnSignal = () => {
            const timeout = AbortSignal.timeout(this.opts.timeoutMs ?? TURN_TIMEOUT_MS);
            return call.signal ? AbortSignal.any([call.signal, timeout]) : timeout;
        };
        let response: Response;
        try {
            call.signal?.throwIfAborted();
            response = await pastRequestLimit(
                () =>
                    (this.opts.fetch ?? fetch)(
                        `${this.baseUrl.replace(/\/+$/, '')}/internal/runtime/model-turn`,
                        {
                            method: 'POST',
                            redirect: 'error',
                            headers: {
                                'content-type': 'application/json',
                                'authorization': `Bearer ${token}`,
                                'x-runtime-sealed-token': call.runToken,
                            },
                            body: JSON.stringify(request),
                            signal: turnSignal(),
                        },
                    ),
                call.signal,
                this.opts.rateLimitWaitsMs,
            );
        } catch {
            if (call.signal?.aborted) throw call.signal.reason;
            throw new ModelTurnUnavailableError(
                'Runtime model gateway unavailable',
            );
        }
        // A refusal in front of the API (a firewall's HTML page) is not JSON: named as that refusal, not as invalid JSON.
        const body = await readRuntimeRpc(
            response,
            MODEL_TURN_LIMITS.responseBytes + 4096,
        ).catch((e: unknown) => {
            if (response.ok) throw e;
            degrade('model_turn_refusal_body', e);
            return undefined;
        });
        const error = body as { code?: string };
        if (response.status === 429 && error?.code === 'llm_budget_exceeded')
            throw budgetRefusal(error);
        if (response.status === 429 && error?.code === 'llm_quota_exhausted')
            throw quotaRefusal(error);
        if (response.status === 403 && error?.code === 'canary_leak')
            throw new CanaryLeakError('llm_prompt');
        if (!response.ok)
            throw new (
                response.status >= 500
                    ? ModelTurnUnavailableError
                    : LlmUnavailableError
            )(
                answerFailure(
                    'the Runtime model gateway',
                    response.status,
                    body,
                ),
            );
        const out = parseModelTurnResponse(rpcData(body), request);
        if (containsCanary(JSON.stringify(out), bait))
            throw new CanaryLeakError('llm_prompt');
        return out;
    }
}
