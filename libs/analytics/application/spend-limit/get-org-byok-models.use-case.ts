import { endpointsByModel } from '@libs/analytics/domain/token-usage/model-endpoint';
import { isByokConfig } from '@libs/llm/byok-config';
import { offerings } from '@libs/llm/providers/kodus/routes';
import { kodusModelPricing } from '@libs/llm/providers/kodus/catalog';
import { Inject, Injectable } from '@nestjs/common';

import { OrganizationParametersKey } from '@libs/core/domain/enums';
import { ParametersKey } from '@libs/core/domain/enums/parameters-key.enum';
import { OrganizationAndTeamData } from '@libs/core/infrastructure/config/types/general/organizationAndTeamData';
import {
    IOrganizationParametersService,
    ORGANIZATION_PARAMETERS_SERVICE_TOKEN,
} from '@libs/organization/domain/organizationParameters/contracts/organizationParameters.service.contract';
import {
    IParametersService,
    PARAMETERS_SERVICE_TOKEN,
} from '@libs/organization/domain/parameters/contracts/parameters.service.contract';

import {
    collectByokModels,
    extractByokModelsFromConfig,
} from './collect-byok-models';

/**
 * Every distinct BYOK model an organization could run: the BYOK `main` /
 * `fallback` models plus any per-repository / per-directory `byokModel`
 * overrides in the code-review config. This is the set the spend-limit
 * enablement gate must be able to price. Best-effort — a failed/absent lookup
 * just contributes nothing rather than failing the whole sweep.
 */
@Injectable()
export class GetOrgByokModelsUseCase {
    constructor(
        @Inject(ORGANIZATION_PARAMETERS_SERVICE_TOKEN)
        private readonly organizationParametersService: IOrganizationParametersService,
        @Inject(PARAMETERS_SERVICE_TOKEN)
        private readonly parametersService: IParametersService,
    ) {}

    async execute(
        organizationAndTeamData: OrganizationAndTeamData,
    ): Promise<string[]> {
        return (await this.pricingScope(organizationAndTeamData)).models;
    }

    async pricingScope(organizationAndTeamData: OrganizationAndTeamData) {
        const byokConfig = await this.organizationParametersService
            .findByKey(
                OrganizationParametersKey.BYOK_CONFIG,
                organizationAndTeamData,
            )
            .then((p) => p?.configValue ?? null)
            .catch(() => null);

        const codeReviewConfig = await this.parametersService
            .findByKey(
                ParametersKey.CODE_REVIEW_CONFIG,
                organizationAndTeamData,
            )
            .then((p) => p?.configValue ?? null)
            .catch(() => null);

        const gateway = new Set<string>();
        const customer = new Set<string>();
        if (isByokConfig(byokConfig)) {
            const keys = new Set(
                (byokConfig.credentials ?? [])
                    .filter((c) => c.provider === 'kodus')
                    .map((c) => c.id),
            );
            for (const slot of byokConfig.models ?? []) {
                const id = slot.model?.trim();
                if (!id) continue;
                (keys.has(slot.credentialId) ? gateway : customer).add(id);
            }
        }
        const models = collectByokModels(
            byokConfig,
            extractByokModelsFromConfig(codeReviewConfig),
        );
        // Only a Kodus credential makes a price read-only. A matching name on
        // a customer key must keep its own editable price.
        const listedRates = new Map(
            offerings.map((o) => [o.id, o.routes[0].pricing]),
        );
        const kodus = [...gateway].map((model) => {
            // An ops rollout switch disables dispatch, not budget edits on a saved slot.
            const price = kodusModelPricing(model) ?? listedRates.get(model);
            const input = price?.inputPerMillion ?? 0;
            return {
                model,
                priced: !!price,
                source: price ? ('catalog' as const) : ('none' as const),
                kodus: true,
                rates: {
                    input: { default: input / 1e6 },
                    output: { default: (price?.outputPerMillion ?? 0) / 1e6 },
                    cacheRead: {
                        default: (price?.cacheReadPerMillion ?? input) / 1e6,
                    },
                    cacheWrite: {
                        default: (price?.cacheWritePerMillion ?? input) / 1e6,
                    },
                },
            };
        });
        const editable = models.filter(
            (id) => !gateway.has(id) || customer.has(id),
        );
        const gatewayOnly = new Set(
            [...gateway].filter((id) => !customer.has(id)),
        );
        return {
            models,
            editable,
            kodus,
            gatewayOnly,
            endpoints: endpointsByModel(byokConfig),
        };
    }
}
