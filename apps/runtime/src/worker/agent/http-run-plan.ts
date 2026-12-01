import { RUN_PLAN_PATH, type RunPlanRequest, type RunPlanResponse, RunPlanResponseSchema } from '@libs/runtime/contracts/run-plan';

import { type CanaryVault, CanaryLeakError, containsCanary } from '../canary/canary';
import type { SecretOpener } from '../secrets/sealed-tokens';
import type { FetchLike } from './http-llm-gateway';
import { LlmBudgetExceededError, LlmUnavailableError } from './llm-gateway';
import { failureName, postToProduct, unwrapProductBody } from './product-call';

export interface RunPlanCall {
    runId: string;
    attempt?: number;
    signal?: AbortSignal;
    organizationId: string;
    /** Sealed to the Run. */
    runToken: string;
    body: RunPlanRequest;
}

/** One round of the product's test planner (ADR-069). */
export interface RunPlanClient {
    /** Throws LlmBudgetExceededError, LlmUnavailableError or CanaryLeakError: the Run handles them as any LLM call's. */
    plan(call: RunPlanCall): Promise<RunPlanResponse>;
}

/** Pauses before each new try of a round the model's provider refused as overloaded: 3 tries in all. */
export const PLAN_OVERLOAD_RETRY_MS: readonly number[] = [10_000, 30_000];
/** No single pause, nor all of them together, passes these: a Retry-After beyond them is cut. */
export const PLAN_OVERLOAD_MAX_PAUSE_MS = 45_000;
export const PLAN_OVERLOAD_MAX_TOTAL_MS = 90_000;

const SCOPE_SUBJECT: Record<string, [subject: string, resets: string]> = {
    run: ['this Run', 'a new Run starts with a fresh budget'],
    pull_request: ['this pull request', 'it does not reset by itself: raise the limit to test this pull request again'],
    org_day: ['this organization for the day', 'it resets at 00:00 UTC'],
};

/** The product's budget refusal, with the scope that refused and what the Run ends with as its reason. */
export class PlanBudgetExceededError extends LlmBudgetExceededError {
    constructor(
        readonly scope: string,
        readonly spent?: number,
        readonly limit?: number,
    ) {
        const [subject] = SCOPE_SUBJECT[scope] ?? [`scope ${scope}`, ''];
        const counts = typeof spent === 'number' && typeof limit === 'number' ? `scope ${scope}: ${spent} of ${limit} tokens` : `scope ${scope}`;
        super(`the LLM budget of ${subject} is spent (${counts})`);
    }

    get reason(): string {
        const resets = SCOPE_SUBJECT[this.scope]?.[1];
        return resets ? `${this.message}; ${resets}` : this.message;
    }
}

/** The refusal's scope, spent and limit: the filter puts them under `details`; a body written straight has them at the top. */
export const budgetRefusal = (body: any): PlanBudgetExceededError => {
    const from = body?.details && typeof body.details === 'object' ? body.details : body;
    const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
    return new PlanBudgetExceededError(typeof from?.scope === 'string' ? from.scope : typeof body?.scope === 'string' ? body.scope : 'run', num(from?.spent), num(from?.limit));
};

/** 429, 503 or 529 that is not the product's own budget refusal (llm_budget_exceeded). */
const overloaded = (status: number, body: any): boolean => {
    if (status === 429) return body?.code !== 'llm_budget_exceeded';
    return status === 503 || status === 529;
};

/** Retry-After as seconds or an HTTP date, in ms; undefined when absent, unreadable, zero, negative or already past (the try's own backoff then applies, never a 0 ms wait). */
const retryAfterMs = (value: string | null | undefined, now: number): number | undefined => {
    if (!value) return undefined;
    const trimmed = value.trim();
    const ms = /^-?\d+(\.\d+)?$/.test(trimmed) ? Number(trimmed) * 1_000 : Date.parse(trimmed) - now;
    return Number.isFinite(ms) && ms > 0 ? ms : undefined;
};

/** A pause that ends early, rejecting with the signal's reason, when the Run is cancelled. */
const abortableSleep = (ms: number, signal?: AbortSignal): Promise<void> =>
    new Promise<void>((resolve, reject) => {
        if (signal?.aborted) return reject(signal.reason);
        const onAbort = () => {
            clearTimeout(timer);
            reject(signal!.reason);
        };
        const timer = setTimeout(() => {
            signal?.removeEventListener('abort', onAbort);
            resolve();
        }, ms);
        signal?.addEventListener('abort', onAbort, { once: true });
    });

