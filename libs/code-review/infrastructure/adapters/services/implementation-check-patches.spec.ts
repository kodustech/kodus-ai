import {
    narrowPatchToLines,
    patchBetween,
} from './implementation-check-patches';

describe('patchBetween', () => {
    it('renders only the hunks of what changed, as a provider patch reads', () => {
        const before = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'].join('\n');
        const after = ['a', 'b', 'c', 'D', 'e', 'f', 'g', 'h'].join('\n');

        expect(patchBetween(before, after)).toBe(
            '@@ -1,7 +1,7 @@\n a\n b\n c\n-d\n+D\n e\n f\n g',
        );
    });

    it('is null when nothing changed', () => {
        expect(patchBetween('same\n', 'same\n')).toBeNull();
    });

    it('reads a file that did not exist before as all added', () => {
        expect(patchBetween('', 'new\n')).toBe('@@ -0,0 +1,1 @@\n+new');
    });

    it('is undefined when the diff runs past its time limit', () => {
        // The same lines in reverse order: every line exists on both sides,
        // so the diff cannot skip any of them and has to do the full work.
        const lines = Array.from(
            { length: 20_000 },
            (_, n) => `    line ${n}`,
        );
        const before = lines.join('\n');
        const after = [...lines].reverse().join('\n');

        expect(patchBetween(before, after, 1)).toBeUndefined();
    });
});

describe('narrowPatchToLines', () => {
    const patch = [
        '@@ -5,2 +5,2 @@',
        '-near',
        '+fixed',
        '@@ -300,1 +300,1 @@',
        '-far',
        '+changed',
    ].join('\n');

    it('keeps the hunks within the margin of the lines the suggestion was left on', () => {
        expect(narrowPatchToLines(patch, [{ start: 30, end: 31 }])).toBe(
            '@@ -5,2 +5,2 @@\n-near\n+fixed',
        );
    });

    it('reads a hunk header with no line count as one line', () => {
        expect(
            narrowPatchToLines('@@ -5 +5 @@\n-a\n+b\n@@ -300 +300 @@\n-c\n+d', [
                { start: 45 },
            ]),
        ).toBe('@@ -5 +5 @@\n-a\n+b');
    });

    it('is null when no hunk is near, or every hunk is (nothing to cut)', () => {
        expect(narrowPatchToLines(patch, [{ start: 150 }])).toBeNull();
        expect(
            narrowPatchToLines(patch, [{ start: 5 }, { start: 300 }]),
        ).toBeNull();
        expect(narrowPatchToLines(patch, [])).toBeNull();
    });
});
