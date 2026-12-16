import { legacyRoutes, legacyKodusModels } from './legacy-kodus-usage';
import { Inject, Injectable } from '@nestjs/common';

import {
    ITokenUsageService,
    TOKEN_USAGE_SERVICE_TOKEN,
} from '@libs/analytics/domain/token-usage/contracts/tokenUsage.service.contract';
import { TokenUsageBreakdown } from '@libs/analytics/domain/token-usage/types/tokenUsage.types';
import { ManualPricingOverrides } from '@libs/analytics/domain/token-usage/types/pricing.types';
import { buildSpendLimitStatus } from '@libs/analytics/domain/spend-limit/spend-limit-status';
import {
    ModelSpend,
    MonthlySpendResult,
    RunRateProjection,
    SpendLimitEvaluation,
    UNATTRIBUTED_CREDENTIAL,
} from '@libs/analytics/domain/spend-limit/spend-limit.types';
import { BYOKConfig, isByokConfig } from '@libs/llm/byok-config';

import { CostUsageRow, ModelCostCalculator } from './model-cost-calculator';

/**
 * Month-to-date BYOK spend tracker.
 *
 * Spend is computed live on every call — current usage priced at current
 * catalog rates, never snapshotted. Switching models or a catalog price
 * change therefore re-bases the whole month's figure, which is the intended
 * "always most up to date" behavior for the spend-alert feature.
 *
 * `getStatus` is the seam shared by the alert cron and a future blocking gate
 * (see SpendLimitEvaluation). This service only *computes* — it never sends
 * notifications or blocks.
 */
@Injectable()
export class MonthlySpendUseCase {
    constructor(
        @Inject(TOKEN_USAGE_SERVICE_TOKEN)
        private readonly tokenUsageService: ITokenUsageService,
        private readonly modelCostCalculator: ModelCostCalculator,
    ) {}

    async getMonthToDateSpend(
        organizationId: string,
        now: Date = new Date(),
        overrides?: ManualPricingOverrides,
        // The org's v2 BYOK config is passed IN by the caller (the config
        // service already reads it) rather than fetched here — keeping this
        // use-case free of config/org-parameter concerns. Absent / non-v2 ⇒
        // every model rolls up to the `unattributed` credential bucket.
        byokConfig?: BYOKConfig | null,
    ): Promise<MonthlySpendResult> {
        const { start, end, periodKey, monthMs } = this.getMonthRange(now);

        const rows = await this.tokenUsageService.getDailyUsage({
            organizationId,
            start,
            end,
            byok: true,
            splitCredentials: true,
        });

        const routes = legacyRoutes(byokConfig);
        const configured = new Map<string, string>();
        if (isByokConfig(byokConfig))
            for (const slot of byokConfig.models ?? []) {
                const model = slot.model?.trim();
                if (!model) continue;
                const previous = configured.get(model);
                configured.set(
                    model,
                    previous && previous !== slot.credentialId
                        ? UNATTRIBUTED_CREDENTIAL
                        : slot.credentialId,
                );
            }
        // Never infer the owner of old calls from a later receipt. Preserve even
        // retired credential IDs until both totals have been computed.
        const groups = new Map<string, typeof rows>();
        for (const row of rows) {
            const id = row.credentialId || '';
            const group = groups.get(id) ?? [];
            group.push(row);
            groups.set(id, group);
        }
        if (!groups.size) groups.set('', []);
        const totals = new Map<string, ModelSpend>();
        const credentials = new Map<string, number>();
        for (const [id, group] of groups) {
            const legacy = legacyKodusModels(
                routes,
                group
                    .filter((r) => !r.kodusCost && id)
                    .map((r) => ({ model: r.model, credentialId: id })),
            );
            const priced = await this.modelCostCalculator.spendByModel(
                group,
                overrides,
                legacy,
            );
            for (const price of priced) {
                const { model, spentUsd, kodusSpentUsd } = price;
                const owner =
                    id || configured.get(model) || UNATTRIBUTED_CREDENTIAL;
                credentials.set(
                    owner,
                    (credentials.get(owner) ?? 0) + spentUsd,
                );
                const total = totals.get(model) ?? { model, spentUsd: 0 };
                total.spentUsd += spentUsd;
                if (kodusSpentUsd !== undefined)
                    total.kodusSpentUsd =
                        (total.kodusSpentUsd ?? 0) + kodusSpentUsd;
                totals.set(model, total);
            }
        }
        const byModel = [...totals.values()];
        const spentUsd = this.roundToCents(
            byModel.reduce((sum, m) => sum + m.spentUsd, 0),
        );

        return {
            organizationId,
            periodKey,
            spentUsd,
            tokenUsage: this.aggregateTokenUsage(rows),
            byModel,
            byCredential: [...credentials].map(([credentialId, sum]) => ({
                credentialId,
                spentUsd: this.roundToCents(sum),
            })),
            runRate: this.computeRunRate(spentUsd, now, start, monthMs),
        };
    }

