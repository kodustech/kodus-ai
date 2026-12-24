import type { BootstrapPayload, CreateHostRequest, HostClassFacts, HostExecResult, HostImagePort, HostProvider, HostTags, ProviderHost, ProviderHostState, ProviderQuotas, ResumeHostRequest, SavedImage } from '@libs/runtime/fleet/host-provider';
import type { HostClass } from '@libs/runtime/fleet/pool';
import { ProviderError } from '@libs/runtime/fleet/provider-error';

import { mapAgent37Error, transportError } from './agent37-errors';

// agent37 as a host provider: one agent37 VM (`type: vm`) per Run host, created from the environment's template or the
// class's cell base (scripts/runtime/dev-agent37/build-cell-base.sh). Plain fetch against the Sandbox API
// (www.agent37.com/docs, read 2026-12-03); no SDK, no CLI. The key is the fleet's alone and never logged.
//
// What agent37 does not do, and what stands in for it:
//   - no idempotency key on create: create looks for this installation's instance tagged with the host first;
//   - no file on create: the bootstrap goes in the instance env as KODUS_ENROLL (base64 JSON; agent37 stores env write-only
//     and never returns it), and the base's entrypoint writes it where the cell's enroll unit reads and deletes it;
//   - no deletion of a running VM: the dead-man is auto-sleep. extend touches the host's URL (any answer from agent37's edge
//     is traffic), a host nobody touched for the class's ttl sleeps, and agent37 deletes it after deleteAfterSleepSeconds.

/** How long a create waits for agent37's answer: far below the 180 s registration window and Node's 300 s headers timeout. */
export const CREATE_TIMEOUT_MS = 90_000;

/** agent37's limit on an allow list (www.agent37.com/docs/agents-api/instance-network). */
export const AGENT37_ALLOW_MAX = 100;

const META = { installation: 'kodus.installation', pool: 'kodus.pool', host: 'kodus.host' } as const;

/** VM shapes (www.agent37.com/docs/agents-api/vm-instances, read 2026-12-03): compute $/h from the monthly list price less its disk. */
const SIZES: Record<string, { cpu: number; memoryGb: number; usdPerHour: number }> = {
    '4x8': { cpu: 4, memoryGb: 8, usdPerHour: 0.0301 },
    '4x16': { cpu: 4, memoryGb: 16, usdPerHour: 0.0493 },
    '4x32': { cpu: 4, memoryGb: 32, usdPerHour: 0.0877 },
    '8x32': { cpu: 8, memoryGb: 32, usdPerHour: 0.0986 },
    '8x64': { cpu: 8, memoryGb: 64, usdPerHour: 0.1753 },
};
/** https://www.agent37.com/pricing lists compute separately from disk: performance is 4x the default rate, vm 2.5x. */
const TYPE_RATE: Record<string, number> = { vm: 1, performance: 4 / 2.5 };
/** Disk: $0.09 per GB per month. */
const DISK_USD_PER_GB_HOUR = 0.09 / 730;

const STATES: Record<string, ProviderHostState> = {
    provisioning: 'pending',
    starting: 'pending',
    restarting: 'pending',
    updating: 'pending',
    waking: 'pending',
    running: 'running',
    stopping: 'stopping',
    stopped: 'stopped',
    failed: 'failed',
};

/** The most awake instances a quota read lists (the log line stays bounded on a crowded account). */
const ACCOUNT_LIST_MAX = 10;

/**
 * States that hold memory against the workspace's limit (sleeping and stopped never count). billing.md bills running, starting, restarting, updating and stopping at the full compute rate and
 * sleeping, stopped and waking at disk only; waking and provisioning are counted anyway (they become running, and a start past the limit is a 409), so a pool errs toward waiting. */
const AWAKE = new Set(['provisioning', 'starting', 'restarting', 'updating', 'waking', 'running', 'stopping']);

export interface Agent37ProviderOptions {
    /** The Sandbox API, https://api.agent37.com. */
    apiUrl: string;
    /** The exec plane, https://sandbox.agent37.app. */
    execUrl: string;
    /** Instance URLs are https://{id}.{instanceDomain}. */
    instanceDomain: string;
    apiKey: string;
    /** This installation's tag: list finds its hosts by it, destroy refuses any other. */
    installation: string;
    /** Hosts every host with a network policy opens: the platform's own endpoints (RUNTIME_FLEET_HOST_ALLOW). */
    platformHosts?: readonly string[];
    fetch?: typeof fetch;
    timeoutMs?: number;
}

type Instance = { id: string; name?: string | null; status: string; metadata?: Record<string, string> | null; resources?: { memory?: number } | null; status_reason?: string | null; past_due?: boolean };
type Agent37Class = Extract<HostClass, { provider: 'agent37' }>['agent37'];

