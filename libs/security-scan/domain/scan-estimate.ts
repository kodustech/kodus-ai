import { ModelCostCalculator } from '@libs/analytics/application/use-cases/usage/model-cost-calculator';
import type { ModelTokenRates } from '@libs/analytics/domain/token-usage/types/pricing.types';
import { normalizeScanPath } from '@libs/issues/domain/scan-fingerprint';
import { unchangedFiles, type CoverageEntry } from './coverage-ledger';
import { isSourceFile } from './scan-units';
import { VULN_CLASSES } from './scan-prompts';
import {
    LENS_PASSES,
    MAP_LISTING_SAMPLE,
    MAP_CANDIDATE_SAMPLE,
    SCAN_MAX_UNITS,
} from './env-limits';

type FileMetadata = {
    path: string;
    type: string;
    size?: number;
    sha?: string;
    id?: string;
};
type Usage = { tokens: number; usd?: number };

// Scenarios, not confidence bounds. A provider's volume profile and the
// customer's prices are independent. See APPLICATION_CONTEXT.md for the sample.
function workload(model: string) {
    const measured = model === 'opencode_go/deepseek-v4.1-flash';
    const classes = VULN_CLASSES.length;
    return {
        low: {
            classes: 1,
            turns: 2,
            output: 160,
            cache: measured ? 0.7 : 0,
            verify: 0,
        },
        typical: measured
            ? { classes, turns: 4.5, output: 230, cache: 0.6, verify: 0 }
            : {
                  classes: Math.ceil(classes / 2),
                  turns: 3,
                  output: 384,
                  cache: 0,
                  verify: 0,
              },
        high: { classes, turns: 6, output: 512, cache: 0, verify: 1 },
    };
}

function range(typical: Usage, a: Usage, b: Usage) {
    const uses = [typical, a, b];
    const usd = uses.flatMap((u) => (u.usd === undefined ? [] : [u.usd]));
    const tokens = uses.map((u) => u.tokens);
    return {
        ...typical,
        low: {
            tokens: Math.min(...tokens),
            usd: usd.length ? Math.min(...usd) : undefined,
        },
        high: {
            tokens: Math.max(...tokens),
            usd: usd.length ? Math.max(...usd) : undefined,
        },
    };
}

export function estimateScan(
    tree: FileMetadata[],
    coverage: CoverageEntry[],
    rates: ModelTokenRates | null,
    model = '',
    inventorySections = 1,
) {
    const scenarios = workload(model);
    // Tiering is per request, before multiplying by turns or scaling a large plan.
    function request(input: number, output: number, cache = 0): Usage {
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
                      cacheRead: Math.round(input * cache),
                      cacheWrite: 0,
                      outputReasoning: 0,
                  },
                  rates,
                  bracket,
              ).total
            : undefined;
        return { tokens, usd };
    }
    // DeepSeek Flash, measured on small inventory and topic summaries.
    // Keep the full output ceiling for larger samples and reasoning.
    const flash = model === 'opencode_go/deepseek-v4.1-flash';
    const extraSections = Math.max(0, Math.min(3, inventorySections) - 1);
    const inventory = range(
        flash
            ? request(340 + 90 * extraSections, 430 + 335 * extraSections)
            : request(400, 768),
        request(300, 300),
        request(2048, 4096),
    );
    const instructions = range(
        flash ? request(420, 335) : request(1800, 768),
        flash ? request(280, 150) : request(400, 250),
        request(6000, 4096),
    );
    // Ranking what a cloud account read found: one request over the
    // account summaries, its answer capped at 4096 tokens (cloud-triage.ts).
    const cloudTriage = range(
        request(3000, 1200),
        request(1200, 400),
        request(12000, 4096),
    );
    // Policies share a single request and answer ceiling. These scenarios
    // allow for a separate evidence sample and explanation per rule.
    const policyReviews = [1, 2, 3].map((n) =>
        range(
            flash
                ? request(420 + 100 * n, 335 + 285 * n)
                : request(1800 + 200 * n, 768 + 300 * n),
            request(300 + 40 * n, 150 + 75 * n),
            request(1800 + 2000 * n, 4096),
        ),
    );
    if (!tree.length)
        return { inventory, instructions, policyReviews, cloudTriage };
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
    const recorded = new Map<string, Set<string>>();
    for (const entry of coverage) {
        const path = normalizeScanPath(entry.filePath);
        const classes = recorded.get(path) ?? new Set<string>();
        classes.add(entry.vulnerabilityClass);
        recorded.set(path, classes);
    }
    function code(incremental: boolean) {
        let unknownSizes = 0;
        const candidates: { source: number; classes?: number }[] = [];
        for (const [path, size] of sources) {
            if (incremental && held.has(path)) continue;
            const bytes =
                typeof size === 'number' && Number.isFinite(size) && size > 0
                    ? size
                    : undefined;
            if (bytes === undefined) unknownSizes++;
            const source = Math.min(32768, Math.ceil((bytes ?? 4096) / 4));
            candidates.push({ source, classes: recorded.get(path)?.size });
        }
        const files = Math.min(candidates.length, SCAN_MAX_UNITS);
        const fraction = files / Math.max(candidates.length, 1);
        // Even a fully unchanged checkout goes through the planner once.
        const plan = request(
            540 +
                4 * Math.min(tree.length, MAP_LISTING_SAMPLE) +
                50 * Math.min(files, MAP_CANDIDATE_SAMPLE),
            100 + 20 * Math.min(files, MAP_CANDIDATE_SAMPLE),
        );
        function scenario(kind: keyof typeof scenarios) {
            const profile = scenarios[kind];
            let tokens = 0,
                usd = 0;
            for (const candidate of candidates) {
                const classes =
                    kind === 'typical'
                        ? (candidate.classes ?? profile.classes)
                        : profile.classes;
                const calls = classes * LENS_PASSES * profile.turns;
                // The source is progressively read into the model context.
                const turn = request(
                    3000 + Math.ceil(candidate.source / 2),
                    profile.output,
                    profile.cache,
                );
                tokens += turn.tokens * calls;
                usd += (turn.usd ?? 0) * calls;
                if (profile.verify) {
                    const check = request(3000 + candidate.source, 512);
                    tokens += 2 * check.tokens;
                    usd += 2 * (check.usd ?? 0);
                }
            }
            return {
                tokens: plan.tokens + Math.round(tokens * fraction),
                usd: rates ? (plan.usd ?? 0) + usd * fraction : undefined,
            };
        }
        return {
            files,
            unknownSizes,
            ...range(scenario('typical'), scenario('low'), scenario('high')),
        };
    }
    return {
        inventory,
        instructions,
        policyReviews,
        cloudTriage,
        full: code(false),
        incremental: code(true),
    };
}
