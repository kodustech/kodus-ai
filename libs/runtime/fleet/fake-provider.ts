import type { CreateHostRequest, HostExecResult, HostImagePort, HostProvider, HostTags, ProviderHost, ProviderHostState, ResumeHostRequest, SavedImage } from './host-provider';
import type { HostClass } from './pool';
import { ProviderError } from './provider-error';

// The in-process provider (docs/runtime/host-providers.md §13 step 5): the
// conformance suite's reference, the fleet's specs, and a dev runtime-fleet
// with RUNTIME_FLEET_FAKE_PROVIDER=1, which the production image refuses.
// It makes no machine: a host is a row in memory.

type Op = 'create' | 'get' | 'list' | 'destroy' | 'extend' | 'stop' | 'resume' | 'exec';

/** A provider that keeps hosts in memory: idempotent by client token, pages its list, fails on demand. */
export class FakeHostProvider implements HostProvider {
    readonly kind = 'fake' as const;
    readonly hosts = new Map<string, ProviderHost & { clientToken: string; from?: string; bootstrap?: CreateHostRequest['bootstrap']; ttlSeconds?: number; stopGetsLeft?: number; resumes?: number }>();
    readonly calls: Array<{ op: Op; id?: string }> = [];
    private readonly failures: Array<{ op: Op; error: Error }> = [];
    /** Creates that make the host and then throw: a response lost on the wire after the provider acted. */
    private readonly lostResponses: Error[] = [];
    private seq = 0;
    readonly savedImages = new Map<string, SavedImage>();

    /** `stopLagGets`: how many reads still say `stopping` after a stop (a real provider takes tens of seconds to reach `stopped`). */
    constructor(private readonly opts: { installation?: string; pageSize?: number; startState?: ProviderHostState; stopLagGets?: number } = {}) {}

    get installation() {
        return this.opts.installation ?? 'it-installation';
    }

    /** The next call of this operation throws `error` (once). */
    failNext(op: Op, error: Error) {
        this.failures.push({ op, error });
    }

    /** The next create makes its host and then throws `error`: the provider has the host, the caller never saw the answer. */
    failNextCreateAfterMaking(error: Error) {
        this.lostResponses.push(error);
    }

    private maybeFail(op: Op) {
        const i = this.failures.findIndex((f) => f.op === op);
        if (i >= 0) throw this.failures.splice(i, 1)[0].error;
    }

    /** A host of another installation, which list must not return and destroy must not take. */
    addForeign(): string {
        const providerId = `fake-${++this.seq}`;
        this.hosts.set(providerId, { providerId, state: 'running', tags: { installation: 'someone-else', pool: 'x', host: 'x' }, clientToken: `foreign-${this.seq}` });
        return providerId;
    }

    /** Moves a host to a state, as the provider would (a boot finishing, a machine failing). */
    setState(providerId: string, state: ProviderHostState) {
        const h = this.hosts.get(providerId);
        if (h) h.state = state;
    }

    describe(_cls: HostClass) {
        return { vcpu: 8, memoryMb: 16_384, diskGb: 111, usdPerHour: 0.072 };
    }

    async quotas() {
        return { canStart: true, activeHosts: [...this.hosts.values()].filter((h) => h.state !== 'gone').length, maxActiveHosts: null, startsRemaining: { minute: null, hour: null, day: null }, classAvailable: true };
    }

    async create(req: CreateHostRequest): Promise<ProviderHost> {
        this.calls.push({ op: 'create', id: req.hostId });
        this.maybeFail('create');
        for (const h of this.hosts.values()) if (h.clientToken === req.clientToken) return view(h);
        const providerId = `fake-${++this.seq}`;
        const host = { providerId, state: this.opts.startState ?? 'pending', tags: { ...req.tags }, clientToken: req.clientToken, from: req.from, bootstrap: req.bootstrap };
        this.hosts.set(providerId, host);
        if (this.lostResponses.length) throw this.lostResponses.shift()!;
        return view(host);
    }

    async findByHost(tags: Pick<HostTags, 'installation' | 'host'>) {
        this.calls.push({ op: 'list' });
        const h = [...this.hosts.values()].find((x) => x.state !== 'gone' && x.tags.installation === tags.installation && x.tags.host === tags.host);
        return h ? view(h) : null;
    }

