// LLM budget of the Runtime gateway (ADR-057, §11). The one a customer sets is their day (Settings). A deployment's
// operator may add a limit per Run, per PR or per day; none is set by default, as what bounds a Run is its steps and its
// time (planner/test-planner.agent.ts, RUN_TIMEOUT_MS): a token ceiling cut plans short on large repositories and the Run
// ended with nothing tested. The Run limit is the lower of the gateway's and the ceiling the product signed into the Run token.
import type { BudgetCause } from '@libs/runtime/contracts/enums';

import { forkDayLimit } from './fork-policy';

export interface RuntimeLlmBudgetLimits {
    /** API_RUNTIME_LLM_MAX_TOKENS_PER_RUN, when an operator set it. Absent: no limit. */
    perRun?: number;
    /** API_RUNTIME_LLM_MAX_TOKENS_PER_PR, when an operator set it. Absent: no limit. */
    perPullRequest?: number;
    /**
     * The org's day: its own budget (Settings) when it set one, else the deployment's
     * API_RUNTIME_LLM_MAX_TOKENS_PER_ORG_DAY when an operator set it. Absent: no day limit.
     */
    perOrgPerDay?: number;
    /**
     * The ceiling of one setup (Kody's learn loop, the recipe author), in
     * place of perRun: writing a recipe reads far more of a repository than a
     * Run's test plan does. Absent, a setup takes perRun, or has no limit with none.
     */
    perSetup?: number;
    /** What the org's fork Runs may spend together in a day (fork-policy.ts forkDayLimit); absent, a quarter of perOrgPerDay, or no limit with no org day. */
    perForkPerDay?: number;
}

export interface RuntimeLlmSpend {
    run: number;
    pullRequest: number;
    orgToday: number;
    /** Today's spend of the org's fork Runs, given only for a fork Run's call: it is then bounded by forkDayLimit too. */
    forkToday?: number;
}

export type BudgetScope = BudgetCause;

export type BudgetDecision =
    | { allowed: true; remaining: number }
    | { allowed: false; exhausted: BudgetScope; spent: number; limit: number };

/** The scopes that are set, as [scope, spent, limit]; the Run limit is the lower of the gateway's and the token's ceiling. */
function budgetScopes(spend: RuntimeLlmSpend, limits: RuntimeLlmBudgetLimits, runCeiling?: number): Array<[BudgetScope, number, number]> {
    const runLimit = Math.min(runCeiling && runCeiling > 0 ? runCeiling : Infinity, limits.perRun || Infinity);
    const forkDay = spend.forkToday === undefined ? undefined : forkDayLimit(limits);
    const scopes: Array<[BudgetScope, number, number | undefined]> = [
        ['run', spend.run, runLimit === Infinity ? undefined : runLimit],
        ['pull_request', spend.pullRequest, limits.perPullRequest],
        ['org_day', spend.orgToday, limits.perOrgPerDay],
        ['fork_day', spend.forkToday ?? 0, forkDay],
    ];
    return scopes.filter((s): s is [BudgetScope, number, number] => s[2] !== undefined);
}

/** The scope with the least left, as a refusal names it: the one that stops the call. Only a limit that is set refuses, so there is one. */
export function tightestBudgetScope(spend: RuntimeLlmSpend, limits: RuntimeLlmBudgetLimits, runCeiling?: number): { exhausted: BudgetScope; spent: number; limit: number } {
    const [exhausted, spent, limit] = budgetScopes(spend, limits, runCeiling).reduce((a, b) => (b[2] - b[1] < a[2] - a[1] ? b : a));
    return { exhausted, spent, limit };
}

/** What is left when no limit is set: a number, as the answers carry it in JSON. */
const NO_LIMIT = Number.MAX_SAFE_INTEGER;

export function decideBudget(spend: RuntimeLlmSpend, limits: RuntimeLlmBudgetLimits, runCeiling?: number): BudgetDecision {
    const checks = budgetScopes(spend, limits, runCeiling);
    for (const [scope, spent, limit] of checks) {
        if (spent >= limit) return { allowed: false, exhausted: scope, spent, limit };
    }
    return { allowed: true, remaining: Math.min(NO_LIMIT, ...checks.map(([, spent, limit]) => limit - spent)) };
}

/**
 * Output tokens a call may use when the worker does not ask for a number. A model that thinks counts its thinking here: at
 * 8,192 a planner's turn was cut while it still thought, with no answer, and the Run ended with nothing tested.
 */
export const DEFAULT_OUTPUT_TOKENS = 16_000;

/** Rough, conservative tokens of a prompt: 3 chars per token (most tokenizers do ~4). */
export const estimateInputTokens = (chars: number) => Math.ceil(chars / 3);

export type CallPlan =
    | { allowed: true; reserve: number; maxOutputTokens: number; remaining: number }
    | { allowed: false; exhausted: BudgetScope; spent: number; limit: number };

/**
 * What one call may reserve: its estimated input plus an output cap that fits
 * what is left in the tightest scope. A prompt bigger than what is left is
 * refused before the provider is called; the provider never gets an
 * unbounded output.
 */
export function planLlmCall(
    spend: RuntimeLlmSpend,
    limits: RuntimeLlmBudgetLimits,
    input: { runCeiling?: number; inputTokens: number; requestedOutputTokens?: number },
): CallPlan {
    const decision = decideBudget(spend, limits, input.runCeiling);
    if (decision.allowed === false) return decision;
    const maxOutputTokens = Math.min(input.requestedOutputTokens ?? DEFAULT_OUTPUT_TOKENS, decision.remaining - input.inputTokens);
    if (maxOutputTokens < 1) return { allowed: false, ...tightestBudgetScope(spend, limits, input.runCeiling) };
    return { allowed: true, reserve: input.inputTokens + maxOutputTokens, maxOutputTokens, remaining: decision.remaining };
}

/**
 * The org's day: exactly its own budget (Settings) when it set one, above or
 * below any default; none, the deployment's default when an operator set one,
 * else no day limit.
 */
export function withOrgBudget(limits: RuntimeLlmBudgetLimits, tokenBudgetPerDay: number | null | undefined): RuntimeLlmBudgetLimits {
    return tokenBudgetPerDay && tokenBudgetPerDay > 0 ? { ...limits, perOrgPerDay: tokenBudgetPerDay } : limits;
}

/**
 * The limits a setup's calls (Kody's learn loop, the recipe author) are
 * decided on. A setup is no pull request: its tokens are counted under
 * prNumber 0 of the repository, a counter every setup of the repository
 * shares and that never expires, so a per-PR limit there would lock the
 * repository out of Kody's setup help for good once a few setups reached it.
 * The setup's own scope (the ceiling its token carries) and the org's day
 * bound a setup instead.
 */
export function setupBudgetLimits(limits: RuntimeLlmBudgetLimits): RuntimeLlmBudgetLimits {
    const { perRun, perPullRequest: _perPullRequest, ...rest } = limits;
    const setup = limits.perSetup ?? perRun;
    return { ...rest, ...(setup === undefined ? {} : { perRun: setup }) };
}

/** Start of the UTC day of `now`; the per-day budget resets at 00:00 UTC. */
export function startOfUtcDay(now: Date): Date {
    return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}

/** The ceiling signed into a setup's token: the setup's own limit, absent when none is set. */
export function setupCeilingOf(limits: RuntimeLlmBudgetLimits | undefined): { maxTokens?: number } {
    const maxTokens = limits && setupBudgetLimits(limits).perRun;
    return maxTokens ? { maxTokens } : {};
}
