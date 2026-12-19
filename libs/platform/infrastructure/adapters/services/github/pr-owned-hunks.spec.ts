import { hunkNewRanges, keepHunksWithin, prOwnedLines } from './pr-owned-hunks';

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

    // A base-branch edit 2 lines from the PR's change is context in the PR
    // diff, but the compare from the last review carries it as a change.
    describe('a base-branch change inside the context of a PR hunk', () => {
        const pr = patch(
            '@@ -30,7 +30,8 @@ export function createOrder(input) {',
            '   const lines = input.lines;',
            '   for (const line of lines) {',
            '-    total += line.price;',
            '+    total += line.price * line.quantity;',
            '+    count += line.quantity;',
            '     const qty = Math.max(1, line.quantity);',
            '   }',
            '   return total;',
        );
        const compare = patch(
            '@@ -31,6 +31,7 @@ export function createOrder(input) {',
            '   for (const line of lines) {',
            '     total += line.price * line.quantity;',
            '-    const qty = line.quantity;',
            '+    count += line.quantity;',
            '+    const qty = Math.max(1, line.quantity);',
            '   }',
            '   return total;',
        );

        it('keeps the PR line as a change and the merged-in line as context', () => {
            expect(
                keepHunksWithin(compare, hunkNewRanges(pr), prOwnedLines(pr)),
            ).toBe(
                patch(
                    '@@ -31,5 +31,6 @@ export function createOrder(input) {',
                    '   for (const line of lines) {',
                    '     total += line.price * line.quantity;',
                    '+    count += line.quantity;',
                    '     const qty = Math.max(1, line.quantity);',
                    '   }',
                    '   return total;',
                ),
            );
        });

        it('returns null when the only change since the review is the merged-in line', () => {
            const onlyMerged = patch(
                '@@ -33,3 +33,3 @@',
                '     count += line.quantity;',
                '-    const qty = line.quantity;',
                '+    const qty = Math.max(1, line.quantity);',
                '   }',
            );
            expect(
                keepHunksWithin(
                    onlyMerged,
                    hunkNewRanges(pr),
                    prOwnedLines(pr),
                ),
            ).toBeNull();
        });

        it('keeps a deletion the PR diff also deletes', () => {
            const withPrDeletion = patch(
                '@@ -32,2 +32,2 @@',
                '-    total += line.price;',
                '+    total += line.price * line.quantity;',
                '     count += line.quantity;',
            );
            expect(
                keepHunksWithin(
                    withPrDeletion,
                    hunkNewRanges(pr),
                    prOwnedLines(pr),
                ),
            ).toBe(withPrDeletion);
        });
    });

    describe("the pull request's own changes since the review", () => {
        it('keeps a deletion that follows an earlier push replacement', () => {
            // Push 1 replaced validate(); push 2 deletes authorize(). The PR
            // diff lists both deletions before the addition.
            const pr = patch(
                '@@ -1,5 +1,4 @@',
                ' function handle(user, input) {',
                '-  validate(input);',
                '-  authorize(user, input.orgId);',
                '+  validateStrict(input);',
                '   return run(input);',
                ' }',
            );
            const compare = patch(
                '@@ -1,5 +1,4 @@',
                ' function handle(user, input) {',
                '   validateStrict(input);',
                '-  authorize(user, input.orgId);',
                '   return run(input);',
                ' }',
            );
            expect(
                keepHunksWithin(compare, hunkNewRanges(pr), prOwnedLines(pr)),
            ).toBe(compare);
        });

        it('keeps what a reworked PR line replaced', () => {
            // The reviewed commit set the line to X; the push sets it to Y.
            const pr = patch('@@ -1,3 +1,3 @@', ' a', '-line 10', '+Y', ' b');
            const compare = patch('@@ -1,3 +1,3 @@', ' a', '-X', '+Y', ' b');
            expect(
                keepHunksWithin(compare, hunkNewRanges(pr), prOwnedLines(pr)),
            ).toBe(compare);
        });
    });
});
