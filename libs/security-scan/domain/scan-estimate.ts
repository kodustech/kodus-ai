import { ModelCostCalculator } from '@libs/analytics/application/use-cases/usage/model-cost-calculator';
import type { ModelTokenRates } from '@libs/analytics/domain/token-usage/types/pricing.types';
import { normalizeScanPath } from '@libs/issues/domain/scan-fingerprint';
import { unchangedFiles, type CoverageEntry } from './coverage-ledger';
import { isSourceFile } from './scan-units';
import { SCAN_MAX_UNITS } from './env-limits';

type FileMetadata = {
    path: string;
    type: string;
    size?: number;
    sha?: string;
    id?: string;
};

// Planning assumptions, not billing rules. Only the worker knows the actual
// number of model turns, evidence reads and cache hits.
const typicalBytes = 4096;
const bytesPerToken = 4;
const contextTokens = 2048;
const responseTokens = 512;
const maxSourceTokens = 32_768;

export function estimateScan(
    tree: FileMetadata[],
    coverage: CoverageEntry[],
    rates: ModelTokenRates | null,
) {
    function request(input: number, output: number) {
        const bracket = (rates?.input.tiers ?? []).filter(
            (t) => input > t.threshold,
        ).length;
        const tokens = input + output;
        const usd = rates
            ? ModelCostCalculator.bucketCost(
                  {
                      input,
                      output,
                      total: tokens,
                      cacheRead: 0,
                      cacheWrite: 0,
                      outputReasoning: 0,
                  },
                  rates,
                  bracket,
              ).total
            : undefined;
        return { tokens, usd };
    }
    // Inventory reviews one bounded sample shared by all inventory sections.
    const inventory = request(2048, 1024);
    if (!tree.length) return { inventory };
    const blobs = new Map<string, string>();
    const sources = new Map<string, number | undefined>();
    for (const item of tree) {
        if (item.type !== 'file' || !item.path) continue;
        const path = normalizeScanPath(item.path);
        const sha = item.sha || item.id;
        if (sha && /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(sha))
            blobs.set(path, sha);
        if (isSourceFile(path) && item.size !== 0) sources.set(path, item.size);
    }
    const held = unchangedFiles(coverage, blobs);
    function code(incremental: boolean) {
        let tokens = 0,
            usd = 0,
            files = 0,
            unknownSizes = 0;
        for (const [path, size] of sources) {
            if (incremental && held.has(path)) continue;
            const bytes =
                typeof size === 'number' && Number.isFinite(size) && size > 0
                    ? size
                    : undefined;
            if (bytes === undefined) unknownSizes++;
            const source = Math.min(
                maxSourceTokens,
                Math.ceil((bytes ?? typicalBytes) / bytesPerToken),
            );
            const cost = request(contextTokens + source, responseTokens);
            tokens += cost.tokens;
            usd += cost.usd ?? 0;
            files++;
        }
        // The actual planner ranks candidates after checkout. Use the mean
        // across all candidates instead of taking the first paths in Git order.
        const planned = Math.min(files, SCAN_MAX_UNITS);
        const fraction = planned / Math.max(files, 1);
        return {
            files: planned,
            unknownSizes,
            tokens: Math.round(tokens * fraction),
            usd: rates ? usd * fraction : undefined,
        };
    }
    return { inventory, full: code(false), incremental: code(true) };
}
