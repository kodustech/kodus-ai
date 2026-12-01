import { RUN_PLAN_PATH, type RunPlanRequest, type RunPlanResponse, RunPlanResponseSchema } from '@libs/runtime/contracts/run-plan';

import { type CanaryVault, CanaryLeakError, containsCanary } from '../canary/canary';
import type { SecretOpener } from '../secrets/sealed-tokens';
import type { FetchLike } from './http-llm-gateway';
import { LlmBudgetExceededError, LlmProviderQuotaError, LlmUnavailableError } from './llm-gateway';
import { failureName, neverReached, postToProduct, unwrapProductBody } from './product-call';

export interface RunPlanCall {
    runId: string;
    attempt?: number;
    signal?: AbortSignal;
    /** Epoch ms the Run (or its claims' hard ceiling) cannot outlive: a round is never retried past it, less PLAN_RETRY_RESERVE_MS. */
    deadline?: number;
    organizationId: string;
    /** Sealed to the Run. */
    runToken: string;
    body: RunPlanRequest;
}

/** One round of the product's test planner (ADR-069). */
export interface RunPlanClient {
    /** Throws LlmBudgetExceededError, LlmProviderQuotaError, LlmUnavailableError or CanaryLeakError: the Run handles them as any LLM call's. */
    plan(call: RunPlanCall): Promise<RunPlanResponse>;
}

/**
 * How long a round the provider refused as transient (overloaded, bad gateway, timeout, reset) is asked again.
 * By the time the planner runs, both environments are booted and paid for (~11 min of boot): a blip of the
 * provider must not throw them away, so the wait is minutes, not the seconds a cold request would spend.
 */
export const PLAN_TRANSIENT_WINDOW_MS = 5 * 60_000;
/** The pause before the first new try; it doubles on each try (with jitter) up to PLAN_OVERLOAD_MAX_PAUSE_MS. */
export const PLAN_TRANSIENT_BASE_MS = 5_000;
/** No single pause passes this: a Retry-After beyond it is cut. */
export const PLAN_OVERLOAD_MAX_PAUSE_MS = 45_000;
/** Time the Run keeps for the tests after the plan: no pause is taken that would leave less than this before the deadline. */
export const PLAN_RETRY_RESERVE_MS = 5 * 60_000;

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

/** The product's answer that the organization's model provider has run out of quota: `resetsAt` only when it is a valid time. */
export const quotaRefusal = (body: any): LlmProviderQuotaError => {
    const from = body?.details && typeof body.details === 'object' ? body.details : body;
    const at = typeof from?.resetsAt === 'string' && !Number.isNaN(Date.parse(from.resetsAt)) ? new Date(from.resetsAt).toISOString() : undefined;
    return new LlmProviderQuotaError("the organization's model provider has run out of quota", at);
};

/** 408, 429, 502, 503, 504 or 529 that is not the product's own budget refusal (llm_budget_exceeded). */
const transientStatus = (status: number, body: any): boolean => {
    if (status === 429) return body?.code !== 'llm_budget_exceeded' && body?.code !== 'llm_quota_exhausted';
    return status === 408 || status === 502 || status === 503 || status === 504 || status === 529;
};

/**
 * A send that failed before the request left (refused, unresolved): the product never saw the round. A reset, a hang-up
 * or a timeout may have come after it did, and the product does not deduplicate rounds: those are never sent again.
 */
const transientFailure = (e: unknown): boolean => neverReached(e);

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
        private readonly opts: { secrets: SecretOpener; fetch?: FetchLike; timeoutMs?: number; connectRetryDelaysMs?: readonly number[]; sleep?: (ms: number, signal?: AbortSignal) => Promise<void>; transientWindowMs?: number; transientBaseMs?: number; now?: () => number; random?: () => number; log?: { warn(o: object): void } },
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
        // A round the provider refused as transient (408, 429, 502, 503, 504, 529: the product
        // answered, it did not run the round) or that never left (refused, unresolved) is sent again after a capped exponential backoff with jitter, for a window (the
        // environments are already paid for). The round holds no state here (the commands run and the
        // observations gathered so far ride in its body), so asking again repeats nothing. A reset or timeout is never sent again.
        const windowMs = this.opts.transientWindowMs ?? PLAN_TRANSIENT_WINDOW_MS;
        const baseMs = this.opts.transientBaseMs ?? PLAN_TRANSIENT_BASE_MS;
        const now = this.opts.now ?? Date.now;
        const random = this.opts.random ?? Math.random;
        const sleep = this.opts.sleep ?? abortableSleep;
        let firstFailAt: number | undefined;
        // Whether a pause of waitMs still fits the window and the Run's time; records the first failure's moment.
        const fits = (waitMs: number): boolean => {
            firstFailAt ??= now();
            if (now() - firstFailAt + waitMs > windowMs) return false;
            return call.deadline === undefined || now() + waitMs + PLAN_RETRY_RESERVE_MS <= call.deadline;
        };
        const backoff = (retry: number) => Math.min(baseMs * 2 ** retry, PLAN_OVERLOAD_MAX_PAUSE_MS) * (0.8 + 0.4 * random());
        for (let retry = 0; ; retry++) {
            let answer: Awaited<ReturnType<typeof postToProduct>>;
            try {
                answer = await postToProduct(doFetch, this.url, token, call.body, {
                    timeoutMs: this.opts.timeoutMs ?? 300_000,
                    connectRetryDelaysMs: this.opts.connectRetryDelaysMs,
                    sleep: this.opts.sleep,
                    ...(call.deadline !== undefined ? { deadline: call.deadline, now } : {}),
                });
            } catch (e) {
                if (call.signal?.aborted) throw call.signal.reason;
                const waitMs = backoff(retry);
                if (transientFailure(e) && fits(waitMs)) {
                    this.opts.log?.warn({ msg: 'run.plan.retried', runId: call.runId, round: call.body.round, failure: failureName(e), waitMs, retry: retry + 1, elapsedMs: now() - firstFailAt! });
                    await sleep(waitMs, call.signal);
                    if (call.signal?.aborted) throw call.signal.reason;
                    continue;
                }
                throw new LlmUnavailableError(`the test planner did not answer (${failureName(e)})`);
            }
            const { res, body } = answer;
            if (res.status === 429 && body?.code === 'llm_budget_exceeded') throw budgetRefusal(body);
            // A spent provider quota resets in hours or days: never asked again.
            if (res.status === 429 && body?.code === 'llm_quota_exhausted') throw quotaRefusal(body);
            if (!res.ok && transientStatus(res.status, body) && !call.signal?.aborted) {
                const waitMs = Math.min(retryAfterMs(res.headers?.get('retry-after'), Date.now()) ?? backoff(retry), PLAN_OVERLOAD_MAX_PAUSE_MS);
                if (fits(waitMs)) {
                    this.opts.log?.warn({ msg: 'run.plan.retried', runId: call.runId, round: call.body.round, status: res.status, waitMs, retry: retry + 1, elapsedMs: now() - firstFailAt! });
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