    /**
     * Extrapolate month-to-date spend to a full month at the current pace:
     * `projectedMonthlyUsd = spentUsd / elapsedFraction`. A readout only — it
     * never gates anything (budget stays alert-only). Projects 0 while no month
     * time has elapsed (first instant of the month) to avoid a divide-by-zero.
     */
    private computeRunRate(
        spentUsd: number,
        now: Date,
        start: Date,
        monthMs: number,
    ): RunRateProjection {
        const elapsedMs = now.getTime() - start.getTime();
        const elapsedFraction = monthMs > 0 ? elapsedMs / monthMs : 0;
        const projectedMonthlyUsd =
            elapsedFraction > 0
                ? this.roundToCents(spentUsd / elapsedFraction)
                : 0;
        return { projectedMonthlyUsd, elapsedFraction };
    }

    /**
     * Evaluate month-to-date spend against a monthly limit. The limit is
     * supplied by the caller (it lives in org config, wired in a later phase)
     * to keep this service free of config concerns.
     */
    async getStatus(
        organizationId: string,
        limitUsd: number,
        now: Date = new Date(),
        overrides?: ManualPricingOverrides,
        byokConfig?: BYOKConfig | null,
    ): Promise<SpendLimitEvaluation> {
        const spend = await this.getMonthToDateSpend(
            organizationId,
            now,
            overrides,
            byokConfig,
        );
        const status = buildSpendLimitStatus(spend.spentUsd, limitUsd);

        return {
            ...status,
            organizationId,
            periodKey: spend.periodKey,
            byModel: spend.byModel,
            byCredential: spend.byCredential,
            runRate: spend.runRate,
        };
    }

    /** First instant of the current UTC month through `now` (month-to-date). */
    private getMonthRange(now: Date): {
        start: Date;
        end: Date;
        periodKey: string;
        /** Length of the whole calendar month in ms (drives the run-rate). */
        monthMs: number;
    } {
        const year = now.getUTCFullYear();
        const month = now.getUTCMonth();
        const start = new Date(Date.UTC(year, month, 1, 0, 0, 0, 0));
        // First instant of the NEXT month — Date.UTC rolls month 12 → next year.
        const nextMonthStart = new Date(
            Date.UTC(year, month + 1, 1, 0, 0, 0, 0),
        );
        const periodKey = `${year}-${String(month + 1).padStart(2, '0')}`;
        return {
            start,
            end: now,
            periodKey,
            monthMs: nextMonthStart.getTime() - start.getTime(),
        };
    }

    private aggregateTokenUsage(rows: CostUsageRow[]): TokenUsageBreakdown {
        const totals: TokenUsageBreakdown = {
            inputTokens: 0,
            outputTokens: 0,
            reasoningTokens: 0,
            totalTokens: 0,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
        };

        for (const row of rows) {
            totals.inputTokens += row.input;
            totals.outputTokens += row.output;
            totals.reasoningTokens += row.outputReasoning;
            totals.cacheReadTokens =
                (totals.cacheReadTokens ?? 0) + (row.cacheRead ?? 0);
            totals.cacheWriteTokens =
                (totals.cacheWriteTokens ?? 0) + (row.cacheWrite ?? 0);
        }

        // outputTokens already includes reasoningTokens for every provider we
        // ship, so total is input + output to avoid double-counting.
        totals.totalTokens = totals.inputTokens + totals.outputTokens;
        return totals;
    }

    private roundToCents(value: number): number {
        return Math.round(value * 100) / 100;
    }
}
