import { RETIRED_KODUS_MODELS } from '@libs/llm/providers/kodus/model-id';
import {
    KODUS_CATALOG,
    kodusModelPricing,
} from '@libs/llm/providers/kodus/catalog';
import { ROUTING_TASKS } from '@libs/core/log/token-usage-tu';
import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';

import { ITokenUsageRepository } from '@libs/analytics/domain/token-usage/contracts/tokenUsage.repository.contract';
import {
    BaseUsageContract,
    CostBreakdown,
    DailyUsageByPrResultContract,
    DailyUsageResultContract,
    TierUsage,
    TokenUsageQueryContract,
    UsageByAreaResultContract,
    UsageByTaskAreaResultContract,
    UsageByTaskModelSpanContract,
    UsageByPrResultContract,
    UsageByReviewResultContract,
    UsageSummaryContract,
    RuntimeTokenUsageQueryContract,
    RuntimeUsageRowContract,
} from '@libs/analytics/domain/token-usage/types/tokenUsage.types';

import { ObservabilityTelemetryModel } from './schemas/observabilityTelemetry.model';
import { PricingResolver } from '@libs/analytics/application/use-cases/usage/pricing-resolver';
import { MONGO_QUERY_MAX_TIME_MS } from '@libs/core/infrastructure/database/mongo/query-timeout';
import { ANALYTICS_READ_PREFERENCE } from '@libs/core/infrastructure/database/mongo/read-preference';

type RawAggRow = {
    quote?: {
        inputPerMillion: number;
        outputPerMillion: number;
        cacheReadPerMillion?: number;
        cacheWritePerMillion?: number;
    };
    billed?: number;
    missingTariff?: boolean;
    legacyMicros?: number;
    catalogVersion?: string;
    credentialId?: string;
    model: string;
    /** Bracket index: 0 = default band, k = above the k-th input threshold. */
    tier: number;
    input: number;
    output: number;
    total: number;
    outputReasoning: number;
    cacheRead: number;
    cacheWrite: number;
    date?: string;
    prNumber?: number;
    review?: string;
    startedAt?: Date;
    area?: string;
    task?: string;
    runId?: string;
    agentName?: string;
    runName?: string;
    repositoryId?: string;
    environmentId?: string;
    isByok?: boolean;
};

/** Raw min/max window row from the taskModelSpan facet (no token math). */
type RawSpanRow = {
    task: string;
    model: string;
    firstAt: Date | string;
    lastAt: Date | string;
};

// Rows written before the area backfill ran have no `tu.area` — group them
// under the same bucket new un-mapped runs get.
const AREA_FALLBACK = 'other';

// Bucket for spend with no routing task: genuinely unattributable (system/
// internal), OR a pre-launch row whose area de-para also yields none.
const TASK_FALLBACK = '';

/**
 * The routing TASK for a row: the stamped `attributes.tu.route` when present
 * (post-launch), else the SAME area→task de-para as deriveTu.routeFromArea in
 * libs/core/log/token-usage-tu.ts — so pre-launch rows attribute to a task on
 * READ, without waiting for the backfill. `areaField` is the already-fallback'd
 * area expression. Keep the branches in sync with routeFromArea.
 */
// Share the write path’s routing task allowlist.
// A `tu.route` outside this set (stale tier string, garbage) is NOT trusted.
export const READ_ROUTING_TASKS = [...ROUTING_TASKS];

const taskExpr = (areaField: unknown) => ({
    $cond: [
        { $in: ['$attributes.tu.route', READ_ROUTING_TASKS] },
        '$attributes.tu.route',
        {
            $let: {
                vars: { a: areaField },
                in: {
                    $switch: {
                        branches: [
                            {
                                case: {
                                    $in: ['$$a', ['review', 'suggestions']],
                                },
                                then: 'codeReview',
                            },
                            {
                                case: { $eq: ['$$a', 'kody_rules'] },
                                then: 'kodyRulesReview',
                            },
                            {
                                case: { $eq: ['$$a', 'summary'] },
                                then: 'prSummary',
                            },
                            {
                                case: { $eq: ['$$a', 'conversation'] },
                                then: 'conversation',
                            },
                        ],
                        default: TASK_FALLBACK,
                    },
                },
            },
        },
    ],
});

// Upper bound on rows returned by the per-review read (rows are per run ×
// model × tier). ~5 models/run → this covers the heaviest ~1600 runs, far
// beyond what the chart (top 24) or table (top 100) show, while bounding the
// payload for an org with a huge date window.
const REVIEW_ROWS_CAP = 8000;

// Upper bound on the Runtime read (rows are per Run × agent × model × tier):
// a month of an org's Runs, setups and agents, with room to spare.
const RUNTIME_ROWS_CAP = 20000;

@Injectable()
export class TokenUsageRepository implements ITokenUsageRepository {
    constructor(
        @InjectModel(ObservabilityTelemetryModel.name)
        private readonly observabilityTelemetryModel: Model<ObservabilityTelemetryModel>,
        private readonly pricingResolver: PricingResolver,
    ) {}

    /**
     * Canonical model → input-tier threshold, straight from the cached pricing
     * catalog (Gemini Pro today). This is the SOURCE OF TRUTH for tiering — tier
     * is derived per read from it (not baked), so a catalog change (e.g. a new
     * tiered model) is reflected immediately with no re-backfill.
     *
     * Resolved catalog-side, NOT from the window: enumerating which models are
     * tiered needs no data scan, so the covered read pays a single index scan
     * instead of an extra ~4.5s distinct-models scan just to discover names.
     * Branches for models absent from the window simply never match.
     */
    private _thresholds(): Promise<Map<string, number[]>> {
        return this.pricingResolver.tieredInputThresholds();
    }

    /**
     * Sorted distinct input thresholds across every tiered model. The catalog
     * (LiteLLM + models.dev, every canonical name variant) holds hundreds of
     * tiered models but only a handful of distinct threshold values.
     */
    private _distinctThresholds(thresholds: Map<string, number[]>): number[] {
        const all = new Set<number>();
        for (const thrs of thresholds.values()) thrs.forEach((t) => all.add(t));
        return [...all].sort((a, b) => a - b);
    }

    /**
     * Per-call input BRACKET against the distinct thresholds: how many of them
     * `attributes.tu.input` exceeds. K constant comparisons per row, instead of
     * a `$switch` with one branch per tiered model evaluated row by row (cost
     * grew with catalog size: ~2s at 1 branch, ~11s at 500 over 500k rows).
     * Reads only index fields → the pipeline stays covered. The exact per-model
     * tier is derived from the bracket afterwards in `_withTiers`.
     */
    private _bracketExpr(
        distinct: number[],
        input = '$attributes.tu.input',
    ): any {
        // `$literal`, not a bare 0: in a `$project` (the overview `$facet`
        // path) a plain 0 is read as field EXCLUSION and crashes the mixed
        // projection. `$literal` forces the VALUE 0 (bracket 0 = default
        // band) — the safe degradation when no model is tiered.
        if (distinct.length === 0) return { $literal: 0 };
        return {
            $add: distinct.map((t) => ({ $cond: [{ $gt: [input, t] }, 1, 0] })),
        };
    }

