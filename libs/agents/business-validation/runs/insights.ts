import type { RequirementTopic } from '../judge/validation.types';
import {
    authorsByPr,
    gapFate,
    latestPerPr,
    standingPerPr,
    NOT_IDENTIFIED,
    notChecked,
    type NotCheckedReason,
    type PrKey,
    prKey,
    wasFlagged,
} from './run-classification';
import type { ValidationRunRecord } from './validation-run.repository';

export interface BusinessLogicStatus {
    /** `paused` when the task source stopped answering and hasn't answered since (UC-06). */
    state: 'working' | 'paused' | 'idle';
    lastTaskRead?: { id: string; tracker: string; at: string };
    paused?: { tracker: string; since: string; uncheckedPullRequests: number };
    stats: {
        pullRequestsChecked: number;
        /** Share of checked PRs whose last verdict passed. */
        metRate?: number;
        /** Share of flagged requirements nobody waived or overturned. */
        agreedRate?: number;
        /** PRs not checked for a reason the setup can fix: every one but "names no task". */
        couldntRead: number;
        couldntReadByReason: Record<string, number>;
    };
    /** PRs that referenced a kind of task no connected tracker reads (UC-07). */
    pointsElsewhere?: { pullRequests: number; kind: string };
}

/** The settings card: is it working, and what happened over the window. Runs newest first. */
export function summarizeStatus(
    runs: ValidationRunRecord[],
): BusinessLogicStatus {
    const prRuns = runs.filter((r) => prKey(r));
    const latest = latestPerPr(prRuns);
    const validated = latest.filter((r) => r.outcome === 'validated');

    const lastRead = runs.find((r) => r.tasks?.length);
    const lastUnavailable = runs.find(
        (r) =>
            r.outcome === 'skipped' && r.skipReason === 'tracker_unavailable',
    );
    const lastAnswered = runs.find(
        (r) =>
            r.outcome !== 'skipped' ||
            (r.skipReason !== 'tracker_unavailable' &&
                (r.attempts ?? []).some((a) => a.status !== 'error')),
    );
    const paused =
        lastUnavailable &&
        (!lastAnswered || lastAnswered.createdAt < lastUnavailable.createdAt);
    const pausedSince = paused
        ? oldestUnavailableStreak(runs, lastAnswered?.createdAt)
        : undefined;

    const couldntReadByReason: Record<string, number> = {};
    // Every PR Business Logic didn't check for a reason on its side (the
    // task source, the task, the model), as the Cockpit sorts them. A PR
    // that names no task is the team's process, not the setup's.
    for (const run of latest) {
        const why = notChecked(run);
        if (why && why.group !== 'no_task') {
            couldntReadByReason[why.reason] =
                (couldntReadByReason[why.reason] ?? 0) + 1;
        }
    }

    // Since an issue was last read: a tracker connected after those skips
    // reads them now, and the card shouldn't ask to connect one.
    const lastIssueRead = runs.find((r) => {
        const issues = new Set(
            r.references
                .filter((ref) => ref.kind === 'git_issue')
                .map((ref) => ref.id),
        );
        return (r.attempts ?? []).some(
            (a) => a.status === 'found' && issues.has(a.reference),
        );
    });
    const elsewhere = latest.filter(
        (r) =>
            r.skipReason === 'no_capable_tracker' &&
            r.references.some((ref) => ref.kind === 'git_issue') &&
            (!lastIssueRead || r.createdAt > lastIssueRead.createdAt),
    ).length;

    return {
        state: paused ? 'paused' : runs.length ? 'working' : 'idle',
        ...(lastRead
            ? {
                  lastTaskRead: {
                      id: lastRead.tasks[0].id,
                      tracker: lastRead.tasks[0].tracker,
                      at: lastRead.tasks[0].readAt,
                  },
              }
            : {}),
        ...(paused && pausedSince
            ? {
                  paused: {
                      tracker:
                          lastUnavailable.attempts.find(
                              (a) => a.status === 'error',
                          )?.tracker ?? 'The task tracker',
                      since: pausedSince.toISOString(),
                      uncheckedPullRequests: latest.filter(
                          (r) =>
                              r.skipReason === 'tracker_unavailable' &&
                              r.createdAt >= pausedSince,
                      ).length,
                  },
              }
            : {}),
        stats: {
            pullRequestsChecked: validated.length,
            ...(validated.length
                ? {
                      metRate:
                          validated.filter((r) => r.passed).length /
                          validated.length,
                  }
                : {}),
            ...agreement(prRuns),
            couldntRead: Object.values(couldntReadByReason).reduce(
                (a, b) => a + b,
                0,
            ),
            couldntReadByReason,
        },
        ...(elsewhere
            ? {
                  pointsElsewhere: {
                      pullRequests: elsewhere,
                      kind: 'git_issue',
                  },
              }
            : {}),
    };
}

