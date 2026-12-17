import { signalAccountRefusal } from '../provider-account-signal';
import type { BootstrapPayload, HostProvider } from '@libs/runtime/fleet/host-provider';
import { isProviderError, ProviderError } from '@libs/runtime/fleet/provider-error';
import { hasProviderNetwork, type HostPool } from '@libs/runtime/fleet/pool';
import { boundKeyOfTemplate } from '@libs/runtime/placement/candidate-pools';

import { settledCleanup } from '../../shared/observability/degrade';

import type { EgressHostsReader } from '../egress-hosts';
import type { HubFleetPort } from '../per-run-host';
import type { KeptHostRef, SetupHostPort } from './build-template';

// The live SetupHostPort (docs/runtime/host-providers.md §8.2), on any image provider (IMAGE_PROVIDERS). The setup host is an ordinary cell
// base host whose fleet token is bound to `template:<org>/<env>`, so the hub places only that environment's
// setup on it (default branch only). Boot, wait and destroy use the provider and the hub's fleet routes; the two
// things runtime-fleet cannot do from here are ports: reading how the environment's setup ended (BakeProbe) and
// sealing the disk (HostSealer: stop the cell, remove identity, token file and /tmp, i.e. `cell-host.sh seal`
// on the host). No exec is used here; whatever implements HostSealer decides how the seal reaches the host.

/** `cellId`: the cell the setup ran on (its record); a bake counts only on the template host's own cell. */
export type BakeState = { state: 'running' } | { state: 'done'; /** The setup's bake was accepted by its cell (the record's imageId is set): the cell must hold what it baked. */ baked?: true; fingerprint: string; ref: 'default_branch' | 'other'; sha?: string; cellId?: string; cacheSaved?: false } | { state: 'failed'; reason: string; /** The blocked setup's blocker, `<signature>: <message>` (bake-probe.ts blockedCauseOf). */ cause?: string };

/** How the environment's setup on its template host ended, read from the setup records (never from the host). */
export interface BakeProbe {
    read(req: { hostId: string; organizationId: string; environmentId: string; /** The environment's own setup an adopted host ran (host-providers.md 8.2.4). */ setupKey?: string }): Promise<BakeState>;
}

/** Makes the host's disk safe to save: no identity, no token file, no /tmp, cell stopped. */
export interface HostSealer {
    seal(req: { hostId: string; providerId: string }): Promise<SealCounts | void>;
}

/**
 * What the cell's seal ack said about the baked images (feature bakeOutcome): `bakeImagesKept` tarballs the saved disk keeps,
 * `bakeImagesWanted` images its bake catalog names. Absent from a cell (or a hub) that does not say.
 */
export interface SealCounts {
    bakeImagesKept?: number;
    bakeImagesWanted?: number;
}

export interface SetupHostDeps {
    provider: HostProvider;
    /** `connection`: the cell the hub registered for a fleet host (its cell id, connected or not). */
    hub: Pick<HubFleetPort, 'mint' | 'retire'> & { connection(hostId: string): Promise<{ cellId: string | null; connected: boolean }> };
    probe: BakeProbe;
    sealer: HostSealer;
    poolOf(poolId: string): Promise<HostPool | undefined>;
    installation: string;
    bootstrap: Omit<BootstrapPayload, 'token'>;
    poll: { sleep(ms: number): Promise<void>; attempts: number; intervalMs?: number };
    /** How long the setup host's token lives; defaults to 10 minutes. */
    tokenTtlSeconds?: number;
    /** How long a resumed host has to connect its cell again before it is given up (default 18 x 10 s). */
    registerWait?: { attempts: number; intervalMs: number };
    /**
     * How long a build waits for room in the provider's account before it makes its host (default 60 x 30 s): the build runs
     * in the background and no Run waits on it, so an account at its limit (agent37's awake memory) delays it instead of
     * failing it. Past the wait the build ends `quota_exceeded`, backed off as any failure.
     */
    roomWait?: { attempts: number; intervalMs: number };
    log?(msg: string, fields: Record<string, unknown>): void;
    /** The claim hosts a class with a network policy adds to its own list (egress-hosts.ts). Absent: the class's list alone. */
    egressHosts?: EgressHostsReader;
}

/** A kept host that could not be resumed and enrolled (docs/runtime/host-providers.md §8.2.3). The host is already destroyed; the build ends so the next attempt creates one. */
export class KeptResumeError extends Error {
    constructor(readonly why: string) {
        super('kept_resume_failed');
    }
}

export class SetupHost implements SetupHostPort {
    private readonly providerIds = new Map<string, string>();
    /** The `host` tag the provider labels each host with: its own id, except a resumed one, which keeps the id it was created with. */
    private readonly tags = new Map<string, string>();

