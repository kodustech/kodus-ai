import type { PrDecisionRecord } from '@libs/code-review/domain/contracts/pr-decision-store.contract';

import { markAnsweredPoints } from './answered-points';
import {
    createDismissalJudge,
    findingDismissalListOf,
} from './finding-dismissal';

/** `relevantFile: null` is a PR-level finding. */
const record = (
    commentId: string | undefined,
    relevantFile: string | null = 'src/a.ts',
): PrDecisionRecord =>
    ({
        suggestionId: `s-${commentId}`,
        commentId,
        relevantFile: relevantFile ?? undefined,
        outcome: 'sent',
        decidedAt: '2026-12-01T00:00:00Z',
    }) as unknown as PrDecisionRecord;

const judge = (users: string[]) =>
    createDismissalJudge(
        findingDismissalListOf({ findingDismissal: { users } })!,
        jest.fn(),
    );

describe('markAnsweredPoints', () => {
    it('marks every replied thread when the repository lists nobody, Kody-only replies included', async () => {
        const { history, unsettled } = await markAnsweredPoints(
            [record('1'), record('2'), record('3')],
            new Map([
                ['1', [{ id: '7' }]],
                ['2', []],
            ]),
            { fileLevelOnly: false },
        );
        expect(history.map((r) => !!r.answered)).toEqual([true, true, false]);
        expect(unsettled).toEqual([]);
    });

    it('with a list, marks only threads someone on it replied to', async () => {
        const { history, unsettled } = await markAnsweredPoints(
            [record('1'), record('2'), record('3')],
            new Map([
                ['1', [{ id: '7' }, { id: '42' }]],
                ['2', [{ id: '7' }]],
                ['3', []],
            ]),
            { fileLevelOnly: false, judge: judge(['42']) },
        );
        expect(history.map((r) => !!r.answered)).toEqual([true, false, false]);
        expect(unsettled).toEqual(['2', '3']);
    });

    it('leaves PR-level findings alone where the host answers for file threads only', async () => {
        const { history } = await markAnsweredPoints(
            [record('1', null)],
            new Map([['1', [{ id: '7' }]]]),
            { fileLevelOnly: true },
        );
        expect(history[0].answered).toBeUndefined();
    });

    it('keeps a record without a comment id as it was', async () => {
        const earlier = record(undefined);
        const { history } = await markAnsweredPoints(
            [earlier],
            new Map([['undefined', [{ id: '7' }]]]),
            { fileLevelOnly: false },
        );
        expect(history[0]).toBe(earlier);
    });
});
