import type { CodeLocation, RequirementState } from '../judge/validation.types';
import { location } from '../render';
import {
    metTask,
    notChecked,
    type NotCheckedReason,
} from './run-classification';
import type {
    RunNotJudged,
    RunTask,
    RunThinTask,
    RunTimeout,
} from './validation-run.model';
import type { ValidationRunRecord } from './validation-run.repository';

/** A task as every Business Logic list names it. */
export interface TaskRef {
    tracker: string;
    id: string;
    title?: string;
    url?: string;
}

export function taskRef(t: RunTask): TaskRef {
    return {
        tracker: t.tracker,
        id: t.id,
        ...(t.title ? { title: t.title } : {}),
        ...(t.url ? { url: t.url } : {}),
    };
}

/** One requirement as the PR page shows it. */
export interface PullRequestRequirement {
    requirement: string;
    source?: string;
    state: RequirementState;
    /** What the code does or lacks. */
    note?: string;
    /** Where Kody saw it, e.g. `src/export.ts:47`. */
    where?: string;
    /** Who waived it. */
    acceptedBy?: string;
}

/** The Business Logic result of one PR, as its page in Kodus shows it (#2763). */
export interface PullRequestBusinessLogic {
    /**
     * Read as Kody's PR comment reads it: `met` when nothing is left open,
     * `open` when the check passes with something left that isn't to fix (a
     * PARTIAL, or a MISSING on a "part of" PR), `gaps` when there is
     * something to fix (#2763).
     */
    status: 'met' | 'open' | 'gaps' | 'not_checked';
    checkedAt: string;
    headSha?: string;
    /** How many times Business Logic checked this PR. */
    checks: number;
    /** Why it wasn't checked, in the Cockpit's four reasons. */
    notChecked?: NotCheckedReason;
    /** The exact reason (a skip reason, or an outcome such as `task_too_thin`), for advice that fits it. */
    notCheckedReason?: string;
    /** For `judge_timeout`: the model and the limit it ran out of (#2747). */
    timeout?: RunTimeout;
    /** Tasks the judge failed or ran out of time on, beside the others (#2747). */
    notJudged?: RunNotJudged[];
    /** Tasks too thin to check beside the checked ones, with what Kody didn't read (#2724). */
    thinTasks?: RunThinTask[];
    tasks: Array<
        TaskRef & {
            /** Documents of the task not read in full, by name and why (#2724). */
            unreadDocuments?: string[];
            /** The PR says it is part of the task: what's missing isn't to fix here. */
            partOf?: true;
            requirements: PullRequestRequirement[];
            outOfScope: Array<{
                change: string;
                where?: string;
                acceptedBy?: string;
            }>;
        }
    >;
    /** What the check before this one had met, to show progress. */
    previous?: { met: number; total: number };
    /** A re-check after this result that was skipped: the result above still stands. */
    skippedSince?: {
        checkedAt: string;
        notChecked?: NotCheckedReason;
        notCheckedReason?: string;
        timeout?: RunTimeout;
    };
}

/** The runs the PR page reads: the latest, the last validated one before it, and how many there were. */
export interface PullRequestRuns {
    /** The run that stands for the PR's result (`standingRank`). */
    latest?: ValidationRunRecord;
    /** A skipped run newer than `latest`. */
    skippedSince?: ValidationRunRecord;
    previousValidated?: ValidationRunRecord;
    checks: number;
}

const firstPlace = (evidence: CodeLocation[] = []) =>
    evidence[0] ? location(evidence[0]) : undefined;

/**
 * The PR's latest Business Logic result. Every round is a run, so this is
 * always the current result, never the first comment's. `undefined` when
 * Business Logic never ran on the PR.
 */
export function pullRequestView({
    latest,
    skippedSince,
    previousValidated,
    checks,
}: PullRequestRuns): PullRequestBusinessLogic | undefined {
    if (!latest) {
        return undefined;
    }
    const skipped = skippedSince ? notChecked(skippedSince) : undefined;
    const base = {
        checkedAt: latest.createdAt.toISOString(),
        ...(latest.headSha ? { headSha: latest.headSha } : {}),
        checks,
        ...(latest.notJudged?.length ? { notJudged: latest.notJudged } : {}),
        ...(latest.thinTasks?.length ? { thinTasks: latest.thinTasks } : {}),
        ...(skippedSince
            ? {
                  skippedSince: {
                      checkedAt: skippedSince.createdAt.toISOString(),
                      ...(skipped
                          ? {
                                notChecked: skipped.group,
                                notCheckedReason: skipped.reason,
                            }
                          : {}),
                      ...(skippedSince.timeout
                          ? { timeout: skippedSince.timeout }
                          : {}),
                  },
              }
            : {}),
    };
    if (latest.outcome !== 'validated') {
        const why = notChecked(latest);
        return {
            ...base,
            status: 'not_checked',
            ...(why
                ? { notChecked: why.group, notCheckedReason: why.reason }
                : {}),
            ...(latest.timeout ? { timeout: latest.timeout } : {}),
            tasks: latest.tasks.map((t) => ({
                ...taskRef(t),
                requirements: [],
                outOfScope: [],
            })),
        };
    }
    const previous = previousValidated?.tasks.flatMap(
        (t) => t.requirements ?? [],
    );
    return {
        ...base,
        status: metTask(latest) ? 'met' : latest.passed ? 'open' : 'gaps',
        tasks: latest.tasks.map((t) => ({
            ...taskRef(t),
            ...(t.unreadDocuments?.length
                ? { unreadDocuments: t.unreadDocuments }
                : {}),
            ...(t.intent === 'part_of' ? { partOf: true as const } : {}),
            requirements: (t.requirements ?? []).map((r) => {
                const where = firstPlace(r.evidence);
                return {
                    requirement: r.requirement,
                    ...(r.source ? { source: r.source } : {}),
                    state: r.state,
                    ...(r.note ? { note: r.note } : {}),
                    ...(where ? { where } : {}),
                    ...(r.accepted ? { acceptedBy: r.accepted.by } : {}),
                };
            }),
            outOfScope: (t.outOfScope ?? []).map((c) => {
                const where = firstPlace(c.evidence);
                return {
                    change: c.change,
                    ...(where ? { where } : {}),
                    ...(c.accepted ? { acceptedBy: c.accepted.by } : {}),
                };
            }),
        })),
        ...(previous
            ? {
                  previous: {
                      // Counted as the card counts now: a waived one is met.
                      met: previous.filter(
                          (r) => r.state === 'met' || r.accepted,
                      ).length,
                      total: previous.length,
                  },
              }
            : {}),
    };
}
