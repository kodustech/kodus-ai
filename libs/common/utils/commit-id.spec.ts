import {
    COMMIT_SHA_SOURCE,
    isCommitSha,
} from '@libs/runtime/contracts/commit-sha';

import {
    COMMIT_ID_PATTERN,
    COMMIT_ID_SOURCE,
    isCommitId,
    isZeroCommitId,
} from './commit-id';

describe('isCommitId', () => {
    it('takes a SHA-1 and a SHA-256 id, in either case', () => {
        expect(isCommitId('a'.repeat(40))).toBe(true);
        expect(isCommitId('0123456789abcdefABCDEF0123456789abcdef01')).toBe(
            true,
        );
        expect(isCommitId('b'.repeat(64))).toBe(true);
        expect(isCommitId('B'.repeat(64))).toBe(true);
    });

    it.each([
        ['an option-shaped value', '--upload-pack=x'],
        ['a ref name', 'refs/heads/main'],
        ['a short id', 'a1b2c3d'],
        ['an id with a refspec tail', `${'a'.repeat(40)}:refs/heads/x`],
        ['an id with a line break', `${'a'.repeat(40)}\n`],
        ['39 digits', 'a'.repeat(39)],
        ['41 digits', 'a'.repeat(41)],
        ['63 digits', 'a'.repeat(63)],
        ['65 digits', 'a'.repeat(65)],
        ['not hex', 'g'.repeat(40)],
        ['nothing', ''],
        ['undefined', undefined],
    ])('refuses %s', (_label, id) => {
        expect(isCommitId(id)).toBe(false);
    });
});

describe('isZeroCommitId', () => {
    it('is the all-zero id of either format', () => {
        expect(isZeroCommitId('0'.repeat(40))).toBe(true);
        expect(isZeroCommitId('0'.repeat(64))).toBe(true);
        expect(isZeroCommitId('0')).toBe(false);
        expect(isZeroCommitId('0'.repeat(63) + '1')).toBe(false);
        expect(isZeroCommitId(undefined)).toBe(false);
    });
});

describe("the Runtime contracts' copy of the rule", () => {
    it('is the same rule', () => {
        expect(COMMIT_SHA_SOURCE).toBe(COMMIT_ID_SOURCE);
        for (const length of [39, 40, 41, 63, 64, 65]) {
            const id = 'a'.repeat(length);
            expect(isCommitSha(id)).toBe(COMMIT_ID_PATTERN.test(id));
        }
        expect(isCommitSha('A'.repeat(40))).toBe(false);
    });
});
