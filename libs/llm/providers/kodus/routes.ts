import type { CatalogModelPricing } from '../kernel/types';

export const endpoints = {
    silk: 'https://api.silkcompute.com',
    refuseless: 'https://api.refuseless.com/v1',
    // Wafer serves its per-token serverless API on the same host as Pass.
    wafer: 'https://pass.wafer.ai/v1',
};
export type Vendor = keyof typeof endpoints;
export type Route = {
    upstream: Vendor;
    model: string;
    pricing: CatalogModelPricing;
};
export type Offering = {
    id: string;
    name: string;
    routes: Route[];
};

function route(
    upstream: Vendor,
    model: string,
    inputPerMillion: number,
    outputPerMillion: number,
    cacheReadPerMillion: number,
): Route {
    return {
        upstream,
        model,
        pricing: { inputPerMillion, outputPerMillion, cacheReadPerMillion },
    };
}

// Only group equivalent revisions. Similar labels on modified weights don't
// establish equivalence. The config allowlist is also the rollout switch.
export const offerings: Offering[] = [
    {
        id: 'deepseek-v4.1-flash-1017',
        name: 'DeepSeek V4.1 Flash 1017',
        routes: [
            route('silk', 'deepseek-v4.1-flash-1017', 0.02, 0.16, 0.004),
            route('refuseless', 'deepseek-v4.1-flash-fast', 0.01, 0.08, 0.002),
        ],
    },
    {
        id: 'glm-5.3-flash',
        name: 'GLM 5.3 Flash · Wafer',
        routes: [route('wafer', 'GLM-5.3-Flash', 0.05, 0.2, 0.03)],
    },
    {
        id: 'qwen4-35b-a3b',
        name: 'Qwen4 35B A3B',
        routes: [route('refuseless', 'qwen4-35b', 0.04, 0.14, 0.007)],
    },
    {
        id: 'kimi-k3.1-pro',
        name: 'Kimi K3.1 Pro',
        routes: [
            route('silk', 'kimi-k3.1-pro', 0.5, 5, 0.3),
            route('refuseless', 'kimi-k3.1-pro', 0.25, 2.5, 0.15),
        ],
    },
    {
        id: 'deepseek-v4.1-flash-1017-abliterated',
        name: 'DeepSeek V4.1 Flash 1017 · Abliterated',
        routes: [
            route(
                'refuseless',
                'deepseek-v4.1-flash-abliterated',
                0.12,
                0.45,
                0.019,
            ),
        ],
    },
    {
        id: 'glm-5.3-flash-abliterated',
        name: 'GLM 5.3 Flash · Abliterated',
        routes: [
            route('refuseless', 'glm-5.3-flash-abliterated', 0.12, 0.5, 0.025),
        ],
    },
    {
        id: 'qwen4-35b-a3b-abliterated',
        name: 'Qwen4 35B A3B · Abliterated',
        routes: [
            route('refuseless', 'qwen4-35b-abliterated', 0.05, 0.16, 0.0075),
        ],
    },
    {
        id: 'kimi-k3.1-pro-abliterated',
        name: 'Kimi K3.1 Pro · Abliterated',
        routes: [
            route('refuseless', 'kimi-k3.1-pro-abliterated', 1.4, 2.8, 0.14),
        ],
    },
];

export function enabledOffering(id: string) {
    const allowed = process.env.API_KODUS_PROVIDER_MODELS?.split(',').map((s) =>
        s.trim(),
    );
    return allowed?.includes(id)
        ? offerings.find((m) => m.id === id)
        : undefined;
}