function oldestUnavailableStreak(
    runs: ValidationRunRecord[],
    lastAnswered: Date | undefined,
): Date | undefined {
    const streak = runs.filter(
        (r) =>
            r.skipReason === 'tracker_unavailable' &&
            (!lastAnswered || r.createdAt > lastAnswered),
    );
    return streak.length ? streak[streak.length - 1].createdAt : undefined;
}

/**
 * How often developers agreed with what Kody flagged: of the requirements
 * flagged MISSING or PARTIAL and the changes flagged NOT IN TASK, the share
 * no reviewer waived and no dispute overturned.
 */
function agreement(runs: ValidationRunRecord[]): { agreedRate?: number } {
    let flagged = 0;
    let disagreed = 0;
    // The settings card reads each PR's newest run (its other runs here are
    // only status signals), so agreement counts the same runs.
    for (const run of latestPerPr(runs)) {
        for (const task of run.tasks ?? []) {
            for (const r of task.requirements ?? []) {
                const raised =
                    r.state === 'missing' ||
                    r.state === 'partial' ||
                    r.previousState === 'missing' ||
                    r.previousState === 'partial' ||
                    r.disputed !== undefined;
                if (!raised) {
                    continue;
                }
                flagged += 1;
                if (r.accepted || r.disputed === 'overturned') {
                    disagreed += 1;
                }
            }
            for (const c of task.outOfScope ?? []) {
                flagged += 1;
                if (c.accepted) {
                    disagreed += 1;
                }
            }
        }
    }
    return flagged ? { agreedRate: (flagged - disagreed) / flagged } : {};
}

export interface IntentCockpit {
    /** PRs checked against a task. */
    pullRequests: number;
    /** Of those, how many met it. */
    met: number;
    /** Of PRs checked against a task, the share whose last verdict passed. */
    metRate?: number;
    /** Of PRs checked, the share with at least one change not in the task. */
    notInTaskRate?: number;
    /** Of PRs Business Logic ran on, the share with no readable task. */
    withoutTaskRate?: number;
    byAuthor: Array<{ author: string; pullRequests: number; metRate: number }>;
    /** The share of checked PRs whose author couldn't be identified. */
    unidentifiedRate?: number;
    mostMissed: Array<{ topic: RequirementTopic; pullRequests: number }>;
    /** PRs Business Logic ran on in the range, checked or not. */
    ranOn: number;
    /** Of the PRs not checked against a task, why, in the four ways a lead acts on. */
    notChecked: Record<NotCheckedReason, number>;
    /** The same PRs per reason, by the run's own reason (`judge_timeout`, `task_not_found`, …). */
    notCheckedByReason: Record<NotCheckedReason, Record<string, number>>;
    /** What became of the requirements Kody flagged MISSING or PARTIAL. */
    gaps: { flagged: number; fixed: number; open: number; waived: number };
    /** Checked PRs with a change the task didn't ask for, and how many a reviewer accepted. */
    notInTask: { pullRequests: number; accepted: number };
    byTeam: Array<{
        teamId: string;
        pullRequests: number;
        metRate?: number;
        notInTaskRate?: number;
        withoutTaskRate?: number;
    }>;
}