    /**
     * Maps each row's bracket to the model's own tier index: the count of the
     * model's thresholds the call's input exceeds. Exact, because the model's
     * thresholds are a subset of `distinct`: input > t ⇔ t ≤ distinct[b - 1].
     * Several brackets can map to the same tier; `_mergeTierRows` folds them.
     */
    private _withTiers(
        rows: RawAggRow[],
        thresholds: Map<string, number[]>,
        distinct: number[],
    ): RawAggRow[] {
        for (const row of rows) {
            const own = thresholds.get(row.model);
            if (!own || row.tier === 0) {
                row.tier = 0;
                continue;
            }
            const cut = distinct[row.tier - 1];
            row.tier = own.filter((t) => t <= cut).length;
        }
        return rows;
    }

    /**
     * Returns one BaseUsageContract per logical bucket (per model + per
     * groupKey), folding the raw bracket rows into `byTier` (an array indexed
     * by bracket). `byTier` is kept only for models declared as tier-aware in
     * `thresholds`, sized to `thresholds + 1` buckets; flat-priced models get
     * a clean flat contract.
     */
    private _mergeTierRows<T extends BaseUsageContract>(
        rows: RawAggRow[],
        thresholds: Map<string, number[]>,
        keyOf: (r: RawAggRow) => string,
        finalize: (base: BaseUsageContract, row: RawAggRow) => T,
    ): T[] {
        const grouped = new Map<string, T>();
        const seenRates = new Set<string>();
        for (const row of rows) {
            const cost = servingCost(row);
            // Pool different serving tariffs only after pricing each one.
            // A customer-owned model can have the same name as a gateway ID.
            const key = JSON.stringify([keyOf(row), !!cost, row.credentialId]);
            const kodusCacheSavings =
                row.quote && cost
                    ? Math.max(
                          0,
                          (row.cacheRead * row.quote.inputPerMillion) / 1e6 -
                              cost.cacheRead,
                      )
                    : 0;
            const existing = grouped.get(key);
            const tierBucket: TierUsage = {
                input: row.input,
                output: row.output,
                total: row.total,
                outputReasoning: row.outputReasoning,
                cacheRead: row.cacheRead,
                cacheWrite: row.cacheWrite,
            };
            // Deduplicate only the display rates. Every row still contributes cost.
            let newRate = false;
            if (cost && row.quote) {
                const rateKey = JSON.stringify([
                    key,
                    row.quote.inputPerMillion,
                    row.quote.outputPerMillion,
                    row.quote.cacheReadPerMillion,
                    row.quote.cacheWritePerMillion,
                ]);
                newRate = !seenRates.has(rateKey);
                seenRates.add(rateKey);
            }
            if (!existing) {
                const modelThresholds = thresholds.get(row.model);
                const base: BaseUsageContract = {
                    model: row.model,
                    ...(row.credentialId !== undefined && {
                        credentialId: row.credentialId,
                    }),
                    ...(cost && {
                        kodusCost: cost,
                        ...(!row.quote && {
                            kodusPricingMissing: true,
                            kodusUnallocatedUsd: cost.total,
                        }),
                        kodusCacheSavings,
                        kodusRates: row.quote ? [row.quote] : [],
                    }),
                    input: row.input,
                    output: row.output,
                    total: row.total,
                    outputReasoning: row.outputReasoning,
                    cacheRead: row.cacheRead,
                    cacheWrite: row.cacheWrite,
                    ...(modelThresholds
                        ? {
                              byTier: Array.from(
                                  { length: modelThresholds.length + 1 },
                                  () => emptyTier(),
                              ),
                          }
                        : {}),
                };
                if (base.byTier) {
                    addTier(base.byTier[row.tier], tierBucket);
                    if (cost)
                        base.costByTier = base.byTier.map((_, i) =>
                            i === row.tier
                                ? { ...cost }
                                : {
                                      input: 0,
                                      output: 0,
                                      cacheRead: 0,
                                      cacheWrite: 0,
                                      total: 0,
                                  },
                        );
                }
                grouped.set(key, finalize(base, row));
            } else {
                if (cost && existing.kodusCost) {
                    if (!row.quote) {
                        existing.kodusPricingMissing = true;
                        existing.kodusUnallocatedUsd =
                            (existing.kodusUnallocatedUsd ?? 0) + cost.total;
                    }
                    if (newRate && row.quote)
                        existing.kodusRates?.push(row.quote);
                    existing.kodusCacheSavings =
                        (existing.kodusCacheSavings ?? 0) + kodusCacheSavings;
                    for (const component of Object.keys(
                        cost,
                    ) as (keyof CostBreakdown)[]) {
                        existing.kodusCost[component] += cost[component];
                        if (existing.costByTier)
                            existing.costByTier[row.tier][component] +=
                                cost[component];
                    }
                }
                existing.input += row.input;
                existing.output += row.output;
                existing.total += row.total;
                existing.outputReasoning += row.outputReasoning;
                existing.cacheRead = (existing.cacheRead ?? 0) + row.cacheRead;
                existing.cacheWrite =
                    (existing.cacheWrite ?? 0) + row.cacheWrite;
                if (existing.byTier) {
                    addTier(existing.byTier[row.tier], tierBucket);
                }
            }
        }
        return Array.from(grouped.values());
    }

    /**
     * Reads the pre-derived, indexable `attributes.tu.*` sub-doc via the
     * covering index instead of $getField over the fat dotted-key attributes.
     * The aggregation is index-covered (docsExamined=0) → ~2s vs ~90s.
     *
     * Both Token Usage views are reproduced EXACTLY via the baked flags (see
     * token-usage-tu.ts):
     *   - byok=true  → attributes.tu.isByok === true  (spans with type='byok')
     *   - byok=false → attributes.tu.sys === false     (all usage spans except
     *     the internal system-analysis run-names — the cost-simulation view)
     * `tu` exists only on spans that had LLM usage, so matching either flag also
     * implies "has token data" (the old matchHasTokenData guard).
     */
    /**
     * Shared `$match` for the covered path: org + timestamp + the view flag
     * (isByok/sys), plus optional prNumber and model filters. `prOnly` restricts
     * to spans that carry a prNumber (for the by-PR aggregations).
     */
    private _tuMatch(
        query: TokenUsageQueryContract,
        prOnly = false,
    ): Record<string, any> {
        const match: Record<string, any> = {
            'attributes.organizationId': query.organizationId,
            'timestamp': { $gte: query.start, $lte: query.end },
            ...(query.byok
                ? { 'attributes.tu.isByok': true }
                : { 'attributes.tu.sys': false }),
        };
        if (query.prNumber) match['attributes.prNumber'] = query.prNumber;
        // Repository scope, pre-resolved to PR numbers by the service. An
        // empty list is a repo with no PRs → matches nothing, by design.
        else if (query.prNumbers)
            match['attributes.prNumber'] = { $in: query.prNumbers };
        else if (prOnly)
            // `{$type:'number'}` — NOT `{$exists:true,$ne:null}`: $exists in the
            // match forces a FETCH of every candidate doc (docsExamined=1.27M,
            // ~13s), while a value predicate is read from the covering index
            // (docsExamined=0, ~3s). Equivalent — prNumber is always numeric
            // when present.
            match['attributes.prNumber'] = { $type: 'number' };
        if (query.models)
            match['attributes.tu.model'] = { $in: query.models.split(',') };
        return match;
    }