    constructor(private readonly deps: SetupHostDeps) {}

    /** Waits while the provider says the account cannot start this class; an unanswered read does not block the build. */
    private async waitForRoom(pool: HostPool, req: { hostId: string; poolId: string; environmentId: string; onWaitingForRoom?: () => Promise<void> }): Promise<void> {
        const d = this.deps;
        const wait = d.roomWait ?? { attempts: 60, intervalMs: 30_000 };
        for (let i = 1; ; i++) {
            let q: Awaited<ReturnType<HostProvider['quotas']>> = null;
            try {
                q = await d.provider.quotas(pool.hostClass);
            } catch (e) {
                d.log?.('template.room_unread', { hostId: req.hostId, poolId: req.poolId, error: (e as Error).name });
            }
            if (!q || q.canStart) return;
            if (!q.classAvailable) throw new ProviderError('invalid_class', 'class_unavailable');
            if (i >= wait.attempts) throw new ProviderError('quota_exceeded', 'no_room');
            d.log?.('template.waiting_for_room', { hostId: req.hostId, poolId: req.poolId, 'kodus.runtime.environment.id': req.environmentId, attempt: i });
            // A queued build is alive: its row is touched, or the watchdog reaps it as setup_host_gone after its boot grace.
            await req.onWaitingForRoom?.().catch((e: Error) => d.log?.('template.room_touch_failed', { hostId: req.hostId, poolId: req.poolId, error: e.name }));
            await d.poll.sleep(wait.intervalMs);
        }
    }

    async boot(req: { hostId: string; organizationId: string; environmentId: string; poolId: string; fingerprint: string; base: string; from?: string; kept?: KeptHostRef; onWaitingForRoom?: () => Promise<void> }) {
        const d = this.deps;
        const pool = await d.poolOf(req.poolId);
        if (!pool) throw new Error('pool_gone');
        // Before the token: a token minted and then held through the wait could expire before the host registers.
        if (!req.kept) await this.waitForRoom(pool, req);
        const minted = await d.hub.mint({ hostId: req.hostId, poolId: req.poolId, boundKey: boundKeyOfTemplate(req.organizationId, req.environmentId), ttlSeconds: d.tokenTtlSeconds ?? 600 });
        if (minted.ok === false) throw new Error('token_refused');
        // The environment's own stopped host: resumed with a fresh bootstrap and its cell enrolled again. It holds that environment's code
        // and build state only (the key names organization and environment). A host that cannot come back is destroyed and the build ends.
        if (req.kept) {
            await this.resumeKept(req.kept, req.hostId, pool.hostClass, { ...d.bootstrap, token: minted.token });
            this.providerIds.set(req.hostId, req.kept.providerId);
            this.tags.set(req.hostId, req.kept.hostTag);
            return { providerId: req.kept.providerId, source: 'kept' as const };
        }
        const egressHosts = hasProviderNetwork(pool.hostClass) && d.egressHosts ? await d.egressHosts.hostsFor(req.organizationId, req.environmentId) : undefined;
        const tags = { installation: d.installation, pool: req.poolId, host: req.hostId };
        const create = async (from: string, clientToken: string) => {
            try {
                return await d.provider.create({
                    hostId: req.hostId,
                    clientToken,
                    cls: pool.hostClass,
                    from,
                    bootstrap: { ...d.bootstrap, token: minted.token },
                    tags,
                    saveable: true,
                    ...(egressHosts ? { egressHosts } : {}),
                });
            } catch (error) {
                signalAccountRefusal(d.log, error, { hostId: req.hostId, poolId: req.poolId, purpose: 'template' });
                if (isProviderError(error) && error.retryable && d.provider.findByHost) {
                    // A lookup that fails is counted (template_host_adopt) and the create's own error is what the caller sees.
                    const existing = await settledCleanup(d.provider.findByHost(tags), 'template_host_adopt', undefined, null);
                    if (existing) {
                        d.log?.('template.host_adopted', { hostId: req.hostId, providerId: existing.providerId });
                        return existing;
                    }
                }
                throw error;
            }
        };
        let source: 'template' | 'base' = 'base';
        let host: Awaited<ReturnType<typeof create>>;
        if (req.from) {
            // The environment's previous template keeps its build cache and image layers. A snapshot that cannot start a host
            // is no reason to lose the build: the cell base builds it cold, as before. The retry has its own client token,
            // since the provider answers a repeated one with the host it already made.
            try {
                host = await create(req.from, req.hostId);
                source = 'template';
            } catch {
                host = await create(req.base, `${req.hostId}-base`);
            }
        } else host = await create(req.base, req.hostId);
        this.providerIds.set(req.hostId, host.providerId);
        this.tags.set(req.hostId, req.hostId);
        return { providerId: host.providerId, source };
    }

