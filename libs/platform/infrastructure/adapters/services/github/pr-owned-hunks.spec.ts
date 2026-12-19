import { hunkNewRanges, keepHunksWithin } from './pr-owned-hunks';

const patch = (...hunks: string[]) => hunks.join('\n');

const owned = patch(
    '@@ -1,2 +1,3 @@',
    ' context',
    '+added by the pull request',
    ' context',
);
const merged = patch(
    '@@ -460,3 +460,7 @@',
    ' context',
    '+came in with the merge of the base branch',
    ' context',
);

describe('pr-owned hunks', () => {
    it('reads each hunk range, with the count omitted or explicit', () => {
        expect(
            hunkNewRanges(
                patch('@@ -1 +1 @@', '-a', '+b', '@@ -10,3 +20,5 @@', ' x'),
            ),
        ).toEqual([
            [1, 1],
            [20, 24],
        ]);
    });

    it('keeps a hunk whose range is inside the pull request', () => {
        expect(keepHunksWithin(owned, hunkNewRanges(owned))).toBe(owned);
    });

    it('returns null when every hunk came from the merge', () => {
        expect(keepHunksWithin(merged, hunkNewRanges(owned))).toBeNull();
    });

    it('keeps the pull request hunk and drops the merged-in one', () => {
        expect(
            keepHunksWithin(patch(owned, merged), hunkNewRanges(owned)),
        ).toBe(owned);
    });

    it('clips lines outside the range at the edge of an overlapping hunk', () => {
        const compare = patch(
            '@@ -8,4 +8,6 @@',
            ' a',
            '+b',
            ' c',
            ' d',
            ' e',
            ' f',
        );
        // The PR owns lines 1-10; the compare hunk runs from 8 past it.
        expect(keepHunksWithin(compare, [[1, 10]])).toBe(
            patch('@@ -8,2 +8,3 @@', ' a', '+b', ' c'),
        );
    });

    it('drops a merged-in addition inside an overlapping hunk', () => {
        const compare = patch(
            '@@ -1,2 +1,4 @@',
            ' a',
            '+added by the pull request',
            '+came in with the merge',
            ' b',
        );
        expect(keepHunksWithin(compare, [[1, 2]])).toBe(
            patch('@@ -1,1 +1,2 @@', ' a', '+added by the pull request'),
        );
    });

    it('splits an overlapping hunk around a gap between PR ranges', () => {
        const compare = patch(
            '@@ -1,3 +1,5 @@',
            ' a',
            '+merged one',
            ' b',
            '+merged two',
            ' c',
        );
        expect(
            keepHunksWithin(compare, [
                [1, 1],
                [5, 5],
            ]),
        ).toBe(patch('@@ -1,1 +1,1 @@', ' a', '@@ -3,1 +5,1 @@', ' c'));
    });
});
