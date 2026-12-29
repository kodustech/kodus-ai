import { parseHostPool } from '@libs/runtime/fleet/pool';
import { ProviderError } from '@libs/runtime/fleet/provider-error';
import { FakeHostProvider } from '@libs/runtime/fleet/testing';
import { devSealKey } from '../testing/dev-seal-key';

import { fleetHostId } from './fleet-store';
import { CRASH_READ_COMMAND, REPAIR_COMMAND, runPerRunHost, type PerRunHostDeps } from './per-run-host';
import { FakeClock, FakeHubFleet, FixedTemplates, InMemoryFleetStore, InMemoryTemplateStore, RecordingSteps } from './testing';
import { StoreTemplateResolver } from './template/template-store';

const pool = (provider: 'fake' | 'agent37' = 'fake', base?: string, network?: { allow: string[] }, perRun: Record<string, number> = {}) =>
    parseHostPool({
        kind: 'HostPool',
        name: 'agent37-eu-perrun',
        scope: 'kodus',
        provider,
        lifecycle: 'perRun',
        hostClass: provider === 'agent37' ? { kind: 'HostClass', name: 'agent37-large-cell', provider: 'agent37', agent37: { size: '4x16', ...(base ? { base } : {}), ...(network ? { network } : {}) } } : { kind: 'HostClass', name: 'fake', provider: 'fake' },
        perRun: { registrationTimeoutSeconds: 600, maxRunMinutes: 120, ...perRun },
    });

/** A perRun pool with one Run waiting for its host, and everything the workflow talks to. */
function world(opts: { provider?: 'fake' | 'agent37'; base?: string; template?: string | null; registersAfterMs?: number | null; /** Per created host (0 = the first), overriding registersAfterMs. */ registersByHost?: Array<number | null>; boundKey?: string; network?: { allow: string[] }; perRun?: Record<string, number> } = {}) {
    const clock = new FakeClock();
    const store = new InMemoryFleetStore(clock);
    const poolId = store.addPool(pool(opts.provider ?? 'fake', opts.base, opts.network, opts.perRun));
    const boundKey = opts.boundKey ?? 'run:org-a/r-1';
    store.addDemand({ poolId, boundKey, organizationId: 'org-a', environmentId: 'env-1', runId: 'r-1' });
    const provider = new FakeHostProvider({ installation: 'it', startState: 'running' });
    const hub = new FakeHubFleet();
    const hostId = fleetHostId(poolId, boundKey);
    const bootedAt = new Map<string, number>();
    const steps = new RecordingSteps(clock, () => {
        const created = [...provider.hosts.values()].map((h) => h.tags.host);
        created.forEach((id, idx) => {
            if (!bootedAt.has(id)) bootedAt.set(id, clock.t);
            const after = opts.registersByHost && idx in opts.registersByHost ? opts.registersByHost[idx] : opts.registersAfterMs === undefined ? 20_000 : opts.registersAfterMs;
            if (after !== null && clock.t - bootedAt.get(id)! >= after) store.connected.add(id);
        });
    });
    const deps: PerRunHostDeps = {
        step: steps.step,
        sleep: steps.sleep,
        now: clock.now,
        store,
        hub,
        providerFor: (kind) => (kind === 'fake' || kind === 'agent37' ? provider : undefined),
        templates: new FixedTemplates(opts.template === undefined ? 'kodus-env-a1-b2-c3' : opts.template),
        installation: 'it',
        bootstrap: { hubUrl: 'https://hub.example:3410', hubCa: 'CA' },
        sealKey: devSealKey(),
    };
    const input = { hostId, poolId, boundKey, organizationId: 'org-a', environmentId: 'env-1' };
    /** The Run stops asking for the host (its demand expires) once the clock passes `at`. */
    const runEndsAt = (at: number) => {
        const d = store.demand.get(`${poolId}\n${boundKey}`)!;
        d.expiresAt = at;
    };
    return { clock, store, provider, hub, steps, deps, input, hostId, poolId, boundKey, runEndsAt };
}