/**
 * The host's agent37 network policy: the class's entries, the platform's own hosts (the evidence bucket a cell
 * uploads to: RUNTIME_FLEET_HOST_ALLOW) and the claim hosts, each once, lowercased; over agent37's limit is refused,
 * never sent open or cut. The platform hosts come from the fleet's config, not the pool, so re-applying a pool file
 * that forgot them cannot cut the uploads off.
 */
export function networkOf(c: Agent37Class, egressHosts: readonly string[] | undefined, platformHosts: readonly string[] = []): { allow: string[] } | 'allow-all' {
    if (!c.network) return 'allow-all';
    const allow = [...new Set([...c.network.allow, ...platformHosts, ...(egressHosts ?? [])].map((h) => h.trim().toLowerCase().replace(/\.$/, '')).filter(Boolean))];
    if (allow.length > AGENT37_ALLOW_MAX) throw new ProviderError('invalid_class', 'network_policy_too_long');
    return { allow };
}

/** The env the base's entrypoint reads once: the bootstrap as base64 JSON. */
export const enrollEnv = (b: BootstrapPayload) => ({ KODUS_ENROLL: Buffer.from(JSON.stringify({ hubUrl: b.hubUrl, hubCa: b.hubCa, token: b.token, ...(b.vault ? { vault: b.vault } : {}) }), 'utf8').toString('base64') });

export class Agent37HostProvider implements HostProvider {
    readonly kind = 'agent37' as const;
    private readonly fetchImpl: typeof fetch;

    constructor(private readonly opts: Agent37ProviderOptions) {
        this.fetchImpl = opts.fetch ?? fetch;
    }

    describe(cls: HostClass): HostClassFacts {
        const c = classOf(cls);
        const s = SIZES[c.size];
        const compute = s.usdPerHour * TYPE_RATE[c.type];
        return { vcpu: s.cpu, memoryMb: s.memoryGb * 1024, diskGb: c.diskGb, usdPerHour: Math.round((compute + c.diskGb * DISK_USD_PER_GB_HOUR) * 10_000) / 10_000 };
    }

    /** agent37's only start limit is the memory awake at once (GET /v1/billing memory_limit_gb), and a past-due wallet. */
    async quotas(cls: HostClass): Promise<ProviderQuotas | null> {
        if (cls.provider !== 'agent37') return null;
        const [bill, all] = await Promise.all([this.call<{ memory_limit_gb?: number; past_due?: boolean }>('GET', '/v1/billing'), this.instances()]);
        const awake = all.filter((i) => AWAKE.has(i.status));
        const usedGb = awake.reduce((n, i) => n + Number(i.resources?.memory ?? 0), 0);
        const limitGb = typeof bill.memory_limit_gb === 'number' ? bill.memory_limit_gb : null;
        const need = SIZES[cls.agent37.size].memoryGb;
        return {
            canStart: bill.past_due !== true && (limitGb === null || usedGb + need <= limitGb),
            activeHosts: awake.length,
            maxActiveHosts: limitGb === null ? null : Math.floor(limitGb / need),
            startsRemaining: { minute: null, hour: null, day: null },
            classAvailable: true,
            account: {
                usedGb,
                limitGb,
                needGb: need,
                pastDue: bill.past_due === true,
                awakeCount: awake.length,
                awake: [...awake]
                    .sort((a, b) => Number(b.resources?.memory ?? 0) - Number(a.resources?.memory ?? 0))
                    .slice(0, ACCOUNT_LIST_MAX)
                    .map((i) => ({ providerId: i.id, name: i.name ?? null, status: i.status, memoryGb: Number(i.resources?.memory ?? 0) })),
            },
        };
    }

    async create(req: CreateHostRequest): Promise<ProviderHost> {
        const c = classOf(req.cls);
        // No idempotency key on agent37: a retry finds the instance its first try made.
        const mine = await this.findByHost(req.tags);
        if (mine) return mine;
        const template = req.from ?? c.base;
        if (!template) throw new ProviderError('invalid_class', 'no_template');
        const s = SIZES[c.size];
        const body = {
            template,
            type: c.type,
            region: c.region,
            resources: { cpu: s.cpu, memory: s.memoryGb, disk: c.diskGb },
            name: `kodus-${req.hostId}`.slice(0, 63),
            metadata: { [META.installation]: req.tags.installation, [META.pool]: req.tags.pool, [META.host]: req.tags.host },
            ...(req.bootstrap ? { env: enrollEnv(req.bootstrap) } : {}),
            network: networkOf(c, req.egressHosts, this.opts.platformHosts),
            // The dead-man: asleep once nobody extended it for the ttl, deleted by agent37 after deleteAfterSleepSeconds asleep.
            auto_sleep: true,
            idle_timeout_seconds: c.ttlSeconds,
            auto_delete_seconds: c.deleteAfterSleepSeconds,
        };
        // 201 once the VM is running: minutes for a large disk. Aborted well inside the registration window (Node's own
        // headers timeout, 300 s, would decide otherwise): the instance the aborted call made is adopted, not waited for.
        const r = await this.call<Instance>('POST', '/v1/instances', body, {}, CREATE_TIMEOUT_MS);
        return hostOf(r);
    }

