import {
    REQUIREMENT_TOPICS,
    type RequirementTopic,
    type RequirementVerdict,
} from '../judge/validation.types';
import {
    authorsByPr,
    gapFate,
    type GapFate,
    metTask,
    uncheckedOf,
    standingPerPr,
    newestFirst,
    notChecked,
    type NotCheckedReason,
    prKey,
    wasFlagged,
} from './run-classification';
import { type TaskRef, taskRef } from './pull-request-view';
import type { ValidationRunRecord } from './validation-run.repository';

/** A number on the Cockpit whose pull requests a lead can open (UC-42). */
export type IntentBucket =
    | 'met'
    | 'not_met'
    | 'not_in_task'
    | `gaps_${GapFate}`
    | NotCheckedReason
    | `topic:${RequirementTopic}`
    | `author:${string}`;

export interface IntentPullRequest {
    repositoryId?: string;
    repositoryName?: string;
    pullRequestNumber: number;
    pullRequestTitle?: string;
    /** When its latest check ran. */
    checkedAt: string;
    tasks: TaskRef[];
    /** Why it is in the list: the requirements or changes, or the reason it wasn't checked. */
    details: Array<{ state?: string; text: string }>;
}

type Detail = IntentPullRequest['details'][number];

/**
 * What puts a PR's latest run in a list: the details to show, or `undefined`
 * when it isn't in it. `author` names who wrote the PR.
 */
type Rule = (
    run: ValidationRunRecord,
    author: (run: ValidationRunRecord) => string,
) => Detail[] | undefined;

const requirementsWhere = (
    run: ValidationRunRecord,
    keep: (r: RequirementVerdict) => boolean,
): Detail[] =>
    run.tasks.flatMap((t) =>
        (t.requirements ?? [])
            .filter(keep)
            .map((r) => ({ state: r.state, text: r.requirement })),
    );

/** Only checked runs; an empty list of details leaves the PR out. */
const checked =
    (details: (run: ValidationRunRecord) => Detail[]): Rule =>
    (run) => {
        if (run.outcome !== 'validated') {
            return undefined;
        }
        const found = details(run);
        return found.length ? found : undefined;
    };

const gaps = (fate: GapFate): Rule =>
    checked((run) => requirementsWhere(run, (r) => gapFate(r) === fate));

const notCheckedFor =
    (group: NotCheckedReason): Rule =>
    (run) => {
        const why = notChecked(run);
        return why?.group === group ? [{ text: why.reason }] : undefined;
    };

// A Map, not an object: a bucket name from the query string can't reach a
// prototype key (`constructor`, `__proto__`) and call it.
const RULES = new Map<string, Rule>(
    Object.entries({
        met: (run) => (metTask(run) ? [] : undefined),
        not_met: (run) =>
            run.outcome === 'validated' && !metTask(run)
                ? [
                      ...requirementsWhere(
                          run,
                          (r) =>
                              (r.state === 'missing' ||
                                  r.state === 'partial') &&
                              !r.accepted,
                      ),
                      // A task Kody didn't check is why it isn't met (#2747).
                      ...uncheckedOf(run).map((t) => ({
                          state: 'not_checked',
                          text: t.title ? `${t.id} · ${t.title}` : t.id,
                      })),
                      // And a document it didn't read (#2724).
                      ...run.tasks.flatMap((t) =>
                          (t.unreadDocuments ?? []).map((doc) => ({
                              state: 'not_read',
                              text: `${t.id}: ${doc}`,
                          })),
                      ),
                  ]
                : undefined,
        not_in_task: checked((run) =>
            run.tasks.flatMap((t) =>
                (t.outOfScope ?? []).map((c) => ({
                    state: c.accepted ? 'accepted' : 'not_in_task',
                    text: c.change,
                })),
            ),
        ),
        gaps_fixed: gaps('fixed'),
        gaps_open: gaps('open'),
        gaps_waived: gaps('waived'),
        no_task: notCheckedFor('no_task'),
        couldnt_read: notCheckedFor('couldnt_read'),
        too_thin: notCheckedFor('too_thin'),
        couldnt_judge: notCheckedFor('couldnt_judge'),
        ...Object.fromEntries(
            REQUIREMENT_TOPICS.map((topic) => [
                `topic:${topic}`,
                checked((run) =>
                    requirementsWhere(
                        run,
                        (r) => r.topic === topic && wasFlagged(r),
                    ),
                ),
            ]),
        ),
    }),
);

/** The rule for a bucket; authors are open-ended, so built on demand. */
function ruleFor(bucket: string): Rule | undefined {
    const author = bucket.match(/^author:(.{1,60})$/)?.[1];
    if (author?.trim()) {
        return (run, authorOf) =>
            run.outcome === 'validated' && authorOf(run) === author
                ? []
                : undefined;
    }
    return RULES.get(bucket);
}

/** A bucket the Cockpit has, from a query string; `undefined` for anything else. */
export function parseIntentBucket(value: unknown): IntentBucket | undefined {
    return typeof value === 'string' && typeof ruleFor(value) === 'function'
        ? (value as IntentBucket)
        : undefined;
}

/** The most PRs one list shows: past it, the number itself is the answer. */
export const INTENT_LIST_LIMIT = 200;

/** The pull requests behind one of the Cockpit's numbers, newest first, and how many there are. */
export function pullRequestsIn(
    runs: ValidationRunRecord[],
    bucket: IntentBucket,
    limit = INTENT_LIST_LIMIT,
): { pullRequests: IntentPullRequest[]; total: number } {
    const rule = ruleFor(bucket);
    // The bucket comes from a query string: call only a rule this module made.
    if (typeof rule !== 'function') {
        return { pullRequests: [], total: 0 };
    }
    const sorted = newestFirst(runs.filter((r) => prKey(r)));
    const authorOf = authorsByPr(sorted);
    const rows: IntentPullRequest[] = [];
    let total = 0;
    for (const run of standingPerPr(sorted)) {
        const details = rule(run, authorOf);
        if (!details) {
            continue;
        }
        total += 1;
        if (rows.length >= limit) {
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
            tasks: run.tasks.map(taskRef),
            details,
        });
    }
    return { pullRequests: rows, total };
}
