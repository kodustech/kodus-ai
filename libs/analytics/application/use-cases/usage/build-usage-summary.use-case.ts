import { endpointFor } from '@libs/analytics/domain/token-usage/model-endpoint';
import {
    LegacyRoutes,
    legacyKodusModels,
    withReceiptEvidence,
    unquotedGatewayPrice,
} from './legacy-kodus-usage';
import { Inject, Injectable } from '@nestjs/common';

import {
    ITokenUsageService,
    TOKEN_USAGE_SERVICE_TOKEN,
} from '@libs/analytics/domain/token-usage/contracts/tokenUsage.service.contract';
import {
    ApiPricingSource,
    BaseUsageContract,
    CostBreakdown,
    EnrichedModelUsage,
    TierUsage,
    TokenUsageQueryContract,
    UsageOverviewReportContract,
    UsageSummaryReportContract,
} from '@libs/analytics/domain/token-usage/types/tokenUsage.types';
import {
    ManualPricingOverrides,
    PricingSource,
} from '@libs/analytics/domain/token-usage/types/pricing.types';

import { CacheService } from '@libs/core/cache/cache.service';

import { ModelCostCalculator } from './model-cost-calculator';
import { PricingResolver } from './pricing-resolver';

// Overview cache TTLs. A window that ends before today is immutable (historical
// spans never change) → cache long. A window that includes today still grows as
// new spans land → cache briefly so the screen stays snappy without going stale.
// Both windows cached 4h. Past windows are immutable; the current window trades
// up-to-4h staleness on today's data for far fewer (expensive) recomputes —
// which also relieves the concurrent-scan load that caused the original OOM.
const OVERVIEW_TTL_PAST_MS = 4 * 60 * 60 * 1000;
const OVERVIEW_TTL_CURRENT_MS = 4 * 60 * 60 * 1000;

const TO_API_SOURCE: Record<PricingSource, ApiPricingSource> = {
    manual: 'manual',
    catalog: 'catalog',
    none: 'missing',
};

/**
 * Builds the enriched payload the Token Usage page renders: flat totals + per
 * token-type cost + per-model rows annotated with cost-per-tier and pricing
 * source. Centralizing the assembly here keeps the controller thin and the
 * cost math in one place.
 */
@Injectable()
export class BuildUsageSummaryUseCase {
    constructor(
        @Inject(TOKEN_USAGE_SERVICE_TOKEN)
        private readonly tokenUsageService: ITokenUsageService,
        private readonly pricingResolver: PricingResolver,
        private readonly cacheService: CacheService,
    ) {}

    async execute(
        query: TokenUsageQueryContract,
        overrides?: ManualPricingOverrides,
        routes?: LegacyRoutes,
    ): Promise<UsageSummaryReportContract> {
        const [totals, byModel] = await Promise.all([
            this.tokenUsageService.getSummary(query),
            this.tokenUsageService.getSummaryByModel({
                ...query,
                splitCredentials: true,
                gatewayIds: routes?.gatewayIds,
            }),
        ]);

        const enrichedRows = await this.priceRows(byModel, overrides, routes);

        const totalCost = enrichedRows.reduce<CostBreakdown>(
            (acc, row) => addCost(acc, row.cost),
            zeroCost(),
        );

        return { totals, totalCost, byModel: enrichedRows };
    }

    /**
     * Single-request overview for the Token Usage screen: one covered $facet
     * aggregation (summary + daily + byPr) enriched with cost. Replaces the
     * page's ~4 separate fetches (summary=2 aggs + daily + by-pr) with one,
     * removing the concurrent scan load that caused the prod OOM.
     */
    async executeOverview(
        query: TokenUsageQueryContract,
        overrides?: ManualPricingOverrides,
        routes?: LegacyRoutes,
    ): Promise<UsageOverviewReportContract> {
        // Past windows are immutable → serve repeat loads from cache instantly
        // instead of re-scanning ~1M+ index keys every time. The overrides
        // signature is in the key so manual pricing edits don't serve stale cost.
        const cacheKey = this.overviewCacheKey(query, overrides, routes);
        const cached =
            await this.cacheService.getFromCache<UsageOverviewReportContract>(
                cacheKey,
            );
        // Shape guard instead of a hand-bumped key version: an entry cached
        // before a facet was added/renamed lacks the current field, so treat it
        // as a miss and recompute. Self-invalidating — no `:v3` to remember on
        // the next payload change. (Check the newest required facet; an empty
        // array is still a valid, present shape.)
        if (cached && Array.isArray(cached.byTaskModelSpan)) return cached;

        const report = await this.buildOverview(query, overrides, routes);

        const ttl =
            query.end.getTime() < startOfTodayUtc()
                ? OVERVIEW_TTL_PAST_MS
                : OVERVIEW_TTL_CURRENT_MS;
        await this.cacheService.addToCache(cacheKey, report, ttl);
        return report;
    }

