import { isProviderError, ProviderError } from './provider-error';
import { HostPoolSchema, isControlled, parseHostPool, poolSpecHash, repairAfterSeconds } from './pool';
import { describeHostProviderConformance, FakeHostProvider } from './testing';

const perRunPool = {
    kind: 'HostPool',
    name: 'agent37-eu-perrun',
    scope: 'kodus',
    provider: 'agent37',
    lifecycle: 'perRun',
    labels: { region: 'eu-central', residency: 'eu', backend: 'microvm' },
    weight: 100,
    admission: { allowOrgs: ['org-kodus'] },
    hostClass: { kind: 'HostClass', name: 'agent37-large-cell', provider: 'agent37', agent37: { size: '4x16', ttlSeconds: 7200 } },
};

describe('host pools', () => {
    it('perRun.repairAfterSeconds must be below perRun.registrationTimeoutSeconds, and defaults to 360 s (60% of a short timeout)', () => {
        const withPerRun = (perRun: object) => ({ ...perRunPool, perRun });
        expect(parseHostPool(withPerRun({ registrationTimeoutSeconds: 600, repairAfterSeconds: 300 })).perRun.repairAfterSeconds).toBe(300);
        expect(() => parseHostPool(withPerRun({ registrationTimeoutSeconds: 600, repairAfterSeconds: 600 }))).toThrow(/repairAfterSeconds must be below/);
        expect(() => parseHostPool(withPerRun({ registrationTimeoutSeconds: 600, repairAfterSeconds: 900 }))).toThrow(/repairAfterSeconds must be below/);
        expect(repairAfterSeconds(parseHostPool(withPerRun({})).perRun)).toBe(360);
        expect(repairAfterSeconds(parseHostPool(withPerRun({ registrationTimeoutSeconds: 60 })).perRun)).toBe(36);
    });

    it('a perRun agent37 pool parses with the defaults: 4 vCPU / 16 GB, a 100 GB disk, us, 2 h dead-man, deleted 1 h after it sleeps', () => {
        const pool = parseHostPool(perRunPool);
        expect(pool.lifecycle).toBe('perRun');
        expect(pool.hostClass.provider === 'agent37' && pool.hostClass.agent37).toEqual({ size: '4x16', type: 'vm', diskGb: 100, region: 'us', ttlSeconds: 7200, deleteAfterSleepSeconds: 3600 });
        expect(pool.perRun).toEqual({ registrationTimeoutSeconds: 600, maxRunMinutes: 120 });
    });

    it('keepBuildHost is off unless named, defaults to 4 hosts and 7 idle days, stays under 14 days, and never changes the spec hash', () => {
        expect(parseHostPool(perRunPool).perRun.keepBuildHost).toBeUndefined();
        const on = (keepBuildHost: unknown) => parseHostPool({ ...perRunPool, perRun: { keepBuildHost } });
        expect(on({}).perRun.keepBuildHost).toEqual({ maxHosts: 4, idleDays: 7 });
        expect(on({ maxHosts: 2, idleDays: 3 }).perRun.keepBuildHost).toEqual({ maxHosts: 2, idleDays: 3 });
        for (const bad of [{ idleDays: 14 }, { idleDays: 0 }, { maxHosts: 0 }, { maxHosts: 51 }, { hosts: 1 }]) expect(() => on(bad)).toThrow();
        expect(poolSpecHash(on({}))).toBe(poolSpecHash(parseHostPool(perRunPool)));
    });

    it("an agent37 class may name the cell base its Run hosts start from: a kodus-cell- saved image, never an environment template", () => {
        const cls = (base: string) => ({ kind: 'HostPool', name: 'agent37-eu', scope: 'kodus', provider: 'agent37', lifecycle: 'perRun', hostClass: { kind: 'HostClass', name: 'agent37-l', provider: 'agent37', agent37: { size: '4x16', base } } });
        expect(parseHostPool(cls('kodus-cell-r42-gvisor')).hostClass).toMatchObject({ agent37: { base: 'kodus-cell-r42-gvisor' } });
        for (const base of ['kodus-env-0a1b2c3d4e-5f6a7b8c9d-0011223344556677', 'my-snapshot', `kodus-cell-${'a'.repeat(53)}`]) expect(() => parseHostPool(cls(base))).toThrow();
    });

    it('a pool whose class is another provider than its own is refused', () => {
        expect(() => parseHostPool({ ...perRunPool, provider: 'aws' })).toThrow(/provider/);
    });

    it('a pooled pool must say its capacity, with min at most max', () => {
        const pooled = { ...perRunPool, lifecycle: 'pooled' };
        expect(HostPoolSchema.safeParse(pooled).success).toBe(false);
        expect(HostPoolSchema.safeParse({ ...pooled, capacity: { min: 3, max: 2, warm: 0 } }).success).toBe(false);
        expect(HostPoolSchema.safeParse({ ...pooled, capacity: { min: 0, max: 2, warm: 1 } }).success).toBe(true);
    });

    it('a static pool is pooled, needs no capacity, and no controller acts on it', () => {
        const pool = parseHostPool({ kind: 'HostPool', name: 'kodus-static', scope: 'kodus', provider: 'static', lifecycle: 'pooled', hostClass: { kind: 'HostClass', name: 'static', provider: 'static' } });
        expect(pool.lifecycle).toBe('pooled');
        expect(isControlled(pool)).toBe(false);
        expect(isControlled(parseHostPool(perRunPool))).toBe(true);
    });

    it('an org-scoped pool names the org, and a pool name is a short slug', () => {
        expect(HostPoolSchema.safeParse({ ...perRunPool, scope: 'org:' }).success).toBe(false);
        expect(HostPoolSchema.safeParse({ ...perRunPool, scope: 'org:acme' }).success).toBe(true);
        expect(HostPoolSchema.safeParse({ ...perRunPool, name: 'Has Spaces' }).success).toBe(false);
    });

    it('the spec hash follows what shapes a host, not behaviour fields', () => {
        const a = parseHostPool(perRunPool);
        expect(poolSpecHash(parseHostPool({ ...perRunPool, weight: 5 }))).toBe(poolSpecHash(a));
        expect(poolSpecHash(parseHostPool({ ...perRunPool, hostClass: { ...perRunPool.hostClass, agent37: { size: '8x64' } } }))).not.toBe(poolSpecHash(a));
    });
});

describe('provider errors', () => {
    it('are typed, and only throttled, capacity and transient errors are retried', () => {
        const e = new ProviderError('throttled', 'rate_limited', { retryAfterMs: 5000, window: 'minute' });
        expect(isProviderError(e)).toBe(true);
        expect(isProviderError(new Error('x'))).toBe(false);
        expect(e.retryable).toBe(true);
        expect(new ProviderError('capacity_unavailable', 'no_ready_machine').retryable).toBe(true);
        expect(new ProviderError('transient', 'http_503').retryable).toBe(true);
        for (const kind of ['quota_exceeded', 'invalid_class', 'unauthorized'] as const) expect(new ProviderError(kind, 'x').retryable).toBe(false);
    });
});

describeHostProviderConformance('fake', () => {
    const provider = new FakeHostProvider({ pageSize: 2 });
    return {
        provider,
        cls: parseHostPool(perRunPool).hostClass,
        failNextCreate: (kind) => provider.failNext('create', new ProviderError(kind, `fake_${kind}`)),
        addForeignHost: async () => provider.addForeign(),
    };
});
