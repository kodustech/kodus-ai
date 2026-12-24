import { parseHostPool, type HostClass } from '@libs/runtime/fleet/pool';
import { ProviderError } from '@libs/runtime/fleet/provider-error';
import { describeHostProviderConformance } from '@libs/runtime/fleet/testing';

import { mapAgent37Error } from './agent37-errors';
import { Agent37HostProvider, CREATE_TIMEOUT_MS, enrollEnv } from './agent37-provider';
import { RECORDED_KEY, RecordedAgent37, recordedError } from './testing';

// RECORDED FROM DOCS (www.agent37.com/docs, read 2026-12-03), with the live shapes testing.ts names.

const classOf = (agent37: Record<string, unknown> = {}): HostClass =>
    parseHostPool({
        kind: 'HostPool',
        name: 'agent37-us-perrun',
        scope: 'kodus',
        provider: 'agent37',
        lifecycle: 'perRun',
        hostClass: { kind: 'HostClass', name: 'agent37-cell', provider: 'agent37', agent37: { base: 'kodus-cell-dev-a37', ...agent37 } },
    }).hostClass;
const cls = classOf();

const make = (platformHosts?: string[]) => {
    const a37 = new RecordedAgent37();
    const provider = new Agent37HostProvider({
        ...(platformHosts ? { platformHosts } : {}),
        apiUrl: 'https://api.agent37.com',
        execUrl: 'https://sandbox.agent37.app',
        instanceDomain: 'agent37.app',
        apiKey: RECORDED_KEY,
        installation: 'it',
        fetch: a37.fetch as typeof fetch,
    });
    return { a37, provider };
};
const TOKEN = 'kcf_test-token';
const request = (hostId = 'host-1', c: HostClass = cls, extra: Record<string, unknown> = {}) => ({
    hostId,
    clientToken: hostId,
    cls: c,
    from: 'kodus-env-0a1b2c3d4e-5f6a7b8c9d-0011223344556677',
    bootstrap: { hubUrl: 'https://hub.example:3410', hubCa: '-----BEGIN CERTIFICATE-----\nx\n-----END CERTIFICATE-----\n', token: TOKEN },
    tags: { installation: 'it', pool: 'agent37-us-perrun', host: hostId },
    ...extra,
});

describeHostProviderConformance('agent37 (recorded from docs)', () => {
    const { a37, provider } = make();
    return {
        provider,
        cls,
        installation: 'it',
        failNextCreate: (kind) => a37.failNext('POST /v1/instances', recordedError(kind)),
        addForeignHost: async () => a37.addInstance({ 'kodus.installation': 'someone-else', 'kodus.host': 'x' }),
    };
});

