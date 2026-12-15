import { estimateScan } from './scan-estimate';
import { SCAN_MAX_UNITS } from './env-limits';
const rates = {
    input: { default: 1e-6 },
    output: { default: 2e-6 },
    cacheRead: { default: 0 },
    cacheWrite: { default: 0 },
};
const sha = 'a'.repeat(40);
const file = { path: 'src/main.ts', type: 'file', sha, size: 4000 };
const tree = [file, { ...file, path: 'src/second.ts', size: 8000 }];
it('prices source bytes per file without a prior run, excluding directories, dependencies and binaries', () => {
    const quote = estimateScan(
        [
            ...tree,
            { ...file, type: 'directory', path: 'dir.ts' },
            { ...file, path: 'node_modules/lib/test.ts' },
            { ...file, path: 'demo.png' },
        ],
        [],
        rates,
    );
    expect(quote.full).toMatchObject({
        files: 2,
        unknownSizes: 0,
        tokens: 8120,
    });
    expect(quote.full?.usd).toBeCloseTo((4096 + 3000 + 2 * 1024) / 1e6, 8);
    expect(quote.incremental).toEqual(quote.full);
    expect(JSON.stringify(quote)).not.toContain(file.path);
});
it('discounts only unchanged files whose evidence also matches', () => {
    const entries = [
        {
            filePath: file.path,
            vulnerabilityClass: 'authz' as const,
            blob: sha,
            evidence: [{ file: tree[1].path, blob: sha }],
        },
    ];
    expect(estimateScan(tree, entries, rates).incremental?.files).toBe(1);
    expect(
        estimateScan(
            [file, { ...tree[1], sha: 'b'.repeat(40) }],
            entries,
            rates,
        ).incremental?.files,
    ).toBe(2);
    expect(estimateScan([file], entries, rates).incremental?.files).toBe(1);
});
it('handles absent sizes and unknown rates without claiming a free scan', () => {
    const quote = estimateScan([{ ...file, size: undefined }], [], null);
    expect(quote.full).toEqual({
        tokens: 3584,
        unknownSizes: 1,
        files: 1,
        usd: undefined,
    });
    expect(estimateScan([], [], null).full).toBeUndefined();
});
it('applies context tiers per request and bounds large plans', () => {
    const quote = estimateScan(
        Array.from({ length: SCAN_MAX_UNITS + 10 }, (_, i) => ({
            ...file,
            path: i + '.ts',
        })),
        [],
        {
            ...rates,
            input: { default: 1e-6, tiers: [{ threshold: 4000, rate: 0.1 }] },
        },
    );
    expect(quote.full?.files).toBe(SCAN_MAX_UNITS);
    expect(quote.full?.usd).toBeCloseTo(0.004072 * SCAN_MAX_UNITS);
});