    async waitForBake(req: { hostId: string; organizationId: string; environmentId: string; setupKey?: string }) {
        for (let i = 0; i < this.deps.poll.attempts; i++) {
            const s = await this.deps.probe.read(req);
            if (s.state === 'done') {
                // A setup that ran on another cell baked nothing here: saving this host would keep an empty template.
                const own = (await this.deps.hub.connection(req.hostId)).cellId;
                if (!s.cellId || !own || s.cellId !== own) return { ok: false as const, reason: 'bake_elsewhere' };
                return s.ref === 'default_branch' ? { ok: true as const, ...(s.baked ? { baked: true as const } : {}), fingerprint: s.fingerprint, ref: 'default_branch' as const, ...(s.sha ? { sha: s.sha } : {}), ...(s.cacheSaved === false ? { cacheSaved: false as const } : {}) } : { ok: false as const, reason: 'not_default_branch' };
            }
            if (s.state === 'failed') return { ok: false as const, reason: s.reason, ...(s.cause ? { cause: s.cause } : {}) };
            await this.deps.poll.sleep(this.deps.poll.intervalMs ?? 10_000);
        }
        return { ok: false as const, reason: 'bake_timeout' };
    }

    async seal(hostId: string) {
        const providerId = await this.providerIdOf(hostId);
        if (!providerId) throw new Error('setup_host_gone');
        const counts = await this.deps.sealer.seal({ hostId, providerId });
        // The sealed host's cell identity is revoked at the hub: nothing that was on the disk opens a session again.
        await this.deps.hub.retire(hostId);
        return counts;
    }

    /** The build is over and its host stays: the cell is retired at the hub and the host is handed back, never destroyed here. */
    async release(hostId: string): Promise<KeptHostRef | null> {
        const providerId = await this.providerIdOf(hostId);
        if (!providerId) return null;
        await this.deps.hub.retire(hostId);
        const hostTag = this.tags.get(hostId) ?? hostId;
        this.providerIds.delete(hostId);
        this.tags.delete(hostId);
        return { providerId, hostTag };
    }

    private async resumeKept(kept: KeptHostRef, hostId: string, cls: Parameters<HostProvider['create']>[0]['cls'], bootstrap: BootstrapPayload) {
        const d = this.deps;
        let why = 'resume_failed';
        try {
            // Only a host the provider says is stopped can be resumed: still saving its disk, gone or failed all end here.
            const h = d.provider.resume ? await d.provider.get(kept.providerId) : null;
            if (!h || h.state !== 'stopped') why = h ? `state_${h.state}` : 'host_gone';
            else {
                await d.provider.resume!(kept.providerId, { cls, bootstrap });
                const wait = d.registerWait ?? { attempts: 18, intervalMs: 10_000 };
                for (let i = 0; i < wait.attempts; i++) {
                    if ((await d.hub.connection(hostId)).connected) return;
                    await d.poll.sleep(wait.intervalMs);
                }
                why = 'not_registered';
            }
        } catch (e) {
            why = e instanceof ProviderError ? e.code : 'resume_failed';
        }
        // The build ends on the resume's own reason; a retire or a destroy that fails here is logged, and the sweep ends what is left.
        await d.hub.retire(hostId).catch((e: unknown) => d.log?.('template.kept_resume_retire_failed', { error: (e as Error)?.name ?? 'unknown' }));
        await d.provider.destroy(kept.providerId).catch((e: unknown) => d.log?.('template.kept_resume_destroy_failed', { error: e instanceof ProviderError ? e.code : ((e as Error)?.name ?? 'unknown') }));
        throw new KeptResumeError(why);
    }

    async destroy(hostId: string) {
        const providerId = await this.providerIdOf(hostId);
        // Retire first, each step on its own: one failing never skips the other.
        const errors: unknown[] = [];
        await this.deps.hub.retire(hostId).catch((e) => errors.push(e));
        if (providerId) await this.deps.provider.destroy(providerId).catch((e) => errors.push(e));
        this.providerIds.delete(hostId);
        this.tags.delete(hostId);
        if (errors.length) throw errors[0];
    }

    private async providerIdOf(hostId: string): Promise<string | undefined> {
        const known = this.providerIds.get(hostId);
        if (known) return known;
        // After a restart the map is empty: the provider's own tag finds the host.
        const found = (await this.deps.provider.list({ installation: this.deps.installation })).find((h) => h.tags.host === hostId);
        return found?.providerId;
    }
}
