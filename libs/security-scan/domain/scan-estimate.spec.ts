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
        tokens: 660 + 140 + 12 * (3500 + 4000 + 2 * 384),
    });
    expect(quote.full?.usd).toBeCloseTo(
        (660 + 280 + 12 * (3500 + 4000 + 4 * 384)) / 1e6,
        8,
    );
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
    expect(quote.full).toMatchObject({
        tokens: 594 + 120 + 12 * (3512 + 384),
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
    // Only the planner crosses the 4K threshold (10,440 input, 3,100 output).
    const planner = 10440 * 0.1 + 3100 * 2e-6;
    expect(quote.full?.usd).toBeCloseTo(
        planner + 12 * (3500 + 2 * 384) * 1e-6 * SCAN_MAX_UNITS,
        6,
    );
});

it('keeps the planner cost even when no file needs another pass', () => {
    const quote = estimateScan(
        [file],
        [
            {
                filePath: file.path,
                vulnerabilityClass: 'authz',
                blob: sha,
                evidence: [],
            },
        ],
        rates,
    );
    expect(quote.incremental?.files).toBe(0);
    expect(quote.incremental?.tokens).toBe(644);
    expect(quote.incremental?.usd).toBeGreaterThan(0);
    expect(quote.full?.tokens).toBeGreaterThan(644);
});
it("prices cached reads for the sampled model only, keeping the customer's rates", () => {
    const model = 'opencode_go/deepseek-v4.1-flash';
    const withCache = estimateScan(tree, [], rates, model).full!;
    const noDiscount = estimateScan(
        tree,
        [],
        { ...rates, cacheRead: rates.input },
        model,
    ).full!;
    expect(withCache.usd).toBeLessThan(noDiscount.usd!);
    expect(withCache.tokens).toEqual(noDiscount.tokens);
    expect(withCache.low.usd).toBeLessThan(withCache.usd!);
    expect(withCache.high.usd).toBeGreaterThan(withCache.usd!);
    expect(
        estimateScan(tree, [], rates, 'different-model').full?.tokens,
    ).not.toBe(withCache.tokens);
    expect(estimateScan(tree, [], null, model).full?.high.usd).toBeUndefined();
});
it('adds independent verification in the high scenario and bills one shared inventory review', () => {
    const q = estimateScan([file], [], rates);
    expect(q.full?.high.tokens).toBe(
        714 + 7 * 6 * (3500 + 512) + 2 * (4000 + 512),
    );
    expect(q.inventory.tokens).toBe(1168);
    expect(q.inventory.high.tokens).toBe(6144);
});

it('scales Flash inventory by selected sections, with one topic summary and no change to code', () => {
    const model = 'opencode_go/deepseek-v4.1-flash';
    const one = estimateScan(tree, [], rates, model, 1);
    const all = estimateScan(tree, [], rates, model, 3);
    expect(all.full).toEqual(one.full);
    expect(all.inventory.usd!).toBeGreaterThan(one.inventory.usd!);
    expect(all.inventory.high.tokens).toBe(6144);
    expect(all.instructions).toEqual(one.instructions);
    expect(all.instructions.tokens).toBe(755);
});

it('accounts for per-policy samples in one capped answer', () => {
    const q = estimateScan([], [], rates, 'opencode_go/deepseek-v4.1-flash');
    expect(q.policyReviews).toHaveLength(3);
    expect(q.policyReviews[2].tokens).toBeGreaterThan(
        q.policyReviews[0].tokens,
    );
    expect(q.policyReviews[2].high.tokens).toBe(7800 + 4096);
});

describe('cloud ranking', () => {
    it('quotes the request that ranks a cloud account read', () => {
        const quote = estimateScan([], [], null, '');
        expect(quote.cloudTriage.tokens).toBeGreaterThan(0);
        expect(quote.cloudTriage.high!.tokens).toBeGreaterThan(
            quote.cloudTriage.tokens,
        );
    });
});
