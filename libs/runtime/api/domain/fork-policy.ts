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

/** The share of the org's own day that every fork Run together may take. */
export const FORK_DAY_DIVISOR = 4;

/**
 * What every fork Run of an org may spend together in a UTC day: the deployment's
 * API_RUNTIME_LLM_MAX_TOKENS_PER_FORK_DAY (never above the org's day), else a quarter of
 * the org's day that applies (its own Settings budget or the deployment's default), so
 * forks opened by anyone cannot spend the org's whole day. Neither is set: no limit.
 * Whether a fork's PR runs at all is the environment's own choice (skip, ask for an
 * approval, run), so a Run it allowed is not cut short by a second, hidden rule.
 */
export function forkDayLimit(limits: { perOrgPerDay?: number; perForkPerDay?: number }): number | undefined {
    const orgDay = limits.perOrgPerDay && limits.perOrgPerDay > 0 ? limits.perOrgPerDay : undefined;
    if (limits.perForkPerDay && limits.perForkPerDay > 0) return orgDay === undefined ? limits.perForkPerDay : Math.min(limits.perForkPerDay, orgDay);
    return orgDay === undefined ? undefined : Math.max(1, Math.floor(orgDay / FORK_DAY_DIVISOR));
}