/**
 * POST /internal/runtime/plan with the Run token (ADR-057, ADR-069): the
 * planner runs in the product with the org's key, which never reaches the
 * worker. The token arrives sealed to the Run and is opened here, inside the
 * step that makes the call; it travels only in the Authorization header.
 */
export class HttpRunPlanClient implements RunPlanClient {
    private readonly url: string;

    constructor(
        baseUrl: string,
        private readonly opts: { secrets: SecretOpener; fetch?: FetchLike; timeoutMs?: number; connectRetryDelaysMs?: readonly number[]; sleep?: (ms: number, signal?: AbortSignal) => Promise<void>; overloadRetryDelaysMs?: readonly number[]; log?: { warn(o: object): void } },
    ) {
        this.url = `${baseUrl.replace(/\/+$/, '')}/${RUN_PLAN_PATH}`;
    }

    async plan(call: RunPlanCall): Promise<RunPlanResponse> {
        if (!call.runToken) throw new LlmUnavailableError('missing run token');
        let token: string;
        try {
            token = this.opts.secrets.open(call.runToken, call.runId);
        } catch {
            throw new LlmUnavailableError('the run token does not open for this Run');
        }
        const doFetch = this.opts.fetch ?? (globalThis.fetch as unknown as FetchLike);
        // A round the product never received (it was restarting) is sent again after a pause; one that may
        // have reached it is not: the product does not deduplicate rounds, and may have run the planner's turn.
        // A round the model's provider refused as overloaded (429, 503, 529) is sent again after a backoff:
        // the refusal came before any answer, and the round holds no state here (the commands run and the
        // observations gathered so far ride in its body), so asking again repeats nothing.
        const delays = this.opts.overloadRetryDelaysMs ?? PLAN_OVERLOAD_RETRY_MS;
        const sleep = this.opts.sleep ?? abortableSleep;
        let waited = 0;
        for (let retry = 0; ; retry++) {
            let answer: Awaited<ReturnType<typeof postToProduct>>;
            try {
                answer = await postToProduct(doFetch, this.url, token, call.body, {
                    timeoutMs: this.opts.timeoutMs ?? 300_000,
                    connectRetryDelaysMs: this.opts.connectRetryDelaysMs,
                    sleep: this.opts.sleep,
                });
            } catch (e) {
                throw new LlmUnavailableError(`the test planner did not answer (${failureName(e)})`);
            }
            const { res, body } = answer;
            if (res.status === 429 && body?.code === 'llm_budget_exceeded') throw budgetRefusal(body);
            if (!res.ok && overloaded(res.status, body) && retry < delays.length && !call.signal?.aborted) {
                const waitMs = Math.min(retryAfterMs(res.headers?.get('retry-after'), Date.now()) ?? delays[retry], PLAN_OVERLOAD_MAX_PAUSE_MS);
                if (waited + waitMs <= PLAN_OVERLOAD_MAX_TOTAL_MS) {
                    this.opts.log?.warn({ msg: 'run.plan.retried', runId: call.runId, round: call.body.round, status: res.status, waitMs, retry: retry + 1 });
                    waited += waitMs;
                    await sleep(waitMs, call.signal);
                    // Cancelled during the pause: no further round, the same error a cancelled call throws.
                    if (call.signal?.aborted) throw call.signal.reason;
                    continue;
                }
            }
            if (!res.ok) throw new LlmUnavailableError(`the test planner answered ${res.status}`);
            const parsed = RunPlanResponseSchema.safeParse(unwrapProductBody(body));
            if (!parsed.success) throw new LlmUnavailableError('the test planner answered something that is not a plan');
            return parsed.data;
        }
    }
}

/**
 * Every round's body is checked for the Run's canaries before it leaves
 * (ADR-043), as every LLM prompt is: command output from the base machine
 * goes back to the model in it.
 */
export class CanaryGuardedRunPlanClient implements RunPlanClient {
    constructor(
        private readonly inner: RunPlanClient,
        private readonly vault: CanaryVault,
    ) {}

    async plan(call: RunPlanCall): Promise<RunPlanResponse> {
        if (containsCanary(JSON.stringify(call.body), this.vault.forRun(call))) throw new CanaryLeakError('llm_prompt');
        return this.inner.plan(call);
    }
}
