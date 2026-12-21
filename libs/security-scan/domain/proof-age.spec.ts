import { proofOutdated, seenStamps, stampOf } from './proof-age';

describe('which version of the code a proof was made on', () => {
    const blobs = new Map([
        ['src/a.ts', 'a1'],
        ['src/b.ts', 'b1'],
    ]);

    it('stamps the files git lists, the finding first, each once', () => {
        expect(
            stampOf('c1', blobs, ['./src/a.ts', 'src/b.ts', 'src/a.ts', 'x']),
        ).toEqual({
            commitSha: 'c1',
            files: [
                { path: 'src/a.ts', blob: 'a1' },
                { path: 'src/b.ts', blob: 'b1' },
            ],
        });
    });

    it('makes no stamp without a commit or a listing', () => {
        expect(stampOf(undefined, blobs, ['src/a.ts'])).toBeUndefined();
        expect(stampOf('c1', new Map(), ['src/a.ts'])).toBeUndefined();
        expect(stampOf('c1', blobs, ['gone.ts'])).toBeUndefined();
    });

    it('is outdated only when a later commit holds one of its files at another blob', () => {
        const proven = stampOf('c1', blobs, ['src/a.ts', 'src/b.ts'])!;
        const same = { commitSha: 'c2', files: proven.files };
        const changed = {
            commitSha: 'c2',
            files: [
                { path: 'src/a.ts', blob: 'a1' },
                { path: 'src/b.ts', blob: 'b2' },
            ],
        };
        expect(proofOutdated(proven, same)).toBe(false);
        expect(proofOutdated(proven, changed)).toBe(true);
        // The same commit cannot hold another blob.
        expect(proofOutdated(proven, { ...changed, commitSha: 'c1' })).toBe(
            false,
        );
        // A file the later scan did not record is not counted as changed.
        expect(
            proofOutdated(proven, {
                commitSha: 'c2',
                files: [{ path: 'src/a.ts', blob: 'a1' }],
            }),
        ).toBe(false);
        // Older records hold neither side.
        expect(proofOutdated(undefined, changed)).toBe(false);
        expect(proofOutdated(proven, undefined)).toBe(false);
    });

    it('stamps each sighted finding by its fingerprint, from its file and attack path', () => {
        expect(
            seenStamps('c2', blobs, [
                {
                    fingerprint: 'fp-1',
                    filePath: 'src/a.ts',
                    attackPath: [{ file: 'src/b.ts' }],
                },
                { filePath: 'src/a.ts' },
                { fingerprint: 'fp-2', filePath: 'gone.ts' },
            ]),
        ).toEqual({
            'fp-1': {
                commitSha: 'c2',
                files: [
                    { path: 'src/a.ts', blob: 'a1' },
                    { path: 'src/b.ts', blob: 'b1' },
                ],
            },
        });
    });
});
