import { createHash, randomBytes } from 'crypto';

import type { HostProvider } from '@libs/runtime/fleet/host-provider';
import { cellBaseOf, type HostPool } from '@libs/runtime/fleet/pool';
import { ProviderError } from '@libs/runtime/fleet/provider-error';
import type { Pool } from 'pg';

import type { EgressHostsReader } from './egress-hosts';
import type { TemplateResolver } from './per-run-host';

// Stopped spare hosts (docs/runtime/host-providers.md §7.0.2): hosts made from an environment's ready template and stopped
// before they ever enrolled, so a Run's or a suite shard's host resumes one in seconds instead of creating a host, which takes
// minutes when many are asked at once. A spare holds only the template's disk; a resumed spare is the Run's host and ends with it.

/** `in_use`: a host took it and is resuming it; the row only keeps the orphan pass off it until the host row names its provider id. */
export type SpareState = 'creating' | 'stopped' | 'in_use';

export interface SpareHost {
    /** The provider tag it was created with (`host-spare-<hex>`): its key, before and after the provider names it. */
    hostTag: string;
    organizationId: string;
    environmentId: string;
    poolId: string;
    /** The template it was made from: only a host created from the same template takes it. */
    template: string;
    /** The pool's host class when it was made (`classHashOf`): its network list and size are fixed at create, so a spare of an older class is never taken. */
    classHash: string;
    providerId: string | null;
    state: SpareState;
    /** Milliseconds since the row last moved. */
    ageMs: number;
}

export interface SpareTakeKey {
    organizationId: string;
    environmentId: string;
    poolId: string;
    template: string;
    classHash: string;
}

/** What a host is made with besides its template: the class (size, disk, network allow list). */
export const classHashOf = (pool: HostPool) => createHash('sha256').update(JSON.stringify(pool.hostClass)).digest('hex').slice(0, 16);

export interface SpareHostStore {
    /** Moves one `stopped` spare of this key, oldest first, to `in_use` and returns it: one host takes it. null when there is none. */
    take(k: SpareTakeKey): Promise<SpareHost | null>;
    insertCreating(s: Omit<SpareHost, 'providerId' | 'state' | 'ageMs'>): Promise<void>;
    setProvider(hostTag: string, providerId: string): Promise<void>;
    /** `creating` becomes `stopped`; false when the row is gone (swept meanwhile). */
    markStopped(hostTag: string): Promise<boolean>;
    drop(hostTag: string): Promise<void>;
    all(): Promise<SpareHost[]>;
}

const rowOf = (x: any): SpareHost => ({
    hostTag: x.host_tag,
    organizationId: x.org_id,
    environmentId: x.environment_id,
    poolId: x.pool_id,
    template: x.template,
    classHash: x.class_hash ?? '',
    providerId: x.provider_id ?? null,
    state: x.state,
    ageMs: Number(x.age_ms ?? 0),
});

export class PgSpareHostStore implements SpareHostStore {
    constructor(private readonly db: Pick<Pool, 'query'>) {}

    async take(k: SpareTakeKey) {
        const r = await this.db.query(
            `UPDATE runtime.runtime_spare_hosts SET state = 'in_use', updated_at = now() WHERE host_tag = (
               SELECT host_tag FROM runtime.runtime_spare_hosts
                WHERE pool_id = $1 AND org_id = $2 AND environment_id = $3 AND template = $4 AND class_hash = $5 AND state = 'stopped' AND provider_id IS NOT NULL
                ORDER BY updated_at LIMIT 1 FOR UPDATE SKIP LOCKED)
             RETURNING *, 0 AS age_ms`,
            [k.poolId, k.organizationId, k.environmentId, k.template, k.classHash],
        );
        return r.rows[0] ? rowOf(r.rows[0]) : null;
    }

    async insertCreating(s: Omit<SpareHost, 'providerId' | 'state' | 'ageMs'>) {
        await this.db.query(`INSERT INTO runtime.runtime_spare_hosts (host_tag, org_id, environment_id, pool_id, template, class_hash, state) VALUES ($1, $2, $3, $4, $5, $6, 'creating')`, [
            s.hostTag,
            s.organizationId,
            s.environmentId,
            s.poolId,
            s.template,
            s.classHash,
        ]);
    }