    private async _tuRows(
        query: TokenUsageQueryContract,
        thresholds: Map<string, number[]>,
        groupById: Record<string, any> = {},
        projectExtras: Record<string, any> = {},
        prOnly = false,
        extraMatch: Record<string, any> = {},
        extraAcc: Record<string, any> = {},
        maxRows = 0,
    ): Promise<RawAggRow[]> {
        const distinct = this._distinctThresholds(thresholds);
        const priceLegacy =
            query.splitCredentials || query.gatewayIds !== undefined;
        const pipeline: Record<string, any>[] = [
            { $match: { ...this._tuMatch(query, prOnly), ...extraMatch } },
            {
                $group: {
                    _id: {
                        model: '$attributes.tu.model',
                        quote: '$attributes.kodusReceipt.pricing',
                        priced: { $gt: ['$attributes.kodusAmountUsd', -1] },
                        excessCache: {
                            $gt: [
                                {
                                    $add: [
                                        '$attributes.tu.cacheRead',
                                        '$attributes.tu.cacheWrite',
                                    ],
                                },
                                '$attributes.tu.input',
                            ],
                        },
                        // Input bracket, mapped to the per-model tier below
                        // (derived from the catalog thresholds, not baked).
                        tier: this._bracketExpr(distinct),
                        ...(priceLegacy && {
                            credentialId: '$attributes.tu.credentialId',
                            catalogVersion: catalogVersionExpr,
                        }),
                        ...groupById,
                    },
                    billed: { $sum: '$attributes.kodusAmountUsd' },
                    ...(priceLegacy && {
                        legacyMicros: { $sum: legacyMicrosExpr() },
                    }),
                    input: { $sum: '$attributes.tu.input' },
                    output: { $sum: '$attributes.tu.output' },
                    total: { $sum: '$attributes.tu.total' },
                    outputReasoning: { $sum: '$attributes.tu.reasoning' },
                    cacheRead: { $sum: '$attributes.tu.cacheRead' },
                    cacheWrite: { $sum: '$attributes.tu.cacheWrite' },
                    ...extraAcc,
                },
            },
            {
                $project: {
                    ...(priceLegacy && {
                        credentialId: '$_id.credentialId',
                        catalogVersion: '$_id.catalogVersion',
                    }),
                    ...projectExtras,
                    _id: 0,
                    model: '$_id.model',
                    quote: '$_id.quote',
                    legacyMicros: 1,
                    billed: { $cond: ['$_id.priced', '$billed', '$$REMOVE'] },
                    tier: '$_id.tier',
                    input: 1,
                    output: 1,
                    total: 1,
                    outputReasoning: 1,
                    cacheRead: 1,
                    cacheWrite: 1,
                },
            },
        ];
        // Safety valve for unbounded dimensions (by-review): keep the heaviest
        // buckets and cap the payload so a huge window can't ship tens of
        // thousands of rows. It selects WHOLE logical buckets (model + the
        // caller's group keys): a bucket is split into one row per input
        // bracket, and capping raw rows could keep some of a bucket's brackets
        // and drop the rest, under-reporting its total. Buckets are taken in
        // bucket-total order (bucket key as tiebreaker, a stable cut) while
        // their running row count stays <= maxRows, so the payload bound holds
        // and as many buckets survive as the rows allow — the top consumers
        // (all the frontend charts/table show) intact.
        if (maxRows > 0) {
            const bucketId: Record<string, string> = { model: '$_id.model' };
            for (const key of Object.keys(groupById)) {
                bucketId[key] = `$_id.${key}`;
            }
            pipeline.splice(
                2,
                0,
                {
                    $group: {
                        _id: bucketId,
                        bucketTotal: { $sum: '$total' },
                        bucketRows: { $sum: 1 },
                        rows: { $push: '$$ROOT' },
                    },
                },
                {
                    $setWindowFields: {
                        sortBy: { bucketTotal: -1, _id: 1 },
                        output: {
                            rowsSoFar: {
                                $sum: '$bucketRows',
                                window: { documents: ['unbounded', 'current'] },
                            },
                        },
                    },
                },
                { $match: { rowsSoFar: { $lte: maxRows } } },
                { $unwind: '$rows' },
                { $replaceRoot: { newRoot: '$rows' } },
            );
        }
        if (priceLegacy)
            pipeline.splice(1, 0, ...journalStages(query, pipeline[0].$match));
        const rows = await this.observabilityTelemetryModel
            .aggregate<RawAggRow>(pipeline as any)
            // The $group stages hold one entry per (model, bracket, keys)
            // group; let them spill on a huge window instead of failing.
            .option({ maxTimeMS: MONGO_QUERY_MAX_TIME_MS, allowDiskUse: true })
            // Token usage screens and spend: seconds behind is fine.
            .read(ANALYTICS_READ_PREFERENCE)
            .exec();
        if (priceLegacy) {
            applyLegacyQuotes(rows, gatewayCredentials(rows, query));
            if (!query.splitCredentials || !groupById.credentialId)
                for (const row of rows) delete row.credentialId;
        }
        return this._withTiers(rows, thresholds, distinct);
    }

    async getSummary(
        query: TokenUsageQueryContract,
    ): Promise<UsageSummaryContract> {
        // Cross-model rollup that ignores tiers: no thresholds → no bracket
        // math and no pricing-catalog fetch on the BYOK page's hottest read.
        const rows = await this._tuRows(query, new Map());

        // Cross-model rollup: one row total.
        const summary: UsageSummaryContract = {
            model: '',
            input: 0,
            output: 0,
            total: 0,
            outputReasoning: 0,
            cacheRead: 0,
            cacheWrite: 0,
        };
        for (const r of rows) {
            summary.input += r.input;
            summary.output += r.output;
            summary.total += r.total;
            summary.outputReasoning += r.outputReasoning;
            summary.cacheRead = (summary.cacheRead ?? 0) + r.cacheRead;
            summary.cacheWrite = (summary.cacheWrite ?? 0) + r.cacheWrite;
        }
        return summary;
    }

