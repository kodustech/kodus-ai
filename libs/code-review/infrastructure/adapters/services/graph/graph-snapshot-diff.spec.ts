import { snapshotChangedFiles, snapshotRowsFor } from './graph-snapshot-diff';

const node = (file: string, hash?: string) =>
    ({
        kind: 'function',
        name: 'f',
        qualified_name: `${file}::f`,
        file_path: file,
        line_start: 1,
        line_end: 2,
        language: 'typescript',
        is_test: false,
        ...(hash === undefined ? {} : { file_hash: hash }),
    }) as any;
const edge = (file: string) =>
    ({
        kind: 'CALLS',
        source_qualified: `${file}::f`,
        target_qualified: 'x',
        file_path: file,
        line: 1,
    }) as any;

describe('snapshotChangedFiles', () => {
    it('writes the whole snapshot when nothing is stored', () => {
        expect(
            snapshotChangedFiles([], { nodes: [node('a', 'h')], edges: [] }),
        ).toBeNull();
    });

    it('lists nothing when every file keeps its hash', () => {
        expect(
            snapshotChangedFiles([{ filePath: 'a', fileHash: 'h' }], {
                nodes: [node('a', 'h')],
                edges: [edge('a')],
                fileHashes: { a: 'h' },
            }),
        ).toEqual([]);
    });

    it('lists edited, added and removed files', () => {
        expect(
            snapshotChangedFiles(
                [
                    { filePath: 'same', fileHash: 'h1' },
                    { filePath: 'edited', fileHash: 'old' },
                    { filePath: 'removed', fileHash: 'h3' },
                ],
                {
                    nodes: [
                        node('same', 'h1'),
                        node('edited', 'new'),
                        node('added', 'h4'),
                    ],
                    edges: [],
                },
            ),
        ).toEqual(['added', 'edited', 'removed']);
    });

    it('rewrites files without a usable hash on either side', () => {
        expect(
            snapshotChangedFiles(
                [
                    { filePath: 'stored-null', fileHash: null },
                    { filePath: 'new-empty', fileHash: 'h' },
                    { filePath: 'split', fileHash: 'h' },
                    { filePath: 'split', fileHash: 'other' },
                ],
                {
                    nodes: [
                        node('stored-null', 'h'),
                        node('new-empty', ''),
                        node('split', 'h'),
                    ],
                    edges: [edge('edge-only')],
                },
            ),
        ).toEqual(['edge-only', 'new-empty', 'split', 'stored-null']);
    });

    it('takes the hash of a symbol-less file from the parse metadata', () => {
        expect(
            snapshotChangedFiles(
                [
                    { filePath: 'a', fileHash: 'h' },
                    { filePath: 'b', fileHash: 'hb' },
                ],
                {
                    nodes: [node('a', 'h')],
                    edges: [edge('b')],
                    fileHashes: { a: 'h', b: 'hb' },
                },
            ),
        ).toEqual([]);
    });
});

describe('snapshotRowsFor', () => {
    it('keeps only the rows of the given files', () => {
        const snapshot = {
            nodes: [node('a', 'h'), node('b', 'h')],
            edges: [edge('a'), edge('b')],
        };
        expect(snapshotRowsFor(snapshot, ['b'])).toEqual({
            nodes: [node('b', 'h')],
            edges: [edge('b')],
        });
    });
});
