import type { RequirementVerdict } from '../judge/validation.types';
import type { ValidationRunRecord } from './validation-run.repository';

/**
 * How a run is read by every view of Business Logic (the Cockpit, its
 * pull-request lists, the PR page): one definition each, so a number and the
 * list behind it never disagree.
 */

export type PrKey = string;

export function prKey(run: ValidationRunRecord): PrKey | undefined {
    return run.pullRequestNumber !== undefined && run.repositoryId
        ? `${run.repositoryId}#${run.pullRequestNumber}`
        : undefined;
}

/** The latest run per PR, from runs sorted newest first. */
export function latestPerPr(
    runs: ValidationRunRecord[],
): ValidationRunRecord[] {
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

/**
 * How well a run stands for its PR's result, as Kody's comment on the PR
 * shows it: a verdict written on the PR (2) over one from the CLI, which
 * never writes to the PR (1), over a skip, which leaves the comment as it
 * was (0). A re-check that was skipped doesn't take a verdict away. A
 * "Test on a pull request" preview carries the CLI door but, once posted,
 * wrote the comment: its `previewId` puts it on the PR.
 */
export function standingRank(
    run: Pick<ValidationRunRecord, 'door' | 'outcome' | 'previewId'>,
): number {
    if (run.outcome === 'skipped') {
        return 0;
    }
    return run.door === 'cli' && !run.previewId ? 1 : 2;
}

/**
 * Each PR's standing run, from runs sorted newest first: the newest of its
 * best rank. What every "delivered as asked" view reads, so the Cockpit, its
 * lists and the PR page agree with the comment on the PR. Newest first.
 */
export function standingPerPr(
    runs: ValidationRunRecord[],
): ValidationRunRecord[] {
    const best = new Map<PrKey, ValidationRunRecord>();
    for (const run of runs) {
        const key = prKey(run);
        if (!key) {
            continue;
        }
        const held = best.get(key);
        if (!held || standingRank(run) > standingRank(held)) {
            best.set(key, run);
        }
    }
    return newestFirst([...best.values()]);
}

/** Runs newest first. */
export function newestFirst(
    runs: ValidationRunRecord[],
): ValidationRunRecord[] {
    return [...runs].sort(
        (a, b) => b.createdAt.getTime() - a.createdAt.getTime(),
    );
}

/**
 * Who wrote each PR's code, as its earliest run named it: later runs see the
 * commits of whoever pushed last (a reviewer's fix, a bot).
 */
export function authorsByPr(
    runsNewestFirst: ValidationRunRecord[],
): (run: ValidationRunRecord) => string {
    const first = new Map<PrKey, ValidationRunRecord['author']>();
    for (const run of [...runsNewestFirst].reverse()) {
        const key = prKey(run);
        if (key && run.author && !first.has(key)) {
            first.set(key, run.author);
        }
    }
    return (run) => {
        const author = run.firstAuthor ?? first.get(prKey(run)!) ?? run.author;
        return author?.kind === 'agent'
            ? (author.agent ?? 'Agent')
            : author?.kind === 'person'
              ? 'People'
              : NOT_IDENTIFIED;
    };
}

export const NOT_IDENTIFIED = 'Not identified';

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

/**
 * Why the run checked nothing: its own reason (a skip reason, or an outcome
 * such as `task_too_thin`) and the lead's reason it falls under. `undefined`
 * for a run that checked the PR.
 */
export function notChecked(
    run: ValidationRunRecord,
): { reason: string; group: NotCheckedReason } | undefined {
    if (run.outcome === 'validated') {
        return undefined;
    }
    const reason =
        run.outcome === 'skipped' ? (run.skipReason ?? '') : run.outcome;
    const group = NOT_CHECKED[reason];
    return group ? { reason, group } : undefined;
}

/** MISSING or PARTIAL now, or before a re-check changed it. */
export function wasFlagged(r: RequirementVerdict): boolean {
    return (
        r.state === 'missing' ||
        r.state === 'partial' ||
        r.previousState === 'missing' ||
        r.previousState === 'partial'
    );
}

export type GapFate = 'fixed' | 'open' | 'waived';

/**
 * What became of a requirement Kody flagged: waived by a reviewer or
 * overturned on dispute, fixed (MET after being flagged), or still open.
 * `undefined` for one never flagged.
 */
export function gapFate(r: RequirementVerdict): GapFate | undefined {
    if (!wasFlagged(r) && r.disputed === undefined) {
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

/** The tasks of a checked run Kody didn't check: too thin, or not judged. */
export function uncheckedOf(
    run: ValidationRunRecord,
): Array<{ tracker: string; id: string; title?: string }> {
    return [...(run.thinTasks ?? []), ...(run.notJudged ?? [])];
}

/**
 * Whether a checked run met its task: it passed and left no requirement
 * open. A pass can still carry a PARTIAL (it never fails the merge, see
 * `taskPasses`), or a MISSING on a "part of" PR; the PR is then not met, so
 * it is never counted as met and as having open gaps at once (#2763). A task
 * Kody didn't check (too thin, or no answer from the model) leaves it not
 * met too, whatever the checked ones say (#2747), and so does a document of a
 * checked task Kody didn't read (#2724).
 */
export function metTask(run: ValidationRunRecord): boolean {
    return (
        run.outcome === 'validated' &&
        !!run.passed &&
        !uncheckedOf(run).length &&
        // A document Kody didn't read: what's in it wasn't checked (#2724).
        !run.tasks.some((t) => t.unreadDocuments?.length) &&
        !run.tasks.some((t) =>
            (t.requirements ?? []).some((r) => gapFate(r) === 'open'),
        )
    );
}