describe('the perRun host workflow', () => {
    // Behavior: a agent37 class with a network policy gets the environment's claim hosts, read once in a step, on its create.
    it("reads the environment's claim hosts once and sends them with the create of a class with a network policy; none without one", async () => {
        for (const network of [{ allow: ['hub.example'] }, undefined]) {
            const w = world({ provider: 'agent37', network });
            const asked: Array<[string, string | null]> = [];
            w.deps.egressHosts = { hostsFor: async (org, env) => (asked.push([org, env]), ['registry.npmjs.org']) };
            const creates: Array<{ egressHosts?: readonly string[] }> = [];
            const create = w.provider.create.bind(w.provider);
            w.provider.create = async (req) => (creates.push(req), create(req));
            w.runEndsAt(60_000);
            await runPerRunHost(w.input, w.deps);
            if (network) {
                expect(asked).toEqual([['org-a', 'env-1']]);
                expect(creates.map((c) => c.egressHosts)).toEqual([['registry.npmjs.org']]);
            } else {
                expect(asked).toEqual([]);
                expect(creates[0]).not.toHaveProperty('egressHosts');
            }
        }
    });

    // docs/runtime/e2e-suites.md section 5: one host per shard of a suite run, kept for the re-run, gone with the suite.
    it("a suite shard's host boots from the environment's template and stays up between its first pass and its re-run, while no claim holds it, until the suite run ends its demand", async () => {
        const w = world({ provider: 'agent37', boundKey: 'suite:org-a/sr-1/0' });
        const suiteEndsAt = w.clock.t + 40 * 60_000;
        w.runEndsAt(suiteEndsAt);
        const hostState: Array<{ at: number; provider: string }> = [];
        const sleep = w.deps.sleep;
        w.deps.sleep = async (ms) => {
            await sleep(ms);
            const elapsed = w.clock.t - (suiteEndsAt - 40 * 60_000);
            // first pass from minute 2 to 12, nothing for 8 minutes (the other shards finish), the re-run from 20 to 24.
            w.store.claims.set(w.hostId, (elapsed >= 2 * 60_000 && elapsed < 12 * 60_000) || (elapsed >= 20 * 60_000 && elapsed < 24 * 60_000) ? 1 : 0);
            hostState.push({ at: elapsed, provider: [...w.provider.hosts.values()][0]?.state ?? 'none' });
        };
        expect(await runPerRunHost(w.input, w.deps)).toEqual({ outcome: 'served' });
        expect([...w.provider.hosts.values()][0].from).toBe('kodus-env-a1-b2-c3');
        expect(w.provider.hosts.size).toBe(1);
        // Up through the gap with no claim; only the end of the suite's demand (minute 40) retires it.
        expect(hostState.filter((h) => h.at < 39 * 60_000).every((h) => h.provider === 'running')).toBe(true);
        expect(w.hub.retired).toEqual([w.hostId]);
        expect(w.store.events.map((e) => e.to).slice(-2)).toEqual(['terminating', 'terminated']);
    });

    it('creates one host from the template with a single-use token, serves the Run until it stops asking, then retires the cell and destroys the host', async () => {
        const w = world();
        w.runEndsAt(w.clock.t + 30 * 60_000);
        const r = await runPerRunHost(w.input, w.deps);
        expect(r).toEqual({ outcome: 'served' });
        const [host] = [...w.provider.hosts.values()];
        expect(w.provider.hosts.size).toBe(1);
        expect(host.from).toBe('kodus-env-a1-b2-c3');
        expect(host.bootstrap).toEqual({ hubUrl: 'https://hub.example:3410', hubCa: 'CA', token: w.hub.minted[0].token });
        expect(host.state).toBe('gone');
        expect(w.hub.retired).toEqual([w.hostId]);
        expect(w.store.hosts.get(w.hostId)!.state).toBe('terminated');
        expect(w.store.events.map((e) => e.to)).toEqual(['requested', 'provisioning', 'bootstrapping', 'ready', 'terminating', 'terminated']);
    });

    it('never keeps a usable token in a step output: it is sealed to the host', async () => {
        const w = world();
        w.runEndsAt(w.clock.t + 60_000);
        await runPerRunHost(w.input, w.deps);
        expect(JSON.stringify([...w.steps.outputs.values()])).not.toContain(w.hub.minted[0].token);
    });

    it('pushes the dead-man TTL forward while the Run lives', async () => {
        const w = world();
        w.runEndsAt(w.clock.t + 30 * 60_000);
        await runPerRunHost(w.input, w.deps);
        expect(w.provider.calls.filter((c) => c.op === 'extend').length).toBeGreaterThanOrEqual(5);
    });

    it('a host whose cell never registers is destroyed at the registration timeout and its Run is told why', async () => {
        const w = world({ registersAfterMs: null });
        // The Run keeps asking through the whole registration window (its acquire renews the demand).
        w.runEndsAt(w.clock.t + 60 * 60_000);
        const r = await runPerRunHost(w.input, w.deps);
        expect(r).toEqual({ outcome: 'failed', failure: 'registration_timeout' });
        expect(w.store.demand.get(`${w.poolId}\n${w.boundKey}`)!.failure).toBe('registration_timeout');
        expect([...w.provider.hosts.values()][0].state).toBe('gone');
        expect(w.store.hosts.get(w.hostId)!.state).toBe('terminated');
        expect(w.store.pools.get(w.poolId)!.status.consecutiveFailures).toBe(1);
    });

    it('a agent37 pool with no template for the environment fails before any create', async () => {
        const w = world({ provider: 'agent37', template: null });
        expect(await runPerRunHost(w.input, w.deps)).toEqual({ outcome: 'failed', failure: 'template_missing' });
        expect(w.provider.calls.filter((c) => c.op === 'create')).toEqual([]);
        expect(w.hub.minted).toEqual([]);
    });

    it("a agent37 Run host of an environment with no template of its own starts from the pool's cell base: the Run builds cold instead of failing", async () => {
        const w = world({ provider: 'agent37', base: 'kodus-cell-r42-gvisor', template: null });
        w.runEndsAt(w.clock.t + 60_000);
        expect(await runPerRunHost(w.input, w.deps)).toEqual({ outcome: 'served' });
        expect([...w.provider.hosts.values()].map((h) => h.from)).toEqual(['kodus-cell-r42-gvisor']);
    });

    it("the environment's own template wins over the cell base", async () => {
        const w = world({ provider: 'agent37', base: 'kodus-cell-r42-gvisor' });
        w.runEndsAt(w.clock.t + 60_000);
        await runPerRunHost(w.input, w.deps);
        expect([...w.provider.hosts.values()].map((h) => h.from)).toEqual(['kodus-env-a1-b2-c3']);
    });

    // The worker never compares a Run's two sides on machines of different cell bases (a pool apply between their hosts):
    // it reads which base each host was made from on the host row.
    it.each([
        ['from the environment template built on it', 'kodus-env-a1-b2-c3'],
        ['booted from it cold', null],
    ])("records on the host row the cell base its machine runs, %s", async (_how, template) => {
        const w = world({ provider: 'agent37', base: 'kodus-cell-r42-gvisor', template });
        w.runEndsAt(w.clock.t + 60_000);
        await runPerRunHost(w.input, w.deps);
        expect((await w.store.host(w.hostId))?.cellBase).toBe('kodus-cell-r42-gvisor');
    });

    it('records the cell base of the replacement host too, and none for a provider without one', async () => {
        const w = world({ provider: 'agent37', base: 'kodus-cell-r42-gvisor', registersByHost: [null, 20_000] });
        w.runEndsAt(w.clock.t + 3_600_000);
        await runPerRunHost(w.input, w.deps);
        expect((await w.store.host(`${w.hostId}-r1`))?.cellBase).toBe('kodus-cell-r42-gvisor');
        const fake = world();
        fake.runEndsAt(fake.clock.t + 60_000);
        await runPerRunHost(fake.input, fake.deps);
        expect((await fake.store.host(fake.hostId))?.cellBase ?? null).toBeNull();
    });

    // A Run asked while its environment's template is still being built used to boot a second host from the cell base
    // and fail `environment_not_prepared` (two cells, neither with a prepared image): now its host waits for the template.
    describe('a Run asked while the environment template is being built', () => {
        const BASE = 'kodus-cell-r42-gvisor';
        const key = { organizationId: 'org-a', environmentId: 'env-1', poolId: 'agent37-eu-perrun', fingerprint: 'f'.repeat(64), cellBase: BASE };
        const building = async (w: ReturnType<typeof world>) => {
            const templates = new InMemoryTemplateStore();
            await templates.begin({ ...key, name: 'kodus-env-built-1', setupHostId: 'setup-1' });
            w.deps.templates = new StoreTemplateResolver(templates);
            return templates;
        };

        it('waits for it without creating a host, then starts the host from the ready template', async () => {
            const w = world({ provider: 'agent37', base: BASE, template: null });
            const templates = await building(w);
            w.runEndsAt(w.clock.t + 60 * 60_000);
            const sleep = w.deps.sleep;
            const asked = w.clock.t;
            let createdBeforeReady: number | undefined;
            w.deps.sleep = async (ms) => {
                await sleep(ms);
                // The build finishes 10 minutes after the Run asked.
                if (createdBeforeReady === undefined && w.clock.t - asked >= 10 * 60_000) {
                    createdBeforeReady = w.provider.calls.filter((c) => c.op === 'create').length;
                    await templates.promote(key);
                }
            };
            expect(await runPerRunHost(w.input, w.deps)).toEqual({ outcome: 'served' });
            expect([...w.provider.hosts.values()].map((h) => h.from)).toEqual(['kodus-env-built-1']);
            expect(w.clock.t - asked).toBeGreaterThanOrEqual(10 * 60_000);
            // No host existed while it waited: the one create came after the template was ready.
            expect(createdBeforeReady).toBe(0);
        });

        const failsWhileWaiting = async (reason: string) => {
            const w = world({ provider: 'agent37', base: BASE, template: null });
            const templates = await building(w);
            w.runEndsAt(w.clock.t + 60 * 60_000);
            const sleep = w.deps.sleep;
            const asked = w.clock.t;
            w.deps.sleep = async (ms) => {
                await sleep(ms);
                if (w.clock.t - asked >= 5 * 60_000) await templates.fail(key, reason, 'setup-1');
            };
            return w;
        };

        it("ends the Run's demand `template_failed` when the environment's own setup failed, with no host made and the pool's breaker untouched", async () => {
            const w = await failsWhileWaiting('bake_failed');
            expect(await runPerRunHost(w.input, w.deps)).toEqual({ outcome: 'failed', failure: 'template_failed' });
            expect(w.provider.calls.filter((c) => c.op === 'create')).toEqual([]);
            expect(w.store.demand.get(`${w.poolId}\n${w.boundKey}`)?.failure).toBe('template_failed');
            expect(w.store.hosts.get(w.hostId)!.state).toBe('terminated');
            expect(w.store.pools.get(w.poolId)!.status.consecutiveFailures ?? 0).toBe(0);
        });

        it('a build that failed for the platform (not the environment) boots the host cold, as before', async () => {
            const w = await failsWhileWaiting('build_error:boom');
            expect(await runPerRunHost(w.input, w.deps)).toEqual({ outcome: 'served' });
            expect([...w.provider.hosts.values()].map((h) => h.from)).toEqual([BASE]);
        });

        it('the check after the wait never triggers a build', async () => {
            const w = await failsWhileWaiting('bake_failed');
            const resolve = jest.fn(w.deps.templates.resolve.bind(w.deps.templates));
            const peek = jest.fn(w.deps.templates.peek!.bind(w.deps.templates));
            w.deps.templates = { resolve, peek, build: w.deps.templates.build!.bind(w.deps.templates) } as typeof w.deps.templates;
            await runPerRunHost(w.input, w.deps);
            expect(peek).toHaveBeenCalledTimes(1);
            expect(resolve).toHaveBeenCalledTimes(1);
        });

        it('stops waiting when the Run stops asking, and makes no host', async () => {
            const w = world({ provider: 'agent37', base: BASE, template: null });
            await building(w);
            w.runEndsAt(w.clock.t + 3 * 60_000);
            expect(await runPerRunHost(w.input, w.deps)).toEqual({ outcome: 'served' });
            expect(w.provider.calls.filter((c) => c.op === 'create')).toEqual([]);
            expect(w.store.hosts.get(w.hostId)!.state).toBe('terminated');
        });

        it('a ready template is used at once, and a failure from before this Run (nothing building) keeps the cold boot', async () => {
            const ready = world({ provider: 'agent37', base: BASE });
            ready.runEndsAt(ready.clock.t + 60_000);
            const before = ready.clock.t;
            await runPerRunHost(ready.input, ready.deps);
            expect([...ready.provider.hosts.values()].map((h) => h.from)).toEqual(['kodus-env-a1-b2-c3']);
            expect(ready.clock.t - before).toBeLessThan(5 * 60_000);

            const w = world({ provider: 'agent37', base: BASE, template: null });
            const templates = await building(w);
            await templates.fail(key, 'build_error', 'setup-1');
            w.runEndsAt(w.clock.t + 60_000);
            expect(await runPerRunHost(w.input, w.deps)).toEqual({ outcome: 'served' });
            expect([...w.provider.hosts.values()].map((h) => h.from)).toEqual([BASE]);
        });

        it("the environment's own setup failure from before this Run (nothing building) ends the demand `template_failed` at once: no cold host that could never pass", async () => {
            const w = world({ provider: 'agent37', base: BASE, template: null });
            const templates = await building(w);
            await templates.fail(key, 'bake_failed:boot:command_failed: npm start exited 1', 'setup-1');
            w.runEndsAt(w.clock.t + 60 * 60_000);
            const asked = w.clock.t;
            expect(await runPerRunHost(w.input, w.deps)).toEqual({ outcome: 'failed', failure: 'template_failed' });
            expect(w.provider.calls.filter((c) => c.op === 'create')).toEqual([]);
            expect(w.store.demand.get(`${w.poolId}\n${w.boundKey}`)?.failure).toBe('template_failed');
            expect(w.store.pools.get(w.poolId)!.status.consecutiveFailures ?? 0).toBe(0);
            expect(w.clock.t - asked).toBeLessThan(60_000);
        });

        // The stop puts `retries_stopped:<n>:` in front of the build's own failure: the third bake failure, and a setup the
        // product refused (stopped at its first). Both are the environment's own, and a cold host could not pass either.
        it.each([
            ['the third bake failure', ['bake_failed:a', 'bake_failed:b', 'bake_failed:boot:command_failed: npm start exited 1'], 'retries_stopped:3:bake_failed:'],
            ['a setup the product refused', ['setup_refused:token_unavailable'], 'retries_stopped:1:setup_refused:'],
        ])("%s, stored behind its stop, ends the demand `template_failed` at once with no host made", async (_name, failures, stored) => {
            const w = world({ provider: 'agent37', base: BASE, template: null });
            const templates = await building(w);
            for (const [i, f] of failures.entries()) {
                if (i > 0) await templates.begin({ ...key, name: `kodus-env-built-${i + 1}`, setupHostId: `setup-${i + 1}` });
                await templates.fail(key, f, `setup-${i + 1}`);
            }
            expect(templates.rows[0].failure).toBe(`retries_stopped:${failures.length}:${failures[failures.length - 1]}`);
            w.runEndsAt(w.clock.t + 60 * 60_000);
            expect(await runPerRunHost(w.input, w.deps)).toEqual({ outcome: 'failed', failure: 'template_failed' });
            expect(w.provider.calls.filter((c) => c.op === 'create')).toEqual([]);
        });

        // The cell's image bake failed after the setup was Ready (cell.seal nack): Kodus's failure, never the environment's. Stored as
        // `image_bake_failed:<reason>`, or, before that word existed, as `bake_failed:<the cell's reason>`.
        it.each([
            ['image_bake_failed:error: bake volume logs_data'],
            ['bake_failed:error: bake volume logs_data'],
            ['bake_failed:timeout'],
            ['retries_stopped:3:bake_failed:cleanup_pending@template'],
        ])('a platform bake failure (%s) from before the Run boots a Run whose pair shares one host cold, never `template_failed`', async (failure) => {
            const w = world({ provider: 'agent37', base: BASE, template: null });
            const templates = await building(w);
            await templates.fail(key, failure, 'setup-1');
            w.runEndsAt(w.clock.t + 60_000);
            expect(await runPerRunHost(w.input, w.deps)).toEqual({ outcome: 'served' });
            expect([...w.provider.hosts.values()].map((h) => h.from)).toEqual([BASE]);
        });

        it('a platform bake failure ends a Run split per side `template_unavailable` (a cold side cannot pass alone), with an alarm and the breaker untouched', async () => {
            const w = world({ provider: 'agent37', base: BASE, template: null, boundKey: 'run:org-a/r-1/pr' });
            const logged: Array<{ msg: string; fields: Record<string, unknown> }> = [];
            w.deps.log = (msg, fields) => void logged.push({ msg, fields });
            const templates = await building(w);
            await templates.fail(key, 'image_bake_failed:error', 'setup-1');
            w.runEndsAt(w.clock.t + 60 * 60_000);
            expect(await runPerRunHost(w.input, w.deps)).toEqual({ outcome: 'failed', failure: 'template_unavailable' });
            expect(w.provider.calls.filter((c) => c.op === 'create')).toEqual([]);
            expect(w.store.demand.get(`${w.poolId}\n${w.boundKey}`)?.failure).toBe('template_unavailable');
            expect(w.store.pools.get(w.poolId)!.status.consecutiveFailures ?? 0).toBe(0);
            expect(logged).toContainEqual({ msg: 'fleet.host.template_unavailable', fields: expect.objectContaining({ boundKey: 'run:org-a/r-1/pr', failure: 'image_bake_failed:error' }) });
            // One alarm per failed build (template.bake_failed), never one per host of every Run that waits on it.
            expect(logged.find((l) => l.msg === 'fleet.host.template_unavailable')?.fields).not.toHaveProperty('alarm');
        });

        it('a platform bake failure while the Run waits ends a split Run `template_unavailable`, and a blocked setup still ends it `template_failed`', async () => {
            const w = world({ provider: 'agent37', base: BASE, template: null, boundKey: 'run:org-a/r-1/base' });
            const templates = await building(w);
            w.runEndsAt(w.clock.t + 60 * 60_000);
            const sleep = w.deps.sleep;
            const asked = w.clock.t;
            w.deps.sleep = async (ms) => {
                await sleep(ms);
                if (w.clock.t - asked >= 5 * 60_000) await templates.fail(key, 'image_bake_failed:timeout', 'setup-1');
            };
            expect(await runPerRunHost(w.input, w.deps)).toEqual({ outcome: 'failed', failure: 'template_unavailable' });

            const blocked = world({ provider: 'agent37', base: BASE, template: null, boundKey: 'run:org-a/r-1/base' });
            const t2 = await building(blocked);
            await t2.fail(key, 'bake_failed:boot:command_failed: npm start exited 1', 'setup-1');
            blocked.runEndsAt(blocked.clock.t + 60 * 60_000);
            expect(await runPerRunHost(blocked.input, blocked.deps)).toEqual({ outcome: 'failed', failure: 'template_failed' });
        });

        it("a suite shard's host does not wait for the template", async () => {
            const w = world({ provider: 'agent37', base: BASE, template: null, boundKey: 'suite:org-a/sr-1/0' });
            await building(w);
            w.runEndsAt(w.clock.t + 60_000);
            await runPerRunHost(w.input, w.deps);
            expect([...w.provider.hosts.values()].map((h) => h.from)).toEqual([BASE]);
        });
    });

    it('a throttled create waits what the provider asked and retries with the same client token: one host', async () => {
        const w = world();
        w.runEndsAt(w.clock.t + 60_000);
        w.provider.failNext('create', new ProviderError('throttled', 'rate_limited', { retryAfterMs: 30_000, window: 'minute' }));
        const before = w.clock.t;
        expect(await runPerRunHost(w.input, w.deps)).toEqual({ outcome: 'served' });
        expect(w.provider.hosts.size).toBe(1);
        expect(w.provider.calls.filter((c) => c.op === 'create').length).toBe(2);
        expect(w.clock.t - before).toBeGreaterThanOrEqual(30_000);
    });

    it('a create the provider refuses for good fails the host without a second try', async () => {
        const w = world();
        w.provider.failNext('create', new ProviderError('unauthorized', 'unauthorized', { status: 401 }));
        expect(await runPerRunHost(w.input, w.deps)).toEqual({ outcome: 'failed', failure: 'provider_refused' });
        expect(w.provider.calls.filter((c) => c.op === 'create').length).toBe(1);
        expect(w.hub.retired).toEqual([w.hostId]);
    });

    // Another replica's host took the room the reconcile pass counted: the account is full for now, not refused for good.
    it('a create refused because the account is full waits for room past the create attempts, and is served once a host ends', async () => {
        const w = world();
        w.runEndsAt(w.clock.t + 300_000);
        // More refusals than createAttempts (6): a refused create for room is not counted against them.
        for (let i = 0; i < 8; i++) w.provider.failNext('create', new ProviderError('quota_exceeded', 'instance_limit_reached', { status: 402 }));
        const before = w.clock.t;
        expect(await runPerRunHost(w.input, w.deps)).toEqual({ outcome: 'served' });
        expect(w.provider.calls.filter((c) => c.op === 'create').length).toBe(9);
        expect(w.provider.hosts.size).toBe(1);
        expect(w.clock.t - before).toBeGreaterThanOrEqual(8 * 15_000);
    });

    // A shard's host and a Run's both wait for the same room (dev 2026-12-07: one host in the account): whichever create came
    // first after a host ended took it, and a shard that did kept the Run waiting for its whole suite. Runs go first.
    it.each([
        ["a suite shard's", 'suite:org-a/s-1/0'],
        ["a preview's", 'run:org-a/prv_aaaaaaaaaaaaaaaaaaaaaaaaaa.1'],
    ])('%s host waiting for room does not take it while a Run in the pool waits for a machine, and takes it once none does', async (_who, boundKey) => {
        const w = world({ boundKey });
        const logged: Array<Record<string, unknown>> = [];
        w.deps.log = (msg, meta) => void logged.push({ msg, ...meta });
        w.store.addDemand({ poolId: w.poolId, boundKey: 'run:org-a/r-9', organizationId: 'org-a', environmentId: 'env-1', runId: 'r-9', ttlMs: 100_000 });
        const runGone = w.clock.t + 100_000;
        w.provider.failNext('create', new ProviderError('quota_exceeded', 'instance_limit_reached', { status: 402 }));
        const createdAt: number[] = [];
        const create = w.provider.create.bind(w.provider);
        w.provider.create = async (req) => (createdAt.push(w.clock.t), create(req));
        await runPerRunHost(w.input, w.deps);
        // The first create was refused for room; no other was sent while the Run asked for room.
        expect(createdAt.length).toBe(2);
        expect(createdAt[1]).toBeGreaterThanOrEqual(runGone);
        expect(logged.some((l) => l.msg === 'fleet.host.yields_to_run')).toBe(true);
    });

    it("a Run's host waiting for room does not yield to another Run: only a suite shard's does", async () => {
        const w = world();
        w.runEndsAt(w.clock.t + 300_000);
        w.store.addDemand({ poolId: w.poolId, boundKey: 'run:org-a/r-9', organizationId: 'org-a', environmentId: 'env-1', runId: 'r-9', ttlMs: 300_000 });
        w.provider.failNext('create', new ProviderError('quota_exceeded', 'instance_limit_reached', { status: 402 }));
        const createdAt: number[] = [];
        const create = w.provider.create.bind(w.provider);
        w.provider.create = async (req) => (createdAt.push(w.clock.t), create(req));
        expect(await runPerRunHost(w.input, w.deps)).toEqual({ outcome: 'served' });
        expect(createdAt.length).toBe(2);
        // Asked again one room wait later, not after the other Run.
        expect(createdAt[1] - createdAt[0]).toBeLessThan(60_000);
    });

    it('a create the account stays too full for fails provider_unavailable at the pool\'s room deadline, never provider_refused', async () => {
        // roomWaitSeconds 900: the room deadline is the boot window, as before the knob existed.
        const w = world({ perRun: { roomWaitSeconds: 900 } });
        w.runEndsAt(w.clock.t + 6 * 3_600_000);
        for (let i = 0; i < 200; i++) w.provider.failNext('create', new ProviderError('quota_exceeded', 'instance_limit_reached', { status: 402 }));
        expect(await runPerRunHost(w.input, w.deps)).toEqual({ outcome: 'failed', failure: 'provider_unavailable' });
        expect(w.provider.hosts.size).toBe(0);
    });

    // A burst never fails for room: a full account is a queue. The wait outlives the boot window, and the host's own
    // deadlines (boot, registration) count from when the create went through, not from when the Run asked.
    it('a create that waits for room past the boot window is served, and its boot and registration deadlines start when it was made', async () => {
        const w = world();
        w.runEndsAt(w.clock.t + 25 * 60_000 + 60_000);
        // 80 refusals x 15 s = 20 min: past the 15 min boot window.
        for (let i = 0; i < 80; i++) w.provider.failNext('create', new ProviderError('quota_exceeded', 'instance_limit_reached', { status: 402 }));
        const before = w.clock.t;
        expect(await runPerRunHost(w.input, w.deps)).toEqual({ outcome: 'served' });
        expect(w.clock.t - before).toBeGreaterThanOrEqual(80 * 15_000);
        expect(w.provider.hosts.size).toBe(1);
    });

    it('a room wait that ends at the pool\'s deadline is not the pool\'s fault: the breaker does not count it', async () => {
        const w = world({ perRun: { roomWaitSeconds: 600 } });
        w.runEndsAt(w.clock.t + 6 * 3_600_000);
        for (let i = 0; i < 200; i++) w.provider.failNext('create', new ProviderError('quota_exceeded', 'instance_limit_reached', { status: 402 }));
        expect(await runPerRunHost(w.input, w.deps)).toEqual({ outcome: 'failed', failure: 'provider_unavailable' });
        expect(w.store.pools.get(w.poolId)!.status.consecutiveFailures ?? 0).toBe(0);
        expect(w.store.demand.get(`${w.poolId}\n${w.boundKey}`)!.failure).toBe('provider_unavailable');
    });

    it('a provider with no machine to give (capacity_unavailable) is waited for like a full account, past the create attempts', async () => {
        const w = world();
        w.runEndsAt(w.clock.t + 3_600_000);
        for (let i = 0; i < 10; i++) w.provider.failNext('create', new ProviderError('capacity_unavailable', 'no_capacity', { retryAfterMs: 60_000, status: 503 }));
        expect(await runPerRunHost(w.input, w.deps)).toEqual({ outcome: 'served' });
        expect(w.provider.calls.filter((c) => c.op === 'create').length).toBe(11);
    });

    it('a host waiting for room stops when its Run stops asking: no host is made for a Run that is gone', async () => {
        const w = world();
        w.runEndsAt(w.clock.t + 120_000);
        for (let i = 0; i < 200; i++) w.provider.failNext('create', new ProviderError('quota_exceeded', 'instance_limit_reached', { status: 402 }));
        expect(await runPerRunHost(w.input, w.deps)).toEqual({ outcome: 'served' });
        expect(w.provider.hosts.size).toBe(0);
        expect(w.provider.calls.filter((c) => c.op === 'create').length).toBeLessThan(15);
    });

    it('mints an enrollment token that lives for the room wait, the boot and the registration (the hub caps it at an hour)', async () => {
        const w = world({ perRun: { roomWaitSeconds: 1200 } });
        w.runEndsAt(w.clock.t + 60_000);
        await runPerRunHost(w.input, w.deps);
        expect(w.hub.minted[0].ttlSeconds).toBe(1200 + 900 + 600);
        const capped = world({ perRun: { roomWaitSeconds: 1500, registrationTimeoutSeconds: 1500 } });
        capped.runEndsAt(capped.clock.t + 60_000);
        await runPerRunHost(capped.input, capped.deps);
        expect(capped.hub.minted[0].ttlSeconds).toBe(3600);
    });

    it('logs each create the provider turned down with its code, so a host that fails provider_unavailable says what the provider answered', async () => {
        const w = world();
        const logged: Array<{ msg: string; fields: Record<string, unknown> }> = [];
        w.deps.log = (msg, fields) => void logged.push({ msg, fields });
        for (let i = 0; i < 200; i++) w.provider.failNext('create', new ProviderError('transient', 'http_503', { status: 503 }));
        expect(await runPerRunHost(w.input, w.deps)).toEqual({ outcome: 'failed', failure: 'provider_unavailable' });
        const lines = logged.filter((l) => l.msg === 'fleet.host.create_refused');
        expect(lines.length).toBe(w.provider.calls.filter((c) => c.op === 'create').length);
        expect(lines[0].fields).toEqual({ hostId: w.hostId, attempt: 0, kind: 'transient', code: 'http_503', status: 503 });
    });

    it('adopts the host a create made when its answer was lost, instead of failing at the registration deadline', async () => {
        const w = world();
        const logged: Array<{ msg: string; fields: Record<string, unknown> }> = [];
        w.deps.log = (msg, fields) => void logged.push({ msg, fields });
        // The provider made the host; the answer never came, and the retry delay is past the registration window.
        w.provider.failNextCreateAfterMaking(new ProviderError('transient', 'network', { retryAfterMs: 400_000 }));
        expect(await runPerRunHost(w.input, w.deps)).toEqual({ outcome: 'served' });
        expect(w.provider.hosts.size).toBe(1);
        expect(w.provider.calls.filter((c) => c.op === 'create').length).toBe(1);
        const adopted = logged.filter((l) => l.msg === 'fleet.host.adopted');
        expect(adopted).toEqual([{ msg: 'fleet.host.adopted', fields: { hostId: w.hostId, providerId: [...w.provider.hosts.keys()][0], attempt: 0 } }]);
    });

    it("counts a host the provider refused for the account, so an alert pages instead of a log line nobody reads", async () => {
        const w = world();
        const failed: string[] = [];
        w.provider.failNext('create', new ProviderError('unauthorized', 'credit_required', { status: 402 }));
        await runPerRunHost(w.input, { ...w.deps, metrics: { hostFailed: (r) => void failed.push(r) } });
        expect(failed).toEqual(['provider_refused']);
    });

    // The preview's two hours count from its app being up, the host's from its create: with the same limit the host went first and
    // left a preview that read as open on a machine already gone.
    it("a preview's host outlives the preview's own limit by the boot, and still ends", async () => {
        const w = world({ boundKey: 'run:org-a/prv_aaaaaaaaaaaaaaaaaaaaaaaaaa.1' });
        const before = w.clock.t;
        w.runEndsAt(before + 24 * 3_600_000);
        expect(await runPerRunHost(w.input, w.deps)).toEqual({ outcome: 'expired' });
        expect(w.clock.t - before).toBeGreaterThanOrEqual((120 + 25) * 60_000);
        expect(w.clock.t - before).toBeLessThan((120 + 30) * 60_000);
        expect(w.hub.retired).toEqual([w.hostId]);
    });

    it("a pool's shorter Run limit does not cut a preview's own two hours", async () => {
        const w = world({ boundKey: 'run:org-a/prv_aaaaaaaaaaaaaaaaaaaaaaaaaa.1', perRun: { maxRunMinutes: 30 } });
        const before = w.clock.t;
        w.runEndsAt(before + 24 * 3_600_000);
        expect(await runPerRunHost(w.input, w.deps)).toEqual({ outcome: 'expired' });
        expect(w.clock.t - before).toBeGreaterThanOrEqual((120 + 25) * 60_000);
    });

    it('a Run that keeps asking past maxRunMinutes loses its host: the dead-man bound holds even when the Run does not end', async () => {
        const w = world();
        w.runEndsAt(w.clock.t + 24 * 3_600_000);
        expect(await runPerRunHost(w.input, w.deps)).toEqual({ outcome: 'expired' });
        expect([...w.provider.hosts.values()][0].state).toBe('gone');
    });

    it('a process that dies anywhere resumes the same workflow and still makes one host', async () => {
        for (let crashAt = 1; crashAt < 16; crashAt++) {
            const w = world();
            w.runEndsAt(w.clock.t + 60_000);
            w.steps.crashAfter = crashAt;
            void runPerRunHost(w.input, w.deps);
            await w.steps.crashed;
            expect(await runPerRunHost(w.input, w.deps)).toEqual({ outcome: 'served' });
            expect(w.provider.hosts.size).toBe(1);
            expect(w.hub.minted.length).toBe(1);
        }
    });

    it('a create that reached the provider but whose answer was never kept is sent again with the same token and client token: one host', async () => {
        for (const step of ['token', 'create:0', 'host.bootstrapping']) {
            const w = world();
            w.runEndsAt(w.clock.t + 60_000);
            w.steps.crashInside = step;
            void runPerRunHost(w.input, w.deps);
            await w.steps.crashed;
            expect(await runPerRunHost(w.input, w.deps)).toEqual({ outcome: 'served' });
            expect(w.provider.hosts.size).toBe(1);
            // A mint whose answer was lost mints again; the hub replaces the unused token, so only the second is live.
            const used = [...w.provider.hosts.values()][0].bootstrap!.token;
            expect(used).toBe(w.hub.minted[w.hub.minted.length - 1].token);
        }
    });

    // A leaked host: a claim row nobody released (a workflow that died, a release that raced a boot) keeps the host
    // for its whole hard expiry. The Run or suite that owned it is over, so the fleet takes it back on its own.
    describe('a host whose Run or suite run is over', () => {
        it.each([['a Run', 'run:org-a/r-1/pr'], ['a suite shard', 'suite:org-a/sr-1/0']])('%s that ended leaves a claim nobody released: the host is retired after the grace, not at the claim\'s hard expiry', async (_n, boundKey) => {
            const w = world({ boundKey });
            const endedAt = w.clock.t + 10 * 60_000;
            w.runEndsAt(endedAt);
            w.store.claims.set(w.hostId, 1);
            w.store.consumerEndedAt.set(boundKey, endedAt);
            expect(await runPerRunHost(w.input, w.deps)).toEqual({ outcome: 'served' });
            expect(w.store.hosts.get(w.hostId)!.state).toBe('terminated');
            expect(w.store.events.find((e) => e.to === 'terminating')!.reason).toBe('abandoned');
            // Within minutes of the end, not at the 2 h bound of the pool.
            expect(w.clock.t - endedAt).toBeLessThan(15 * 60_000);
            expect(w.hub.retired).toEqual([w.hostId]);
        });

        it('keeps the host while the consumer is not over, whatever the claims say', async () => {
            const w = world({ boundKey: 'suite:org-a/sr-1/0' });
            w.runEndsAt(w.clock.t + 10 * 60_000);
            w.store.claims.set(w.hostId, 1);
            expect(await runPerRunHost(w.input, w.deps)).toEqual({ outcome: 'expired' });
        });

        it('keeps the host while its demand is live, even if the consumer reads as over', async () => {
            const w = world({ boundKey: 'run:org-a/r-1/pr' });
            w.runEndsAt(w.clock.t + 24 * 3_600_000);
            w.store.claims.set(w.hostId, 1);
            w.store.consumerEndedAt.set(w.boundKey, w.clock.t);
            expect(await runPerRunHost(w.input, w.deps)).toEqual({ outcome: 'expired' });
        });

        it('keeps the host of a claim held for diagnosis: its machines are evidence', async () => {
            const w = world({ boundKey: 'run:org-a/r-1/pr' });
            w.runEndsAt(w.clock.t + 10 * 60_000);
            w.store.claims.set(w.hostId, 1);
            w.store.heldOnHost.add(w.hostId);
            w.store.consumerEndedAt.set(w.boundKey, w.clock.t);
            expect(await runPerRunHost(w.input, w.deps)).toEqual({ outcome: 'expired' });
        });
    });

    // The PR side's builder pushes its PR image after its release, and the Run's suite shards wait for that image: a host
    // destroyed as soon as its Run stops asking ended the push (the image stayed pending, every shard timed out).
    it("keeps a Run's PR-side host up after the Run stops asking while its released builder still pushes the PR image, then destroys it", async () => {
        const w = world({ boundKey: 'run:org-a/r-1/pr' });
        const runEndsAt = w.clock.t + 20 * 60_000;
        const pushEndsAt = runEndsAt + 9 * 60_000;
        w.runEndsAt(runEndsAt);
        w.store.pushes.set(w.hostId, 1);
        const sleep = w.deps.sleep;
        w.deps.sleep = async (ms) => {
            await sleep(ms);
            if (w.clock.t >= pushEndsAt) w.store.pushes.set(w.hostId, 0);
        };
        expect(await runPerRunHost(w.input, w.deps)).toEqual({ outcome: 'served' });
        expect(w.hub.retired).toEqual([w.hostId]);
        const served = w.store.events.find((e) => e.to === 'terminating');
        expect(served?.reason).toBe('served');
        // Not torn down when the Run stopped asking (minute 20): only once the push ended (minute 29).
        expect(w.clock.t).toBeGreaterThanOrEqual(pushEndsAt);
    });

    // Measured on dev (2026-12-05): a Run waited for room in a one-host pool while the previous Run's host sat out the 25 min push hold
    // for a PR image nobody but an e2e suite reads; the waiting Run timed out (capacity_timeout). Per-run hosts are never rebound.
    describe('a PR image push held while another Run waits for room', () => {
        const waiter = (w: ReturnType<typeof world>, over: Partial<{ boundKey: string; poolId: string }> = {}) =>
            w.store.addDemand({ poolId: over.poolId ?? w.poolId, boundKey: over.boundKey ?? 'run:org-a/r-2', organizationId: 'org-a', environmentId: 'env-1', runId: 'r-2', ttlMs: 3 * 3_600_000 });
        /** The push ends at `at` (what the hold waits for when nothing asks for the room). */
        const pushEndsAt = (w: ReturnType<typeof world>, at: number) => {
            const sleep = w.deps.sleep;
            w.deps.sleep = async (ms) => {
                await sleep(ms);
                if (w.clock.t >= at) w.store.pushes.set(w.hostId, 0);
            };
        };

        it('is not held: the host is destroyed once the Run stops asking, and the push it would have kept is marked failed', async () => {
            const w = world({ boundKey: 'run:org-a/r-1/pr' });
            const runEndsAt = w.clock.t + 20 * 60_000;
            w.runEndsAt(runEndsAt);
            w.store.pushes.set(w.hostId, 1);
            waiter(w);
            expect(await runPerRunHost(w.input, w.deps)).toEqual({ outcome: 'served' });
            expect(w.clock.t).toBeLessThan(runEndsAt + 5 * 60_000);
            expect(w.store.events.find((e) => e.to === 'terminating')?.reason).toBe('served');
            expect(w.store.abandonedPushes).toEqual([{ hostId: w.hostId, reason: 'host_released_for_waiting_run' }]);
            expect(w.hub.retired).toEqual([w.hostId]);
        });

        it('releases the host the moment a Run starts waiting, not before', async () => {
            const w = world({ boundKey: 'run:org-a/r-1/pr' });
            const runEndsAt = w.clock.t + 20 * 60_000;
            const waiterAt = runEndsAt + 6 * 60_000;
            w.runEndsAt(runEndsAt);
            w.store.pushes.set(w.hostId, 1);
            const sleep = w.deps.sleep;
            w.deps.sleep = async (ms) => {
                await sleep(ms);
                if (w.clock.t >= waiterAt && !w.store.demand.has(`${w.poolId}\nrun:org-a/r-2`)) waiter(w);
            };
            expect(await runPerRunHost(w.input, w.deps)).toEqual({ outcome: 'served' });
            expect(w.clock.t).toBeGreaterThanOrEqual(waiterAt);
            expect(w.clock.t).toBeLessThan(waiterAt + 2 * 60_000);
            expect(w.store.abandonedPushes).toHaveLength(1);
        });

        it.each([
            ['a demand of another pool', { poolId: 'other-pool' }],
            ['a suite shard demand', { boundKey: 'suite:org-a/s-1/0' }],
        ])('is still held for %s', async (_name, over) => {
            const w = world({ boundKey: 'run:org-a/r-1/pr' });
            const runEndsAt = w.clock.t + 20 * 60_000;
            w.runEndsAt(runEndsAt);
            w.store.pushes.set(w.hostId, 1);
            waiter(w, over);
            pushEndsAt(w, runEndsAt + 9 * 60_000);
            expect(await runPerRunHost(w.input, w.deps)).toEqual({ outcome: 'served' });
            expect(w.clock.t).toBeGreaterThanOrEqual(runEndsAt + 9 * 60_000);
            expect(w.store.abandonedPushes).toEqual([]);
        });

        it('is still held when the waiting Run already has a host, or its demand lapsed', async () => {
            const w = world({ boundKey: 'run:org-a/r-1/pr' });
            const runEndsAt = w.clock.t + 20 * 60_000;
            w.runEndsAt(runEndsAt);
            w.store.pushes.set(w.hostId, 1);
            waiter(w);
            w.store.demand.get(`${w.poolId}\nrun:org-a/r-2`)!.hostId = 'host-of-r-2';
            waiter(w, { boundKey: 'run:org-a/r-3' });
            w.store.demand.get(`${w.poolId}\nrun:org-a/r-3`)!.expiresAt = runEndsAt + 1;
            pushEndsAt(w, runEndsAt + 9 * 60_000);
            expect(await runPerRunHost(w.input, w.deps)).toEqual({ outcome: 'served' });
            expect(w.clock.t).toBeGreaterThanOrEqual(runEndsAt + 9 * 60_000);
            expect(w.store.abandonedPushes).toEqual([]);
        });
    });

    it('a host with no PR image push left is destroyed as soon as its Run stops asking', async () => {
        const w = world({ boundKey: 'run:org-a/r-1/pr' });
        const runEndsAt = w.clock.t + 20 * 60_000;
        w.runEndsAt(runEndsAt);
        expect(await runPerRunHost(w.input, w.deps)).toEqual({ outcome: 'served' });
        expect(w.clock.t).toBeLessThan(runEndsAt + 5 * 60_000);
    });

    it('a host lost while it serves (its cell gone) is destroyed and the Run is told', async () => {
        const w = world();
        w.runEndsAt(w.clock.t + 30 * 60_000);
        const sleep = w.deps.sleep;
        w.deps.sleep = async (ms) => {
            await sleep(ms);
            if (w.store.hosts.get(w.hostId)?.state === 'ready' && w.clock.t > Date.parse('2026-11-17T12:10:00Z')) w.store.connected.delete(w.hostId);
        };
        expect(await runPerRunHost(w.input, w.deps)).toEqual({ outcome: 'failed', failure: 'host_lost' });
        expect(w.store.demand.get(`${w.poolId}\n${w.boundKey}`)!.failure).toBe('host_lost');
    });

    it('a database blip while the host boots or serves does not cost the Run its host', async () => {
        const w = world();
        w.runEndsAt(w.clock.t + 30 * 60_000);
        for (const read of ['hostCell', 'liveClaimsOnHost', 'insertHost'] as const) {
            const original = (w.store[read] as (...a: unknown[]) => Promise<unknown>).bind(w.store);
            let blips = 1;
            (w.store as any)[read] = async (...a: unknown[]) => {
                if (blips-- > 0) throw new Error('connection terminated unexpectedly');
                return original(...a);
            };
        }
        expect(await runPerRunHost(w.input, w.deps)).toEqual({ outcome: 'served' });
    });

    // v-core N9: the provider made the host, then the database failed to record it. The machine must still be destroyed.
    it('a database error right after the provider made the host never leaves the machine running', async () => {
        const w = world();
        w.runEndsAt(w.clock.t + 60_000);
        const moveHost = w.store.moveHost.bind(w.store);
        w.store.moveHost = async (...a: Parameters<typeof moveHost>) => {
            if (a[1] === 'provisioning') throw new Error('connection terminated unexpectedly');
            return moveHost(...a);
        };
        await runPerRunHost(w.input, w.deps).catch(() => undefined);
        const hosts = [...w.provider.hosts.values()];
        expect(hosts).toHaveLength(1);
        expect(hosts[0].state).toBe('gone');
    });

    describe('teardown', () => {
        it('a hub that cannot retire the cell does not keep the host alive: the host is destroyed, and the cell is retired once the hub answers again', async () => {
            const w = world();
            w.runEndsAt(w.clock.t + 60_000);
            // Longer than one retried step: the hub is down for a while.
            w.hub.failRetires = 20;
            const retire = w.hub.retire.bind(w.hub);
            let hostWhenRetired: string | undefined;
            w.hub.retire = async (id) => {
                await retire(id);
                hostWhenRetired = [...w.provider.hosts.values()][0].state;
            };
            expect(await runPerRunHost(w.input, w.deps)).toEqual({ outcome: 'served' });
            // The machine did not wait for the hub.
            expect(hostWhenRetired).toBe('gone');
            expect(w.hub.retired).toEqual([w.hostId]);
            expect(w.store.hosts.get(w.hostId)!.state).toBe('terminated');
        });

        it('a provider that fails to destroy is asked again until it accepts; the row is terminated only after that', async () => {
            const w = world();
            w.runEndsAt(w.clock.t + 60_000);
            for (let i = 0; i < 12; i++) w.provider.failNext('destroy', new ProviderError('transient', 'http_503', { status: 503 }));
            expect(await runPerRunHost(w.input, w.deps)).toEqual({ outcome: 'served' });
            expect(w.provider.calls.filter((c) => c.op === 'destroy').length).toBe(13);
            expect([...w.provider.hosts.values()][0].state).toBe('gone');
            expect(w.store.hosts.get(w.hostId)!.state).toBe('terminated');
        });

        it('a store that fails while the host failure is recorded still has the host destroyed and its cell retired', async () => {
            const w = world({ registersAfterMs: null });
            // The Run keeps asking through the whole registration window (its acquire renews the demand).
            w.runEndsAt(w.clock.t + 60 * 60_000);
            const failDemand = w.store.failDemand.bind(w.store);
            let broken = 10;
            w.store.failDemand = async (...a) => {
                if (broken-- > 0) throw new Error('connection terminated');
                return failDemand(...a);
            };
            await expect(runPerRunHost(w.input, w.deps)).rejects.toThrow('connection terminated');
            expect([...w.provider.hosts.values()][0].state).toBe('gone');
            // The first host was replaced once (registration_timeout), the replacement failed too: both retired and terminated.
            expect(w.hub.retired).toEqual([w.hostId, `${w.hostId}-r1`]);
            expect(w.store.hosts.get(w.hostId)!.state).toBe('terminated');
            // The other failure records still ran.
            expect(w.store.pools.get(w.poolId)!.status.consecutiveFailures).toBe(1);
        });

        it('a transient store error while the failure is recorded is retried, so the Run is still told why', async () => {
            const w = world({ registersAfterMs: null });
            // The Run keeps asking through the whole registration window (its acquire renews the demand).
            w.runEndsAt(w.clock.t + 60 * 60_000);
            const failDemand = w.store.failDemand.bind(w.store);
            let broken = 1;
            w.store.failDemand = async (...a) => {
                if (broken-- > 0) throw new Error('connection terminated');
                return failDemand(...a);
            };
            expect(await runPerRunHost(w.input, w.deps)).toEqual({ outcome: 'failed', failure: 'registration_timeout' });
            expect(w.store.demand.get(`${w.poolId}\n${w.boundKey}`)!.failure).toBe('registration_timeout');
        });

        it('a teardown that never succeeds gives up at its bound, marks the host failed, and ends the workflow in error', async () => {
            const w = world();
            w.runEndsAt(w.clock.t + 60_000);
            w.hub.failRetires = Number.POSITIVE_INFINITY;
            const before = w.clock.t;
            await expect(runPerRunHost(w.input, w.deps)).rejects.toThrow(/teardown/);
            // The host itself was destroyed; only the hub never answered.
            expect([...w.provider.hosts.values()][0].state).toBe('gone');
            expect(w.store.hosts.get(w.hostId)).toMatchObject({ state: 'failed', lastError: 'teardown_failed' });
            // It kept trying for at least a day: longer than any dead-man TTL and the cell's certificate.
            expect(w.clock.t - before).toBeGreaterThanOrEqual(24 * 3_600_000);
        });

        it('a process that dies during teardown resumes it and still ends with one host destroyed and the cell retired', async () => {
            const w = world();
            w.runEndsAt(w.clock.t + 60_000);
            w.hub.failRetires = 8;
            await runPerRunHost(w.input, w.deps);
            const total = w.steps.ran.length;
            for (let crashAt = total - 6; crashAt < total; crashAt++) {
                const v = world();
                v.runEndsAt(v.clock.t + 60_000);
                v.hub.failRetires = 8;
                v.steps.crashAfter = crashAt;
                void runPerRunHost(v.input, v.deps);
                await v.steps.crashed;
                expect(await runPerRunHost(v.input, v.deps)).toEqual({ outcome: 'served' });
                expect(v.hub.retired).toEqual([v.hostId]);
                expect(v.store.hosts.get(v.hostId)!.state).toBe('terminated');
            }
        });
    });

    describe('a host the provider is slow to boot', () => {
        /** The provider says `pending` for its hosts until `bootMs` after the first create. */
        const slowBoot = (w: ReturnType<typeof world>, bootMs: number) => {
            const get = w.provider.get.bind(w.provider);
            const asked = w.clock.t;
            w.provider.get = async (id) => {
                const h = w.provider.hosts.get(id);
                if (h && h.state !== 'gone') h.state = w.clock.t - asked < bootMs ? 'pending' : h.state === 'pending' ? 'running' : h.state;
                return get(id);
            };
        };

        // Behavior: the registration window counts from when the provider reports the host running, not from the create request.
        it('registers and is served when the boot alone outlasts the registration window: one host, no replacement', async () => {
            const w = world({ perRun: { registrationTimeoutSeconds: 180 }, registersAfterMs: 8 * 60_000 + 20_000 });
            slowBoot(w, 8 * 60_000);
            w.runEndsAt(w.clock.t + 30 * 60_000);
            const out = await runPerRunHost(w.input, w.deps);
            expect(out).toEqual({ outcome: 'served' });
            expect(w.provider.calls.filter((c) => c.op === 'create')).toHaveLength(1);
            expect(w.store.hosts.get(`${w.hostId}-r1`)).toBeUndefined();
        });

        // Behavior: the enrollment token lives for the boot and the registration window, so a cell that boots late can still enroll.
        it('mints the enrollment token for the boot budget plus the registration window', async () => {
            for (const [perRun, ttl] of [
                // roomWaitSeconds 0: the token's room share (the test below) is left out.
                [{ registrationTimeoutSeconds: 180, roomWaitSeconds: 0 }, 900 + 180],
                [{ registrationTimeoutSeconds: 300, bootTimeoutSeconds: 900, roomWaitSeconds: 0 }, 900 + 300],
            ] as const) {
                const w = world({ perRun });
                w.runEndsAt(w.clock.t + 60_000);
                await runPerRunHost(w.input, w.deps);
                expect(w.hub.minted.map((m) => m.ttlSeconds)).toEqual([ttl]);
            }
        });

        // Behavior: a provider that never reports the host running fails it at the boot budget, without a replacement.
        // A host that never boots has no cell either: a registered cell counts as running (the test below).
        it('fails registration_timeout at bootTimeoutSeconds when the provider never reports the host running', async () => {
            const w = world({ perRun: { registrationTimeoutSeconds: 180, bootTimeoutSeconds: 120 }, registersAfterMs: null });
            slowBoot(w, 24 * 3_600_000);
            w.runEndsAt(w.clock.t + 60 * 60_000);
            const before = w.clock.t;
            const out = await runPerRunHost(w.input, w.deps);
            expect(out).toEqual({ outcome: 'failed', failure: 'registration_timeout' });
            expect(w.clock.t - before).toBeLessThan(5 * 60_000);
            expect(w.provider.calls.filter((c) => c.op === 'create')).toHaveLength(1);
        });

        // Measured on dev (2026-12-05): a host asked for by a Run that had given up (capacity_timeout) kept booting ~8 min and was
        // destroyed only once it was ready, holding a slot of a one-host pool all that time.
        it("destroys a Run's host that is still booting when its Run stops asking, instead of at ready", async () => {
            const w = world({ registersAfterMs: 8 * 60_000 + 20_000 });
            slowBoot(w, 8 * 60_000);
            const before = w.clock.t;
            w.runEndsAt(before + 2 * 60_000);
            expect(await runPerRunHost(w.input, w.deps)).toEqual({ outcome: 'served' });
            expect(w.clock.t - before).toBeLessThan(3 * 60_000);
            expect([...w.provider.hosts.values()].map((h) => h.state)).toEqual(['gone']);
            expect(w.hub.retired).toEqual([w.hostId]);
        });

        // Measured on dev (2026-12-07): agent37 kept a host `provisioning` for 10 min while its cell registered and the Run's two
        // sides started on it. A placed Run stops renewing its demand (120 s), so the boot poll read the Run as gone and destroyed
        // the host under the Run's live claims; the Run then waited for a host until it timed out.
        it("serves a host whose cell registered while the provider still says it boots, and keeps it while the Run's claims run on it", async () => {
            const w = world({ perRun: { registrationTimeoutSeconds: 180 }, registersAfterMs: 30_000 });
            slowBoot(w, 24 * 3_600_000);
            const before = w.clock.t;
            // Placed on the host: the Run asks no more (its demand lapses at 2 min), its claims run until 10 min.
            w.runEndsAt(before + 2 * 60_000);
            const claimsEndAt = before + 10 * 60_000;
            w.store.liveClaimsOnHost = async () => (w.clock.t < claimsEndAt ? 1 : 0);
            expect(await runPerRunHost(w.input, w.deps)).toEqual({ outcome: 'served' });
            expect(w.clock.t).toBeGreaterThanOrEqual(claimsEndAt);
            expect(w.store.events.filter((e) => e.hostId === w.hostId).map((e) => e.to)).toEqual(expect.arrayContaining(['bootstrapping', 'ready', 'terminating']));
            expect(w.store.hosts.get(w.hostId)!.lastError).toBeUndefined();
            expect(w.provider.calls.filter((c) => c.op === 'create')).toHaveLength(1);
        });

        it("destroys a Run's host whose cell has not registered when its Run stops asking", async () => {
            const w = world({ registersAfterMs: null });
            const before = w.clock.t;
            w.runEndsAt(before + 2 * 60_000);
            expect(await runPerRunHost(w.input, w.deps)).toEqual({ outcome: 'served' });
            expect(w.clock.t - before).toBeLessThan(3 * 60_000);
            expect([...w.provider.hosts.values()].map((h) => h.state)).toEqual(['gone']);
        });

        it("keeps booting a suite shard's host whose demand lapsed (only a Run's host is given back)", async () => {
            const w = world({ boundKey: 'suite:org-a/s-1/0', registersAfterMs: 5 * 60_000 });
            w.runEndsAt(w.clock.t + 60_000);
            await runPerRunHost(w.input, w.deps);
            expect(w.store.events.some((e) => e.to === 'ready')).toBe(true);
        });
    });

    describe('a host whose cell does not register', () => {
        const FAILED_OUT = [
            '\u25cf kodus-cell-injector.service loaded failed failed Kodus cell injector',
            '  docker.service loaded failed failed Docker',
            'not a unit line $(rm -rf /)',
            '  evil name.service loaded failed failed x',
        ].join('\n');
        const logOf = (w: ReturnType<typeof world>) => {
            const logged: Array<{ msg: string; fields: Record<string, unknown> }> = [];
            w.deps.log = (msg, fields) => void logged.push({ msg, fields });
            return logged;
        };
        const repairs = (w: ReturnType<typeof world>) => w.provider.execCommands.filter((c) => c.command.includes('start --no-block kodus-cell.service'));
        /** The cell of the host the repair ran on starts, as it would after systemctl start. */
        const repairStartsCell = (w: ReturnType<typeof world>) => {
            const exec = w.provider.exec.bind(w.provider);
            w.provider.exec = async (id, command, opts) => {
                if (command.includes('start --no-block kodus-cell.service')) w.store.connected.add(w.provider.hosts.get(id)!.tags.host);
                return exec(id, command, opts);
            };
        };

        it('is repaired once after the repair threshold, and a cell that then registers is served with no replacement', async () => {
            const w = world({ registersAfterMs: null });
            w.runEndsAt(w.clock.t + 60 * 60_000);
            w.provider.execOutputs.set('systemctl --failed', FAILED_OUT);
            repairStartsCell(w);
            const logged = logOf(w);
            expect(await runPerRunHost(w.input, w.deps)).toEqual({ outcome: 'served' });
            expect(repairs(w).length).toBe(1);
            // The cell's start failures are read first (crashLoopOf), then the failed units, then the repair.
            expect(w.provider.execCommands.map((c) => c.command)).toEqual([CRASH_READ_COMMAND, 'systemctl --failed --no-legend --no-pager', REPAIR_COMMAND]);
            const line = logged.filter((l) => l.msg === 'fleet.host.repair');
            expect(line.length).toBe(1);
            expect(line[0].fields).toEqual({ hostId: w.hostId, providerId: [...w.provider.hosts.keys()][0], boundKey: w.boundKey, failedUnits: ['kodus-cell-injector.service', 'docker.service'], ok: true });
            expect(JSON.stringify(line)).not.toContain('rm -rf');
            expect(w.provider.hosts.size).toBe(1);
            expect(logged.some((l) => l.msg === 'fleet.host.replaced')).toBe(false);
            expect(w.clock.t).toBeGreaterThanOrEqual(360_000);
        });

        it('that still does not register at the deadline is torn down (its journal kept) and replaced once; the replacement is served', async () => {
            const w = world({ registersByHost: [null, 20_000] });
            w.runEndsAt(w.clock.t + 60 * 60_000);
            const logged = logOf(w);
            w.provider.execOutputs.set('journalctl', 'cell: Dependency failed\n');
            expect(await runPerRunHost(w.input, w.deps)).toEqual({ outcome: 'served' });
            const [first, second] = [...w.provider.hosts.values()];
            expect(w.provider.hosts.size).toBe(2);
            expect(first.state).toBe('gone');
            expect(second.state).toBe('gone');
            expect(second.tags.host).toBe(`${w.hostId}-r1`);
            // One repair on the first host; the replacement registers before its own threshold.
            expect(repairs(w).map((c) => c.providerId)).toEqual([first.providerId]);
            expect(logged.find((l) => l.msg === 'fleet.host.replaced')!.fields).toEqual({ hostId: w.hostId, newHostId: `${w.hostId}-r1`, providerId: first.providerId, newProviderId: second.providerId, boundKey: w.boundKey, reason: 'registration_timeout' });
            // The dead host's row says why; the replacement has its own row, and the Run's demand is not failed.
            expect(w.store.hosts.get(w.hostId)).toMatchObject({ state: 'terminated', lastError: 'registration_timeout' });
            expect(w.store.hosts.get(`${w.hostId}-r1`)).toMatchObject({ state: 'terminated', boundKey: w.boundKey });
            expect(w.store.demand.get(`${w.poolId}\n${w.boundKey}`)!.failure).toBeUndefined();
            expect(w.hub.retired).toEqual([w.hostId, `${w.hostId}-r1`]);
            // Its journal was captured before the destroy.
            const begins = logged.filter((l) => l.msg === 'fleet.host_logs.begin');
            expect(begins[0].fields).toMatchObject({ hostId: w.hostId, providerId: first.providerId, reasons: ['host_registration_timeout'] });
            expect(logged.filter((l) => l.msg === 'fleet.host_log').some((l) => l.fields.hostId === w.hostId && String(l.fields.line).includes('Dependency failed'))).toBe(true);
            expect(w.store.pools.get(w.poolId)!.status.consecutiveFailures).toBe(0);
        });

        it('that is replaced by a host that does not register either fails with registration_timeout: two hosts made, both destroyed', async () => {
            const w = world({ registersAfterMs: null });
            // The Run keeps asking through the whole registration window (its acquire renews the demand).
            w.runEndsAt(w.clock.t + 60 * 60_000);
            const logged = logOf(w);
            expect(await runPerRunHost(w.input, w.deps)).toEqual({ outcome: 'failed', failure: 'registration_timeout' });
            expect(w.provider.hosts.size).toBe(2);
            expect([...w.provider.hosts.values()].every((h) => h.state === 'gone')).toBe(true);
            expect(logged.filter((l) => l.msg === 'fleet.host.replaced').length).toBe(1);
            expect(logged.filter((l) => l.msg === 'fleet.host_logs.begin').length).toBe(2);
            expect(w.store.demand.get(`${w.poolId}\n${w.boundKey}`)!.failure).toBe('registration_timeout');
            expect(w.store.hosts.get(w.hostId)).toMatchObject({ state: 'terminated', lastError: 'registration_timeout' });
            expect(w.store.hosts.get(`${w.hostId}-r1`)).toMatchObject({ state: 'terminated', lastError: 'registration_timeout' });
        });

        it('that registers before the repair threshold costs no exec and no replacement', async () => {
            const w = world();
            w.runEndsAt(w.clock.t + 60_000);
            const logged = logOf(w);
            expect(await runPerRunHost(w.input, w.deps)).toEqual({ outcome: 'served' });
            expect(w.provider.calls.some((c) => c.op === 'exec')).toBe(false);
            expect(w.provider.hosts.size).toBe(1);
            expect(logged.some((l) => l.msg === 'fleet.host.repair' || l.msg === 'fleet.host.replaced')).toBe(false);
        });

        it('that is warm is repaired but never replaced', async () => {
            const w = world({ registersAfterMs: null, boundKey: 'warm:org-a/env-1/a1b2c3d4e5f6' });
            const logged = logOf(w);
            expect(await runPerRunHost(w.input, w.deps)).toEqual({ outcome: 'failed', failure: 'registration_timeout' });
            expect(w.provider.hosts.size).toBe(1);
            expect(repairs(w).length).toBe(1);
            expect(logged.some((l) => l.msg === 'fleet.host.replaced')).toBe(false);
        });

        // dev 2026-12-04: a cell base passed the browser image by local id; every cell enrolled, then exited at start every 10 s
        // until the deadline, and the replacement, from the same base, did the same. Synthetic output in the journal's shape.
        const CRASH_LINE = '{"time":"2026-12-04T22:29:29Z","level":"ERROR","msg":"cell.failed","err":"docker-gvisor: browser image \\"sha256:0123abcd\\" is not pinned by digest (repo@sha256:...)"}';
        /** n start failures as the journal answers them: systemd's -o cat is the JSON alone, hostinit's line carries its time and unit first. */
        const crashes = (n: number, hostinit = false) =>
            Array.from({ length: n }, (_, i) => [`cell.start ${i}`, hostinit ? `2026-12-04T22:29:${10 + i}Z kodus-cell: ${CRASH_LINE}` : CRASH_LINE, 'main process exited: exit status 1'].join('\n')).join('\n');

        it('whose cell keeps exiting at start fails cell_crashloop at the repair check: no restart, no replacement, the reason logged', async () => {
            const w = world({ registersAfterMs: null });
            w.runEndsAt(w.clock.t + 60 * 60_000);
            const logged = logOf(w);
            w.provider.execOutputs.set('journalctl -u kodus-cell.service', crashes(14, true));
            const t0 = w.clock.t;
            expect(await runPerRunHost(w.input, w.deps)).toEqual({ outcome: 'failed', failure: 'cell_crashloop' });
            expect(w.provider.hosts.size).toBe(1);
            expect(repairs(w).length).toBe(0);
            expect(logged.some((l) => l.msg === 'fleet.host.replaced')).toBe(false);
            const line = logged.find((l) => l.msg === 'fleet.host.crashloop');
            expect(line!.fields).toMatchObject({ hostId: w.hostId, providerId: [...w.provider.hosts.keys()][0], boundKey: w.boundKey, failures: 14 });
            expect(String(line!.fields.err)).toContain('is not pinned by digest');
            expect(w.store.demand.get(`${w.poolId}\n${w.boundKey}`)!.failure).toBe('cell_crashloop');
            expect(w.store.hosts.get(w.hostId)).toMatchObject({ state: 'terminated', lastError: 'cell_crashloop' });
            // A broken cell is the pool's trouble: the breaker counts it, so a base that breaks every cell stops being used.
            expect(w.store.pools.get(w.poolId)!.status.consecutiveFailures).toBe(1);
            // Failed at the repair check, not at the registration deadline.
            expect(w.clock.t - t0).toBeLessThan(600_000);
        });

        it('whose cell keeps exiting at start fails cell_crashloop from systemd\'s plain JSON lines too', async () => {
            const w = world({ registersAfterMs: null });
            w.runEndsAt(w.clock.t + 60 * 60_000);
            w.provider.execOutputs.set('journalctl -u kodus-cell.service', crashes(3));
            expect(await runPerRunHost(w.input, w.deps)).toEqual({ outcome: 'failed', failure: 'cell_crashloop' });
            expect(repairs(w).length).toBe(0);
        });

        it.each([
            ['logged no cell.failed line (a unit it requires failed)', 'cell: Dependency failed\ncell: Dependency failed\ncell: Dependency failed\n'],
            ['logged cell.failed only twice', crashes(2, true)],
            ['logged nothing', ''],
        ])('whose cell %s is repaired as before', async (_case, out) => {
            const w = world({ registersAfterMs: null });
            w.runEndsAt(w.clock.t + 60 * 60_000);
            w.provider.execOutputs.set('journalctl -u kodus-cell.service', out);
            repairStartsCell(w);
            expect(await runPerRunHost(w.input, w.deps)).toEqual({ outcome: 'served' });
            expect(repairs(w).length).toBe(1);
        });

        it('a crash reason is redacted and bounded before it is logged', async () => {
            const w = world({ registersAfterMs: null });
            w.runEndsAt(w.clock.t + 60 * 60_000);
            const logged = logOf(w);
            const secret = `kodus_${'a1B2c3D4e5F6g7H8i9J0k1L2'}`;
            const leaky = `{"level":"ERROR","msg":"cell.failed","err":"token ${secret} ${'x'.repeat(2000)}"}`;
            w.provider.execOutputs.set('journalctl -u kodus-cell.service', [leaky, leaky, leaky].join('\n'));
            expect(await runPerRunHost(w.input, w.deps)).toEqual({ outcome: 'failed', failure: 'cell_crashloop' });
            const err = String(logged.find((l) => l.msg === 'fleet.host.crashloop')!.fields.err);
            expect(err).not.toContain(secret);
            expect(err.length).toBeLessThanOrEqual(480);
        });

        it('a repair that cannot run is only logged: the host keeps waiting and is replaced at the deadline', async () => {
            const w = world({ registersByHost: [null, 20_000] });
            w.runEndsAt(w.clock.t + 60 * 60_000);
            const logged = logOf(w);
            // The provider's exec is down: the crash read and the repair both fail.
            w.provider.failNext('exec', new ProviderError('transient', 'http_502', { status: 502 }));
            w.provider.failNext('exec', new ProviderError('transient', 'http_502', { status: 502 }));
            expect(await runPerRunHost(w.input, w.deps)).toEqual({ outcome: 'served' });
            expect(logged.find((l) => l.msg === 'fleet.host.repair')!.fields).toMatchObject({ ok: false, failedUnits: [] });
            expect(w.provider.hosts.size).toBe(2);
        });
    });

    describe('the cell logs of a host that had trouble', () => {
        const SECRET = `kodus_${'a1B2c3D4e5F6g7H8i9J0k1L2'}`;
        const journalOf = (w: ReturnType<typeof world>) => {
            w.provider.execOutputs.set('journalctl', `cell.start\nclaim failed create_workload: no resolver for kodus-claim-1 key=${SECRET}\n`);
            w.provider.execOutputs.set('dmesg', 'Out of memory: Killed process 42 (node)\n');
        };
        /** What the fleet wrote to its log, in order. */
        const logOf = (w: ReturnType<typeof world>) => {
            const logged: Array<{ msg: string; fields: Record<string, unknown> }> = [];
            w.deps.log = (msg, fields) => void logged.push({ msg, fields });
            return logged;
        };
        const begin = (logged: ReturnType<typeof logOf>) => logged.find((l) => l.msg === 'fleet.host_logs.begin')?.fields;
        const hostLines = (logged: ReturnType<typeof logOf>) => logged.filter((l) => l.msg === 'fleet.host_log').map((l) => l.fields);
        /** The state the machine was in when the logs were read: the capture must come before the destroy. */
        const stateAtExec = (w: ReturnType<typeof world>) => {
            const seen: string[] = [];
            const exec = w.provider.exec.bind(w.provider);
            w.provider.exec = async (id, command, opts) => {
                seen.push([...w.provider.hosts.values()][0].state);
                return exec(id, command, opts);
            };
            return seen;
        };

        it('writes the journal tail and dmesg, redacted, to the fleet log with the claims that ran there, before the host is destroyed', async () => {
            const w = world();
            w.runEndsAt(w.clock.t + 60_000);
            journalOf(w);
            const logged = logOf(w);
            const seen = stateAtExec(w);
            w.store.trouble.set(w.hostId, { claimIds: ['claim-a', 'claim-b'], reasons: ['claim_blocked', 'workload_state_blocker'] });
            expect(await runPerRunHost(w.input, w.deps)).toEqual({ outcome: 'served' });
            expect(seen).toEqual(['running', 'running']);
            expect(begin(logged)).toMatchObject({ hostId: w.hostId, providerId: [...w.provider.hosts.keys()][0], organizationId: 'org-a', boundKey: w.boundKey, claimIds: ['claim-a', 'claim-b'], reasons: ['claim_blocked', 'workload_state_blocker'], lines: 3, truncated: false });
            expect(begin(logged)!.unread).toBeUndefined();
            expect(hostLines(logged)).toEqual([
                { hostId: w.hostId, section: 'journal', n: 1, line: 'cell.start' },
                { hostId: w.hostId, section: 'journal', n: 2, line: expect.stringContaining('no resolver for kodus-claim-1') },
                { hostId: w.hostId, section: 'dmesg', n: 1, line: 'Out of memory: Killed process 42 (node)' },
            ]);
            expect(JSON.stringify(logged)).not.toContain(SECRET);
            expect(logged.map((l) => l.msg).filter((m) => m.startsWith('fleet.host_log')).at(-1)).toBe('fleet.host_logs.end');
            const [journal, dmesg] = w.provider.execCommands.map((c) => c.command);
            // A cell that never started says only "Dependency failed": the failed units and every unit the cell requires are read too.
            expect(journal).toContain('systemctl --failed');
            for (const unit of ['kodus-cell', 'kodus-cell-enroll', 'kodus-cell-injector', 'kodus-cell-egress', 'docker', 'kodus-cell-start-retry', 'kodus-cell-reaper']) expect(journal).toContain(`-u ${unit} `);
            expect(journal).toContain('-o short-iso');
            expect(dmesg).toBe('sudo dmesg -T | tail -200');
            expect(w.provider.execCommands.every((c) => c.timeoutSeconds <= 30)).toBe(true);
        });

        it('writes nothing for a clean host: no read of the machine', async () => {
            const w = world();
            w.runEndsAt(w.clock.t + 60_000);
            const logged = logOf(w);
            expect(await runPerRunHost(w.input, w.deps)).toEqual({ outcome: 'served' });
            expect(w.provider.calls.some((c) => c.op === 'exec')).toBe(false);
            expect(logged.some((l) => l.msg.startsWith('fleet.host_log'))).toBe(false);
        });

        it('writes them for a host that failed, whatever its claims say', async () => {
            const w = world({ registersAfterMs: null });
            // The Run keeps asking through the whole registration window (its acquire renews the demand).
            w.runEndsAt(w.clock.t + 60 * 60_000);
            journalOf(w);
            const logged = logOf(w);
            expect(await runPerRunHost(w.input, w.deps)).toEqual({ outcome: 'failed', failure: 'registration_timeout' });
            expect(begin(logged)).toMatchObject({ reasons: ['host_registration_timeout'], claimIds: [] });
            // The first host and its replacement each leave their journal: three lines per host.
            expect(hostLines(logged).length).toBe(6);
            expect(logged.filter((l) => l.msg === 'fleet.host_logs.begin').map((l) => l.fields.hostId)).toEqual([w.hostId, `${w.hostId}-r1`]);
        });

        it('a machine that cannot be read is destroyed all the same, and the log says why there are no lines', async () => {
            const w = world();
            w.runEndsAt(w.clock.t + 60_000);
            const logged = logOf(w);
            w.store.trouble.set(w.hostId, { claimIds: ['claim-a'], reasons: ['claim_failed'] });
            w.provider.failNext('exec', new ProviderError('transient', 'http_502', { status: 502 }));
            w.provider.failNext('exec', new ProviderError('transient', 'http_502', { status: 502 }));
            expect(await runPerRunHost(w.input, w.deps)).toEqual({ outcome: 'served' });
            expect(begin(logged)).toMatchObject({ lines: 0, unread: 'journal:http_502,dmesg:http_502' });
            expect(hostLines(logged)).toEqual([]);
            expect([...w.provider.hosts.values()][0].state).toBe('gone');
            expect(w.store.hosts.get(w.hostId)!.state).toBe('terminated');
        });

        it('a provider that cannot exec costs nothing: the host is destroyed and no line is written', async () => {
            const w = world();
            w.runEndsAt(w.clock.t + 60_000);
            const logged = logOf(w);
            w.store.trouble.set(w.hostId, { claimIds: ['claim-a'], reasons: ['claim_blocked'] });
            (w.provider as { exec?: unknown }).exec = undefined;
            expect(await runPerRunHost(w.input, w.deps)).toEqual({ outcome: 'served' });
            expect(logged.some((l) => l.msg.startsWith('fleet.host_log'))).toBe(false);
            expect(w.store.hosts.get(w.hostId)!.state).toBe('terminated');
        });

        it('a process that dies around the capture still ends with the lines written once and the machine read once', async () => {
            const w = world();
            w.runEndsAt(w.clock.t + 60_000);
            journalOf(w);
            w.store.trouble.set(w.hostId, { claimIds: ['claim-a'], reasons: ['claim_blocked'] });
            await runPerRunHost(w.input, w.deps);
            const total = w.steps.ran.length;
            for (let crashAt = total - 8; crashAt < total; crashAt++) {
                const v = world();
                v.runEndsAt(v.clock.t + 60_000);
                journalOf(v);
                const logged = logOf(v);
                v.store.trouble.set(v.hostId, { claimIds: ['claim-a'], reasons: ['claim_blocked'] });
                v.steps.crashAfter = crashAt;
                void runPerRunHost(v.input, v.deps);
                await v.steps.crashed;
                expect(await runPerRunHost(v.input, v.deps)).toEqual({ outcome: 'served' });
                expect(logged.filter((l) => l.msg === 'fleet.host_logs.begin').length).toBe(1);
                expect(hostLines(logged).length).toBe(3);
                expect(v.provider.execCommands.length).toBeLessThanOrEqual(2);
                expect(v.store.hosts.get(v.hostId)!.state).toBe('terminated');
            }
        });
    });
});

