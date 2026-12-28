/**
 * Fireworks IDs remain valid for existing selections. New opt-in models use
 * stable IDs and verified route rates (routes.ts). The picker shows the
 * primary price. Metering uses the receipt from the actual request.
 */
import { enabledOffering, offerings, type Vendor } from './routes';
import type { CatalogModel, ModelListing } from '../kernel/types';
import { catalogWithReasoning } from '../kernel/listing-helpers';
import { canonicalKodusModelId, type KodusUpstream } from './model-id';

export { KODUS_UPSTREAMS, type KodusUpstream } from './model-id';

/** Date the list prices below were copied from the Fireworks pricing page. */
export const KODUS_CATALOG_PRICES_AS_OF = '2026-11-03';

type KodusCatalogEntry = {
    id: `${KodusUpstream}/${string}`;
    name: string;
    description: string;
    recommended?: boolean;
    pricing: NonNullable<CatalogModel['pricing']>;
};

const ENTRIES: KodusCatalogEntry[] = [
    {
        id: 'fireworks/accounts/fireworks/models/deepseek-v4p1-flash',
        name: 'DeepSeek V4.1 Flash',
        description:
            'Fast, cheap, 1M context. The model Kodus runs trials on — our default pick.',
        recommended: true,
        pricing: {
            inputPerMillion: 0.3,
            outputPerMillion: 1.2,
            cacheReadPerMillion: 0.006,
        },
    },
    {
        id: 'fireworks/accounts/fireworks/models/glm-5p3',
        name: 'GLM 5.3',
        description: 'Solid all-rounder for larger PRs, 1M context.',
        pricing: {
            inputPerMillion: 1.4,
            outputPerMillion: 4.4,
            cacheReadPerMillion: 0.26,
        },
    },
    {
        id: 'fireworks/accounts/fireworks/models/glm-5p3-flash',
        name: 'GLM 5.3 Flash',
        description: 'Cheapest option; quick reviews on small PRs.',
        pricing: {
            inputPerMillion: 0.15,
            outputPerMillion: 0.5,
            cacheReadPerMillion: 0.03,
        },
    },
];

/** The catalog as the picker sees it. Reasoning support is derived from the
 *  bare upstream model id (the family owner knows), like Vertex/Bedrock do. */
export const KODUS_CATALOG: CatalogModel[] = ENTRIES.map((e) => ({
    ...catalogWithReasoning(e.id, e.name, e.id.split('/').slice(1).join('/')),
    description: e.description,
    recommended: e.recommended,
    pricing: e.pricing,
}));

const BY_ID = new Map(KODUS_CATALOG.map((m) => [m.id, m]));

/** The list price for a catalog model id, or undefined for an id the catalog
 *  does not carry (the runtime never routes those — see the capability gate). */
export function kodusModelPricing(
    modelId: string,
): CatalogModel['pricing'] | undefined {
    return (
        enabledOffering(modelId)?.routes[0].pricing ??
        BY_ID.get(canonicalKodusModelId(modelId))?.pricing
    );
}

/** Whether the id is one Kodus offers (the catalog is closed — an unlisted id
 *  has no price and therefore cannot be billed, so it must not run). */
export function isKodusCatalogModel(modelId: string): boolean {
    return (
        !!enabledOffering(modelId) || BY_ID.has(canonicalKodusModelId(modelId))
    );
}

export function kodusModelListing(
    providerId: string,
    configured: (vendor: Vendor) => boolean,
): ModelListing | null {
    if (providerId !== 'kodus') return null;
    const active = offerings
        .filter((o) => enabledOffering(o.id))
        .map((o) => ({
            ...catalogWithReasoning(o.id, o.name),
            description:
                o.routes.filter((r) => configured(r.upstream)).length > 1
                    ? 'Pay per token at the serving provider’s rate. Same-model fallback available.'
                    : 'Pay per token.',
            pricing: o.routes[0].pricing,
        }));
    return { kind: 'static', models: [...active, ...KODUS_CATALOG] };
}
