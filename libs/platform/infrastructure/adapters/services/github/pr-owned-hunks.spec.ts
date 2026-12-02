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

    it('considers a hunk that overlaps the edge of a range', () => {
        const compare = patch(
            '@@ -8,4 +8,6 @@',
            ' a',
            '+b',
            ' c',
            ' d',
            ' e',
            ' f',
        );
        // The PR owns lines 1-10; the compare hunk starts at 8 and runs past it.
        expect(keepHunksWithin(compare, [[1, 10]])).toBe(compare);
    });
});
