import { ProviderError, type ProviderErrorKind } from '@libs/runtime/fleet/provider-error';

// agent37's errors as ProviderError (www.agent37.com/docs/agents-api/errors, read 2026-12-03). The Sandbox API answers
// { error: { code, message, detail? } }; transport failures between the caller and the gateway carry `error` as a flat
// string. Only the code, the status and the wait leave this file: never agent37's message or detail, which can echo
// the request or a container's console.

const BY_CODE: Record<string, ProviderErrorKind> = {
    invalid_api_key: 'unauthorized',
    ip_not_allowed: 'unauthorized',
    insufficient_balance: 'quota_exceeded',
    instance_suspended: 'quota_exceeded',
    instance_limit_reached: 'quota_exceeded',
    tier_limit: 'quota_exceeded',
    invalid_request: 'invalid_class',
    forbidden: 'invalid_class',
    template_conflict: 'invalid_class',
    image_too_large: 'invalid_class',
    no_capacity: 'capacity_unavailable',
    capacity_unavailable: 'capacity_unavailable',
    rate_limited: 'throttled',
    instance_saturated: 'throttled',
    try_again: 'transient',
    provisioning_failed: 'transient',
    image_ingest_failed: 'transient',
    upstream_unreachable: 'transient',
    host_mesh_not_ready: 'transient',
    container_unreachable: 'transient',
    container_unavailable: 'transient',
    wake_timeout: 'transient',
    wake_failed: 'transient',
    internal_error: 'transient',
};

/**
 * The waits when agent37 names none. A refused create costs nothing and room comes back as other machines end, so a host asks again
 * after 15 s: with 60 s, the hosts refused in one burst reached a Run a minute or more late (dev 2026-12-23).
 */
const DEFAULT_WAIT_MS: Record<string, number> = { no_capacity: 15_000, capacity_unavailable: 15_000, try_again: 10_000, instance_saturated: 5_000 };

export function mapAgent37Error(status: number, body: unknown, headers: Headers): ProviderError {
    const b = (body && typeof body === 'object' ? body : {}) as Record<string, any>;
    const raw = typeof b.error === 'string' ? b.error : typeof b.error?.code === 'string' ? b.error.code : `http_${status}`;
    const code = /^[A-Za-z0-9_.-]{1,64}$/.test(raw) ? raw : `http_${status}`;
    const kind: ProviderErrorKind =
        BY_CODE[code] ??
        (status === 401 || status === 403 ? 'unauthorized' : status === 402 ? 'quota_exceeded' : status === 400 || status === 422 ? 'invalid_class' : status === 429 ? 'throttled' : 'transient');
    const seconds = Number(headers.get('retry-after') ?? NaN);
    const retryAfterMs = Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds * 1000) : DEFAULT_WAIT_MS[code];
    return new ProviderError(kind, code, { ...(retryAfterMs !== undefined ? { retryAfterMs } : {}), status });
}

/** A request that never got an answer (DNS, TLS, reset, timeout). */
export const transportError = (e: unknown) => new ProviderError('transient', e instanceof Error && e.name === 'TimeoutError' ? 'timeout' : 'network');