    async get(providerId: string) {
        this.calls.push({ op: 'get', id: providerId });
        this.maybeFail('get');
        const h = this.hosts.get(providerId);
        if (h?.state === 'stopping') {
            if ((h.stopGetsLeft ?? 0) > 0) h.stopGetsLeft = (h.stopGetsLeft ?? 0) - 1;
            else h.state = 'stopped';
        }
        return h && h.state !== 'gone' ? view(h) : null;
    }

    async list(tags: Pick<HostTags, 'installation'>) {
        this.calls.push({ op: 'list' });
        this.maybeFail('list');
        // Pages as a real provider does; the adapter contract is every page.
        const all = [...this.hosts.values()].filter((h) => h.state !== 'gone' && h.tags.installation === tags.installation);
        const out: ProviderHost[] = [];
        for (let i = 0; i < all.length; i += this.opts.pageSize ?? 100) out.push(...all.slice(i, i + (this.opts.pageSize ?? 100)).map(view));
        return out;
    }

    async destroy(providerId: string) {
        this.calls.push({ op: 'destroy', id: providerId });
        this.maybeFail('destroy');
        const h = this.hosts.get(providerId);
        if (!h || h.state === 'gone') return;
        if (h.tags.installation !== this.installation) return;
        h.state = 'gone';
    }

    async extend(providerId: string, ttlSeconds: number) {
        this.calls.push({ op: 'extend', id: providerId });
        this.maybeFail('extend');
        const h = this.hosts.get(providerId);
        if (h) h.ttlSeconds = ttlSeconds;
    }

    async stop(providerId: string) {
        this.calls.push({ op: 'stop', id: providerId });
        this.maybeFail('stop');
        const h = this.hosts.get(providerId);
        if (!h || h.state === 'gone') throw new ProviderError('invalid_class', 'not_found');
        if (h.state === 'stopped' || h.state === 'stopping') return;
        h.state = 'stopping';
        h.stopGetsLeft = this.opts.stopLagGets ?? 0;
    }

    async resume(providerId: string, req: ResumeHostRequest): Promise<ProviderHost> {
        this.calls.push({ op: 'resume', id: providerId });
        this.maybeFail('resume');
        const h = this.hosts.get(providerId);
        // A stop that is still saving the disk cannot be resumed from: the caller waits for `stopped`.
        if (!h || h.state !== 'stopped') throw new ProviderError('transient', h && h.state !== 'gone' ? 'not_stopped' : 'not_found');
        h.state = 'running';
        h.bootstrap = req.bootstrap;
        h.resumes = (h.resumes ?? 0) + 1;
        return view(h);
    }

    /** What `exec` answers, by command substring; a command no key matches answers an empty success. */
    readonly execOutputs = new Map<string, string>();
    readonly execCommands: Array<{ providerId: string; command: string; timeoutSeconds: number }> = [];

    async exec(providerId: string, command: string, opts: { timeoutSeconds: number }): Promise<HostExecResult> {
        this.calls.push({ op: 'exec', id: providerId });
        this.maybeFail('exec');
        this.execCommands.push({ providerId, command, timeoutSeconds: opts.timeoutSeconds });
        const h = this.hosts.get(providerId);
        if (!h || h.state !== 'running') throw new ProviderError('transient', 'not_running');
        const key = [...this.execOutputs.keys()].find((k) => command.includes(k));
        return { exitCode: 0, stdout: key ? this.execOutputs.get(key)! : '', stderr: '', timedOut: false };
    }

    readonly images: HostImagePort = {
        save: async ({ name }) => {
            const img: SavedImage = { name, state: 'ready' };
            this.savedImages.set(name, img);
            return img;
        },
        get: async (name) => this.savedImages.get(name) ?? null,
        remove: async (name) => void this.savedImages.delete(name),
    };
}

const view = (h: ProviderHost): ProviderHost => ({ providerId: h.providerId, state: h.state, tags: { ...h.tags }, ...(h.reason ? { reason: h.reason } : {}) });