    /**
     * Per-model summary across the date range with tier breakdown. Powers the
     * detail table on the Token Usage page — one block per model, each with
     * its byTier counts.
     */
    async getSummaryByModel(
        query: TokenUsageQueryContract,
    ): Promise<BaseUsageContract[]> {
        const thresholds = await this._thresholds();
        const split = query.splitCredentials;
        const rows = await this._tuRows(
            query,
            thresholds,
            split ? { credentialId: '$attributes.tu.credentialId' } : {},
            split ? { credentialId: '$_id.credentialId' } : {},
        );
        return this._mergeTierRows(
            rows,
            thresholds,
            (r) => r.model,
            (base) => base,
        );
    }

    async getDailyUsage(
        query: TokenUsageQueryContract,
    ): Promise<DailyUsageResultContract[]> {
        const thresholds = await this._thresholds();
        const split = query.splitCredentials;
        const rows = await this._tuRows(
            query,
            thresholds,
            {
                ...(split && { credentialId: '$attributes.tu.credentialId' }),
                date: {
                    $dateToString: {
                        format: '%Y-%m-%d',
                        date: '$timestamp',
                        timezone: query.timezone || 'UTC',
                    },
                },
            },
            {
                date: '$_id.date',
                ...(split && { credentialId: '$_id.credentialId' }),
            },
        );

        const merged = this._mergeTierRows<DailyUsageResultContract>(
            rows,
            thresholds,
            (r) => `${r.date}|${r.model}`,
            (base, row) => ({ ...base, date: row.date! }),
        );
        merged.sort((a, b) =>
            a.date === b.date
                ? a.model.localeCompare(b.model)
                : a.date.localeCompare(b.date),
        );
        return merged;
    }

    async getModelCredentialPairs(
        query: TokenUsageQueryContract,
    ): Promise<Array<{ model: string; credentialId: string }>> {
        // Distinct (tu.model, tu.credentialId) the usage actually recorded — the
        // usage-derived attribution map. Grouping only; no tokens/pricing, so it
        // is cheap. Empty/absent credentialId (env/managed/legacy) is excluded so
        // those fall back to the config name-map / unattributed in the caller.
        return this.observabilityTelemetryModel
            .aggregate<{ model: string; credentialId: string }>([
                {
                    $match: {
                        ...this._tuMatch(query),
                        // A non-empty string. Same rows as `$nin: ['', null]`
                        // (tu.credentialId is always a string, '' when there
                        // is none), but a range the partial index
                        // `tu_cred_byok_v1` can prove, so the pairs come from
                        // the index instead of fetching every span of the
                        // month.
                        'attributes.tu.credentialId': { $gt: '' },
                    },
                },
                {
                    $group: {
                        _id: {
                            model: '$attributes.tu.model',
                            credentialId: '$attributes.tu.credentialId',
                        },
                    },
                },
                {
                    $project: {
                        _id: 0,
                        model: '$_id.model',
                        credentialId: '$_id.credentialId',
                    },
                },
            ] as any)
            .option({ maxTimeMS: MONGO_QUERY_MAX_TIME_MS })
            .read(ANALYTICS_READ_PREFERENCE)
            .exec();
    }

    async getUsageByPr(
        query: TokenUsageQueryContract,
    ): Promise<UsageByPrResultContract[]> {
        const thresholds = await this._thresholds();
        const rows = await this._tuRows(
            query,
            thresholds,
            { pr: '$attributes.prNumber' },
            { prNumber: '$_id.pr' },
            true,
        );

        const merged = this._mergeTierRows<UsageByPrResultContract>(
            rows,
            thresholds,
            (r) => `${r.prNumber}|${r.model}`,
            (base, row) => ({ ...base, prNumber: row.prNumber! }),
        );
        merged.sort((a, b) =>
            a.prNumber === b.prNumber
                ? a.model.localeCompare(b.model)
                : a.prNumber - b.prNumber,
        );
        return merged;
    }

    async getDailyUsageByPr(
        query: TokenUsageQueryContract,
    ): Promise<DailyUsageByPrResultContract[]> {
        const thresholds = await this._thresholds();
        const rows = await this._tuRows(
            query,
            thresholds,
            {
                prNumber: '$attributes.prNumber',
                date: {
                    $dateToString: {
                        format: '%Y-%m-%d',
                        date: '$timestamp',
                        timezone: query.timezone || 'UTC',
                    },
                },
            },
            { prNumber: '$_id.prNumber', date: '$_id.date' },
            true,
        );

        const merged = this._mergeTierRows<DailyUsageByPrResultContract>(
            rows,
            thresholds,
            (r) => `${r.prNumber}|${r.date}|${r.model}`,
            (base, row) => ({
                ...base,
                prNumber: row.prNumber!,
                date: row.date!,
            }),
        );
        merged.sort((a, b) => {
            if (a.prNumber !== b.prNumber) return a.prNumber - b.prNumber;
            if (a.date !== b.date) return a.date.localeCompare(b.date);
            return a.model.localeCompare(b.model);
        });
        return merged;
    }

    /**
     * Per review run. One run = one `correlationId` — the ambient
     * observability-context id every usage span of a job inherits (set by the
     * workflow consumer per webhook/job), so a PR reviewed twice shows two
     * rows. Restricted to spans that carry a prNumber (review work), matching
     * the by-PR view's population. `startedAt` (min span timestamp) orders
     * runs chronologically.
     */
    async getUsageByReview(
        query: TokenUsageQueryContract,
    ): Promise<UsageByReviewResultContract[]> {
        const thresholds = await this._thresholds();
        const rows = await this._tuRows(
            query,
            thresholds,
            { review: '$correlationId', pr: '$attributes.prNumber' },
            {
                review: '$_id.review',
                prNumber: '$_id.pr',
                startedAt: 1,
            },
            true,
            // `$gt: ''` = non-empty string; BSON type ordering also excludes
            // docs where correlationId is missing/null.
            { correlationId: { $gt: '' } },
            { startedAt: { $min: '$timestamp' } },
            REVIEW_ROWS_CAP,
        );

        const merged = this._mergeTierRows<UsageByReviewResultContract>(
            rows,
            thresholds,
            (r) => `${r.review}|${r.model}`,
            (base, row) => ({
                ...base,
                review: row.review!,
                prNumber: row.prNumber,
                startedAt:
                    row.startedAt instanceof Date
                        ? row.startedAt.toISOString()
                        : (row.startedAt as string | undefined),
            }),
        );
        merged.sort((a, b) => {
            const t = (a.startedAt ?? '').localeCompare(b.startedAt ?? '');
            return t !== 0 ? t : a.model.localeCompare(b.model);
        });
        return merged;
    }

