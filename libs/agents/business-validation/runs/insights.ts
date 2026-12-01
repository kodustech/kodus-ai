import {
    REQUIREMENT_TOPICS,
    type RequirementState,
    type RequirementTopic,
    type RequirementVerdict,
} from '../judge/validation.types';
import type { ValidationRunRecord } from './validation-run.repository';

/** Skip reasons that mean "we couldn't read a task", as the card counts them. */
const COULDNT_READ = new Set([
    'task_not_found',
    'tracker_unavailable',
    'no_capable_tracker',
    'task_too_thin',
    'task_missing',
    // The PR, not the task, did not fit: nothing was checked either (#2233).
    'too_large_for_model',
]);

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
        couldntRead: number;
        couldntReadByReason: Record<string, number>;
    };
    /** PRs that referenced a kind of task no connected tracker reads (UC-07). */
    pointsElsewhere?: { pullRequests: number; kind: string };
}

type PrKey = string;

function prKey(run: ValidationRunRecord): PrKey | undefined {
    return run.pullRequestNumber !== undefined && run.repositoryId
        ? `${run.repositoryId}#${run.pullRequestNumber}`
        : undefined;
}

/** The latest run per PR, from runs sorted newest first. */
function latestPerPr(runs: ValidationRunRecord[]): ValidationRunRecord[] {
    const seen = new Set<PrKey>();
    const latest: ValidationRunRecord[] = [];
    for (const run of runs) {
        const key = prKey(run);
        if (!key || seen.has(key)) {
            continue;
        }
        seen.add(key);
        latest.push(run);
    }
    return latest;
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
    for (const run of latest) {
        const reason = run.outcome === 'skipped' ? run.skipReason : run.outcome;
        if (reason && COULDNT_READ.has(reason)) {
            couldntReadByReason[reason] =
                (couldntReadByReason[reason] ?? 0) + 1;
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
    pullRequests: number;
    /** Of PRs checked against a task, the share whose last verdict passed. */
    metRate?: number;
    /** Of PRs checked, the share with at least one change not in the task. */
    notInTaskRate?: number;
    agreedRate?: number;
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
    /** The same PRs by the run's own reason (`judge_timeout`, `task_not_found`, …). */
    notCheckedByReason: Record<string, number>;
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

/**
 * Why a PR was not checked against a task, as a lead acts on it: the PR
 * names no task (the team's process), Kody could not read the task (the
 * setup), the task says too little (the ticket), or Kody could not judge it
 * (the model, or a PR too large for it).
 */
export type NotCheckedReason =
    'no_task' | 'couldnt_read' | 'too_thin' | 'couldnt_judge';

const NOT_CHECKED: Record<string, NotCheckedReason> = {
    no_reference: 'no_task',
    task_required: 'no_task',
    too_many_references: 'no_task',
    no_tracker: 'couldnt_read',
    no_capable_tracker: 'couldnt_read',
    task_not_found: 'couldnt_read',
    tracker_unavailable: 'couldnt_read',
    task_missing: 'couldnt_read',
    task_too_thin: 'too_thin',
    judge_failed: 'couldnt_judge',
    judge_timeout: 'couldnt_judge',
    diff_unavailable: 'couldnt_judge',
    too_large_for_model: 'couldnt_judge',
};

/** The run's own reason it checked nothing: its skip reason, or its outcome. */
function notCheckedReason(run: ValidationRunRecord): string | undefined {
    if (run.outcome === 'validated') {
        return undefined;
    }
    const reason =
        run.outcome === 'skipped' ? (run.skipReason ?? '') : run.outcome;
    return NOT_CHECKED[reason] ? reason : undefined;
}

type GapFate = 'fixed' | 'open' | 'waived';

/**
 * What became of a requirement Kody flagged: waived by a reviewer or
 * overturned on dispute, fixed (MET after being flagged), or still open.
 * `undefined` for one never flagged.
 */
function gapFate(r: RequirementVerdict): GapFate | undefined {
    const raised =
        r.state === 'missing' ||
        r.state === 'partial' ||
        r.previousState === 'missing' ||
        r.previousState === 'partial' ||
        r.disputed !== undefined;
    if (!raised) {
        return undefined;
    }
    if (r.accepted || r.disputed === 'overturned') {
        return 'waived';
    }
    if (r.state === 'met') {
        return 'fixed';
    }
    return r.state === 'missing' || r.state === 'partial' ? 'open' : undefined;
}

const WITHOUT_TASK = new Set([
    'no_reference',
    'task_required',
    'task_not_found',
    'task_too_thin',
    'task_missing',
    'no_capable_tracker',
]);

/** The Cockpit's intent view: delivered as asked, by who wrote it and by team (UC-42). */
export function summarizeIntent(runs: ValidationRunRecord[]): IntentCockpit {
    const latest = latestPerPr(runs.filter((r) => prKey(r)));
    const firstAuthor = new Map<PrKey, ValidationRunRecord['author']>();
    for (const run of [...runs].reverse()) {
        const key = prKey(run);
        if (key && run.author && !firstAuthor.has(key)) {
            firstAuthor.set(key, run.author);
        }
    }

    const summarize = (group: ValidationRunRecord[]) => {
        const checked = group.filter((r) => r.outcome === 'validated');
        const counted = group.filter(
            (r) =>
                r.outcome !== 'skipped' || WITHOUT_TASK.has(r.skipReason ?? ''),
        );
        const withoutTask = counted.filter((r) =>
            WITHOUT_TASK.has(
                r.outcome === 'skipped' ? (r.skipReason ?? '') : r.outcome,
            ),
        );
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
            withoutTaskRate: counted.length
                ? withoutTask.length / counted.length
                : undefined,
        };
    };

    const all = summarize(latest);

    const authors = new Map<string, ValidationRunRecord[]>();
    let unidentified = 0;
    for (const run of all.checked) {
        const author =
            run.firstAuthor ?? firstAuthor.get(prKey(run)!) ?? run.author;
        const name =
            author?.kind === 'agent'
                ? (author.agent ?? 'Agent')
                : author?.kind === 'person'
                  ? 'People'
                  : 'Not identified';
        if (name === 'Not identified') {
            unidentified += 1;
        }
        authors.set(name, [...(authors.get(name) ?? []), run]);
    }

    const missed = new Map<RequirementTopic, Set<PrKey>>();
    for (const run of all.checked) {
        for (const task of run.tasks) {
            for (const r of task.requirements ?? []) {
                const wasMissing =
                    r.state === 'missing' ||
                    r.state === 'partial' ||
                    r.previousState === 'missing' ||
                    r.previousState === 'partial';
                if (wasMissing && r.topic && r.topic !== 'other') {
                    const set = missed.get(r.topic) ?? new Set<PrKey>();
                    set.add(prKey(run)!);
                    missed.set(r.topic, set);
                }
            }
        }
    }

    const teams = new Map<string, ValidationRunRecord[]>();
    for (const run of latest) {
        if (run.teamId) {
            teams.set(run.teamId, [...(teams.get(run.teamId) ?? []), run]);
        }
    }

    const notChecked: Record<NotCheckedReason, number> = {
        no_task: 0,
        couldnt_read: 0,
        too_thin: 0,
        couldnt_judge: 0,
    };
    const notCheckedByReason: Record<string, number> = {};
    for (const run of latest) {
        const reason = notCheckedReason(run);
        if (reason) {
            notChecked[NOT_CHECKED[reason]] += 1;
            notCheckedByReason[reason] = (notCheckedByReason[reason] ?? 0) + 1;
        }
    }

    const gaps = { flagged: 0, fixed: 0, open: 0, waived: 0 };
    const notInTask = { pullRequests: 0, accepted: 0 };
    for (const run of all.checked) {
        let changes = 0;
        for (const task of run.tasks) {
            for (const r of task.requirements ?? []) {
                const fate = gapFate(r);
                if (fate) {
                    gaps.flagged += 1;
                    gaps[fate] += 1;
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

    return {
        ranOn: latest.length,
        notChecked,
        notCheckedByReason,
        gaps,
        notInTask,
        pullRequests: all.checked.length,
        ...(all.metRate !== undefined ? { metRate: all.metRate } : {}),
        ...(all.notInTaskRate !== undefined
            ? { notInTaskRate: all.notInTaskRate }
            : {}),
        ...agreement(runs),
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

/** A number on the Cockpit whose pull requests a lead can open (UC-42). */
export type IntentBucket =
    | 'met'
    | 'not_met'
    | 'not_in_task'
    | `gaps_${GapFate}`
    | NotCheckedReason
    | `topic:${RequirementTopic}`
    | `author:${string}`;

const BUCKETS = new Set<string>([
    'met',
    'not_met',
    'not_in_task',
    'gaps_fixed',
    'gaps_open',
    'gaps_waived',
    'no_task',
    'couldnt_read',
    'too_thin',
    'couldnt_judge',
]);

/** A bucket the Cockpit has, from a query string; `undefined` for anything else. */
export function parseIntentBucket(value: unknown): IntentBucket | undefined {
    if (typeof value !== 'string') {
        return undefined;
    }
    if (BUCKETS.has(value)) {
        return value as IntentBucket;
    }
    const topic = value.match(/^topic:([a-z_]+)$/)?.[1];
    if (topic && (REQUIREMENT_TOPICS as readonly string[]).includes(topic)) {
        return value as IntentBucket;
    }
    const author = value.match(/^author:(.{1,60})$/)?.[1];
    return author?.trim() ? (value as IntentBucket) : undefined;
}

export interface IntentPullRequest {
    repositoryId?: string;
    repositoryName?: string;
    pullRequestNumber: number;
    pullRequestTitle?: string;
    /** When its latest check ran. */
    checkedAt: string;
    tasks: Array<{ tracker: string; id: string; title?: string; url?: string }>;
    /** Why it is in the list: the requirements or changes, or the reason it wasn't checked. */
    details: Array<{ state?: string; text: string }>;
}

/** The pull requests behind one of the Cockpit's numbers, newest first. */
export function pullRequestsIn(
    runs: ValidationRunRecord[],
    bucket: IntentBucket,
): IntentPullRequest[] {
    const latest = latestPerPr(
        [...runs]
            .filter((r) => prKey(r))
            .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime()),
    );
    const firstAuthor = new Map<PrKey, ValidationRunRecord['author']>();
    for (const run of [...runs].reverse()) {
        const key = prKey(run);
        if (key && run.author && !firstAuthor.has(key)) {
            firstAuthor.set(key, run.author);
        }
    }
    const authorName = (run: ValidationRunRecord) => {
        const author =
            run.firstAuthor ?? firstAuthor.get(prKey(run)!) ?? run.author;
        return author?.kind === 'agent'
            ? (author.agent ?? 'Agent')
            : author?.kind === 'person'
              ? 'People'
              : 'Not identified';
    };
    const requirements = (
        run: ValidationRunRecord,
        keep: (r: RequirementVerdict) => boolean,
    ) =>
        run.tasks.flatMap((t) =>
            (t.requirements ?? [])
                .filter(keep)
                .map((r) => ({ state: r.state, text: r.requirement })),
        );

    const details = (
        run: ValidationRunRecord,
    ): IntentPullRequest['details'] | undefined => {
        const checked = run.outcome === 'validated';
        if (bucket.startsWith('topic:')) {
            const topic = bucket.slice('topic:'.length);
            const missed = checked
                ? requirements(
                      run,
                      (r) =>
                          r.topic === topic &&
                          (r.state === 'missing' ||
                              r.state === 'partial' ||
                              r.previousState === 'missing' ||
                              r.previousState === 'partial'),
                  )
                : [];
            return missed.length ? missed : undefined;
        }
        if (bucket.startsWith('author:')) {
            return checked && authorName(run) === bucket.slice('author:'.length)
                ? []
                : undefined;
        }
        if (bucket.startsWith('gaps_')) {
            const fate = bucket.slice('gaps_'.length);
            const found = checked
                ? requirements(run, (r) => gapFate(r) === fate)
                : [];
            return found.length ? found : undefined;
        }
        switch (bucket) {
            case 'met':
                return checked && run.passed ? [] : undefined;
            case 'not_met':
                return checked && !run.passed
                    ? requirements(
                          run,
                          (r) =>
                              (r.state === 'missing' ||
                                  r.state === 'partial') &&
                              !r.accepted,
                      )
                    : undefined;
            case 'not_in_task': {
                const changes = checked
                    ? run.tasks.flatMap((t) =>
                          (t.outOfScope ?? []).map((c) => ({
                              state: c.accepted ? 'accepted' : 'not_in_task',
                              text: c.change,
                          })),
                      )
                    : [];
                return changes.length ? changes : undefined;
            }
            default: {
                const reason = notCheckedReason(run);
                return reason && NOT_CHECKED[reason] === bucket
                    ? [{ text: reason }]
                    : undefined;
            }
        }
    };

    const rows: IntentPullRequest[] = [];
    for (const run of latest) {
        const found = details(run);
        if (!found) {
            continue;
        }
        rows.push({
            repositoryId: run.repositoryId,
            repositoryName: run.repositoryName,
            pullRequestNumber: run.pullRequestNumber!,
            ...(run.pullRequestTitle
                ? { pullRequestTitle: run.pullRequestTitle }
                : {}),
            checkedAt: run.createdAt.toISOString(),
            tasks: run.tasks.map((t) => ({
                tracker: t.tracker,
                id: t.id,
                ...(t.title ? { title: t.title } : {}),
                ...(t.url ? { url: t.url } : {}),
            })),
            details: found,
        });
    }
    return rows;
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
    const newest = [...runs].sort(
        (a, b) => b.createdAt.getTime() - a.createdAt.getTime(),
    );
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
        const reason =
            latest.outcome === 'skipped'
                ? (latest.skipReason ?? 'skipped')
                : latest.outcome;
        return {
            ...base,
            status: 'not_checked',
            ...(NOT_CHECKED[reason] ? { notChecked: NOT_CHECKED[reason] } : {}),
            reason,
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