    async setProvider(hostTag: string, providerId: string) {
        await this.db.query(`UPDATE runtime.runtime_spare_hosts SET provider_id = $2, updated_at = now() WHERE host_tag = $1`, [hostTag, providerId]);
    }

    async markStopped(hostTag: string) {
        const r = await this.db.query(`UPDATE runtime.runtime_spare_hosts SET state = 'stopped', updated_at = now() WHERE host_tag = $1 AND state = 'creating'`, [hostTag]);
        return (r.rowCount ?? 0) === 1;
    }

    async drop(hostTag: string) {
        await this.db.query(`DELETE FROM runtime.runtime_spare_hosts WHERE host_tag = $1`, [hostTag]);
    }

    async all() {
        return (await this.db.query(`SELECT *, (extract(epoch FROM now() - updated_at) * 1000)::bigint AS age_ms FROM runtime.runtime_spare_hosts`)).rows.map(rowOf);
    }
}

/** The in-memory store of the tests: the same rules as the Postgres one. */
export class MemorySpareHostStore implements SpareHostStore {
    readonly rows = new Map<string, SpareHost & { at: number }>();
    constructor(private readonly now: () => number = Date.now) {}
    async take(k: SpareTakeKey) {
        const hit = [...this.rows.values()]
            .filter((r) => r.poolId === k.poolId && r.organizationId === k.organizationId && r.environmentId === k.environmentId && r.template === k.template && r.classHash === k.classHash && r.state === 'stopped' && r.providerId)
            .sort((a, b) => a.at - b.at)[0];
        if (!hit) return null;
        Object.assign(hit, { state: 'in_use', at: this.now() });
        return { ...hit, ageMs: 0 };
    }
    async insertCreating(s: Omit<SpareHost, 'providerId' | 'state' | 'ageMs'>) {
        this.rows.set(s.hostTag, { ...s, providerId: null, state: 'creating', ageMs: 0, at: this.now() });
    }
    async setProvider(hostTag: string, providerId: string) {
        const r = this.rows.get(hostTag);
        if (r) Object.assign(r, { providerId, at: this.now() });
    }
    async markStopped(hostTag: string) {
        const r = this.rows.get(hostTag);
        if (!r || r.state !== 'creating') return false;
        Object.assign(r, { state: 'stopped', at: this.now() });
        return true;
    }
    async drop(hostTag: string) {
        this.rows.delete(hostTag);
    }
    async all() {
        return [...this.rows.values()].map((r) => ({ ...r, ageMs: this.now() - r.at }));
    }
}

/** A spare whose create or stop never finished (the fleet restarted mid-way) is ended after this long. */
export const SPARE_STUCK_MS = 30 * 60_000;
/** How long a resume may take before the host is created instead (§7.0.2: the measured p90 is 4 s; a moved disk takes minutes). */
export const SPARE_RESUME_LIMIT_MS = 60_000;

export const newSpareTag = () => `host-spare-${randomBytes(8).toString('hex')}`;

export interface SpareDeps {
    store: SpareHostStore;
    installation: string;
    /** Recent environments of the pool (the Runs' demand within `withinMs`). */
    recentEnvironments(poolId: string, withinMs: number): Promise<Array<{ organizationId: string; environmentId: string }>>;
    templates: Pick<TemplateResolver, 'resolve'>;
    egressHosts?: EgressHostsReader;
    /** Waits between provider polls; tests pass an immediate one. */
    sleep(ms: number): Promise<void>;
    log(msg: string, fields: Record<string, unknown>): void;
    /** Poll budget of one spare's create and stop: attempts x intervalMs. */
    poll?: { attempts: number; intervalMs: number };
}

/** A provider or store call whose failure a spare outlives (a poll, a cleanup): logged with what failed, then the fallback. */
const loggedFallback = <T>(d: Pick<SpareDeps, 'log'>, call: string, fallback: T) => (e: unknown): T => {
    d.log('fleet.spare.call_failed', { call, error: e instanceof ProviderError ? `${e.kind}:${e.code}` : (e as Error)?.name || 'unknown' });
    return fallback;
};