    /**
     * The Kody Runtime's spend (docs/runtime/usage-report.md): its usage spans
     * (`attributes.tu.route = 'runtime'`, stamped by every Runtime call) by
     * Run (`attributes.runId`), agent, repository, environment, BYOK or not,
     * and model, split by tier bracket exactly as the Token Usage reads are,
     * so the same calls price the same here and there.
     */
    async getRuntimeUsage(
        query: RuntimeTokenUsageQueryContract,
    ): Promise<RuntimeUsageRowContract[]> {
        const thresholds = await this._thresholds();
        const dims = {
            runId: '$attributes.runId',
            agentName: '$attributes.agentName',
            task: '$attributes.task',
            // A dotted key (not indexable): read off the fetched span.
            runName: {
                $getField: { field: 'gen_ai.run.name', input: '$attributes' },
            },
            repositoryId: '$attributes.repositoryId',
            environmentId: '$attributes.environmentId',
            isByok: '$attributes.tu.isByok',
        };
        const rows = await this._tuRows(
            {
                organizationId: query.organizationId,
                start: query.start,
                end: query.end,
                byok: false,
                gatewayIds: query.gatewayIds ?? [],
            },
            thresholds,
            dims,
            Object.fromEntries(Object.keys(dims).map((k) => [k, `$_id.${k}`])),
            false,
            {
                'attributes.tu.route': 'runtime',
                ...(query.runIds
                    ? { 'attributes.runId': { $in: query.runIds } }
                    : {}),
            },
            {},
            RUNTIME_ROWS_CAP,
        );
        return this._mergeTierRows<RuntimeUsageRowContract>(
            rows,
            thresholds,
            (r) =>
                [
                    r.runId,
                    r.agentName,
                    r.task,
                    r.runName,
                    r.repositoryId,
                    r.environmentId,
                    r.isByok,
                    r.model,
                ].join('|'),
            (base, row) => ({
                ...base,
                ...(typeof row.runId === 'string' ? { runId: row.runId } : {}),
                ...(typeof row.agentName === 'string'
                    ? { agentName: row.agentName }
                    : {}),
                ...(typeof row.task === 'string' ? { task: row.task } : {}),
                ...(typeof row.runName === 'string'
                    ? { runName: row.runName }
                    : {}),
                ...(typeof row.repositoryId === 'string'
                    ? { repositoryId: row.repositoryId }
                    : {}),
                ...(typeof row.environmentId === 'string'
                    ? { environmentId: row.environmentId }
                    : {}),
                isByok: row.isByok === true,
            }),
        );
    }

    /**
     * Per process area (`attributes.tu.area`, stamped by deriveTu and the
     * backfill). Pre-backfill rows without an area land in 'other'.
     */
    async getUsageByArea(
        query: TokenUsageQueryContract,
    ): Promise<UsageByAreaResultContract[]> {
        const thresholds = await this._thresholds();
        const rows = await this._tuRows(
            query,
            thresholds,
            { area: { $ifNull: ['$attributes.tu.area', AREA_FALLBACK] } },
            { area: '$_id.area' },
        );

        const merged = this._mergeTierRows<UsageByAreaResultContract>(
            rows,
            thresholds,
            (r) => `${r.area}|${r.model}`,
            (base, row) => ({ ...base, area: row.area! }),
        );
        merged.sort((a, b) =>
            a.area === b.area
                ? a.model.localeCompare(b.model)
                : a.area!.localeCompare(b.area!),
        );
        return merged;
    }