// docs/runtime/host-providers.md §8.2.4: the host an environment's own setup ran on is offered to the template build once its
// setup has ended, instead of being destroyed and rebuilt on a second host.
describe('the perRun host of an environment setup, with a template build that may adopt it', () => {
    const SETUP_KEY = 'setup:org-a/0123456789abcdef0123456789abcdef';
    const MIN = 60_000;

    function adoptWorld(opts: { answers?: Array<'adopted' | 'wait' | 'no'>; template?: string | null; boundKey?: string; adopter?: boolean } = {}) {
        const w = world({ provider: 'agent37', base: 'kodus-cell-r1', boundKey: opts.boundKey ?? SETUP_KEY, template: opts.template });
        const asked: any[] = [];
        const ended: any[] = [];
        const answers = [...(opts.answers ?? ['adopted'])];
        // What the build does to the world: its row is `building` from the answer `adopted` until `endBuildAt`.
        const build = { endsAt: Infinity, sealsAt: Infinity };
        if (opts.adopter !== false)
            w.deps.adopter = {
                adopt: async (req) => {
                    asked.push({ ...req, at: w.clock.t });
                    const a = answers.length > 1 ? answers.shift()! : answers[0];
                    if (a === 'adopted') w.store.buildingOnHost.add(req.hostId);
                    return a;
                },
                ended: async (req) => void ended.push({ ...req, at: w.clock.t, retiredWhenCalled: [...w.hub.retired] }),
            };
        const providerAt: Array<{ at: number; state: string; cell: boolean }> = [];
        const sleep = w.deps.sleep;
        w.deps.sleep = async (ms) => {
            await sleep(ms);
            if (w.clock.t >= build.sealsAt) w.store.connected.delete(w.hostId);
            if (w.clock.t >= build.endsAt) w.store.buildingOnHost.delete(w.hostId);
            providerAt.push({ at: w.clock.t, state: [...w.provider.hosts.values()][0]?.state ?? 'none', cell: w.store.connected.has(w.hostId) });
        };
        return { ...w, asked, ended, build, providerAt };
    }

    it('offers the host once its setup has ended (no demand, no claim), keeps it while the build holds its row, then retires and destroys it', async () => {
        const w = adoptWorld();
        const t0 = w.clock.t;
        w.runEndsAt(t0 + 20 * MIN);
        w.build.sealsAt = t0 + 30 * MIN;
        w.build.endsAt = t0 + 50 * MIN;
        expect(await runPerRunHost(w.input, w.deps)).toEqual({ outcome: 'served' });
        expect(w.asked).toEqual([expect.objectContaining({ hostId: w.hostId, poolId: w.poolId, boundKey: SETUP_KEY, organizationId: 'org-a', environmentId: 'env-1', providerId: expect.any(String), source: 'template' })]);
        // Up through the build, with the cell sealed away from minute 30 and no failure for it (a sealed cell is not a lost host).
        const during = w.providerAt.filter((p) => p.at > t0 + 21 * MIN && p.at < t0 + 49 * MIN);
        expect(during.length).toBeGreaterThan(0);
        expect(during.every((p) => p.state === 'running')).toBe(true);
        expect(during.some((p) => !p.cell)).toBe(true);
        expect(w.hub.retired).toEqual([w.hostId]);
        expect(w.store.events.map((e) => e.to)).not.toContain('failed');
        expect(w.store.events.map((e) => e.to).slice(-2)).toEqual(['terminating', 'terminated']);
        expect([...w.provider.hosts.values()].every((h) => h.state === 'gone')).toBe(true);
    });

    it('holds the host past the Run ceiling while the build runs: a seal and a save of a large disk outlast maxRunMinutes', async () => {
        const w = adoptWorld();
        const t0 = w.clock.t;
        w.runEndsAt(t0 + 100 * MIN);
        w.build.endsAt = t0 + 170 * MIN;
        expect(await runPerRunHost(w.input, w.deps)).toEqual({ outcome: 'served' });
        const held = w.providerAt.filter((p) => p.at > t0 + 125 * MIN && p.at < t0 + 165 * MIN);
        expect(held.length).toBeGreaterThan(0);
        expect(held.every((p) => p.state === 'running')).toBe(true);
        expect(w.hub.retired).toEqual([w.hostId]);
    });

    it('says what the host was made from: the cell base when no template was ready', async () => {
        const w = adoptWorld({ template: null });
        w.runEndsAt(w.clock.t + 5 * MIN);
        w.build.endsAt = w.clock.t + 10 * MIN;
        await runPerRunHost(w.input, w.deps);
        expect(w.asked).toEqual([expect.objectContaining({ source: 'base' })]);
        expect([...w.provider.hosts.values()][0].from).toBe('kodus-cell-r1');
    });

    it('ends the host as before when the build does not take it', async () => {
        const w = adoptWorld({ answers: ['no'] });
        w.runEndsAt(w.clock.t + 5 * MIN);
        expect(await runPerRunHost(w.input, w.deps)).toEqual({ outcome: 'served' });
        expect(w.asked).toHaveLength(1);
        expect(w.hub.retired).toEqual([w.hostId]);
        expect(w.store.hosts.get(w.hostId)!.state).toBe('terminated');
    });

    it('asks again while the setup record has not settled, and takes the answer that follows; it gives up after ten minutes', async () => {
        const settles = adoptWorld({ answers: ['wait', 'wait', 'adopted'] });
        settles.runEndsAt(settles.clock.t + 5 * MIN);
        settles.build.endsAt = settles.clock.t + 12 * MIN;
        await runPerRunHost(settles.input, settles.deps);
        expect(settles.asked.map(() => 1)).toHaveLength(3);
        expect(settles.hub.retired).toEqual([settles.hostId]);

        const never = adoptWorld({ answers: ['wait'] });
        const t0 = never.clock.t;
        never.runEndsAt(t0 + 5 * MIN);
        expect(await runPerRunHost(never.input, never.deps)).toEqual({ outcome: 'served' });
        const last = never.asked[never.asked.length - 1];
        expect(last.at - never.asked[0].at).toBeLessThanOrEqual(10 * MIN + 30_000);
        expect(never.store.hosts.get(never.hostId)!.state).toBe('terminated');
    });

    it('does not offer a host something still uses: a live claim or a demand that is still asked for', async () => {
        const w = adoptWorld({ answers: ['no'] });
        const t0 = w.clock.t;
        w.runEndsAt(t0 + 10 * MIN);
        // A repair boot holds a claim from minute 12 to 20: the offer comes only after it.
        const sleep = w.deps.sleep;
        w.deps.sleep = async (ms) => {
            await sleep(ms);
            w.store.claims.set(w.hostId, w.clock.t >= t0 + 12 * MIN && w.clock.t < t0 + 20 * MIN ? 1 : 0);
        };
        await runPerRunHost(w.input, w.deps);
        expect(w.asked.length).toBeGreaterThan(0);
        expect(w.asked.every((a) => a.at < t0 + 12 * MIN || a.at >= t0 + 20 * MIN)).toBe(true);
    });

    it('tells the template build when the host ends without having been adopted, after the host is gone, so it can build the old way', async () => {
        for (const answers of [['no'], ['wait']] as Array<Array<'no' | 'wait'>>) {
            const w = adoptWorld({ answers });
            w.runEndsAt(w.clock.t + 5 * MIN);
            expect(await runPerRunHost(w.input, w.deps)).toEqual({ outcome: 'served' });
            expect(w.ended).toEqual([expect.objectContaining({ hostId: w.hostId, poolId: w.poolId, boundKey: SETUP_KEY, organizationId: 'org-a', environmentId: 'env-1', retiredWhenCalled: [w.hostId] })]);
        }
    });

    it('tells it when the host fails or expires before any offer, and never when the build adopted the host', async () => {
        const lost = adoptWorld({ answers: ['adopted'] });
        const t0 = lost.clock.t;
        lost.runEndsAt(t0 + 60 * MIN);
        const sleep = lost.deps.sleep;
        lost.deps.sleep = async (ms) => {
            await sleep(ms);
            if (lost.clock.t >= t0 + 30 * MIN) lost.store.connected.delete(lost.hostId);
        };
        expect(await runPerRunHost(lost.input, lost.deps)).toEqual({ outcome: 'failed', failure: 'host_lost' });
        expect(lost.ended).toHaveLength(1);

        const adopted = adoptWorld();
        adopted.runEndsAt(adopted.clock.t + 5 * MIN);
        adopted.build.endsAt = adopted.clock.t + 10 * MIN;
        await runPerRunHost(adopted.input, adopted.deps);
        expect(adopted.ended).toEqual([]);
    });

    it('a template build that throws never keeps the host: the teardown has run and the workflow ends served', async () => {
        const w = adoptWorld({ answers: ['no'] });
        w.runEndsAt(w.clock.t + 5 * MIN);
        w.deps.adopter!.ended = async () => {
            throw new Error('boom');
        };
        expect(await runPerRunHost(w.input, w.deps)).toEqual({ outcome: 'served' });
        expect(w.store.hosts.get(w.hostId)!.state).toBe('terminated');
    });

    it("offers only an environment setup's host: a Run's, a suite shard's, and a host with no adopter are never offered", async () => {
        for (const boundKey of ['run:org-a/r-1', 'suite:org-a/sr-1/0']) {
            const w = adoptWorld({ boundKey });
            w.runEndsAt(w.clock.t + 5 * MIN);
            await runPerRunHost(w.input, w.deps);
            expect(w.asked).toEqual([]);
            expect(w.ended).toEqual([]);
        }
        const without = adoptWorld({ adopter: false });
        without.runEndsAt(without.clock.t + 5 * MIN);
        expect(await runPerRunHost(without.input, without.deps)).toEqual({ outcome: 'served' });
        expect(without.store.hosts.get(without.hostId)!.state).toBe('terminated');
    });

    it("never starts a template build to make a setup host: it reads the template without the trigger", async () => {
        const w = adoptWorld();
        const calls: string[] = [];
        w.deps.templates = { resolve: async () => (calls.push('resolve'), null), peek: async () => (calls.push('peek'), 'kodus-env-a1-b2-c3') };
        w.runEndsAt(w.clock.t + 5 * MIN);
        w.build.endsAt = w.clock.t + 10 * MIN;
        await runPerRunHost(w.input, w.deps);
        expect(calls).toEqual(['peek']);
        expect([...w.provider.hosts.values()][0].from).toBe('kodus-env-a1-b2-c3');
    });

    it('a host that fails before its setup ends is not offered and is destroyed as any failed host', async () => {
        const w = adoptWorld({ answers: ['adopted'] });
        const t0 = w.clock.t;
        w.runEndsAt(t0 + 60 * MIN);
        const sleep = w.deps.sleep;
        // The cell goes away while the setup still asks for the host.
        w.deps.sleep = async (ms) => {
            await sleep(ms);
            if (w.clock.t >= t0 + 30 * MIN) w.store.connected.delete(w.hostId);
        };
        expect(await runPerRunHost(w.input, w.deps)).toEqual({ outcome: 'failed', failure: 'host_lost' });
        expect(w.asked).toEqual([]);
        expect(w.hub.retired).toEqual([w.hostId]);
    });

    it('a process that dies while the host is held resumes holding it, asks once, and ends it when the row ends', async () => {
        const w = adoptWorld();
        const t0 = w.clock.t;
        w.runEndsAt(t0 + 5 * MIN);
        w.build.endsAt = t0 + 30 * MIN;
        await runPerRunHost(w.input, w.deps);
        const total = w.steps.ran.length;
        for (const crashAt of [Math.floor(total / 2), total - 12, total - 6]) {
            const v = adoptWorld();
            v.runEndsAt(v.clock.t + 5 * MIN);
            v.build.endsAt = v.clock.t + 30 * MIN;
            v.steps.crashAfter = crashAt;
            void runPerRunHost(v.input, v.deps);
            await v.steps.crashed;
            expect(await runPerRunHost(v.input, v.deps)).toEqual({ outcome: 'served' });
            expect(v.asked).toHaveLength(1);
            expect(v.store.hosts.get(v.hostId)!.state).toBe('terminated');
        }
    });
});
