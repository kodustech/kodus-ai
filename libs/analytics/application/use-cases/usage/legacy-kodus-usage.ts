import { BYOKConfig, isByokConfig } from '@libs/llm/byok-config';

// OpenAI-compatible customer endpoints can use the full Fireworks ID too.
// Only carry routing metadata into analytics, never the credential contents.
export function legacyRoutes(config?: BYOKConfig | null) {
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
    return { gatewayIds, slots };
}

export type LegacyRoutes = ReturnType<typeof legacyRoutes>;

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
    return { gatewayIds: [...gatewayIds], slots: routes?.slots ?? [] };
}
