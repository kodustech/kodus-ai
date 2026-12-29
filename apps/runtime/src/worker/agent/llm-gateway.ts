import { RuntimeMetrics } from '@libs/runtime/telemetry';

// The runtime-worker never holds an LLM key (ADR-057): it calls the product's
// gateway with the Run token, and the gateway applies the budget. Here the
// gateway is a port: HttpLlmGateway (http-llm-gateway.ts) calls the product
// when RUNTIME_LLM_GATEWAY_URL is set; without it, RecordedLlmGateway replays
// recorded responses, so no real LLM is called.

export interface LlmMessage {
    role: 'system' | 'user' | 'assistant';
    content: string;
}

export interface LlmRequest {
    runId: string;
    organizationId: string;
    runToken: string;
    /** What the sealed token is bound to when it is not the Run: a setup's learn loop seals it to the setup key. */
    sealedFor?: string;
    task: 'runtime.plan' | 'runtime.intent' | 'runtime.intent_author' | 'runtime.setup_learn';
    messages: LlmMessage[];
    /** This turn's output budget, over the gateway's default; the product lowers it to what the Run's budget has left. */
    maxOutputTokens?: number;
    /** Ends the turn when it aborts (a stopped Run, the caller's own timeout). */
    signal?: AbortSignal;
    /** No send, and no wait, past this time (epoch ms): the turn's own timeout ends there too. */
    deadline?: number;
}

export interface LlmResponse {
    text: string;
    usage: { inputTokens: number; outputTokens: number; measurement?: 'partial' | 'unknown' };
}

/** The tokens of two turns; `partial` when one of them was not measured. */
export const addUsage = (a: LlmResponse['usage'], b: LlmResponse['usage']): LlmResponse['usage'] => {
    const inputTokens = a.inputTokens + b.inputTokens;
    const outputTokens = a.outputTokens + b.outputTokens;
    return { inputTokens, outputTokens, ...(a.measurement || b.measurement ? { measurement: inputTokens + outputTokens > 0 ? ('partial' as const) : ('unknown' as const) } : {}) };
};

export class LlmBudgetExceededError extends Error {
    readonly code = 'llm_budget_exceeded';
    /** Which budget refused (contracts/enums.ts BUDGET_CAUSES), when the refusal says. */
    declare readonly scope?: string;
}

/**
 * The organization's model provider has run out of quota (the product's 429 llm_quota_exhausted). Not retryable and not
 * the product's own budget: the Run ends with it as its cause, and `resetsAt` (ISO) says when the provider's quota returns.
 */
export class LlmProviderQuotaError extends Error {
    readonly code = 'llm_quota_exhausted';
    constructor(
        message: string,
        readonly resetsAt?: string,
    ) {
        super(message);
    }
}

export class LlmUnavailableError extends Error {
    readonly code = 'llm_unavailable';
}

export interface LlmGateway {
    complete(req: LlmRequest): Promise<LlmResponse>;
}

export interface RecordedTurn {
    /** Each turn answers the n-th call of this task in the Run. */
    task: LlmRequest['task'];
    text: string;
    usage: LlmResponse['usage'];
}

/** Replays recorded responses in order, with a per-Run token budget. */
export class RecordedLlmGateway implements LlmGateway {
    private readonly used = new Map<string, number>();
    private readonly cursor = new Map<string, number>();

    constructor(
        private readonly turns: RecordedTurn[],
        private readonly opts: { maxTokensPerRun: number; metrics?: RuntimeMetrics },
    ) {}

    async complete(req: LlmRequest): Promise<LlmResponse> {
        if (!req.runToken) throw new LlmUnavailableError('missing run token');
        const spent = this.used.get(req.runId) ?? 0;
        if (spent >= this.opts.maxTokensPerRun) {
            this.opts.metrics?.recordLlmBudget(spent / this.opts.maxTokensPerRun, { orgId: req.organizationId, state: 'exhausted' });
            throw Object.assign(new LlmBudgetExceededError(`run ${req.runId} spent ${spent} tokens`), { scope: 'run' });
        }
        const key = `${req.runId}:${req.task}`;
        const n = this.cursor.get(key) ?? 0;
        const turn = this.turns.filter((t) => t.task === req.task)[n];
        if (!turn) throw new LlmUnavailableError(`no recorded response #${n} for ${req.task}`);
        this.cursor.set(key, n + 1);
        const total = spent + turn.usage.inputTokens + turn.usage.outputTokens;
        this.used.set(req.runId, total);
        const fraction = total / this.opts.maxTokensPerRun;
        this.opts.metrics?.recordLlmBudget(fraction, {
            orgId: req.organizationId,
            state: fraction >= 1 ? 'exhausted' : fraction >= 0.8 ? 'near_limit' : 'ok',
        });
        return { text: turn.text, usage: turn.usage };
    }
}
