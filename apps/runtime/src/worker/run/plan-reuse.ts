import { insertionOrderJson, sha256Hex } from '@libs/runtime/contracts/derive-id';
import { lineCovers } from '@libs/runtime/contracts/run-plan';

import type { RunProjectionStore, RuntimeRunProjection } from '@libs/runtime/run';

import type { AgentPlan } from '../agent/runtime-agent';

// The same pull request head, run again, gets the same plan (planner-eval.md
// fix 1, P1): a Run whose head, base, environment, entry points, targets and
// planner version are those of an earlier Run that reached a verdict takes
// that Run's accepted plan from its workflow's `agent:plan` step instead of
// asking the model again. Only an accepted plan is reused (no refused item,
// no plan-less answer), so a plan that went wrong is never locked in by
// reuse; anything that changes the plan's input changes the key.
//
// Nor a plan its Run never replayed (unusedPlan: the PR side did not boot, and
// the Run still reached a verdict from the boot), nor one that left an entry
// point the PR changed without a probe (uncovered no_probe): on dev
// (2026-11-29) a plan made while the PR timed out, one probe of an invalid
// request, was taken by the next Run, which reported the route untested, and
// would have been taken by every Run of that head after it.
//
// The recipe is part of the key: its roles and notes are what the planner is
// told, and the PR comment of a probe refused with 401 or 403 asks for a role
// in it. Nor is a plan reused whose probe every round refused (inconclusive
// not_authenticated): on dev (2026-12-02) a plan made before the recipe's role
// was used was taken again after the role existed, its two probes refused
// again, and the reuse skipped the reconnaissance that would have named it.
// The same holds for a probe answered 404 on every round (route_not_served): a
// plan made against an app that did not serve the route is asked again. Nor one
// with a probe that was never sent (probe_not_sent): its preparation asks for
// something the app does not have, and would fail the same way every time. And for
// a plan that declined an entry point for want of a login (cause needs_login):
// the PR comment asks for a test account, and the accounts the Run is given are
// not in the key, so the next Run asks the planner again with what it has now.

/** Earlier Runs of the same PR read for a plan, newest first. */
export const PLAN_REUSE_RUNS = 3;

/** Verdicts a Run's plan was replayed to the end for. */
const DECIDED: ReadonlySet<string> = new Set(['no_regressions', 'regression', 'partly_tested']);

export interface PlanReuseInput {
    headSha: string;
    baseSha: string;
    environmentId: string;
    entryPoints: string[];
    targets: unknown;
    plannerVersion: string;
    /** The recipe the Run booted with (its content): its roles and notes reach the planner. */
    recipe?: string;
    /** What the PR's author wrote: an edited title or description is another question to the planner. */
    pullRequest?: { title?: string; description?: string };
    /**
     * The environment's test accounts as the planner is told them: header roles (name, service, header, scheme) and email &
     * password logins (name, kind 'session'). An account added since a plan was made changes the question; never a value.
     */
    accounts?: { roles: Array<[string, string, string, string?]>; logins: string[] };
    /** The app holds a secret (Claim.holdsAppSecret): the plan was made with no browser and no command, so it only stands while that holds. */
    holdsAppSecret?: boolean;
}

/** The key of a plan's input: two Runs with the same key ask the planner the same question. */
export function planReuseKey(input: PlanReuseInput): string {
    // insertionOrderJson, not canonicalJson: the shipped key keeps the targets' key order.
    // The recipe is appended only when there is one, so a key made without it keeps the value shipped releases stored.
    const parts: unknown[] = [input.plannerVersion, input.headSha, input.baseSha, input.environmentId, [...input.entryPoints].sort(), input.targets];
    if (input.recipe !== undefined) parts.push(sha256Hex(input.recipe));
    // Appended only when the environment has an account, so a key made without one keeps its stored value.
    if (input.accounts && (input.accounts.roles.length || input.accounts.logins.length)) parts.push({ accounts: input.accounts });
    if (input.pullRequest) parts.push({ pullRequest: sha256Hex(JSON.stringify([input.pullRequest.title ?? '', input.pullRequest.description ?? ''])) });
    if (input.holdsAppSecret) parts.push({ holdsAppSecret: true });
    return sha256Hex(insertionOrderJson(parts));
}

