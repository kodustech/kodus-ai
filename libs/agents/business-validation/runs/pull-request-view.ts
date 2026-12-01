import type { RequirementState } from '../judge/validation.types';
import {
    newestFirst,
    notChecked,
    type NotCheckedReason,
} from './run-classification';
import type { ValidationRunRecord } from './validation-run.repository';

/** One requirement as the PR page shows it. */
export interface PullRequestRequirement {
    requirement: string;
    source?: string;
    state: RequirementState;
    /** What the code does or lacks. */
    note?: string;
    /** Where Kody saw it, e.g. `src/export.ts:47`. */
    where?: string;
    /** The state an earlier check gave it, when it changed. */
    previousState?: RequirementState;
    /** Who waived it. */
    acceptedBy?: string;
}

/** The Business Logic result of one PR, as its page in Kodus shows it (#2763). */
export interface PullRequestBusinessLogic {
    status: 'met' | 'gaps' | 'not_checked';
    checkedAt: string;
    headSha?: string;
    /** How many times Business Logic checked this PR. */
    checks: number;
    /** Why it wasn't checked, in the Cockpit's four reasons, and the run's own. */
    notChecked?: NotCheckedReason;
    reason?: string;
    tasks: Array<{
        tracker: string;
        id: string;
        title?: string;
        url?: string;
        passed: boolean;
        requirements: PullRequestRequirement[];
        outOfScope: Array<{
            change: string;
            where?: string;
            acceptedBy?: string;
        }>;
    }>;
    /** What the check before this one had met, to show progress. */
    previous?: { met: number; total: number };
}

/**
 * The PR's latest Business Logic result, from its runs. Every round is a
 * run, so this is always the current result, never the first comment's.
 * `undefined` when Business Logic never ran on the PR.
 */
export function pullRequestView(
    runs: ValidationRunRecord[],
): PullRequestBusinessLogic | undefined {
    const newest = newestFirst(runs);
    const latest = newest[0];
    if (!latest) {
        return undefined;
    }
    const where = (evidence: Array<{ file: string; line?: number }> = []) =>
        evidence[0]
            ? `${evidence[0].file}${evidence[0].line ? `:${evidence[0].line}` : ''}`
            : undefined;
    const base = {
        checkedAt: latest.createdAt.toISOString(),
        ...(latest.headSha ? { headSha: latest.headSha } : {}),
        checks: newest.length,
    };
    if (latest.outcome !== 'validated') {
        const why = notChecked(latest);
        return {
            ...base,
            status: 'not_checked',
            ...(why ? { notChecked: why.group } : {}),
            reason:
                why?.reason ??
                (latest.outcome === 'skipped'
                    ? (latest.skipReason ?? 'skipped')
                    : latest.outcome),
            tasks: latest.tasks.map((t) => ({
                tracker: t.tracker,
                id: t.id,
                ...(t.title ? { title: t.title } : {}),
                ...(t.url ? { url: t.url } : {}),
                passed: t.passed,
                requirements: [],
                outOfScope: [],
            })),
        };
    }
    const earlier = newest.slice(1).find((r) => r.outcome === 'validated');
    const requirementsOf = (run: ValidationRunRecord) =>
        run.tasks.flatMap((t) => t.requirements ?? []);
    return {
        ...base,
        status: latest.passed ? 'met' : 'gaps',
        tasks: latest.tasks.map((t) => ({
            tracker: t.tracker,
            id: t.id,
            ...(t.title ? { title: t.title } : {}),
            ...(t.url ? { url: t.url } : {}),
            passed: t.passed,
            requirements: (t.requirements ?? []).map((r) => ({
                requirement: r.requirement,
                ...(r.source ? { source: r.source } : {}),
                state: r.state,
                ...(r.note ? { note: r.note } : {}),
                ...(where(r.evidence) ? { where: where(r.evidence) } : {}),
                ...(r.previousState ? { previousState: r.previousState } : {}),
                ...(r.accepted ? { acceptedBy: r.accepted.by } : {}),
            })),
            outOfScope: (t.outOfScope ?? []).map((c) => ({
                change: c.change,
                ...(where(c.evidence) ? { where: where(c.evidence) } : {}),
                ...(c.accepted ? { acceptedBy: c.accepted.by } : {}),
            })),
        })),
        ...(earlier
            ? {
                  previous: {
                      met: requirementsOf(earlier).filter(
                          (r) => r.state === 'met',
                      ).length,
                      total: requirementsOf(earlier).length,
                  },
              }
            : {}),
    };
}