describe('the agent37 adapter', () => {
    it('findByHost returns the instance made for the host id, nothing for another host or installation', async () => {
        const { a37, provider } = make();
        const made = await provider.create(request('host-7'));
        expect((await provider.findByHost({ installation: 'it', host: 'host-7' }))?.providerId).toBe(made.providerId);
        expect(await provider.findByHost({ installation: 'it', host: 'host-8' })).toBeNull();
        expect(await provider.findByHost({ installation: 'someone-else', host: 'host-7' })).toBeNull();
        expect(a37.calls.filter((c) => c.method === 'POST' && c.path === '/v1/instances').length).toBe(1);
    });

    it('aborts a create well inside the 180 s registration window, so its lost answer is adopted and not waited for', async () => {
        const { provider } = make();
        const spy = jest.spyOn(AbortSignal, 'timeout');
        try {
            await provider.create(request('host-9'));
            const ms = spy.mock.calls.map((c) => c[0]);
            expect(ms).toContain(CREATE_TIMEOUT_MS);
            expect(CREATE_TIMEOUT_MS).toBeLessThanOrEqual(120_000);
        } finally {
            spy.mockRestore();
        }
    });

    it('creates a VM from the template with its tags, its dead-man and the bootstrap in write-only env, never in metadata or name', async () => {
        const { a37, provider } = make();
        const host = await provider.create(request());
        const call = a37.calls.find((c) => c.method === 'POST' && c.path === '/v1/instances')!;
        expect(call.headers.authorization).toBe(`Bearer ${RECORDED_KEY}`);
        const { env, ...rest } = call.body;
        expect(rest).toEqual({
            template: 'kodus-env-0a1b2c3d4e-5f6a7b8c9d-0011223344556677',
            type: 'vm',
            region: 'us',
            resources: { cpu: 4, memory: 16, disk: 100 },
            name: 'kodus-host-1',
            metadata: { 'kodus.installation': 'it', 'kodus.pool': 'agent37-us-perrun', 'kodus.host': 'host-1' },
            network: 'allow-all',
            auto_sleep: true,
            idle_timeout_seconds: 7200,
            auto_delete_seconds: 3600,
        });
        expect(JSON.parse(Buffer.from(env.KODUS_ENROLL, 'base64').toString('utf8'))).toEqual({ hubUrl: 'https://hub.example:3410', hubCa: '-----BEGIN CERTIFICATE-----\nx\n-----END CERTIFICATE-----\n', token: TOKEN });
        expect(JSON.stringify(rest)).not.toContain(TOKEN);
        expect(host).toEqual({ providerId: host.providerId, state: 'running', tags: { installation: 'it', pool: 'agent37-us-perrun', host: 'host-1' } });
    });

    it('creates the class\'s instance type: performance holds its cores', async () => {
        const { a37, provider } = make();
        await provider.create(request('host-p', classOf({ type: 'performance' })));
        expect(a37.calls.find((c) => c.method === 'POST' && c.path === '/v1/instances')!.body.type).toBe('performance');
    });

    it('starts from the class cell base when the environment has no template, and refuses a class with neither', async () => {
        const { a37, provider } = make();
        await provider.create({ ...request(), from: undefined });
        expect(a37.calls.find((c) => c.method === 'POST' && c.path === '/v1/instances')!.body.template).toBe('kodus-cell-dev-a37');
        const noBase = classOf({ base: undefined });
        await expect(provider.create({ ...request('host-2', noBase), from: undefined })).rejects.toMatchObject({ kind: 'invalid_class', code: 'no_template' });
    });

    it('a retried create finds the first one, so a lost answer never bills a second VM', async () => {
        const { a37, provider } = make();
        const a = await provider.create(request());
        const b = await provider.create(request());
        expect(b.providerId).toBe(a.providerId);
        expect(a37.calls.filter((c) => c.method === 'POST' && c.path === '/v1/instances')).toHaveLength(1);
        // Another installation's instance with the same host tag is not ours to reuse.
        const { a37: other, provider: p2 } = make();
        other.addInstance({ 'kodus.installation': 'someone-else', 'kodus.host': 'host-1' });
        await p2.create(request());
        expect(other.calls.filter((c) => c.method === 'POST' && c.path === '/v1/instances')).toHaveLength(1);
    });

    it('the network policy is the class list plus the claim hosts, deduplicated, and refused past 100 entries', async () => {
        const { a37, provider } = make();
        const net = classOf({ network: { allow: ['hub.kodus.io', '*.npmjs.org'] } });
        await provider.create({ ...request('host-1', net), egressHosts: ['Registry.NPMJS.org.', 'hub.kodus.io', 'github.com'] });
        expect(a37.calls.find((c) => c.method === 'POST' && c.path === '/v1/instances')!.body.network).toEqual({ allow: ['hub.kodus.io', '*.npmjs.org', 'registry.npmjs.org', 'github.com'] });
        const many = Array.from({ length: 100 }, (_, i) => `h${i}.example.com`);
        await expect(provider.create({ ...request('host-2', net), egressHosts: many })).rejects.toMatchObject({ kind: 'invalid_class', code: 'network_policy_too_long' });
    });

    it("the platform's hosts (the evidence bucket) join every policy, even when the pool's list forgot them", async () => {
        const { a37, provider } = make(['kodus-evidence.s3.us-east-1.amazonaws.com']);
        const net = classOf({ network: { allow: ['hub.kodus.io'] } });
        await provider.create({ ...request('host-1', net), egressHosts: ['github.com'] });
        expect(a37.calls.find((c) => c.method === 'POST' && c.path === '/v1/instances')!.body.network).toEqual({
            allow: ['hub.kodus.io', 'kodus-evidence.s3.us-east-1.amazonaws.com', 'github.com'],
        });
        // A class with no policy stays open: nothing to add to.
        await provider.create(request('host-2'));
        expect(a37.calls.filter((c) => c.method === 'POST' && c.path === '/v1/instances')[1]!.body.network).toBe('allow-all');
    });

    it('an asleep host is one whose dead-man fired: failed, so the fleet destroys it; only an explicit stop is resumable', async () => {
        const { a37, provider } = make();
        const h = await provider.create(request());
        a37.instances.get(h.providerId)!.status = 'sleeping';
        expect(await provider.get(h.providerId)).toMatchObject({ state: 'failed', reason: 'dead_man' });
        a37.instances.get(h.providerId)!.status = 'stopped';
        expect(await provider.get(h.providerId)).toMatchObject({ state: 'stopped' });
        a37.instances.get(h.providerId)!.status = 'deleting';
        expect(await provider.get(h.providerId)).toBeNull();
        expect(await provider.list({ installation: 'it' })).toEqual([]);
    });

    it('extend sets the idle timeout to the ttl and touches the host URL with the key; the edge 502 counts as traffic', async () => {
        const { a37, provider } = make();
        const h = await provider.create(request());
        await provider.extend(h.providerId, 5400);
        expect(a37.instances.get(h.providerId)!.idle_timeout_seconds).toBe(5400);
        const touch = a37.calls.find((c) => c.url.startsWith(`https://${h.providerId}.agent37.app/`))!;
        expect(touch.headers['x-agent37-key']).toBe(RECORDED_KEY);
        await provider.extend(h.providerId, 60);
        expect(a37.instances.get(h.providerId)!.idle_timeout_seconds).toBe(300);
    });

    it('resume hands a sealed, stopped host a fresh bootstrap in env before it starts, and refuses a host that is not stopped', async () => {
        const { a37, provider } = make();
        const h = await provider.create(request());
        await expect(provider.resume(h.providerId, { cls, bootstrap: request().bootstrap })).rejects.toMatchObject({ code: 'not_stopped' });
        await provider.stop(h.providerId);
        const fresh = { ...request().bootstrap, token: 'kcf_fresh' };
        const r = await provider.resume(h.providerId, { cls, bootstrap: fresh });
        expect(r.state).toBe('running');
        expect(a37.env.get(h.providerId)).toEqual(enrollEnv(fresh));
        const order = a37.calls.filter((c) => c.path.startsWith(`/v1/instances/${h.providerId}`) && c.method !== 'GET').map((c) => `${c.method} ${c.path.split('/').pop()}`);
        expect(order.slice(-2)).toEqual([`PATCH ${h.providerId}`, 'POST start']);
    });

    it('exec runs the command under timeout on the exec plane with the key header; 124 is a timed-out command', async () => {
        const { a37, provider } = make();
        const h = await provider.create(request());
        a37.execAnswer = { exit_code: 124, stdout: 'partial', stderr: '' };
        const r = await provider.exec(h.providerId, "journalctl -u 'kodus-cell'", { timeoutSeconds: 30 });
        expect(r).toEqual({ exitCode: 124, stdout: 'partial', stderr: '', timedOut: true });
        const call = a37.calls.find((c) => c.path.endsWith('/exec'))!;
        expect(call.url.startsWith('https://sandbox.agent37.app/')).toBe(true);
        expect(call.headers['x-agent37-key']).toBe(RECORDED_KEY);
        expect(call.headers.authorization).toBeUndefined();
        expect(call.body).toEqual({ command: `timeout -k 5 30 sh -c 'journalctl -u '\\''kodus-cell'\\'''` });
    });

    it('quotas: the memory awake against the workspace limit; asleep and stopped instances never count', async () => {
        const { a37, provider } = make();
        a37.billing = { ...a37.billing, memory_limit_gb: 40 };
        a37.addInstance(null, 'running', 16);
        a37.addInstance(null, 'sleeping', 32);
        a37.addInstance(null, 'stopped', 32);
        expect(await provider.quotas(cls)).toMatchObject({ canStart: true, activeHosts: 1, maxActiveHosts: 2, startsRemaining: { minute: null, hour: null, day: null }, classAvailable: true });
        a37.addInstance(null, 'running', 16);
        expect((await provider.quotas(cls))!.canStart).toBe(false);
        a37.billing = { ...a37.billing, memory_limit_gb: 200, past_due: true };
        expect((await provider.quotas(cls))!.canStart).toBe(false);
    });

    it('quotas: names what fills the account (every awake instance, ours or not), bounded, and counts the transitional states', async () => {
        const { a37, provider } = make();
        a37.billing = { ...a37.billing, memory_limit_gb: 40 };
        a37.addInstance(null, 'running', 32, 'someone-else');
        a37.addInstance(null, 'stopping', 8, 'kodus-host-a');
        a37.addInstance(null, 'sleeping', 32, 'asleep');
        a37.addInstance(null, 'stopped', 32, 'parked');
        const q = (await provider.quotas(cls))!;
        expect(q.canStart).toBe(false);
        expect(q.account).toMatchObject({ usedGb: 40, limitGb: 40, needGb: 16, pastDue: false, awakeCount: 2 });
        expect(q.account!.awake.map((i) => [i.name, i.status, i.memoryGb])).toEqual(expect.arrayContaining([['someone-else', 'running', 32], ['kodus-host-a', 'stopping', 8]]));
        expect(q.account!.awake).toHaveLength(2);
        expect(q.account!.awake[0]).toHaveProperty('providerId');
        // Bounded: a crowded account lists at most 10, but counts all.
        for (let i = 0; i < 14; i++) a37.addInstance(null, 'running', 1, `n${i}`);
        const crowded = (await provider.quotas(cls))!.account!;
        expect(crowded.awake).toHaveLength(10);
        expect(crowded.awakeCount).toBe(16);
        expect(crowded.usedGb).toBe(54);
    });

    it('describe: the VM shape and its list price with the disk', () => {
        const { provider } = make();
        expect(provider.describe(cls)).toEqual({ vcpu: 4, memoryMb: 16_384, diskGb: 100, usdPerHour: 0.0616 });
        expect(provider.describe(classOf({ size: '8x64', diskGb: 60 }))).toEqual({ vcpu: 8, memoryMb: 65_536, diskGb: 60, usdPerHour: 0.1827 });
        // performance: 4x the default compute rate, vm's 2.5x, the disk at the same rate.
        expect(provider.describe(classOf({ size: '8x64', diskGb: 60, type: 'performance' }))).toEqual({ vcpu: 8, memoryMb: 65_536, diskGb: 60, usdPerHour: 0.2879 });
        // Its cores held for it alone cost less than a shared 8x64: the memory is most of the price.
        expect(provider.describe(classOf({ size: '8x32', diskGb: 100, type: 'performance' }))).toEqual({ vcpu: 8, memoryMb: 32_768, diskGb: 100, usdPerHour: 0.1701 });
        expect(() => provider.describe(parseHostPool({ kind: 'HostPool', name: 'f', scope: 'kodus', provider: 'fake', lifecycle: 'perRun', hostClass: { kind: 'HostClass', name: 'f', provider: 'fake' } }).hostClass)).toThrow(ProviderError);
    });

    it('images are workspace templates: snapshot saves, get reads, remove is idempotent', async () => {
        const { a37, provider } = make();
        const h = await provider.create(request());
        expect(await provider.images.save({ providerId: h.providerId, name: 'kodus-env-x' })).toEqual({ name: 'kodus-env-x', state: 'saving' });
        a37.templates.get('kodus-env-x')!.status = 'ready';
        expect(await provider.images.get('kodus-env-x')).toEqual({ name: 'kodus-env-x', state: 'ready' });
        await provider.images.remove('kodus-env-x');
        await expect(provider.images.remove('kodus-env-x')).resolves.toBeUndefined();
        expect(await provider.images.get('kodus-env-x')).toBeNull();
    });

    it('images.get reads the revision GET /v1/templates/{name} says, so a base saved again under its name is told apart', async () => {
        const { a37, provider } = make();
        const h = await provider.create(request());
        await provider.images.save({ providerId: h.providerId, name: 'kodus-cell-base' });
        Object.assign(a37.templates.get('kodus-cell-base')!, { status: 'ready', revision: 5 });
        expect(await provider.images.get('kodus-cell-base')).toEqual({ name: 'kodus-cell-base', state: 'ready', revision: '5' });
    });
});