    private overviewCacheKey(
        query: TokenUsageQueryContract,
        overrides?: ManualPricingOverrides,
        routes?: LegacyRoutes,
    ): string {
        return [
            // Stable key — payload-shape changes are handled by the shape guard
            // in executeOverview (a cached entry missing the current facet is
            // recomputed), so this no longer needs a hand-bumped version.
            'usage:overview:all-historical-facets',
            query.organizationId,
            query.byok ? 'byok' : 'sys',
            query.start.getTime(),
            query.end.getTime(),
            query.timezone || 'UTC',
            query.models || '',
            query.prNumber ?? '',
            query.repositoryId ?? '',
            JSON.stringify(overrides ?? {}),
            JSON.stringify(routes ?? {}),
        ].join('|');
    }

    private async buildOverview(
        query: TokenUsageQueryContract,
        overrides?: ManualPricingOverrides,
        routes?: LegacyRoutes,
    ): Promise<UsageOverviewReportContract> {
        const overview = await this.tokenUsageService.getUsageOverview({
            ...query,
            splitCredentials: true,
            gatewayIds: routes?.gatewayIds,
        });

        const enrichedRows = await this.priceRows(
            overview.byModel,
            overrides,
            routes,
        );
        const totalCost = enrichedRows.reduce<CostBreakdown>(
            (acc, row) => addCost(acc, row.cost),
            zeroCost(),
        );

        return {
            summary: {
                totals: overview.summary,
                totalCost,
                byModel: enrichedRows,
            },
            daily: overview.daily,
            byPr: overview.byPr,
            byArea: overview.byArea,
            byTaskArea: overview.byTaskArea,
            byTaskModelSpan: overview.byTaskModelSpan,
        };
    }

    private async priceRows(
        rows: BaseUsageContract[],
        overrides?: ManualPricingOverrides,
        routes?: LegacyRoutes,
    ) {
        const evidence = withReceiptEvidence(routes, rows);
        const enriched = await Promise.all(
            rows.map((row) => {
                const price = unquotedGatewayPrice(row, evidence);
                return price
                    ? { ...row, ...price, cost: price.kodusCost }
                    : this.enrich(row, overrides, evidence.endpoints);
            }),
        );
        return mergePricedRows(enriched, evidence).sort((a, b) =>
            a.model.localeCompare(b.model),
        );
    }

    private async enrich(
        row: BaseUsageContract,
        overrides?: ManualPricingOverrides,
        endpoints?: LegacyRoutes['endpoints'],
    ): Promise<EnrichedModelUsage> {
        if (row.kodusCost)
            return {
                ...row,
                cost: row.kodusCost,
                pricingSource: row.kodusPricingMissing ? 'missing' : 'catalog',
            };
        const resolved = await this.pricingResolver.resolve(
            row.model,
            overrides,
            endpointFor(row.model, endpoints),
        );
        const estimated = resolved.estimated && { priceEstimated: true };
        const pricingSource = TO_API_SOURCE[resolved.source];
        const catalogCacheSavings =
            (row.cacheRead ?? 0) *
            Math.max(
                0,
                resolved.rates.input.default - resolved.rates.cacheRead.default,
            );

        if (row.byTier) {
            // Price each bracket at its own rate (bracket i → i-th tier).
            const costByTier = row.byTier.map((bucket, i) =>
                ModelCostCalculator.bucketCost(bucket, resolved.rates, i),
            );
            return {
                ...row,
                cost: costByTier.reduce(addCost, zeroCost()),
                costByTier,
                catalogCacheSavings,
                pricingSource,
                ...estimated,
            };
        }

        // Flat row — a single bracket-0 bucket at the default rate.
        const flatBucket: TierUsage = {
            input: row.input,
            output: row.output,
            total: row.total,
            outputReasoning: row.outputReasoning,
            cacheRead: row.cacheRead ?? 0,
            cacheWrite: row.cacheWrite ?? 0,
        };
        return {
            ...row,
            catalogCacheSavings,
            cost: ModelCostCalculator.bucketCost(flatBucket, resolved.rates, 0),
            pricingSource,
            ...estimated,
        };
    }
}

/** Epoch ms for 00:00 UTC today — the cutoff for "immutable past window". */
function startOfTodayUtc(): number {
    const now = new Date();
    return Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
}