/** A plan that may stand for a later Run: accepted, with probes or cannotProve lines, and made for this key. */
export function reusable(plan: unknown, key: string): plan is AgentPlan {
    const p = plan as Partial<AgentPlan> | null;
    return !!p && p.reuseKey === key && Array.isArray(p.probes) && Array.isArray(p.rejected) && p.rejected.length === 0 && !p.securityViolation && (p.probes.length > 0 || (p.cannotProve?.length ?? 0) > 0);
}

export interface PastPlans {
    find(q: { organizationId: string; repositoryId: string; prNumber: number; runId: string; headSha: string; baseSha: string; environmentId: string; key: string }): Promise<{ runId: string; plan: AgentPlan } | undefined>;
}

/** A finished workflow's step outputs, by step name (DBOS.listWorkflowSteps in production). */
export type ListSteps = (workflowId: string) => Promise<Array<{ name: string; output: unknown }> | undefined>;

/** A step output as stored, or wrapped by its serializer ({json, meta}). */
const unwrap = (o: unknown): unknown => (o && typeof o === 'object' && 'json' in o && Object.keys(o).every((k) => k === 'json' || k === 'meta') ? (o as { json: unknown }).json : o);

/** The plan a Run used: the one made while the PR booted, else the one made after. */
function planOf(steps: Array<{ name: string; output: unknown }>): unknown {
    const early = unwrap(steps.find((s) => s.name === 'agent:plan:early')?.output) as { kind?: string; plan?: unknown } | undefined;
    if (early?.kind === 'planned') return early.plan;
    const late = unwrap(steps.find((s) => s.name === 'agent:plan')?.output) as { claimFailure?: unknown } | undefined;
    return late && !late.claimFailure ? late : undefined;
}

/** A plan that left a changed entry point without a probe is only fit to reuse when it said so: the entry point is in its cannotProve, by name or by a folder above it. */
function declaresGaps(run: RuntimeRunProjection, plan: AgentPlan): boolean {
    return (run.uncovered ?? []).filter((u) => u.reason === 'no_probe').every((u) => (plan.cannotProve ?? []).some((c) => lineCovers(c, u.entryPoint)));
}

const ASK_AGAIN: ReadonlySet<string> = new Set(['not_authenticated', 'route_not_served', 'probe_not_sent']);

/** A Run in which a probe was refused on every round, or never sent: its plan is asked again. */
function refusedProbes(run: RuntimeRunProjection): boolean {
    return (run.uncovered ?? []).some((u) => u.reason === 'inconclusive' && !!u.inconclusiveCause && ASK_AGAIN.has(u.inconclusiveCause));
}

/** A plan that declined an entry point because no test account could log in to it: its next Run asks again. */
function declinedForLogin(plan: AgentPlan): boolean {
    return (plan.declinedCauses ?? []).some((d) => d.cause === 'needs_login');
}

export class StepPastPlans implements PastPlans {
    constructor(
        private readonly projection: Pick<RunProjectionStore, 'list'>,
        private readonly listSteps: ListSteps,
    ) {}

    async find(q: Parameters<PastPlans['find']>[0]) {
        const runs: RuntimeRunProjection[] = await this.projection.list({ organizationId: q.organizationId, repositoryId: q.repositoryId, prNumber: q.prNumber, limit: 50 });
        const same = runs
            .filter((r) => r.runId !== q.runId && r.headSha === q.headSha && r.baseSha === q.baseSha && r.environmentId === q.environmentId && DECIDED.has(r.verdictState ?? ''))
            .filter((r) => !r.unusedPlan)
            .sort((a, b) => Date.parse(b.requestedAt) - Date.parse(a.requestedAt))
            .slice(0, PLAN_REUSE_RUNS);
        for (const r of same) {
            const steps = await this.listSteps(r.runId);
            const plan = steps && planOf(steps);
            if (reusable(plan, q.key) && declaresGaps(r, plan) && !refusedProbes(r) && !declinedForLogin(plan)) return { runId: r.runId, plan };
        }
        return undefined;
    }
}
