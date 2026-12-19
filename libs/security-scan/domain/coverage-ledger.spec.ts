import {
    coverageEntryOf,
    heldClasses,
    emptyFilesOf,
    parseStagedListing,
    unchangedFiles,
} from './coverage-ledger';

const blobs = new Map([
    ['src/a.ts', 'a1'],
    ['src/auth.ts', 'g1'],
    ['src/b.ts', 'b1'],
]);

describe('unchangedFiles', () => {
    it('holds a file whose blob and every evidence blob are unchanged', () => {
        const got = unchangedFiles(
            [
                {
                    filePath: 'src/a.ts',
                    vulnerabilityClass: 'authz',
                    blob: 'a1',
                    evidence: [{ file: 'src/auth.ts', blob: 'g1' }],
                },
            ],
            blobs,
        );
        expect([...got]).toEqual(['src/a.ts']);
    });

    it('sends a file back when a file its conclusion leaned on changed', () => {
        const got = unchangedFiles(
            [
                {
                    filePath: 'src/a.ts',
                    vulnerabilityClass: 'authz',
                    blob: 'a1',
                    evidence: [{ file: 'src/auth.ts', blob: 'OLD' }],
                },
            ],
            blobs,
        );
        expect(got.size).toBe(0);
    });

    it('sends a file back when any of its classes no longer holds', () => {
        const got = unchangedFiles(
            [
                {
                    filePath: 'src/b.ts',
                    vulnerabilityClass: 'authz',
                    blob: 'b1',
                    evidence: [],
                },
                {
                    filePath: 'src/b.ts',
                    vulnerabilityClass: 'injection',
                    blob: 'b0',
                    evidence: [],
                },
            ],
            blobs,
        );
        expect(got.size).toBe(0);
    });

    it('sends a file back when an evidence file is gone', () => {
        const got = unchangedFiles(
            [
                {
                    filePath: 'src/b.ts',
                    vulnerabilityClass: 'authz',
                    blob: 'b1',
                    evidence: [{ file: 'src/deleted.ts', blob: 'd1' }],
                },
            ],
            blobs,
        );
        expect(got.size).toBe(0);
    });
});

describe('unchangedFiles: per class', () => {
    const authz = {
        filePath: 'src/a.ts',
        vulnerabilityClass: 'authz' as const,
        blob: 'a1',
        evidence: [],
    };

    it('keeps a file whose class was assigned but not read to the end', () => {
        const got = unchangedFiles(
            [
                authz,
                {
                    ...authz,
                    vulnerabilityClass: 'injection' as const,
                    incomplete: true,
                },
            ],
            blobs,
        );
        expect([...got]).toEqual([]);
    });

    it('keeps a file the map ties to a class with no conclusion on record', () => {
        expect([
            ...unchangedFiles([authz], blobs, () => ['authz', 'ssrf']),
        ]).toEqual([]);
        expect([...unchangedFiles([authz], blobs, () => ['authz'])]).toEqual([
            'src/a.ts',
        ]);
    });
});

describe('heldClasses', () => {
    it('lists per file only the classes whose conclusion holds', () => {
        const held = heldClasses(
            [
                {
                    filePath: 'src/a.ts',
                    vulnerabilityClass: 'authz',
                    blob: 'a1',
                    evidence: [],
                },
                {
                    filePath: 'src/a.ts',
                    vulnerabilityClass: 'injection',
                    blob: 'a1',
                    evidence: [],
                    incomplete: true,
                },
                {
                    filePath: 'src/a.ts',
                    vulnerabilityClass: 'ssrf',
                    blob: 'old',
                    evidence: [],
                },
            ],
            blobs,
        );
        expect([...(held.get('src/a.ts') ?? [])]).toEqual(['authz']);
    });
});

describe('coverageEntryOf', () => {
    it('ties the conclusion to the file and the evidence it read, once each', () => {
        expect(
            coverageEntryOf({
                file: './src/a.ts',
                vulnerabilityClass: 'authz',
                evidence: [
                    'src/auth.ts',
                    'src/a.ts',
                    'src/auth.ts',
                    'node_modules/x.js',
                ],
                blobs,
            }),
        ).toEqual({
            filePath: 'src/a.ts',
            vulnerabilityClass: 'authz',
            blob: 'a1',
            evidence: [{ file: 'src/auth.ts', blob: 'g1' }],
        });
    });

    it('records nothing for a file whose blob is unknown', () => {
        expect(
            coverageEntryOf({
                file: 'src/x.ts',
                vulnerabilityClass: 'authz',
                evidence: [],
                blobs,
            }),
        ).toBeNull();
    });
});

describe('parseStagedListing', () => {
    it('reads git ls-files -s -z', () => {
        const out = parseStagedListing(
            '100644 aaa111 0\tsrc/a.ts\u0000100755 bbb222 0\tsrc/ação.sh\u0000',
        );
        expect([...out]).toEqual([
            ['src/a.ts', 'aaa111'],
            ['src/ação.sh', 'bbb222'],
        ]);
    });
});

describe('emptyFilesOf', () => {
    it('lists the tracked files whose blob is empty, in SHA-1 and SHA-256 repositories', () => {
        const empty = emptyFilesOf(
            new Map([
                ['app/__init__.py', 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391'],
                [
                    'pkg/__init__.py',
                    '473a0f4c3be8a93681a267e3b1e9a7dcda1185436fe141f7749120a303721813',
                ],
                ['app/main.py', '3b18e512dba79e4c8300dd08aeb37f8e728b8dad'],
            ]),
        );
        expect([...empty].sort()).toEqual([
            'app/__init__.py',
            'pkg/__init__.py',
        ]);
    });
});
