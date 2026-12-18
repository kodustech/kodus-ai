import {
    holdsReviewedCode,
    riskAtSnapshot,
    sameCommit,
} from './restore-approval';

describe('holdsReviewedCode', () => {
    const same = {
        files: [],
        revertedFiles: [],
        droppedFiles: [],
        renamedFiles: [],
        statusChangedFiles: [],
        incompleteFiles: [],
        reshapedFiles: [],
        currentFiles: [{}],
    };

    it('holds when the interdiff found nothing new, gone or moved', () => {
        expect(holdsReviewedCode(same)).toBe(true);
        expect(
            holdsReviewedCode({ ...same, currentFiles: Array(299).fill({}) }),
        ).toBe(true);
    });

    it.each([
        ['new changes', { ...same, files: [{}] }],
        ['a reverted change', { ...same, revertedFiles: ['a.ts'] }],
        ['a dropped file', { ...same, droppedFiles: ['a.png'] }],
        [
            'a rename the review did not see',
            { ...same, renamedFiles: ['b.ts'] },
        ],
        [
            'a file the host lists with another status',
            { ...same, statusChangedFiles: ['a.ts'] },
        ],
        ['a cut patch', { ...same, incompleteFiles: ['a.ts'] }],
        [
            'no word on status changes',
            { ...same, statusChangedFiles: undefined },
        ],
        ['no word on cut patches', { ...same, incompleteFiles: undefined }],
        [
            'a change that sits elsewhere or among other lines',
            { ...same, reshapedFiles: ['a.ts'] },
        ],
        ['no word on hunk shapes', { ...same, reshapedFiles: undefined }],
        [
            'a file list as long as a host cap',
            { ...same, currentFiles: Array(300).fill({}) },
        ],
        ['no current file list', { ...same, currentFiles: undefined }],
    ])('does not hold with %s', (_label, interdiff) => {
        expect(holdsReviewedCode(interdiff)).toBe(false);
    });

    it('does not hold when the diff could not be read', () => {
        expect(holdsReviewedCode(null)).toBe(false);
    });
});

describe('riskAtSnapshot', () => {
    const reviewed = { headSha: 'head-1', baseSha: 'base-1' };
    const live = { headSha: 'head-2', baseSha: 'base-2' };
    const assessed = (snapshot: Record<string, string>) =>
        ({
            status: 'assessed',
            level: 'low',
            snapshot: { configurationKey: 'cfg', ...snapshot },
        }) as any;

    it('carries an assessment of the reviewed commits to the live ones', () => {
        const risk = riskAtSnapshot(assessed(reviewed), reviewed, live);

        expect((risk as any)?.snapshot).toEqual({
            configurationKey: 'cfg',
            headSha: 'head-2',
            baseSha: 'base-2',
        });
    });

    it('carries an assessment named by the short shas Bitbucket Cloud gives', () => {
        const head = 'a1b2c3d4e5f6a7b8c9d0a1b2c3d4e5f6a7b8c9d0';
        const risk = riskAtSnapshot(
            assessed({ headSha: head.slice(0, 12), baseSha: 'base-1-short' }),
            { headSha: head, baseSha: 'base-1-short' },
            live,
        );

        expect(risk).toEqual({
            status: 'assessed',
            level: 'low',
            snapshot: { configurationKey: 'cfg', ...live },
        });
    });

    it('carries nothing from an assessment of other commits', () => {
        expect(
            riskAtSnapshot(
                assessed({ headSha: 'head-0', baseSha: 'base-1' }),
                reviewed,
                live,
            ),
        ).toBeUndefined();
        expect(
            riskAtSnapshot(
                assessed({ headSha: 'head-1', baseSha: 'base-0' }),
                reviewed,
                live,
            ),
        ).toBeUndefined();
    });

    it('leaves a missing or disabled assessment as it is', () => {
        const disabled = { status: 'disabled' } as any;

        expect(riskAtSnapshot(undefined, reviewed, live)).toBeUndefined();
        expect(riskAtSnapshot(disabled, reviewed, live)).toBe(disabled);
    });
});

describe('sameCommit', () => {
    const full = 'a1b2c3d4e5f6a7b8c9d0a1b2c3d4e5f6a7b8c9d0';

    it('matches a full sha with its 12-character prefix, both ways', () => {
        expect(sameCommit(full, full.slice(0, 12))).toBe(true);
        expect(sameCommit(full.slice(0, 12), full)).toBe(true);
    });

    it('does not match another commit, a too-short prefix or nothing', () => {
        expect(sameCommit(full, 'b1b2c3d4e5f6')).toBe(false);
        expect(sameCommit(full, 'a1b2c3')).toBe(false);
        expect(sameCommit(full, undefined)).toBe(false);
        expect(sameCommit(undefined, undefined)).toBe(false);
    });
});