/** The Cockpit's intent view: delivered as asked, by who wrote it and by team (UC-42). */
export function summarizeIntent(runs: ValidationRunRecord[]): IntentCockpit {
    const latest = standingPerPr(runs.filter((r) => prKey(r)));
    const authorOf = authorsByPr(runs);

    const summarize = (group: ValidationRunRecord[]) => {
        const checked = group.filter((r) => r.outcome === 'validated');
        // Without a task: the PR named none, Kody couldn't read it, or it
        // says too little. A PR Kody couldn't judge had a task: left out.
        const withoutTask = group.filter((r) => {
            const group = notChecked(r)?.group;
            return !!group && group !== 'couldnt_judge';
        });
        const counted = checked.length + withoutTask.length;
        return {
            checked,
            metRate: checked.length
                ? checked.filter((r) => r.passed).length / checked.length
                : undefined,
            notInTaskRate: checked.length
                ? checked.filter((r) =>
                      r.tasks.some((t) => (t.outOfScope ?? []).length > 0),
                  ).length / checked.length
                : undefined,
            withoutTaskRate: counted ? withoutTask.length / counted : undefined,
        };
    };

    const all = summarize(latest);

    // One pass over the checked PRs: who wrote each, what it missed, what
    // became of each gap, and the changes not in its task.
    const authors = new Map<string, ValidationRunRecord[]>();
    const missed = new Map<RequirementTopic, Set<PrKey>>();
    const gaps = { fixed: 0, open: 0, waived: 0 };
    const notInTask = { pullRequests: 0, accepted: 0 };
    let unidentified = 0;
    for (const run of all.checked) {
        const name = authorOf(run);
        if (name === NOT_IDENTIFIED) {
            unidentified += 1;
        }
        authors.set(name, [...(authors.get(name) ?? []), run]);
        let changes = 0;
        for (const task of run.tasks) {
            for (const r of task.requirements ?? []) {
                const fate = gapFate(r);
                if (fate) {
                    gaps[fate] += 1;
                }
                if (wasFlagged(r) && r.topic && r.topic !== 'other') {
                    const set = missed.get(r.topic) ?? new Set<PrKey>();
                    set.add(prKey(run)!);
                    missed.set(r.topic, set);
                }
            }
            for (const c of task.outOfScope ?? []) {
                changes += 1;
                if (c.accepted) {
                    notInTask.accepted += 1;
                }
            }
        }
        if (changes) {
            notInTask.pullRequests += 1;
        }
    }

    const teams = new Map<string, ValidationRunRecord[]>();
    for (const run of latest) {
        if (run.teamId) {
            teams.set(run.teamId, [...(teams.get(run.teamId) ?? []), run]);
        }
    }

    const notCheckedCount: Record<NotCheckedReason, number> = {
        no_task: 0,
        couldnt_read: 0,
        too_thin: 0,
        couldnt_judge: 0,
    };
    const notCheckedByReason: Record<
        NotCheckedReason,
        Record<string, number>
    > = { no_task: {}, couldnt_read: {}, too_thin: {}, couldnt_judge: {} };
    for (const run of latest) {
        const why = notChecked(run);
        if (why) {
            notCheckedCount[why.group] += 1;
            const reasons = notCheckedByReason[why.group];
            reasons[why.reason] = (reasons[why.reason] ?? 0) + 1;
        }
    }

    return {
        ranOn: latest.length,
        notChecked: notCheckedCount,
        notCheckedByReason,
        gaps: {
            flagged: gaps.fixed + gaps.open + gaps.waived,
            ...gaps,
        },
        notInTask,
        pullRequests: all.checked.length,
        met: all.checked.filter((r) => r.passed).length,
        ...(all.metRate !== undefined ? { metRate: all.metRate } : {}),
        ...(all.notInTaskRate !== undefined
            ? { notInTaskRate: all.notInTaskRate }
            : {}),
        ...(all.withoutTaskRate !== undefined
            ? { withoutTaskRate: all.withoutTaskRate }
            : {}),
        byAuthor: [...authors.entries()]
            .map(([author, group]) => ({
                author,
                pullRequests: group.length,
                metRate: group.filter((r) => r.passed).length / group.length,
            }))
            .sort((a, b) => b.pullRequests - a.pullRequests),
        ...(all.checked.length
            ? { unidentifiedRate: unidentified / all.checked.length }
            : {}),
        mostMissed: [...missed.entries()]
            .map(([topic, prs]) => ({ topic, pullRequests: prs.size }))
            .sort((a, b) => b.pullRequests - a.pullRequests)
            .slice(0, 5),
        byTeam: [...teams.entries()].map(([teamId, group]) => {
            const s = summarize(group);
            return {
                teamId,
                pullRequests: s.checked.length,
                ...(s.metRate !== undefined ? { metRate: s.metRate } : {}),
                ...(s.notInTaskRate !== undefined
                    ? { notInTaskRate: s.notInTaskRate }
                    : {}),
                ...(s.withoutTaskRate !== undefined
                    ? { withoutTaskRate: s.withoutTaskRate }
                    : {}),
            };
        }),
    };
}
