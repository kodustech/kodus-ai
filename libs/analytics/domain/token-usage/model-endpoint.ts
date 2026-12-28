import { canonicalModelId } from '@libs/common/utils/canonical-model';
import { BYOKConfig, isByokConfig } from '@libs/llm/byok-config';
import { BYOKProvider } from '@libs/llm/model-providers';

/**
 * Who bills the calls of a model, as far as its price goes:
 * - `direct`: the provider that makes or officially hosts it;
 * - `gateway`: an address of the customer's own (a proxy, a gateway), which
 *   may charge anything unless the model id names the provider behind it;
 * - `seller`: a company with prices of its own, as models.dev names it.
 */
export type ModelEndpoint = 'direct' | 'gateway' | { seller: string };

/** Addresses whose prices are the maker's own. */
const OFFICIAL_HOSTS = [
    'openai.com',
    'anthropic.com',
    'googleapis.com',
    'deepseek.com',
    'moonshot.ai',
    'moonshot.cn',
    'z.ai',
    'bigmodel.cn',
    'x.ai',
    'mistral.ai',
    'minimax.io',
    'minimaxi.com',
    'meta.ai',
    'xiaomimimo.com',
    'azure.com',
    'amazonaws.com',
];

const SELLERS_BY_PROVIDER: Record<string, string> = {
    [BYOKProvider.OPEN_ROUTER]: 'openrouter',
    [BYOKProvider.NOVITA]: 'novita-ai',
};

/** Sellers customers connect to by address. One missing only means the price
 *  is shown as estimated. */
const SELLERS_BY_HOST: Array<[string, (path: string) => string]> = [
    ['openrouter.ai', () => 'openrouter'],
    ['novita.ai', () => 'novita-ai'],
    ['fireworks.ai', () => 'fireworks-ai'],
    ['ollama.com', () => 'ollama-cloud'],
    // Two products, two price lists, one host.
    [
        'opencode.ai',
        (path) => (/\/go(\/|$)/.test(path) ? 'opencode-go' : 'opencode'),
    ],
];

/** OpenRouter lists one price and may route the call to a dearer host. */
export const PRICE_VARIES_BY_ROUTE = new Set(['openrouter']);

const COMPATIBLE = new Set<string>([
    BYOKProvider.OPENAI_COMPATIBLE,
    BYOKProvider.ANTHROPIC_COMPATIBLE,
]);

export function endpointOf(slot: {
    provider?: string;
    baseURL?: unknown;
}): ModelEndpoint {
    const provider = slot.provider ?? '';
    const baseURL = typeof slot.baseURL === 'string' ? slot.baseURL.trim() : '';
    if (!baseURL) {
        const seller = SELLERS_BY_PROVIDER[provider];
        if (seller) return { seller };
        return COMPATIBLE.has(provider) ? 'gateway' : 'direct';
    }
    let url: URL;
    try {
        url = new URL(baseURL);
    } catch {
        return 'gateway';
    }
    const host = url.hostname.toLowerCase();
    const at = (domain: string) =>
        host === domain || host.endsWith(`.${domain}`);
    const seller = SELLERS_BY_HOST.find(([domain]) => at(domain));
    if (seller) return { seller: seller[1](url.pathname) };
    return OFFICIAL_HOSTS.some(at) ? 'direct' : 'gateway';
}

/** Usage stores the canonical id of a model; the config, the one typed. */
export function endpointFor(
    model: string,
    endpoints?: Record<string, ModelEndpoint>,
): ModelEndpoint | undefined {
    return (
        endpoints?.[model] ??
        Object.entries(endpoints ?? {}).find(
            ([id]) => canonicalModelId(id) === model,
        )?.[1]
    );
}

/**
 * The configured models not billed by their own provider. Usage is kept per
 * model, not per connection: one set up on connections with different prices
 * cannot be priced at either, so it reads as a `gateway`.
 */
export function endpointsByModel(
    config?: BYOKConfig | null,
): Record<string, ModelEndpoint> {
    const out = new Map<string, ModelEndpoint>();
    if (!isByokConfig(config)) return {};
    const credentials = new Map(
        (config.credentials ?? []).map((c) => [c.id, c]),
    );
    for (const slot of config.models ?? []) {
        const model = slot.model?.trim();
        const credential = credentials.get(slot.credentialId);
        // Kodus bills its own models at prices of its own.
        if (!model || !credential || credential.provider === BYOKProvider.KODUS)
            continue;
        const endpoint = endpointOf({
            provider: credential.provider,
            baseURL: credential.settings?.baseURL,
        });
        const known = out.get(model);
        out.set(
            model,
            known && JSON.stringify(known) !== JSON.stringify(endpoint)
                ? 'gateway'
                : endpoint,
        );
    }
    return Object.fromEntries(
        [...out].filter(([, endpoint]) => endpoint !== 'direct'),
    );
}
