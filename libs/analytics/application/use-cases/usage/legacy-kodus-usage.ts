import type { BaseUsageContract } from '@libs/analytics/domain/token-usage/types/tokenUsage.types';
import {
    endpointsByModel,
    type ModelEndpoint,
} from '@libs/analytics/domain/token-usage/model-endpoint';
import { kodusModelPricing } from '@libs/llm/providers/kodus/catalog';
import { kodusUsageCostUsd } from '@libs/llm/providers/kodus/usage-cost';
import { BYOKConfig, isByokConfig } from '@libs/llm/byok-config';

// OpenAI-compatible customer endpoints can use the full Fireworks ID too.
// Only carry routing metadata into analytics, never the credential contents.
export function legacyRoutes(config?: BYOKConfig | null): LegacyRoutes {
    const gatewayIds: string[] = [];
    const slots: { model: string; credentialId: string }[] = [];
    if (isByokConfig(config)) {
        for (const c of config.credentials ?? [])
            if (c.provider === 'kodus') gatewayIds.push(c.id);
        for (const slot of config.models ?? []) {
            const model = slot.model?.trim();
            if (model?.startsWith('fireworks/accounts/fireworks/models/'))
                slots.push({ model, credentialId: slot.credentialId });
        }
    }
    const endpoints = endpointsByModel(config);
    return {
        gatewayIds,
        slots,
        ...(Object.keys(endpoints).length > 0 && { endpoints }),
    };
}

export type LegacyRoutes = {
    gatewayIds: string[];
    slots: { model: string; credentialId: string }[];
    /** Models not billed by their own provider (endpointsByModel). */
    endpoints?: Record<string, ModelEndpoint>;
};

// Prefer stamped IDs. When multiple credentials share one aggregate, only
// attribute the entire unreceipted amount if every source is Kodus.
export function legacyKodusModels(
    routes: LegacyRoutes,
    pairs: { model: string; credentialId: string }[],
) {
    const gateway = new Set(routes.gatewayIds);
    const recorded = new Set(pairs.map((p) => p.model));
    const kodus = new Set<string>();
    const other = new Set<string>();
    for (const { model, credentialId } of [
        ...pairs,
        ...routes.slots.filter((slot) => !recorded.has(slot.model)),
    ]) {
        if (!model.startsWith('fireworks/accounts/fireworks/models/')) continue;
        (gateway.has(credentialId) ? kodus : other).add(model);
    }
    for (const model of other) kodus.delete(model);
    return kodus;
}

// A deleted credential disappears from current config. Evidence applies only
// to rows stamped with that exact ID, never to another key for the same model.
export function withReceiptEvidence(
    routes: LegacyRoutes | undefined,
    rows: ReadonlyArray<{ credentialId?: string; kodusCost?: unknown }>,
): LegacyRoutes {
    const gatewayIds = new Set(routes?.gatewayIds);
    for (const row of rows)
        if (row.credentialId && row.kodusCost) gatewayIds.add(row.credentialId);
    return {
        gatewayIds: [...gatewayIds],
        slots: routes?.slots ?? [],
        ...(routes?.endpoints && { endpoints: routes.endpoints }),
    };
}

// Apply the wallet's fallback only when the stamped credential proves
// gateway ownership. Model names alone can also belong to customer keys.
export function unquotedGatewayPrice(
    row: BaseUsageContract,
    routes: LegacyRoutes,
) {
    if (
        row.kodusCost ||
        !row.credentialId ||
        !routes.gatewayIds.includes(row.credentialId)
    )
        return;
    const p = row.model.startsWith('fireworks/accounts/fireworks/models/')
        ? kodusModelPricing(row.model)
        : undefined;
    if (!p)
        return {
            kodusCost: {
                input: 0,
                output: 0,
                cacheRead: 0,
                cacheWrite: 0,
                total: 0,
            },
            pricingSource: 'missing' as const,
        };
    const read = row.cacheRead ?? 0;
    const write = row.cacheWrite ?? 0;
    const cacheRead =
        (read * (p.cacheReadPerMillion ?? p.inputPerMillion)) / 1e6;
    return {
        kodusCost: {
            input:
                (Math.max(0, row.input - read - write) * p.inputPerMillion) /
                1e6,
            output: (row.output * p.outputPerMillion) / 1e6,
            cacheRead,
            cacheWrite:
                (write * (p.cacheWritePerMillion ?? p.inputPerMillion)) / 1e6,
            total: kodusUsageCostUsd(row, p),
        },
        kodusRates: [p],
        kodusCacheSavings: Math.max(
            0,
            (read * p.inputPerMillion) / 1e6 - cacheRead,
        ),
        pricingSource: 'catalog' as const,
    };
}