    /** The instance this installation already made for the host id (a create whose answer was lost), or null. */
    async findByHost(tags: Pick<HostTags, 'installation' | 'host'>): Promise<ProviderHost | null> {
        const mine = (await this.instances()).find((i) => i.metadata?.[META.installation] === tags.installation && i.metadata?.[META.host] === tags.host && i.status !== 'deleting' && i.status !== 'deleted');
        return mine ? hostOf(mine) : null;
    }

    async get(providerId: string): Promise<ProviderHost | null> {
        const r = await this.call<Instance | null>('GET', `/v1/instances/${encodeURIComponent(providerId)}`, undefined, { notFound: null });
        if (!r || r.status === 'deleting' || r.status === 'deleted') return null;
        return hostOf(r);
    }

    /** agent37 lists a workspace's instances in one page, newest first; this installation's are told by their metadata. */
    async list(tags: Pick<HostTags, 'installation'>): Promise<ProviderHost[]> {
        return (await this.instances()).filter((i) => i.metadata?.[META.installation] === tags.installation && i.status !== 'deleting' && i.status !== 'deleted').map(hostOf);
    }

    async destroy(providerId: string): Promise<void> {
        const host = await this.get(providerId);
        // Gone already, or not ours: nothing to do (never another installation's host).
        if (!host || host.tags.installation !== this.opts.installation) return;
        await this.call('DELETE', `/v1/instances/${encodeURIComponent(providerId)}`, undefined, { notFound: null });
    }

    /**
     * Pushes the dead-man to now + ttlSeconds: the idle timeout set to the ttl (agent37 takes 300 s to a day), then one request
     * to the host's URL, which resets agent37's idle clock whatever answers it (nothing listens there: the edge answers 502).
     */
    async extend(providerId: string, ttlSeconds: number): Promise<void> {
        const id = encodeURIComponent(providerId);
        await this.call('PATCH', `/v1/instances/${id}`, { idle_timeout_seconds: Math.min(86_400, Math.max(300, Math.floor(ttlSeconds))) });
        try {
            const res = await this.fetchImpl(`https://${id}.${this.opts.instanceDomain}/kodus-keepalive`, {
                method: 'GET',
                headers: { 'x-agent37-key': this.opts.apiKey },
                signal: AbortSignal.timeout(this.opts.timeoutMs ?? 30_000),
            });
            // Read to the end so the connection is reused; whatever agent37's edge answered, the touch reached it.
            await res.text();
        } catch (e) {
            throw transportError(e);
        }
    }

    /** agent37 `POST /v1/instances/{id}/stop`: the disk stays, compute is released. Returns at once (`stopping`). */
    async stop(providerId: string): Promise<void> {
        await this.call('POST', `/v1/instances/${encodeURIComponent(providerId)}/stop`);
    }

    /**
     * A stopped host again on the same disk, with a fresh bootstrap: env is stored by the PATCH and handed to the VM by the
     * start (agent37 rebuilds the instance's environment on start), and the base's entrypoint writes it while the sealed host
     * has no identity.
     */
    async resume(providerId: string, req: ResumeHostRequest): Promise<ProviderHost> {
        classOf(req.cls);
        const id = encodeURIComponent(providerId);
        const cur = await this.call<Instance | null>('GET', `/v1/instances/${id}`, undefined, { notFound: null });
        if (!cur || cur.status === 'deleting' || cur.status === 'deleted') throw new ProviderError('invalid_class', 'host_gone');
        if (cur.status !== 'stopped') throw new ProviderError('invalid_class', 'not_stopped');
        await this.call('PATCH', `/v1/instances/${id}`, { env: enrollEnv(req.bootstrap) });
        return hostOf(await this.call<Instance>('POST', `/v1/instances/${id}/start`, undefined, {}, 600_000));
    }

