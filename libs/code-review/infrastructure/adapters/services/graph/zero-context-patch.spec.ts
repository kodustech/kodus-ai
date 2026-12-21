import { GraphContextService } from './graph-context.service';
import { zeroContextPatch } from './zero-context-patch';

/** The `+start,count` spans kodus-graph reads (count 0 is skipped there). */
function newSpans(patch: string): Array<[number, number]> {
    return [...patch.matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm)].map(
        (m) => {
            const start = Number(m[1]);
            const count = m[2] === undefined ? 1 : Number(m[2]);
            return [start, start + count - 1];
        },
    );
}

describe('zeroContextPatch', () => {
    // handle: lines 1-5, bulk: lines 7-9. Only the last line of handle changes.
    const editLastLineOfHandle = [
        '@@ -2,7 +2,7 @@ function handle() {',
        '   const a = 1;',
        '   const b = 2;',
        '-  return a;',
        '+  return a + b;',
        ' }',
        ' ',
        ' function bulk() {',
    ].join('\n');

    it('keeps only the changed lines, so a neighbour function is not in the span', () => {
        const patch = zeroContextPatch(editLastLineOfHandle);

        expect(newSpans(patch)).toEqual([[4, 4]]);
        expect(patch).toContain('+  return a + b;');
        expect(patch).not.toContain('function bulk');
    });

    it('splits a hunk into one span per run of changes', () => {
        const patch = zeroContextPatch(
            [
                '@@ -10,7 +10,8 @@',
                ' a',
                '+b',
                ' c',
                ' d',
                '-e',
                '+f',
                '+g',
            ].join('\n'),
        );

        expect(newSpans(patch)).toEqual([
            [11, 11],
            [14, 15],
        ]);
    });

    it('anchors a pure deletion on the line before it', () => {
        const patch = zeroContextPatch(
            ['@@ -20,5 +20,3 @@', ' x', ' y', '-gone1', '-gone2', ' z'].join(
                '\n',
            ),
        );

        expect(newSpans(patch)).toEqual([[21, 21]]);
        expect(patch).toContain(' y\n-gone1\n-gone2');
    });

    it('anchors a deletion at the top of the file on the line after it', () => {
        const patch = zeroContextPatch(
            ['@@ -1,3 +1,2 @@', '-gone', ' kept', ' more'].join('\n'),
        );

        expect(newSpans(patch)).toEqual([[1, 1]]);
    });

    it('returns a patch with no hunk header unchanged', () => {
        expect(zeroContextPatch('Binary files differ')).toBe(
            'Binary files differ',
        );
    });

    it('is what the review writes to the sandbox for kodus-graph', async () => {
        const writeFile = jest.fn().mockResolvedValue(undefined);
        const sandbox = {
            repoDir: '/repo',
            run: jest.fn().mockResolvedValue({ exitCode: 0, stdout: '' }),
            writeFile,
        };
        const service = new GraphContextService(
            undefined as any,
            undefined as any,
            {} as any,
        );

        await (service as any).writeDiffToSandbox(sandbox, [
            { filename: 'src/handler.ts', patch: editLastLineOfHandle },
        ]);

        const written = writeFile.mock.calls[0][1] as string;
        expect(newSpans(written)).toEqual([[4, 4]]);
    });
});