const templateReq = (poolId: string, pool: HostPool, organizationId: string, environmentId: string) => ({
    organizationId,
    environmentId,
    poolId,
    provider: pool.provider,
    cellBase: cellBaseOf(pool.hostClass) ?? '',
});

/**
 * Makes the spares a pool lacks: up to `perEnvironment` per environment whose Runs asked within `idleHours`, from its ready
 * template only, at most `maxHosts` in the pool. Each spare is made in the background (`make`, never awaited here): its row is
 * written first, so the next pass counts it. Returns the tags started.
 */
export async function refillSpares(poolId: string, pool: HostPool, provider: HostProvider, d: SpareDeps, inFlight: Set<Promise<unknown>> = new Set()): Promise<string[]> {
    const cfg = pool.perRun.spares;
    if (!cfg || !provider.stop) return [];
    const classHash = classHashOf(pool);
    const rows = (await d.store.all()).filter((r) => r.poolId === poolId && r.state !== 'in_use');
    let total = rows.length;
    const started: string[] = [];
    for (const env of await d.recentEnvironments(poolId, cfg.idleHours * 3_600_000)) {
        if (total >= cfg.maxHosts) break;
        const template = await d.templates.resolve(templateReq(poolId, pool, env.organizationId, env.environmentId));
        if (!template) continue;
        const have = rows.filter((r) => r.organizationId === env.organizationId && r.environmentId === env.environmentId && r.template === template && r.classHash === classHash).length;
        for (let n = have; n < cfg.perEnvironment && total < cfg.maxHosts; n++) {
            const hostTag = newSpareTag();
            await d.store.insertCreating({ hostTag, organizationId: env.organizationId, environmentId: env.environmentId, poolId, template, classHash });
            total++;
            started.push(hostTag);
            const p = makeSpare({ hostTag, poolId, pool, provider, template, ...env }, d).finally(() => inFlight.delete(p));
            inFlight.add(p);
        }
    }
    if (started.length) d.log('fleet.spare.refill', { poolId, started: started.length });
    return started;
}

/** Creates one spare with no bootstrap, waits for `running`, stops it and waits for `stopped`. Any failure destroys it and drops its row. Never throws. */
export async function makeSpare(
    s: { hostTag: string; poolId: string; pool: HostPool; provider: HostProvider; template: string; organizationId: string; environmentId: string },
    d: SpareDeps,
): Promise<boolean> {
    const poll = d.poll ?? { attempts: 300, intervalMs: 3_000 };
    let providerId: string | null = null;
    try {
        const egressHosts = d.egressHosts ? await d.egressHosts.hostsFor(s.organizationId, s.environmentId) : undefined;
        const req = {
            hostId: s.hostTag,
            clientToken: s.hostTag,
            cls: s.pool.hostClass,
            from: s.template,
            tags: { installation: d.installation, pool: s.poolId, host: s.hostTag },
            ...(egressHosts ? { egressHosts } : {}),
        };
        // agent37 answers a create only once the VM runs, minutes in a burst: an aborted answer may hide a host it made, adopted here.
        // A timed-out answer (agent37 answers past 90 s in a burst) is waited for over the poll budget, not abandoned and remade.
        const host = await s.provider.create(req).catch(async (e: unknown) => {
            if (!s.provider.findByHost || !(e instanceof ProviderError && e.retryable)) throw e;
            for (let i = 0; i < poll.attempts; i++) {
                const found = await s.provider.findByHost(req.tags).catch(loggedFallback(d, 'findByHost', null));
                if (found) return found;
                await d.sleep(poll.intervalMs);
            }
            throw e;
        });
        providerId = host.providerId;
        await d.store.setProvider(s.hostTag, providerId);
        if (!(await waitFor(s.provider, providerId, 'running', poll, d))) throw new Error('not_running');
        // agent37's stop answers past 30 s on a VM that just booted, and may have been taken anyway: a timed-out stop is asked again while the VM still runs.
        const stop = (id: string) => s.provider.stop!(id).catch((e: unknown) => {
            if (!(e instanceof ProviderError && e.retryable)) throw e;
        });
        await stop(providerId);
        if (!(await waitFor(s.provider, providerId, 'stopped', poll, d, stop))) throw new Error('not_stopped');
        if (!(await d.store.markStopped(s.hostTag))) throw new Error('row_gone');
        d.log('fleet.spare.stopped', { poolId: s.poolId, environmentId: s.environmentId, providerId });
        return true;
    } catch (e) {
        d.log('fleet.spare.make_failed', { poolId: s.poolId, environmentId: s.environmentId, why: e instanceof ProviderError ? `${e.kind}:${e.code}` : (e as Error).message || 'unknown' });
        if (!providerId && s.provider.findByHost) providerId = (await s.provider.findByHost({ installation: d.installation, host: s.hostTag }).catch(loggedFallback(d, 'findByHost', null)))?.providerId ?? null;
        if (providerId) await s.provider.destroy(providerId).catch(loggedFallback(d, 'destroy', undefined));
        await d.store.drop(s.hostTag).catch(loggedFallback(d, 'drop', undefined));
        return false;
    }
}

