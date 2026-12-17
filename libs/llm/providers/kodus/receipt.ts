import { z } from 'zod';
import { AsyncLocalStorage } from 'node:async_hooks';
import { KODUS_CATALOG_PRICES_AS_OF, kodusModelPricing } from './catalog';
import { splitKodusModelId } from './model-id';
import type { Route, Vendor } from './routes';

export type Receipt = Omit<Route, 'upstream'> & {
    upstream: Vendor | 'fireworks';
    selection: string;
    verifiedAt: string;
    fallback: boolean;
};
// A multi-step agent emits one aggregate usage span. Pin the first successful
// tariff until that span ends, including across concurrent review requests.
export type CallScope = {
    receipt?: Receipt;
    requests: number;
    durationMs: number;
    firstTokenMs?: number;
};
export const kodusCall = new AsyncLocalStorage<CallScope>();

// Validate the immutable quote, independently of today's allowed models or rates.
const rate = z.number().finite().nonnegative();
const schema = z.object({
    selection: z.string().min(1),
    model: z.string().min(1),
    upstream: z.enum(['silk', 'wafer', 'refuseless', 'fireworks']),
    fallback: z.boolean(),
    verifiedAt: z.string().datetime(),
    pricing: z.object({
        inputPerMillion: rate,
        outputPerMillion: rate,
        cacheReadPerMillion: rate,
        cacheWritePerMillion: rate.optional(),
    }),
});
export function readReceipt(raw: unknown, model: string): Receipt | undefined {
    const parsed = schema.safeParse(raw);
    if (parsed.success && parsed.data.selection === model)
        return parsed.data as Receipt;
}

// Historic spans have no snapshot. Pin the catalog revision on new legacy
// calls too, so changing the price before the next sweep cannot reprice them.
export function legacyReceipt(label?: string): Receipt | undefined {
    if (!label?.startsWith('kodus:fireworks/')) return;
    const selection = label.slice('kodus:'.length);
    const pricing = kodusModelPricing(selection);
    const ref = splitKodusModelId(selection);
    if (!pricing || ref?.upstream !== 'fireworks') return;
    return {
        selection,
        pricing,
        upstream: 'fireworks',
        model: ref.model,
        verifiedAt: new Date(KODUS_CATALOG_PRICES_AS_OF).toISOString(),
        fallback: false,
    };
}