    /**
     * Single-pass overview: summary + byModel + daily + byPr + dailyByPr in ONE
     * covered aggregation via `$facet`. The org+timestamp+flag scan happens once
     * instead of ~4 separate covered scans (the screen fires summary=2 + daily +
     * by-pr in parallel) — which both cuts wall time and removes the concurrent
     * scan load that caused the prod OOM.
     *
     * A `$project` of ONLY index-covered fields sits before `$facet`: `$facet`
     * is a blocking stage, so without it the `$match` would FETCH full docs to
     * feed the sub-pipelines, defeating the covering. Projecting the tu fields
     * (all in `tu_cover_*`) keeps the scan index-only (docsExamined=0).
     *
     * Numbers are identical to the standalone endpoints — same group math, same
     * baked tier — proven by the golden test.
     */
    async getUsageOverview(query: TokenUsageQueryContract): Promise<{
        summary: UsageSummaryContract;
        byModel: BaseUsageContract[];
        daily: DailyUsageResultContract[];
        byPr: UsageByPrResultContract[];
        byArea: UsageByAreaResultContract[];
        byTaskArea: UsageByTaskAreaResultContract[];
        byTaskModelSpan: UsageByTaskModelSpanContract[];
    }> {
        const thresholds = await this._thresholds();
        const distinct = this._distinctThresholds(thresholds);
        // Project only index fields → $facet works on a lean covered stream.
        // Tier is derived here (from the catalog thresholds) instead of read
        // from a baked field, so it can't drift when pricing tiers change.
        const split = query.splitCredentials;
        const projectTu = {
            $project: {
                _id: 0,
                model: '$attributes.tu.model',
                tier: this._bracketExpr(distinct),
                ...(split && { credentialId: '$attributes.tu.credentialId' }),
                quote: '$attributes.kodusReceipt.pricing',
                billed: '$attributes.kodusAmountUsd',
                ...(split && {
                    legacyMicros: legacyMicrosExpr(),
                    catalogVersion: catalogVersionExpr,
                }),
                pr: '$attributes.prNumber',
                area: { $ifNull: ['$attributes.tu.area', AREA_FALLBACK] },
                task: taskExpr({
                    $ifNull: ['$attributes.tu.area', AREA_FALLBACK],
                }),
                date: {
                    $dateToString: {
                        format: '%Y-%m-%d',
                        date: '$timestamp',
                        timezone: query.timezone || 'UTC',
                    },
                },
                // Raw event time — carried through so a single facet can take
                // its min/max per task×model. It's the SAME covered field `date`
                // is derived from, so projecting it adds no index cost.
                ts: '$timestamp',
                input: '$attributes.tu.input',
                output: '$attributes.tu.output',
                total: '$attributes.tu.total',
                reasoning: '$attributes.tu.reasoning',
                cacheRead: '$attributes.tu.cacheRead',
                cacheWrite: '$attributes.tu.cacheWrite',
            },
        };
        const acc = {
            input: { $sum: '$input' },
            output: { $sum: '$output' },
            total: { $sum: '$total' },
            outputReasoning: { $sum: '$reasoning' },
            cacheRead: { $sum: '$cacheRead' },
            cacheWrite: { $sum: '$cacheWrite' },
        };
        const groupProject = (
            groupById: Record<string, any>,
            projectExtras: Record<string, any>,
        ) => [
            {
                $group: {
                    _id: {
                        model: '$model',
                        tier: '$tier',
                        quote: '$quote',
                        priced: { $gt: ['$billed', -1] },
                        excessCache: {
                            $gt: [
                                { $add: ['$cacheRead', '$cacheWrite'] },
                                '$input',
                            ],
                        },
                        ...(split && {
                            credentialId: '$credentialId',
                            catalogVersion: '$catalogVersion',
                        }),
                        ...groupById,
                    },
                    billed: { $sum: '$billed' },
                    ...(split && { legacyMicros: { $sum: '$legacyMicros' } }),
                    ...acc,
                },
            },
            {
                $project: {
                    ...(split && {
                        credentialId: '$_id.credentialId',
                        catalogVersion: '$_id.catalogVersion',
                    }),
                    ...projectExtras,
                    _id: 0,
                    model: '$_id.model',
                    quote: '$_id.quote',
                    legacyMicros: 1,
                    billed: { $cond: ['$_id.priced', '$billed', '$$REMOVE'] },
                    tier: '$_id.tier',
                    input: 1,
                    output: 1,
                    total: 1,
                    outputReasoning: 1,
                    cacheRead: 1,
                    cacheWrite: 1,
                },
            },
        ];
        // PR facets drop projected rows without a prNumber (matches the
        // standalone getUsageByPr/getDailyUsageByPr prOnly filter).
        const prPresent = { $match: { pr: { $exists: true, $ne: null } } };

        const pipeline = [
            { $match: this._tuMatch(query) },
            ...(split ? journalStages(query, this._tuMatch(query)) : []),
            projectTu,
            {
                $facet: {
                    byModel: groupProject({}, {}),
                    daily: groupProject(
                        { date: '$date' },
                        { date: '$_id.date' },
                    ),
                    byPr: [
                        prPresent,
                        ...groupProject({ pr: '$pr' }, { prNumber: '$_id.pr' }),
                    ],
                    byArea: groupProject(
                        { area: '$area' },
                        { area: '$_id.area' },
                    ),
                    // task × area cross — powers the per-task section that
                    // drills into the areas each task fanned out over.
                    byTaskArea: groupProject(
                        { task: '$task', area: '$area' },
                        { task: '$_id.task', area: '$_id.area' },
                    ),
                    // First/last event time per task × model. No token math —
                    // just the min/max window so the per-task view can show
                    // which model ran a task and WHEN (a mid-period switch reads
                    // as two windows). `ts` is covered (see projectTu).
                    taskModelSpan: [
                        {
                            $group: {
                                _id: { task: '$task', model: '$model' },
                                firstAt: { $min: '$ts' },
                                lastAt: { $max: '$ts' },
                            },
                        },
                        {
                            $project: {
                                _id: 0,
                                task: '$_id.task',
                                model: '$_id.model',
                                firstAt: 1,
                                lastAt: 1,
                            },
                        },
                    ],
                },
            },
        ];

        const [facet] = await this.observabilityTelemetryModel
            .aggregate<{
                byModel: RawAggRow[];
                daily: RawAggRow[];
                byPr: RawAggRow[];
                byArea: RawAggRow[];
                byTaskArea: RawAggRow[];
                taskModelSpan: RawSpanRow[];
            }>(pipeline)
            .option({ maxTimeMS: MONGO_QUERY_MAX_TIME_MS })
            .read(ANALYTICS_READ_PREFERENCE)
            .exec();

        const rows = facet ?? {
            byModel: [],
            daily: [],
            byPr: [],
            byArea: [],
            byTaskArea: [],
            taskModelSpan: [],
        };
        // `thresholds` fetched above drives both the tier derivation and the
        // byTier merge — same source, no drift. Brackets → per-model tiers.
        const gateway = gatewayCredentials(rows.byModel, query);
        for (const facetRows of [
            rows.byModel,
            rows.daily,
            rows.byPr,
            rows.byArea ?? [],
            rows.byTaskArea ?? [],
        ]) {
            if (split) {
                applyLegacyQuotes(facetRows, gateway);
                // Only the model summary needs credential IDs downstream.
                if (facetRows !== rows.byModel)
                    for (const row of facetRows) delete row.credentialId;
            }
            this._withTiers(facetRows, thresholds, distinct);
        }

        const byModel = this._mergeTierRows(
            rows.byModel,
            thresholds,
            (r) => r.model,
            (base) => base,
        );

        const summary: UsageSummaryContract = {
            model: '',
            input: 0,
            output: 0,
            total: 0,
            outputReasoning: 0,
            cacheRead: 0,
            cacheWrite: 0,
        };
        for (const r of rows.byModel) {
            summary.input += r.input;
            summary.output += r.output;
            summary.total += r.total;
            summary.outputReasoning += r.outputReasoning;
            summary.cacheRead = (summary.cacheRead ?? 0) + r.cacheRead;
            summary.cacheWrite = (summary.cacheWrite ?? 0) + r.cacheWrite;
        }

        const daily = this._mergeTierRows<DailyUsageResultContract>(
            rows.daily,
            thresholds,
            (r) => `${r.date}|${r.model}`,
            (base, row) => ({ ...base, date: row.date! }),
        ).sort((a, b) =>
            a.date === b.date
                ? a.model.localeCompare(b.model)
                : a.date.localeCompare(b.date),
        );

        const byPr = this._mergeTierRows<UsageByPrResultContract>(
            rows.byPr,
            thresholds,
            (r) => `${r.prNumber}|${r.model}`,
            (base, row) => ({ ...base, prNumber: row.prNumber! }),
        ).sort((a, b) =>
            a.prNumber === b.prNumber
                ? a.model.localeCompare(b.model)
                : a.prNumber - b.prNumber,
        );

        const byArea = this._mergeTierRows<UsageByAreaResultContract>(
            rows.byArea ?? [],
            thresholds,
            (r) => `${r.area}|${r.model}`,
            (base, row) => ({ ...base, area: row.area! }),
        ).sort((a, b) =>
            a.area === b.area
                ? a.model.localeCompare(b.model)
                : a.area.localeCompare(b.area),
        );

        const byTaskArea = this._mergeTierRows<UsageByTaskAreaResultContract>(
            rows.byTaskArea ?? [],
            thresholds,
            (r) => `${r.task}|${r.area}|${r.model}`,
            (base, row) => ({ ...base, task: row.task!, area: row.area! }),
        ).sort((a, b) =>
            a.task === b.task
                ? a.area === b.area
                    ? a.model.localeCompare(b.model)
                    : a.area.localeCompare(b.area)
                : a.task.localeCompare(b.task),
        );

        const iso = (v: Date | string): string =>
            v instanceof Date ? v.toISOString() : String(v);
        const byTaskModelSpan: UsageByTaskModelSpanContract[] = (
            rows.taskModelSpan ?? []
        ).map((r) => ({
            task: r.task,
            model: r.model,
            firstAt: iso(r.firstAt),
            lastAt: iso(r.lastAt),
        }));

        return {
            summary,
            byModel,
            daily,
            byPr,
            byArea,
            byTaskArea,
            byTaskModelSpan,
        };
    }
}

