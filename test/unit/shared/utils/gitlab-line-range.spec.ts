import {
    buildGitlabLineRange,
    resolveGitlabRange,
} from '@libs/common/utils/gitlab-line-range';

// The diff of the QA probe MR (.editorconfig): one removed line, then four
// added ones after `charset`. Old and new numbers diverge from the hunk on.
const PATCH = [
    '@@ -4,8 +4,11 @@ root = true',
    ' [*]',
    ' indent_style = space',
    ' indent_size = 4',
    '-end_of_line = lf',
    ' charset = utf-8',
    '+max_line_length = 100',
    '+# probe added 1',
    '+# probe added 2',
    '+# probe added 3',
    ' trim_trailing_whitespace = true',
    ' insert_final_newline = true',
    ' ',
].join('\n');

describe('resolveGitlabRange', () => {
    it('resolves an all-added range with the old-side number at that point', () => {
        expect(resolveGitlabRange(PATCH, { startLine: 8, line: 10 })).toEqual({
            start: { line: 8, oldLine: 9, added: true },
            end: { line: 10, oldLine: 9, added: true },
        });
    });

    it('keeps a context line as the start of the range', () => {
        expect(resolveGitlabRange(PATCH, { startLine: 6, line: 9 })).toEqual({
            start: { line: 6, oldLine: 6, added: false },
            end: { line: 9, oldLine: 9, added: true },
        });
    });

    it.each([
        ['a single line', { line: 9 }],
        ['an empty range', { startLine: 9, line: 9 }],
        ['a reversed range', { startLine: 10, line: 8 }],
        ['a start outside the diff', { startLine: 1, line: 9 }],
        ['an end outside the diff', { startLine: 8, line: 90 }],
        ['an end on a context line', { startLine: 8, line: 12 }],
    ])('gives no range for %s', (_name, target) => {
        expect(resolveGitlabRange(PATCH, target)).toBeUndefined();
    });

    it('gives no range without a patch', () => {
        expect(
            resolveGitlabRange('', { startLine: 1, line: 2 }),
        ).toBeUndefined();
    });

    it('reads every hunk with its own numbering', () => {
        const patch = [
            '@@ -1,2 +1,2 @@',
            ' a',
            '+b',
            '@@ -50,2 +60,3 @@',
            ' x',
            '+y',
            '+z',
        ].join('\n');
        expect(resolveGitlabRange(patch, { startLine: 61, line: 62 })).toEqual({
            start: { line: 61, oldLine: 51, added: true },
            end: { line: 62, oldLine: 51, added: true },
        });
    });
});

describe('buildGitlabLineRange', () => {
    it('builds the line codes GitLab accepted on the probe MR', () => {
        const range = resolveGitlabRange(PATCH, { startLine: 6, line: 9 })!;
        // sha1('.editorconfig'), as GitLab returned it in the probe's line_range.
        const hash = '626a747c8694eaae66f2afb3d1a745b045782c70';
        expect(buildGitlabLineRange('.editorconfig', range)).toEqual({
            start: { lineCode: `${hash}_6_6`, newLine: 6, oldLine: 6 },
            end: { lineCode: `${hash}_9_9`, newLine: 9, type: 'new' },
        });
    });
});

// The QA fixture's bulk-reassign finding: a new file, range 34-43, with the
// defect on its first line (34). The note used to sit on 43 and miss it.
describe('a range over a new file (QA #2157, bulk-reassign 34-43)', () => {
    const newFile = [
        '@@ -0,0 +1,50 @@',
        ...Array.from({ length: 50 }, (_, i) => `+line ${i + 1}`),
    ].join('\n');

    it('highlights from the defect on line 34 to the end of the range', () => {
        expect(
            resolveGitlabRange(newFile, { startLine: 34, line: 43 }),
        ).toEqual({
            start: { line: 34, oldLine: 0, added: true },
            end: { line: 43, oldLine: 0, added: true },
        });
    });
});
