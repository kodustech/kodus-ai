import type { PrDecisionRecord } from '@libs/code-review/domain/contracts/pr-decision-store.contract';

import type { DismissalJudge, ThreadPerson } from './finding-dismissal';

/**
 * #2676: a comment whose thread got a reply is a point already answered, and
 * later rounds do not raise it again. With a list of who may dismiss findings
 * (#2952), only a reply from someone on it settles the point; the others stay
 * open to the repeat check like any unanswered comment. `unsettled` names the
 * replied threads that did not count.
 */
export async function markAnsweredPoints(
    history: readonly PrDecisionRecord[],
    answered: ReadonlyMap<string, readonly ThreadPerson[]>,
    options: { fileLevelOnly: boolean; judge?: DismissalJudge },
): Promise<{ history: PrDecisionRecord[]; unsettled: string[] }> {
    const { fileLevelOnly, judge } = options;
    const unsettled: string[] = [];
    const marked: PrDecisionRecord[] = [];
    for (const earlier of history) {
        const repliers =
            earlier.commentId && !(fileLevelOnly && !earlier.relevantFile)
                ? answered.get(earlier.commentId)
                : undefined;
        if (!repliers) {
            marked.push(earlier);
            continue;
        }
        if (!judge || (await someoneListed(repliers, judge))) {
            marked.push({ ...earlier, answered: true });
        } else {
            unsettled.push(earlier.commentId!);
            marked.push(earlier);
        }
    }
    return { history: marked, unsettled };
}

async function someoneListed(
    people: readonly ThreadPerson[],
    judge: DismissalJudge,
): Promise<boolean> {
    for (const person of people) {
        if ((await judge.standing(person)) === 'allowed') return true;
    }
    return false;
}