function emptyTier(): TierUsage {
    return {
        input: 0,
        output: 0,
        total: 0,
        outputReasoning: 0,
        cacheRead: 0,
        cacheWrite: 0,
    };
}

function addTier(target: TierUsage, src: TierUsage): void {
    target.input += src.input;
    target.output += src.output;
    target.total += src.total;
    target.outputReasoning += src.outputReasoning;
    target.cacheRead += src.cacheRead;
    target.cacheWrite += src.cacheWrite;
}

// Components use the recorded tariff. The total is rounded per span by
// the same calculator as the wallet, before any date or model grouping.
function servingCost(row: RawAggRow): CostBreakdown | undefined {
    const p = row.quote;
    // Unpriced journal entries carry an explicit zero, with no unit rate.
    if (!p)
        return row.billed === undefined && !row.missingTariff
            ? undefined
            : {
                  input: 0,
                  output: 0,
                  cacheRead: 0,
                  cacheWrite: 0,
                  total: row.billed ?? 0,
              };
    const input =
        (Math.max(0, row.input - row.cacheRead - row.cacheWrite) *
            p.inputPerMillion) /
        1e6;
    const output = (row.output * p.outputPerMillion) / 1e6;
    const cacheRead =
        (row.cacheRead * (p.cacheReadPerMillion ?? p.inputPerMillion)) / 1e6;
    const cacheWrite =
        (row.cacheWrite * (p.cacheWritePerMillion ?? p.inputPerMillion)) / 1e6;
    return {
        input,
        output,
        cacheRead,
        cacheWrite,
        total: row.billed ?? input + output + cacheRead + cacheWrite,
    };
}

const fireworksPrefix = 'fireworks/accounts/fireworks/models/';

// Match on the ledger's unique spanId index. A journal entry survives a
// removed key and can reflect a different tariff if the sweep ran late.
// Never replace a receipt, or use another tenant's debit.
function journalStages(
    query: TokenUsageQueryContract,
    match: Record<string, unknown>,
) {
    if (
        query.models &&
        !query.models.split(',').some((id) => id.startsWith(fireworksPrefix))
    )
        return [];
    const legacy = {
        $and: [
            {
                $not: [
                    { $ifNull: ['$attributes.kodusReceipt.pricing', false] },
                ],
            },
            {
                $eq: [
                    {
                        $indexOfBytes: [
                            '$attributes.tu.model',
                            fireworksPrefix,
                        ],
                    },
                    0,
                ],
            },
        ],
    };
    // Runtime buckets need attributes such as runId and the dotted run name.
    const runtime = match['attributes.tu.route'] === 'runtime';
    const projection = runtime
        ? { $project: { _id: 1, timestamp: 1, attributes: 1 } }
        : // Keep the cursor covered before the lookup. A $set alone can make
          // Mongo fetch the entire telemetry document for every BYOK call.
          {
              $project: {
                  '_id': 1,
                  'timestamp': 1,
                  'correlationId': 1,
                  'attributes.prNumber': 1,
                  'attributes.tu.model': 1,
                  'attributes.tu.credentialId': 1,
                  'attributes.tu.area': 1,
                  'attributes.tu.route': 1,
                  'attributes.tu.input': 1,
                  'attributes.tu.output': 1,
                  'attributes.tu.total': 1,
                  'attributes.tu.reasoning': 1,
                  'attributes.tu.cacheRead': 1,
                  'attributes.tu.cacheWrite': 1,
                  'attributes.kodusReceipt.pricing': 1,
                  'attributes.kodusAmountUsd': 1,
              },
          };
    // One read on one replica. The branches are disjoint and both honor
    // the same tenant, date, repository and review filters. Only legacy
    // Fireworks spans enter the join, always with an actual span ID.
    return [
        projection,
        { $set: { legacy } },
        { $match: { legacy: false } },
        {
            $unionWith: {
                coll: 'observability_telemetry',
                pipeline: [
                    // Narrow the second index scan before projecting token fields.
                    {
                        $match: {
                            $and: [
                                match,
                                {
                                    'attributes.tu.model': {
                                        $gte: 'fireworks/accounts/fireworks/models/',
                                        $lt: 'fireworks/accounts/fireworks/models0',
                                    },
                                },
                            ],
                        },
                    },
                    projection,
                    { $set: { legacy } },
                    { $match: { legacy: true } },
                    { $set: { legacySpanId: { $toString: '$_id' } } },
                    {
                        $lookup: {
                            from: 'kodus_credit_charges',
                            localField: 'legacySpanId',
                            foreignField: 'spanId',
                            as: 'debits',
                        },
                    },
                    {
                        $set: {
                            legacyDebit: {
                                $cond: [
                                    {
                                        $eq: [
                                            {
                                                $first: '$debits.organizationId',
                                            },
                                            { $literal: query.organizationId },
                                        ],
                                    },
                                    { $first: '$debits' },
                                    '$$REMOVE',
                                ],
                            },
                        },
                    },
                    // A removed credential can have no debit or receipt
                    // anywhere in the requested window. Only then read the
                    // original provider tag, which is a literal dotted key.
                    {
                        $set: {
                            sourceId: {
                                $cond: [
                                    {
                                        $or: [
                                            {
                                                $ne: [
                                                    {
                                                        $ifNull: [
                                                            '$legacyDebit.amountUsd',
                                                            null,
                                                        ],
                                                    },
                                                    null,
                                                ],
                                            },
                                            {
                                                $in: [
                                                    '$attributes.tu.credentialId',
                                                    {
                                                        $literal:
                                                            query.gatewayIds ??
                                                            [],
                                                    },
                                                ],
                                            },
                                        ],
                                    },
                                    [],
                                    '$_id',
                                ],
                            },
                        },
                    },
                    {
                        $lookup: {
                            from: 'observability_telemetry',
                            localField: 'sourceId',
                            foreignField: '_id',
                            as: 'source',
                        },
                    },
                    {
                        $set: {
                            legacyKodus: {
                                $regexMatch: {
                                    input: {
                                        $ifNull: [
                                            {
                                                $getField: {
                                                    field: 'gen_ai.response.model',
                                                    input: {
                                                        $first: '$source.attributes',
                                                    },
                                                },
                                            },
                                            '',
                                        ],
                                    },
                                    regex: '^kodus:',
                                },
                            },
                        },
                    },
                    {
                        $set: {
                            'attributes.kodusAmountUsd': {
                                $ifNull: [
                                    '$legacyDebit.amountUsd',
                                    '$attributes.kodusAmountUsd',
                                    {
                                        $cond: [
                                            '$legacyKodus',
                                            {
                                                $divide: [
                                                    legacyMicrosExpr(),
                                                    1e6,
                                                ],
                                            },
                                            '$$REMOVE',
                                        ],
                                    },
                                ],
                            },
                        },
                    },
                ],
            },
        },
    ];
}

