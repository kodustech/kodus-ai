import type { HostProvider } from '@libs/runtime/fleet/host-provider';
import { ProviderError } from '@libs/runtime/fleet/provider-error';
import { cellBaseOf, type HostPool } from '@libs/runtime/fleet/pool';

import type { KeptBuildHostStore } from './kept-build-hosts';

// The end of a kept build host's life (docs/runtime/host-providers.md §8.2.3): destroyed once it was unused for the pool's
// `keepBuildHost.idleDays`, once its cell base is not the pool's any more, once its pool stopped keeping hosts, or once it is stuck
// (a build that died holding it, a stop that never settled). A stopped host the provider no longer has (a provider keeps a stopped host only for so long)
// loses its row, so no build tries to resume it.

export interface KeptSweepDeps {
    store: KeptBuildHostStore;
    provider: Pick<HostProvider, 'get' | 'destroy'>;
    /** The perRun pools of the provider; the ones with `keepBuildHost` say how long a host is kept. */
    pools(): Promise<Array<{ poolId: string; pool: HostPool }>>;
    log(msg: string, fields: Record<string, unknown>): void;
}

export class KeptBuildHostSweep {
    constructor(private readonly d: KeptSweepDeps) {}

    /** One pass; returns the provider ids it ended. */
    async tick(): Promise<string[]> {
        const d = this.d;
        const pools = (await d.pools()).flatMap((p) => (p.pool.perRun.keepBuildHost ? [{ poolId: p.poolId, idleMs: p.pool.perRun.keepBuildHost.idleDays * 86_400_000, cellBase: cellBaseOf(p.pool.hostClass) ?? '' }] : []));
        const ended: string[] = [];
        for (const h of await d.store.expired(pools)) {
            try {
                await d.provider.destroy(h.providerId);
                await d.store.drop(h, h.providerId);
                ended.push(h.providerId);
                d.log('template.kept_host_expired', { environmentId: h.environmentId, poolId: h.poolId, state: h.state });
            } catch (e) {
                // Kept and tried again on the next pass: a row is never dropped while its host may still exist. The provider's code
                // goes in its own field: the logger reduces an `error` field to a kind, and a refusal repeated every pass needs its cause.
                d.log('template.kept_host_expire_failed', { poolId: h.poolId, providerId: h.providerId, ...providerCause(e) });
            }
        }
        for (const h of await d.store.all()) {
            if (h.state !== 'stopped' || ended.includes(h.providerId)) continue;
            try {
                const now = await d.provider.get(h.providerId);
                if (!now || now.state === 'gone' || now.state === 'failed') {
                    await d.store.drop(h, h.providerId);
                    ended.push(h.providerId);
                    d.log('template.kept_host_gone', { environmentId: h.environmentId, poolId: h.poolId });
                }
            } catch (e) {
                // An unanswered read changes nothing; the next tick asks again.
                d.log('template.kept_host_read_failed', { poolId: h.poolId, providerId: h.providerId, ...providerCause(e) });
            }
        }
        return ended;
    }
}

/** A provider refusal's kind and code (`unauthorized`/`http_403`), or the error's name: never its message. */
function providerCause(e: unknown): { cause: string; code?: string } {
    return e instanceof ProviderError ? { cause: e.kind, code: e.code } : { cause: (e as Error)?.name ?? 'unknown' };
}