    /**
     * agent37 exec (`sandbox.agent37.app`): `sh -c` as the image's default user (root on agent37-ubuntu), answered with its exit
     * code and both streams (512 KB each). agent37 takes no timeout, so the command runs under coreutils `timeout`, whose 124 is a
     * timed-out command. Never retried: a lost answer may have started it.
     */
    async exec(providerId: string, command: string, opts: { timeoutSeconds: number }): Promise<HostExecResult> {
        const seconds = Math.min(600, Math.max(1, Math.floor(opts.timeoutSeconds)));
        const wrapped = `timeout -k 5 ${seconds} sh -c ${shellQuote(command)}`;
        const r = await this.call<{ exit_code?: number | null; stdout?: string; stderr?: string }>(
            'POST',
            `/v1/instances/${encodeURIComponent(providerId)}/exec`,
            { command: wrapped },
            {},
            (seconds + 30) * 1000,
            this.opts.execUrl,
            'key',
        );
        const exitCode = typeof r.exit_code === 'number' ? r.exit_code : null;
        return { exitCode, stdout: r.stdout ?? '', stderr: r.stderr ?? '', timedOut: exitCode === 124 };
    }

    /** A snapshot is an agent37 workspace template of the instance's whole disk (`saving`, then `ready`). */
    readonly images: HostImagePort = {
        save: async ({ providerId, name }): Promise<SavedImage> => {
            const r = await this.call<{ name?: string; status?: string }>('POST', `/v1/instances/${encodeURIComponent(providerId)}/snapshot`, { name });
            return imageOf({ name: r.name ?? name, status: r.status ?? 'saving' });
        },
        get: async (name): Promise<SavedImage | null> => {
            // GET /v1/templates/{name} says `revision` (measured 2026-12-05: 5 after the fifth save of kodus-cell-dev3); an instance says `template_revision`.
            const r = await this.call<{ name?: string; status?: string; revision?: string | number | null } | null>('GET', `/v1/templates/${encodeURIComponent(name)}`, undefined, { notFound: null });
            return r ? { ...imageOf({ name: r.name ?? name, status: r.status ?? 'saving' }), ...(r.revision !== undefined && r.revision !== null ? { revision: String(r.revision) } : {}) } : null;
        },
        remove: async (name): Promise<void> => {
            await this.call('DELETE', `/v1/templates/${encodeURIComponent(name)}`, undefined, { notFound: null });
        },
    };

    private async instances(): Promise<Instance[]> {
        const r = await this.call<{ data?: Instance[] }>('GET', '/v1/instances');
        return Array.isArray(r.data) ? r.data : [];
    }

    private async call<T>(method: string, path: string, body?: unknown, opts: { notFound?: null } = {}, timeoutMs?: number, base = this.opts.apiUrl, auth: 'bearer' | 'key' = 'bearer'): Promise<T> {
        let res: Response;
        try {
            res = await this.fetchImpl(`${base}${path}`, {
                method,
                headers: {
                    ...(auth === 'bearer' ? { authorization: `Bearer ${this.opts.apiKey}` } : { 'x-agent37-key': this.opts.apiKey }),
                    accept: 'application/json',
                    ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
                },
                ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
                signal: AbortSignal.timeout(timeoutMs ?? this.opts.timeoutMs ?? 30_000),
            });
        } catch (e) {
            throw transportError(e);
        }
        const text = await res.text().catch(() => '');
        let parsed: unknown;
        try {
            parsed = text ? JSON.parse(text) : {};
        } catch {
            parsed = undefined;
        }
        if (res.status === 404 && 'notFound' in opts) return null as T;
        if (res.status < 200 || res.status >= 300) throw mapAgent37Error(res.status, parsed, res.headers);
        if (parsed === undefined) throw new ProviderError('transient', 'bad_json', { status: res.status });
        return parsed as T;
    }
}

function classOf(cls: HostClass): Agent37Class {
    if (cls.provider !== 'agent37') throw new ProviderError('invalid_class', 'not_an_agent37_class');
    return cls.agent37;
}

/**
 * A sleeping Run host is one whose dead-man fired (nobody extended it), or a wallet past due: failed, so the fleet destroys
 * it. Only an explicit stop makes a resumable `stopped` host.
 */
function hostOf(i: Instance): ProviderHost {
    const m = i.metadata ?? {};
    const state: ProviderHostState = i.status === 'sleeping' ? 'failed' : (STATES[i.status] ?? 'pending');
    const reason = i.status === 'sleeping' ? (i.past_due ? 'past_due' : 'dead_man') : i.status === 'failed' ? 'failed' : undefined;
    return {
        providerId: i.id,
        state,
        tags: { ...(m[META.installation] ? { installation: m[META.installation] } : {}), ...(m[META.pool] ? { pool: m[META.pool] } : {}), ...(m[META.host] ? { host: m[META.host] } : {}) },
        ...(reason ? { reason } : {}),
    };
}

const imageOf = (t: { name: string; status: string }): SavedImage => ({ name: t.name, state: t.status === 'ready' ? 'ready' : t.status === 'failed' ? 'failed' : 'saving' });

/** One POSIX single-quoted word. */
const shellQuote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