// Fireworks catalog at 1cd0754c0, before f1762dd7a retired three models.
// Only estimate by event time when no catalog version was journaled.
const catalogVersionExpr = {
    $cond: [
        { $eq: ['$legacyDebit.status', 'unpriced'] },
        'unpriced',
        {
            $ifNull: [
                '$legacyDebit.pricingAsOf',
                {
                    $cond: [
                        {
                            $lt: [
                                '$timestamp',
                                new Date('2026-11-06T18:30:06Z'),
                            ],
                        },
                        '2026-09-09',
                        null,
                    ],
                },
            ],
        },
    ],
};
const previousRates = new Map<string, NonNullable<RawAggRow['quote']>>();
for (const [suffix, inputPerMillion, outputPerMillion, cacheReadPerMillion] of [
    ['deepseek-v4-flash-0731', 0.22, 0.66, 0.007],
    ['deepseek-v4p1-flash', 0.22, 0.66, 0.007],
    ['deepseek-v4-pro-0813', 1.32, 3.96, 0.044],
    ['kimi-k2p7-code', 0.95, 4, 0.19],
    ['glm-5p2', 1.4, 4.4, 0.14],
    ['glm-5p3-flash', 0.15, 0.5, 0.03],
] as const) {
    previousRates.set('fireworks/accounts/fireworks/models/' + suffix, {
        inputPerMillion,
        outputPerMillion,
        cacheReadPerMillion,
    });
}

// Freeze the replacement IDs too. A future alias change must not reprice
// a journal entry or change the rates displayed beside its recorded total.
const novemberFlash = {
    inputPerMillion: 0.3,
    outputPerMillion: 1.2,
    cacheReadPerMillion: 0.006,
};
const novemberGlm = {
    inputPerMillion: 1.4,
    outputPerMillion: 4.4,
    cacheReadPerMillion: 0.26,
};
const novemberRates = new Map([
    [fireworksPrefix + 'deepseek-v4p1-flash', novemberFlash],
    [fireworksPrefix + 'deepseek-v4-flash-0731', novemberFlash],
    [fireworksPrefix + 'deepseek-v4-pro-0813', novemberFlash],
    [fireworksPrefix + 'glm-5p3', novemberGlm],
    [fireworksPrefix + 'glm-5p2', novemberGlm],
    [fireworksPrefix + 'kimi-k2p7-code', novemberGlm],
    [
        fireworksPrefix + 'glm-5p3-flash',
        {
            inputPerMillion: 0.15,
            outputPerMillion: 0.5,
            cacheReadPerMillion: 0.03,
        },
    ],
]);
const journalRates = new Map([
    ['2026-09-09', previousRates],
    ['2026-11-03', novemberRates],
]);

// Compute a candidate debit before grouping. Only a matching credential
// (possibly proven by a later receipt in the same window) may use it.
function legacyMicrosExpr() {
    const aliases = new Map<string, string[]>();
    for (const [old, current] of RETIRED_KODUS_MODELS) {
        const ids = aliases.get(current);
        if (ids) ids.push(old);
        else aliases.set(current, [old]);
    }
    const input = { $ifNull: ['$attributes.tu.input', 0] };
    const read = { $ifNull: ['$attributes.tu.cacheRead', 0] };
    const write = { $ifNull: ['$attributes.tu.cacheWrite', 0] };
    const output = { $ifNull: ['$attributes.tu.output', 0] };
    const uncached = {
        $max: [0, { $subtract: [input, { $add: [read, write] }] }],
    };
    return {
        $switch: {
            branches: [
                ...Array.from(previousRates, ([id, p]) => ({
                    p,
                    condition: {
                        $and: [
                            { $eq: [catalogVersionExpr, '2026-09-09'] },
                            { $eq: ['$attributes.tu.model', id] },
                        ],
                    },
                })),
                ...KODUS_CATALOG.map(({ id, pricing }) => ({
                    p: pricing!,
                    condition: {
                        $in: [
                            '$attributes.tu.model',
                            [id, ...(aliases.get(id) ?? [])],
                        ],
                    },
                })),
            ].map(({ p, condition }) => {
                // Preserve the summation order in kodusUsageCostUsd at half ties.
                const micros = {
                    $add: [
                        { $multiply: [uncached, p.inputPerMillion] },
                        {
                            $multiply: [
                                read,
                                p.cacheReadPerMillion ?? p.inputPerMillion,
                            ],
                        },
                        {
                            $multiply: [
                                write,
                                p.cacheWritePerMillion ?? p.inputPerMillion,
                            ],
                        },
                        { $multiply: [output, p.outputPerMillion] },
                    ],
                };
                // Match kodusUsageCostUsd's conversion through USD before
                // half-up rounding. Direct micros differ at binary half ties.
                const walletMicros = {
                    $multiply: [{ $divide: [micros, 1e6] }, 1e6],
                };
                return {
                    case: condition,
                    then: { $floor: { $add: [walletMicros, 0.5] } },
                };
            }),
            default: 0,
        },
    };
}

function gatewayCredentials(rows: RawAggRow[], query: TokenUsageQueryContract) {
    const ids = new Set(query.gatewayIds);
    for (const row of rows)
        if ((row.quote || row.billed !== undefined) && row.credentialId)
            ids.add(row.credentialId);
    return ids;
}

function applyLegacyQuotes(rows: RawAggRow[], gateway: Set<string>) {
    for (const row of rows) {
        if (
            row.quote ||
            (row.billed === undefined &&
                (!row.credentialId || !gateway.has(row.credentialId))) ||
            !row.model.startsWith(fireworksPrefix)
        )
            continue;
        const pricing = row.catalogVersion
            ? journalRates.get(row.catalogVersion)?.get(row.model)
            : kodusModelPricing(row.model);
        if (!pricing) {
            // A confirmed gateway call with no tariff must never be repriced
            // as a customer key. Retain its known debit and flag the gap.
            row.missingTariff = true;
            continue;
        }
        row.quote = pricing;
        if (row.legacyMicros !== undefined)
            row.billed ??= row.legacyMicros / 1e6;
    }
}