async function waitFor(provider: HostProvider, providerId: string, want: 'running' | 'stopped', poll: { attempts: number; intervalMs: number }, d: SpareDeps, again?: (id: string) => Promise<void>) {
    for (let i = 0; i < poll.attempts; i++) {
        const h = await provider.get(providerId).catch(loggedFallback(d, 'get', undefined));
        if (h === null || h?.state === 'gone' || h?.state === 'failed') return false;
        if (h?.state === want) return true;
        if (again && h?.state === 'running' && i % 10 === 9) await again(providerId);
        await d.sleep(poll.intervalMs);
    }
    return false;
}

/**
 * Ends the spares nobody should take: of a pool with spares off (or gone), of an environment that asked nothing within
 * `idleHours`, made from a template that is no longer the environment's ready one, or stuck `creating`; drops the row of a
 * stopped spare the provider no longer has. Returns the tags ended.
 */
export async function sweepSpares(pools: Array<{ poolId: string; pool: HostPool }>, providerFor: (kind: string) => HostProvider | undefined, d: SpareDeps, creating: (tag: string) => boolean = () => false): Promise<string[]> {
    const ended: string[] = [];
    const recent = new Map<string, Set<string>>();
    for (const r of await d.store.all()) {
        const p = pools.find((x) => x.poolId === r.poolId);
        const provider = p ? providerFor(p.pool.provider) : undefined;
        let why: string | null = null;
        // A taken spare is its host's: its row is dropped once the host row names the provider id; a row left over is only dropped.
        if (r.state === 'in_use') {
            if (r.ageMs > SPARE_STUCK_MS) await d.store.drop(r.hostTag);
            continue;
        }
        if (!p || !p.pool.perRun.spares) why = 'spares_off';
        else if (r.state === 'creating') why = r.ageMs > SPARE_STUCK_MS && !creating(r.hostTag) ? 'stuck' : null;
        else {
            const cfg = p.pool.perRun.spares;
            if (!recent.has(r.poolId)) recent.set(r.poolId, new Set((await d.recentEnvironments(r.poolId, cfg.idleHours * 3_600_000)).map((e) => `${e.organizationId}/${e.environmentId}`)));
            if (!recent.get(r.poolId)!.has(`${r.organizationId}/${r.environmentId}`)) why = 'idle';
            else if (r.classHash !== classHashOf(p.pool)) why = 'class_changed';
            else if ((await d.templates.resolve(templateReq(r.poolId, p.pool, r.organizationId, r.environmentId))) !== r.template) why = 'template_replaced';
            else if (provider && r.providerId) {
                const h = await provider.get(r.providerId).catch(loggedFallback(d, 'get', undefined));
                if (h === null || h?.state === 'gone' || h?.state === 'failed') why = 'gone';
            }
        }
        if (!why) continue;
        try {
            if (r.providerId && provider) await provider.destroy(r.providerId);
            else if (!r.providerId && provider?.findByHost) {
                const found = await provider.findByHost({ installation: d.installation, host: r.hostTag });
                if (found) await provider.destroy(found.providerId);
            }
            await d.store.drop(r.hostTag);
            ended.push(r.hostTag);
            d.log('fleet.spare.ended', { poolId: r.poolId, environmentId: r.environmentId, why });
        } catch (e) {
            d.log('fleet.spare.end_failed', { poolId: r.poolId, why, error: (e as Error).name });
        }
    }
    return ended;
}
