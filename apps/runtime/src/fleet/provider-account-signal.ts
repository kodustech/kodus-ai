import { isProviderError, type ProviderError } from '@libs/runtime/fleet/provider-error';

// The one ops signal for a refusal of Kodus's own provider account (billing, a suspended account, credentials):
// a create the provider answered with no balance or no rights fails every host the same way until someone fixes
// the account, so it is said once per refused create as its own log line, apart from fleet.host.create_refused
// (every refusal, retryable ones included). The user is told it is Kodus's side (run/host-failure-words.ts).

export const PROVIDER_ACCOUNT_REFUSED = 'fleet.provider.account_refused';

/** A full account (agent37: awake memory at its limit) or a wait for room that ran out: room, which ends when a host ends, not the account's state. */
const ROOM_CODES: ReadonlySet<string> = new Set(['instance_limit_reached', 'no_room']);

/** The provider refused because of the account itself: its credit, its tier, its suspension or its credentials. */
export function isAccountRefusal(e: unknown): e is ProviderError {
    return isProviderError(e) && (e.kind === 'unauthorized' || (e.kind === 'quota_exceeded' && !ROOM_CODES.has(e.code)));
}

/** Logs PROVIDER_ACCOUNT_REFUSED when the error is an account refusal; the code and status only, never the provider's text. */
export function signalAccountRefusal(log: ((msg: string, fields: Record<string, unknown>) => void) | undefined, e: unknown, fields: { hostId: string; poolId: string; purpose: 'run' | 'template' }): void {
    if (!isAccountRefusal(e)) return;
    log?.(PROVIDER_ACCOUNT_REFUSED, { ...fields, kind: e.kind, code: e.code, status: e.detail.status ?? null });
}