describe('agent37 errors', () => {
    it.each([
        [401, { error: { code: 'invalid_api_key', message: 'm' } }, 'unauthorized', 'invalid_api_key'],
        [402, { error: { code: 'insufficient_balance', message: 'm' } }, 'quota_exceeded', 'insufficient_balance'],
        [409, { error: { code: 'instance_limit_reached', message: 'm' } }, 'quota_exceeded', 'instance_limit_reached'],
        [503, { error: { code: 'no_capacity', message: 'm' } }, 'capacity_unavailable', 'no_capacity'],
        [409, { error: { code: 'try_again', message: 'm' } }, 'transient', 'try_again'],
        [502, { error: 'upstream_unreachable' }, 'transient', 'upstream_unreachable'],
        [418, { error: { code: 'a message with spaces', message: 'm' } }, 'transient', 'http_418'],
    ] as const)('%i %j is %s', (status, body, kind, code) => {
        const e = mapAgent37Error(status, body, new Headers());
        expect(e.kind).toBe(kind);
        expect(e.code).toBe(code);
        expect(e.message).not.toContain('m ');
    });

    it('keeps agent37 waits: Retry-After, or the documented default', () => {
        expect(mapAgent37Error(429, { error: { code: 'rate_limited' } }, new Headers({ 'retry-after': '12' })).detail.retryAfterMs).toBe(12_000);
        expect(mapAgent37Error(503, { error: { code: 'no_capacity' } }, new Headers()).detail.retryAfterMs).toBe(60_000);
    });
});
