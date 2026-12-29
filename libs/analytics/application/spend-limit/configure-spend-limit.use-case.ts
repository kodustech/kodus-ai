import { Injectable } from '@nestjs/common';

import { OrganizationAndTeamData } from '@libs/core/infrastructure/config/types/general/organizationAndTeamData';

import {
    SpendLimitConfigError,
    SpendLimitPriceabilityError,
} from '@libs/analytics/domain/spend-limit/spend-limit.errors';
import {
    SpendLimitConfig,
    SpendLimitScope,
} from '@libs/analytics/domain/spend-limit/spend-limit.types';
import { ManualPricingOverrides } from '@libs/analytics/domain/token-usage/types/pricing.types';

import { SpendLimitConfigService } from './spend-limit-config.service';

export interface ConfigureSpendLimitInput {
    organizationAndTeamData: OrganizationAndTeamData;
    enabled: boolean;
    monthlyLimitUsd: number;
    /** Preferred budget readout scope (readout only — never blocks). */
    scope?: SpendLimitScope;
    /** Org-entered per-model price overrides (per-token US$). */
    modelPricing?: ManualPricingOverrides;
    /**
     * Models to price-check before enabling — typically BYOK main + fallback
     * plus per-repo/directory overrides (see `collectByokModels`). Ignored
     * when disabling.
     */
    models?: string[];
    gatewayOnly?: ReadonlySet<string>;
}

/**
 * Configure an organization's monthly spend limit.
 *
 * Enabling is gated on priceability: every configured model must resolve to a
 * price (catalog or manual override), because a limit can't be enforced for
 * spend it can't measure. Per-period alert state is preserved across edits so
 * a limit change doesn't replay already-sent notifications.
 */
@Injectable()
export class ConfigureSpendLimitUseCase {
    constructor(private readonly configService: SpendLimitConfigService) {}

    async execute(input: ConfigureSpendLimitInput): Promise<SpendLimitConfig> {
        if (input.enabled) {
            if (!(input.monthlyLimitUsd > 0)) {
                throw new SpendLimitConfigError(
                    'A positive monthly limit is required to enable spend alerts.',
                );
            }

            const { priceable, unpriceable } =
                await this.configService.checkPriceability(
                    input.models ?? [],
                    input.modelPricing,
                );
            if (!priceable) {
                throw new SpendLimitPriceabilityError(unpriceable);
            }
        }

        const existing = await this.configService.getConfig(
            input.organizationAndTeamData,
        );

        // Historical customer-key usage still needs its manual price after a
        // switch to Kodus. A budget edit cannot overwrite that hidden price.
        const locked = input.gatewayOnly;
        const modelPricing =
            input.modelPricing && locked?.size
                ? Object.fromEntries([
                      ...Object.entries(input.modelPricing).filter(
                          ([id]) => !locked.has(id),
                      ),
                      ...Object.entries(existing?.modelPricing ?? {}).filter(
                          ([id]) => locked.has(id),
                      ),
                  ])
                : (input.modelPricing ?? existing?.modelPricing);
        const config: SpendLimitConfig = {
            enabled: input.enabled,
            monthlyLimitUsd: input.monthlyLimitUsd,
            // Readout-only preference — persisted so the UI remembers it; it
            // never changes the alert-only behavior.
            scope: input.scope ?? existing?.scope,
            modelPricing,
            thresholdsSent: existing?.thresholdsSent,
            finalNoticeSent: existing?.finalNoticeSent,
        };

        await this.configService.saveConfig(
            input.organizationAndTeamData,
            config,
        );

        return config;
    }
}
