import {
    DEFAULT_FORK_PULL_REQUEST_POLICY,
    isForkPullRequestPolicy,
    type ForkPullRequestPolicy,
} from '@libs/runtime/contracts/enums';

import type { PullRequestHead } from './ports';

/** Why a fork PR got no Run; the trigger logs it and the web shows it. */
export const FORK_SKIPPED_REASON = 'fork_pull_requests_skipped';

export type ForkRunDecision =
    | { start: false; reason: typeof FORK_SKIPPED_REASON }
    | { start: true; fork: false }
    /** A fork Run: it waits for a maintainer when `approvalRequired`, and always runs on the fork budget. */
    | { start: true; fork: true; approvalRequired: boolean };

/** The environment's setting; absent or a value no policy names reads as the safe default. */
export function forkPolicyOf(setting: unknown): ForkPullRequestPolicy {
    return isForkPullRequestPolicy(setting) ? setting : DEFAULT_FORK_PULL_REQUEST_POLICY;
}

/**
 * Whether a fork Run may start without a maintainer in an environment of
 * that many repositories: only in one of a single repository. A Run's machine
 * holds the code of every repository of its environment, so a fork's code
 * would run next to every member's.
 */
export function forkMayRunUnheld(repositoryCount: number): boolean {
    return repositoryCount <= 1;
}

/**
 * The fork policy that applies to the environment: its own, except that
 * `run` reads as `require_approval` once it holds several repositories.
 */
export function effectiveForkPolicy(setting: unknown, repositoryCount: number): ForkPullRequestPolicy {
    const policy = forkPolicyOf(setting);
    return policy === 'run' && !forkMayRunUnheld(repositoryCount) ? 'require_approval' : policy;
}

/**
 * Whether a PR's head may start a Run under the environment's fork policy
 * (ADR-030). `head.fork` comes from the Git API comparing the head and base
 * repository ids (ADR-057), never from the webhook; an unknown repo already
 * reads as a fork there.
 */
export function decideForkRun(setting: unknown, head: Pick<PullRequestHead, 'fork'>): ForkRunDecision {
    if (head.fork !== false) {
        const policy = forkPolicyOf(setting);
        if (policy === 'skip') return { start: false, reason: FORK_SKIPPED_REASON };
        return { start: true, fork: true, approvalRequired: policy !== 'run' };
    }
    return { start: true, fork: false };
}

/** A fork Run's LLM tokens: a quarter of the plan's per-Run budget, at least one. */
export const FORK_LLM_BUDGET_DIVISOR = 4;

export function forkRunMaxTokens(perRun: number): number {
    return Math.max(1, Math.floor(perRun / FORK_LLM_BUDGET_DIVISOR));
}

/**
 * The fork Runs' day of an org with no day limit: a quarter of the 5,000,000 the org's
 * day defaulted to before an empty budget meant no limit. Anyone can open a pull request
 * from a fork, so their day never goes unbounded.
 */
export const DEFAULT_FORK_TOKENS_PER_DAY = 1_250_000;

/**
 * What every fork Run of an org may spend together in a UTC day: the deployment's
 * API_RUNTIME_LLM_MAX_TOKENS_PER_FORK_DAY (never above the org's day), else a quarter of
 * the org's day that applies (its own Settings budget or the deployment's default), so
 * forks opened by anyone cannot spend the org's whole day; with no org day,
 * DEFAULT_FORK_TOKENS_PER_DAY.
 */
export function forkDayLimit(limits: { perOrgPerDay?: number; perForkPerDay?: number }): number {
    const orgDay = limits.perOrgPerDay && limits.perOrgPerDay > 0 ? limits.perOrgPerDay : undefined;
    if (limits.perForkPerDay && limits.perForkPerDay > 0) return orgDay === undefined ? limits.perForkPerDay : Math.min(limits.perForkPerDay, orgDay);
    return orgDay === undefined ? DEFAULT_FORK_TOKENS_PER_DAY : Math.max(1, Math.floor(orgDay / FORK_LLM_BUDGET_DIVISOR));
}