function zeroCost(): CostBreakdown {
    return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
}

function addCost(a: CostBreakdown, b: CostBreakdown): CostBreakdown {
    return {
        input: a.input + b.input,
        output: a.output + b.output,
        cacheRead: a.cacheRead + b.cacheRead,
        cacheWrite: a.cacheWrite + b.cacheWrite,
        total: a.total + b.total,
    };
}

// A customer key and a gateway route can share a canonical model name.
// Sum only after applying each source's rates so the BYOK model row has
// exactly one match and the Costs page does not drop either charge.
function mergePricedRows(
    rows: EnrichedModelUsage[],
    routes?: LegacyRoutes,
): EnrichedModelUsage[] {
    const merged = new Map<string, EnrichedModelUsage>();
    const gateway = new Set(routes?.gatewayIds);
    const legacy = routes ? legacyKodusModels(routes, []) : new Set<string>();
    const own = new Map<string, number>();
    const rates = new Map<
        string,
        Map<string, NonNullable<EnrichedModelUsage['kodusRates']>[number]>
    >();
    for (const { credentialId, ...row } of rows) {
        const isLegacy =
            row.model.startsWith('fireworks/accounts/fireworks/models/') &&
            (credentialId ? gateway.has(credentialId) : legacy.has(row.model));
        if (!row.kodusCost && !isLegacy)
            own.set(row.model, (own.get(row.model) ?? 0) + row.cost.total);
        if (row.kodusCost) {
            const seen = rates.get(row.model) ?? new Map();
            for (const rate of row.kodusRates ?? [])
                seen.set(JSON.stringify(rate), rate);
            rates.set(row.model, seen);
        }
        const previous = merged.get(row.model);
        if (!previous) {
            merged.set(row.model, row);
            continue;
        }
        merged.set(row.model, {
            model: row.model,
            ...((previous.kodusPricingMissing || row.kodusPricingMissing) && {
                kodusPricingMissing: true,
                kodusUnallocatedUsd:
                    (previous.kodusUnallocatedUsd ?? 0) +
                    (row.kodusUnallocatedUsd ?? 0),
            }),
            input: previous.input + row.input,
            output: previous.output + row.output,
            total: previous.total + row.total,
            outputReasoning: previous.outputReasoning + row.outputReasoning,
            cacheRead: (previous.cacheRead ?? 0) + (row.cacheRead ?? 0),
            cacheWrite: (previous.cacheWrite ?? 0) + (row.cacheWrite ?? 0),
            cost: addCost(previous.cost, row.cost),
            ...((previous.kodusCost || row.kodusCost) && {
                kodusCost: addCost(
                    previous.kodusCost ?? zeroCost(),
                    row.kodusCost ?? zeroCost(),
                ),
            }),
            ...(previous.byTier &&
                row.byTier &&
                previous.costByTier &&
                row.costByTier && {
                    byTier: previous.byTier.map((t, i) => {
                        const next = row.byTier![i];
                        return {
                            input: t.input + next.input,
                            output: t.output + next.output,
                            total: t.total + next.total,
                            outputReasoning:
                                t.outputReasoning + next.outputReasoning,
                            cacheRead: t.cacheRead + next.cacheRead,
                            cacheWrite: t.cacheWrite + next.cacheWrite,
                        };
                    }),
                    costByTier: previous.costByTier.map((cost, i) =>
                        addCost(cost, row.costByTier![i]),
                    ),
                }),
            ...(previous.kodusCacheSavings !== undefined ||
            row.kodusCost ||
            previous.kodusCost
                ? {
                      kodusCacheSavings:
                          (previous.kodusCacheSavings ??
                              previous.catalogCacheSavings ??
                              0) +
                          (row.kodusCacheSavings ??
                              row.catalogCacheSavings ??
                              0),
                  }
                : {
                      catalogCacheSavings:
                          (previous.catalogCacheSavings ?? 0) +
                          (row.catalogCacheSavings ?? 0),
                  }),
            ...((previous.priceEstimated || row.priceEstimated) && {
                priceEstimated: true,
            }),
            pricingSource:
                previous.pricingSource === 'missing' ||
                row.pricingSource === 'missing'
                    ? 'missing'
                    : previous.pricingSource === 'manual' ||
                        row.pricingSource === 'manual'
                      ? 'manual'
                      : 'catalog',
        });
    }
    for (const [model, seen] of rates) {
        const row = merged.get(model)!;
        row.kodusRates = [...seen.values()];
        row.ownKeyCostUsd = own.get(model);
    }
    return Array.from(merged.values());
}
