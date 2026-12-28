import { signalAccountRefusal } from './provider-account-signal';
import { PREVIEW_CEILING_MINUTES } from '@libs/runtime/contracts/preview';
import { openSecret, sealSecret } from '@libs/runtime/run/sealed-secret';
import type { BootstrapPayload, HostProvider, ProviderHost } from '@libs/runtime/fleet/host-provider';
import { bootTimeoutSeconds, cellBaseOf, ENROLLMENT_TOKEN_MAX_SECONDS, roomWaitSeconds, hasProviderNetwork, hostTtlSecondsOf, IMAGE_PROVIDERS, repairAfterSeconds, type HostPool } from '@libs/runtime/fleet/pool';
import { isWarmKey } from '@libs/runtime/fleet/warm-host';
import { isProviderError } from '@libs/runtime/fleet/provider-error';
import { isPreviewHostKey, isRunHostKey } from '@libs/runtime/placement/candidate-pools';

import { settledCleanup } from '../shared/observability/degrade';
import type { EgressHostsReader } from './egress-hosts';
import type { FleetMetrics } from './fleet-metrics';
import { collectHostLogs, HOST_LOG_PIECE_CHARS, hostLogLines, scrubLogs } from './host-logs';
import type { FleetStore, HostFailure } from './fleet-store';
import { classHashOf, SPARE_RESUME_LIMIT_MS, type SpareHostStore } from './spare-hosts';
import { isPlatformBakeFailure, ownFailureOf, SETUP_REFUSED_FAILURE } from './template/template-store';

// The perRun lifecycle (docs/runtime/host-providers.md §7.0): one DBOS
// workflow per host, `fleet.perRun:<hostId>`. Create from the environment's
// template, wait for the cell to register, serve the Run while it asks for
// its host or holds a claim on it (or a released builder's PR image push still
// runs from it, within the hub's push hold), then retire the cell and destroy the host.
// Destroy on any failure, and on every way out: teardown runs in a finally,
// retire and destroy are each retried on their own (one failing never skips
// the other), and a teardown that did not finish is tried again after a
// durable sleep until TEARDOWN_BOUND_MS. Deterministic: clocks and I/O only inside a step,
// step names derived from the loop index, so a restart resumes it. The fleet
// token is sealed in the step that mints it (step outputs are stored) and
// opened only inside the create step.

export interface PerRunHostInput {
    hostId: string;
    poolId: string;
    boundKey: string;
    organizationId: string;
    environmentId: string | null;
}

/** runtime-fleet's calls to the hub's internal fleet routes. */
export interface HubFleetPort {
    /** A kcf_ token for the host, or why not (unknown or static pool, host already registered). */
    mint(req: { hostId: string; poolId: string; boundKey: string | null; ttlSeconds: number }): Promise<{ ok: true; token: string } | { ok: false; reason: string }>;
    /** Rebinds a warm host's cell from its warm key to one Run's key; false when the hub refuses (not warm, not connected, another organization). */
    bind(hostId: string, from: string, to: string): Promise<boolean>;
    /** Cordons and revokes the host's cell; idempotent. */
    retire(hostId: string): Promise<void>;
}

/** The environment's template (a provider's saved image name: an agent37 template): §8.2. */
export interface TemplateResolver {
    /** `cellBase`: the pool's base now; a template built from another base is not returned (its disk holds the old cell). */
    resolve(req: { organizationId: string; environmentId: string | null; poolId: string; provider: string; cellBase?: string }): Promise<string | null>;
    /**
     * Where the environment's build stands when `resolve` found no ready template: `building` (a Run host waits for it),
     * `{ failed }` (the newest build on this base failed, with its failure code), or null (none under way, none failed).
     * Absent: a Run host never waits for a template.
     */
    build?(req: { organizationId: string; environmentId: string | null; poolId: string; provider: string; cellBase?: string }): Promise<'building' | { failed: string } | null>;
    /** `resolve` without the build trigger: a read that never starts a build (the check after a wait). Absent: `resolve`. */
    peek?(req: { organizationId: string; environmentId: string | null; poolId: string; provider: string; cellBase?: string }): Promise<string | null>;
}

/** What a workflow asks of the template build when the environment's own setup it served has ended (docs/runtime/host-providers.md §8.2.4). */
export interface SetupHostAdoption {
    organizationId: string;
    environmentId: string;
    poolId: string;
    /** The host's bound key: `setup:<org>/<hash of the setup's key>`; only the setup it names is adopted. */
    boundKey: string;
    hostId: string;
    providerId: string;
    /** What the host was created from: the environment's ready template, or the pool's cell base. */
    source: 'template' | 'base';
    /** The pool's cell base when the host was created: its disk holds that base's cell. */
    cellBase: string;
}

/**
 * `adopted`: the template build runs on this host and holds its row `building`; the workflow keeps the host until that row ends.
 * `wait`: the setup's record has not settled yet (its claim is released a moment before), ask again. `no`: not adopted.
 */
export type AdoptionAnswer = 'adopted' | 'wait' | 'no';

/** The template build, as the per-run workflow of an environment setup's host sees it. Never throws. */
export interface SetupHostAdopter {
    adopt(req: SetupHostAdoption): Promise<AdoptionAnswer>;
    /**
     * The setup's host is gone and no build adopted it (it ended for any reason: nothing adopted it, the offer timed out, it
     * expired or failed, the pool is not adoptable): the build starts the old way, for the admitted image pools. Never throws.
     */
    ended(req: Omit<SetupHostAdoption, 'providerId' | 'source' | 'cellBase'>): Promise<void>;
}

/** The start of a build failure that is the environment's own (its recipe or setup did not bake); any other failure is the platform's. */
export const ENVIRONMENT_FAILURE = 'bake_failed';
/**
 * A build failure that is the environment's own: its setup did not bake, or the product refused its setup before it booted
 * anything (the download token, no commit, an unreadable recipe). Read under the `retries_stopped:<n>:` a stop puts in front,
 * which every third bake failure and every setup refusal carries. A failed image bake after a ready setup (isPlatformBakeFailure,
 * including the `bake_failed:<cell reason>` rows written before it had its own word) is Kodus's, never the environment's.
 */
export const isEnvironmentFailure = (failed: string) => {
    if (isPlatformBakeFailure(failed)) return false;
    const own = ownFailureOf(failed);
    return own.startsWith(ENVIRONMENT_FAILURE) || own.startsWith(SETUP_REFUSED_FAILURE);
};

/** A Run whose sides run on hosts of their own (`run:<org>/<run>/base` and `/pr`): a cold side cannot pass alone (run-orchestrator.ts coldPair). */
const isSplitRunSide = (boundKey: string) => /^run:.+\/(base|pr)$/.test(boundKey);

export interface PerRunTiming {
    /** Between provider reads while the host boots. */
    pollMs: number;
    /** Between checks of the Run's demand and claims while the host serves. */
    serveCheckMs: number;
    /** How often the dead-man TTL is pushed forward while the host lives. */
    extendEveryMs: number;
    /**
     * How long after its Run or suite run ended a host that still has claims is kept: the consumer releases them on its way out,
     * so a claim still there past this was missed (a workflow that died, a release that raced a boot) and the host is taken back.
     */
    endedGraceMs: number;
    /** The most create attempts for retryable provider errors (throttled, no ready machine). */
    createAttempts: number;
}

/** The reason a PR image whose push the fleet gave up (the host went to a Run waiting for room) is failed with. */
const PUSH_RELEASED_REASON = 'host_released_for_waiting_run';

/** A provider's refusal for a full account (agent37: memory awake at its limit), which ends when another host ends. */
const ROOM_CODES = new Set(['instance_limit_reached']);
const ROOM_WAIT_MS = 15_000;

export const DEFAULT_PER_RUN_TIMING: PerRunTiming = { pollMs: 5_000, serveCheckMs: 15_000, extendEveryMs: 5 * 60_000, endedGraceMs: 5 * 60_000, createAttempts: 6 };

/** A step that may run again when it throws (DBOS `retriesAllowed`): attempts, first wait, and its growth. */
export interface StepRetry {
    maxAttempts: number;
    intervalSeconds: number;
    backoffRate: number;
}

/**
 * Every step that only reads or writes rows, polls the provider or calls the hub: about 30 s of tries before
 * the step fails, so a database or network blip never costs a Run its host. The token mint and the create
 * keep their own handling (the create retries what the provider says is retryable, with the same client token).
 */
export const FLEET_STEP_RETRY: StepRetry = { maxAttempts: 5, intervalSeconds: 2, backoffRate: 2 };

/**
 * How long a teardown that does not finish keeps trying, between rounds of retried steps. A day: past the
 * longest dead-man TTL a host class allows (86400 s) and the cell certificate's lifetime, so by then the
 * provider has removed the machine and the certificate no longer opens a session.
 */
export const TEARDOWN_BOUND_MS = 24 * 3_600_000;
const TEARDOWN_FIRST_WAIT_MS = 60_000;
const TEARDOWN_MAX_WAIT_MS = 15 * 60_000;

export interface PerRunHostDeps {
    /** Runs `fn` once as a durable step (its outcome is kept); with `retry`, a throw runs it again first. */
    step<T>(name: string, fn: () => Promise<T>, retry?: StepRetry): Promise<T>;
    /** A durable sleep (DBOS.sleep in the fleet's DBOS app). */
    sleep(ms: number): Promise<void>;
    /** Read only inside a step. */
    now(): number;
    store: FleetStore;
    hub: HubFleetPort;
    providerFor(kind: string): HostProvider | undefined;
    templates: TemplateResolver;
    /** What a warm host reads the template with: never starts a build (a warm host is made only from a template that is ready). Absent: `templates`. */
    warmTemplates?: Pick<TemplateResolver, 'resolve'>;
    installation: string;
    bootstrap: Omit<BootstrapPayload, 'token'>;
    sealKey: Buffer;
    timing?: Partial<PerRunTiming>;
    /** Absent: no metric. */
    metrics?: Pick<FleetMetrics, 'hostFailed'>;
    /** The claim hosts a class with a network policy adds to its own list (egress-hosts.ts). Absent: the class's list alone. */
    egressHosts?: EgressHostsReader;
    /** Absent: nothing is logged. Used by the best-effort host log capture, which never throws. */
    log?: (msg: string, fields: Record<string, unknown>) => void;
    /**
     * The template build that may take the host of an environment's own setup once the setup ended (§8.2.4: one boot of the
     * environment instead of two). Absent (a pool with no template support): a setup host ends as any per-run host does.
     */
    adopter?: SetupHostAdopter;
    /** Stopped spare hosts (docs §7.0.2): a Run's or a suite shard's host made from its template resumes one first. Absent: off. */
    spares?: SpareHostStore;
}

export type PerRunOutcome = { outcome: 'served' | 'expired' } | { outcome: 'failed'; failure: HostFailure };

class HostFailed extends Error {
    /** `room`: the create waited for room to its deadline: the account was full, not the pool broken (the breaker does not count it). */
    constructor(readonly failure: HostFailure, readonly room = false) {
        super(failure);
    }
}

/** Which providers need a template or a cell base to make a Run host (the fake one boots anything). */
const NEEDS_TEMPLATE = IMAGE_PROVIDERS;

export async function runPerRunHost(input: PerRunHostInput, d: PerRunHostDeps): Promise<PerRunOutcome> {
    const t = { ...DEFAULT_PER_RUN_TIMING, ...d.timing };
    const { hostId, poolId, boundKey } = input;
    const stored = await d.step('pool', () => d.store.pool(poolId), FLEET_STEP_RETRY);
    if (!stored || stored.pool.lifecycle !== 'perRun') {
        await d.step('demand.fail', () => d.store.failDemand(poolId, boundKey, 'pool_gone'), FLEET_STEP_RETRY);
        return { outcome: 'failed', failure: 'pool_gone' };
    }
    const pool = stored.pool;
    const provider = d.providerFor(pool.provider);
    let startedAt = await d.step('clock.start', async () => d.now());
    await d.step('host.insert', () => d.store.insertHost({ hostId, poolId, provider: pool.provider, boundKey, organizationId: input.organizationId, usdPerHour: pool.price?.usdPerHostHour }), FLEET_STEP_RETRY);
    let providerId: string | null = (await d.step('host.read', () => d.store.host(hostId), FLEET_STEP_RETRY))?.providerId ?? null;
    // The host being served: the first one, or its one replacement (own row, own id, steps named with REPLACEMENT_SUFFIX).
    let cur: PerRunHostInput = input;
    let dd: PerRunHostDeps = d;
    let outcome: PerRunOutcome;
    let failure: HostFailure | undefined;
    // Set once a template build took the host (serve): the build then owns the template, and nothing is started after the host.
    const adoption: { source: 'template' | 'base'; adopted: boolean } = { source: 'base', adopted: false };
    try {
        try {
            if (!provider) throw new HostFailed('provider_unavailable');
            // The environment's own template, else the class's cell base (the Run then builds its environment cold).
            const templateReq = { organizationId: input.organizationId, environmentId: input.environmentId, poolId, provider: pool.provider, cellBase: cellBaseOf(pool.hostClass) ?? '' };
            const warm = isWarmKey(boundKey);
            // A setup host that may be adopted reads the template without the trigger: a build started here would boot a second host for the setup this one runs.
            const adoptable = !!d.adopter && NEEDS_TEMPLATE.has(pool.provider) && isSetupKey(boundKey);
            const reader: Pick<TemplateResolver, 'resolve'> = warm ? (d.warmTemplates ?? d.templates) : adoptable && d.templates.peek ? { resolve: (r) => d.templates.peek!(r) } : d.templates;
            let template = await d.step('template', () => reader.resolve(templateReq), FLEET_STEP_RETRY);
            // A warm host exists only for a ready template: no template (a rebuild took it) means no host, and no build is started for it.
            if (warm && !template) throw new WarmNotNeeded();
            // A Run asked while its environment's template is being built waits for it instead of building cold on a second host.
            if (!template && NEEDS_TEMPLATE.has(pool.provider) && input.boundKey.startsWith(RUN_BOUND_PREFIX) && d.templates.build) {
                const waited = await waitForTemplate(input, pool, startedAt, templateReq, d, t);
                template = waited.template;
                // The host's own deadlines (create, registration) count from when it is made, not from the wait.
                if (waited.waitedMs > 0) startedAt = await d.step('clock.after_template', async () => d.now(), FLEET_STEP_RETRY);
            }
            const from = template ?? cellBaseOf(pool.hostClass) ?? null;
            if (!from && NEEDS_TEMPLATE.has(pool.provider)) throw new HostFailed('template_missing');
            // The cell base the machine runs: the template was built on it (resolved by it), or the host boots from it. Kept on
            // the host row, so a Run whose two sides got machines of different bases (a pool apply between them) is never compared.
            const cellBase = cellBaseOf(pool.hostClass);
            const createdPatch = (providerId: string) => ({ providerId, ...(cellBase ? { cellBase } : {}) });
            if (!providerId) {
                // Known before anything else can fail: a host the provider made is always destroyed (v-core N9).
                // A Run's or a suite shard's host made from its environment's template may resume a stopped spare of it (§7.0.2).
                const spareOf = template && !warm && !adoptable && /^(run|suite):/.test(boundKey) ? template : undefined;
                const created = await create(input, pool, provider, from ?? undefined, startedAt, d, t, spareOf);
                providerId = created.host.providerId;
                // A create that waited for room: the host's own deadlines count from when it was made, not from when the Run asked.
                startedAt = Math.max(startedAt, created.madeAt);
                const made = providerId;
                await d.step('host.created', () => d.store.moveHost(hostId, 'provisioning', 'created', createdPatch(made)), FLEET_STEP_RETRY);
                if (created.spare) await d.step('spare.row', () => dropSpareRow(made, d), FLEET_STEP_RETRY);
            }
            const runningAt = await waitRunning(cur, providerId, provider, pool, startedAt, d, t);
            if (!(await waitRegistered(cur, providerId, provider, pool, runningAt, d, t))) {
                // A warm host is simply not made again; a Run's or a shard's host is replaced once, so its slot is not lost.
                if (warm) throw new HostFailed('registration_timeout');
                // The first host is torn down whole (its journal kept, the machine destroyed) before the replacement is made.
                d.metrics?.hostFailed('registration_timeout');
                await d.step('replace.host.failed', () => d.store.moveHost(hostId, 'failed', 'failed', { lastError: 'registration_timeout' }), FLEET_STEP_RETRY);
                await teardown(hostId, providerId, provider, d, 'registration_timeout');
                const oldProviderId = providerId;
                dd = withSuffix(d, REPLACEMENT_SUFFIX);
                cur = { ...input, hostId: `${hostId}${REPLACEMENT_HOST_SUFFIX}` };
                providerId = null;
                startedAt = await dd.step('clock.start', async () => dd.now());
                await dd.step('host.insert', () => dd.store.insertHost({ hostId: cur.hostId, poolId, provider: pool.provider, boundKey, organizationId: input.organizationId, usdPerHour: pool.price?.usdPerHostHour }), FLEET_STEP_RETRY);
                const recreated = await create(cur, pool, provider, from ?? undefined, startedAt, dd, t);
                providerId = recreated.host.providerId;
                startedAt = Math.max(startedAt, recreated.madeAt);
                const made = providerId;
                await dd.step('host.created', () => dd.store.moveHost(cur.hostId, 'provisioning', 'created', createdPatch(made)), FLEET_STEP_RETRY);
                d.log?.('fleet.host.replaced', { hostId, newHostId: cur.hostId, providerId: oldProviderId, newProviderId: made, boundKey, reason: 'registration_timeout' });
                const replacedRunningAt = await waitRunning(cur, providerId, provider, pool, startedAt, dd, t);
                if (!(await waitRegistered(cur, providerId, provider, pool, replacedRunningAt, dd, t))) throw new HostFailed('registration_timeout');
            }
            await dd.step('pool.ok', () => dd.store.recordPoolOutcome(poolId, { ok: true }), FLEET_STEP_RETRY);
            outcome = warm ? await keepWarm(cur, pool, provider, providerId, template!, templateReq, dd, t) : await serve(cur, pool, provider, providerId, startedAt, dd, t, adoptable ? Object.assign(adoption, { source: template ? 'template' : 'base' }) : undefined);
        } catch (e) {
            if (e instanceof RunNoLongerAsks) {
                outcome = { outcome: 'served' };
            } else if (e instanceof WarmNotNeeded) {
                outcome = { outcome: 'expired' };
            } else {
                failure = e instanceof HostFailed ? e.failure : 'host_lost';
                outcome = { outcome: 'failed', failure };
                await recordFailure(cur, failure, dd, e instanceof HostFailed && e.room);
            }
        }
    } finally {
        // Whatever happened above, including a failure record that did not go through.
        try {
            await teardown(cur.hostId, providerId, provider, dd, failure);
        } finally {
            // An environment setup's host that no build adopted: its deferred template build starts now, the old way (§8.2.4). After the
            // teardown, so the build finds the host's room; never fails the workflow.
            if (d.adopter && isSetupKey(boundKey) && !adoption.adopted) {
                const { organizationId, poolId: pid } = input;
                await d
                    .step('adopt.ended', () => d.adopter!.ended({ organizationId, environmentId: input.environmentId ?? '', poolId: pid, boundKey, hostId }), FLEET_STEP_RETRY)
                    .catch((e) => d.log?.('fleet.host.adopt_ended_failed', { hostId, error: (e as Error).message }));
            }
        }
    }
    return outcome;
}

/** The replacement host's id and step names: the first host keeps every name it always had, so a resumed workflow replays both. */
const REPLACEMENT_HOST_SUFFIX = '-r1';
const REPLACEMENT_SUFFIX = '@r1';

const withSuffix = (d: PerRunHostDeps, suffix: string): PerRunHostDeps => ({ ...d, step: (name, fn, retry) => d.step(`${name}${suffix}`, fn, retry) });

/** An environment's own setup's bound key (`setup:<org>/<hash>`): the host a template build may adopt. */
const isSetupKey = (boundKey: string) => boundKey.startsWith('setup:');
/** How long a setup host asks the template build to adopt it while the setup's record has not settled: its claim is released a moment before the record is saved. */
export const ADOPT_WAIT_MS = 10 * 60_000;

/** A Run's bound key (`run:<org>/<run>`) or a preview's, which has its shape; a suite shard's host never waits for a template (e2e-suites.md section 5). */
const RUN_BOUND_PREFIX = 'run:';

/** A Run of the pool still asks for a machine: its demand has no host yet, or its host was asked for and has no machine (it waits for room or its template). */
async function runWaitsForMachine(poolId: string, d: PerRunHostDeps): Promise<boolean> {
    for (const demand of await d.store.openDemand(poolId)) {
        if (!isRunHostKey(demand.boundKey)) continue;
        if (!demand.hostId) return true;
        const host = await d.store.host(demand.hostId);
        if (host && host.state === 'requested' && !host.providerId) return true;
    }
    return false;
}

/** A warm host has nothing to be made from (its environment's template is gone): nothing was made, nothing failed. */
class WarmNotNeeded extends Error {}

/** The Run stopped asking for its host while the host waited for the template: nothing was made, nothing failed. */
class RunNoLongerAsks extends Error {}

/**
 * The environment's template is being built (the Run that triggered it, or an earlier one, started it): the host is not
 * made yet. The Run's demand stays unmet, so its acquire keeps getting `no_capacity` (hostStarting) and waits within the
 * Run's own budget; checked every `serveCheckMs`, durable. When the build ends ready the host starts from it; when it ends
 * failed with the environment's own failure (`bake_failed`) the demand fails `template_failed` (the Run says the environment's setup failed; the pool's breaker is not touched), a failed image bake (Kodus's) fails a Run split per side `template_unavailable` and boots a shared pair cold, and any other failure boots cold; when the Run stops asking,
 * or `maxRunMinutes` pass, nothing more is waited for (the host then builds cold, as before).
 */
async function waitForTemplate(
    input: PerRunHostInput,
    pool: HostPool,
    startedAt: number,
    req: Parameters<TemplateResolver['resolve']>[0],
    d: PerRunHostDeps,
    t: PerRunTiming,
): Promise<{ template: string | null; waitedMs: number }> {
    let waitedMs = 0;
    for (let i = 0; ; i++) {
        const s = await d.step(
            `template.build:${i}`,
            async () => ({ build: await d.templates.build!(req), asked: await d.store.demandLive(input.poolId, input.boundKey), now: d.now() }),
            FLEET_STEP_RETRY,
        );
        if (s.build !== 'building') {
            if (!waitedMs) {
                // The environment's own setup did not bake (or was refused, isEnvironmentFailure) and that failure holds the build back (a failure on an older revision of the
                // cell base does not: the trigger built again, and this Run waits above). A cold boot on the Run's own host can never
                // pass (a cold pair needs both sides on one cell, run-orchestrator.ts coldPair): the Run is told now, not after two VMs.
                if (s.build && isEnvironmentFailure(s.build.failed)) throw new HostFailed('template_failed');
                platformBakeFailed(s.build);
                // A template that is simply absent, or a platform failure from before this Run, keeps the cold boot.
                return { template: null, waitedMs };
            }
            // A read that never triggers: after a failed build a triggering resolve could start another one and wait for its row.
            const ready = await d.step('template.after', () => (d.templates.peek ? d.templates.peek(req) : d.templates.resolve(req)), FLEET_STEP_RETRY);
            if (ready) return { template: ready, waitedMs };
            // Only the environment's own failure (its setup did not bake or was refused) is told to the Run; a platform failure (provider, save, watchdog) boots cold as before.
            if (s.build && isEnvironmentFailure(s.build.failed)) throw new HostFailed('template_failed');
            platformBakeFailed(s.build);
            return { template: null, waitedMs };
        }
        if (!s.asked) throw new RunNoLongerAsks();
        if (s.now - startedAt >= pool.perRun.maxRunMinutes * 60_000) return { template: null, waitedMs };
        await d.sleep(t.serveCheckMs);
        waitedMs = s.now - startedAt + t.serveCheckMs;
    }

    /**
     * The image bake failed on Kodus's side (isPlatformBakeFailure): never the environment's setup. A Run whose pair shares this host
     * boots it cold; a Run split per side cannot pass with a cold side, so its demand ends `template_unavailable` now (Kodus's
     * words, the build is tried again by itself) instead of after two cold VMs. The alarm is the build's own log (template.bake_failed),
     * once per failure: not one per host of every Run while the build waits.
     */
    function platformBakeFailed(build: 'building' | { failed: string } | null) {
        if (!build || build === 'building' || !isPlatformBakeFailure(build.failed) || !isSplitRunSide(input.boundKey)) return;
        d.log?.('fleet.host.template_unavailable', { hostId: input.hostId, poolId: input.poolId, boundKey: input.boundKey, failure: build.failed });
        throw new HostFailed('template_unavailable');
    }
}

/**
 * A warm host (docs/runtime/host-providers.md section 7.0.1) waits, registered and bound to no Run, until the fleet binds
 * it to one: the host row's bound key then names the Run, and the host serves it as any perRun host does. It is taken
 * back, never kept, when `idleMinutes` pass, when its environment's template is no longer the one it was made from, or
 * when the pool no longer asks for warm hosts. Taking and expiring both move the row with a compare-and-set on its bound
 * key (store.rebindHost, store.expireWarmHost), so a host is either a Run's or ended, never both.
 */
async function keepWarm(
    input: PerRunHostInput,
    pool: HostPool,
    provider: HostProvider,
    providerId: string,
    template: string,
    req: Parameters<TemplateResolver['resolve']>[0],
    d: PerRunHostDeps,
    t: PerRunTiming,
): Promise<PerRunOutcome> {
    const idleMs = (pool.perRun.warm?.idleMinutes ?? 0) * 60_000;
    const readyAt = await d.step('clock.warm', async () => d.now(), FLEET_STEP_RETRY);
    const ttl = hostTtlSecondsOf(pool.hostClass);
    let lastExtend = readyAt;
    for (let i = 0; ; i++) {
        const s = await d.step(
            `warm:${i}`,
            async () => ({ row: await d.store.host(input.hostId), cell: await d.store.hostCell(input.hostId), current: await (d.warmTemplates ?? d.templates).resolve(req), now: d.now() }),
            FLEET_STEP_RETRY,
        );
        // Bound to a Run: it asks for this host from now on, and the host serves it.
        if (s.row?.boundKey && s.row.boundKey !== input.boundKey) return serve({ ...input, boundKey: s.row.boundKey }, pool, provider, providerId, s.now, d, t);
        // Given back by the reconcile pass because demand waits for room (reconcile.ts reclaimWarm): ended, not failed.
        if (s.row?.state === 'terminating') return { outcome: 'expired' };
        if (!s.cell) throw new HostFailed('host_lost');
        if (s.now - readyAt >= idleMs || s.current !== template || !pool.perRun.warm) {
            const ended = await d.step(`warm.expire:${i}`, () => d.store.expireWarmHost(input.hostId, input.boundKey), FLEET_STEP_RETRY);
            if (ended) return { outcome: 'expired' };
            // A Run took it between the read and the expiry: the next read says so.
            await d.sleep(t.pollMs);
            continue;
        }
        if (provider.extend && s.now - lastExtend >= t.extendEveryMs) {
            await d.step(`warm.extend:${i}`, () => provider.extend!(providerId, ttl), FLEET_STEP_RETRY);
            lastExtend = s.now;
        }
        await d.sleep(t.serveCheckMs);
    }
}

/** Says why the host failed: the Run (host_unavailable), the pool's breaker, the host row. Each is tried; the first error is thrown after all ran. */
async function recordFailure(input: PerRunHostInput, failure: HostFailure, d: PerRunHostDeps, room = false) {
    const { hostId, poolId, boundKey } = input;
    d.metrics?.hostFailed(failure);
    const writes: Array<[string, () => Promise<void>]> = [
        ['demand.fail', () => d.store.failDemand(poolId, boundKey, failure)],
        // The environment's own setup failure is the environment's, not the pool's: it never trips the breaker every tenant shares.
        // Nor is a template Kodus could not bake (one environment's image, not the pool's hosts), nor a full provider account: the
        // host waited for room to its deadline, and every tenant would share the breaker's 5 min of no hosts.
        ...(failure === 'template_failed' || failure === 'template_unavailable' || room ? [] : [['pool.failed', () => d.store.recordPoolOutcome(poolId, { ok: false, reason: failure })] as [string, () => Promise<void>]]),
        ['host.failed', () => d.store.moveHost(hostId, 'failed', 'failed', { lastError: failure })],
    ];
    let first: unknown;
    for (const [name, fn] of writes) {
        try {
            await d.step(name, fn, FLEET_STEP_RETRY);
        } catch (e) {
            first ??= e;
        }
    }
    if (first !== undefined) throw first;
}

async function create(input: PerRunHostInput, pool: HostPool, provider: HostProvider, from: string | undefined, startedAt: number, d: PerRunHostDeps, t: PerRunTiming, spareOf?: string): Promise<{ host: ProviderHost; madeAt: number; spare?: true }> {
    const { hostId, poolId, boundKey } = input;
    const sealed = await d.step('token', async () => {
        const r = await d.hub.mint({ hostId, poolId, boundKey, ttlSeconds: Math.min(ENROLLMENT_TOKEN_MAX_SECONDS, roomWaitSeconds(pool.perRun) + bootTimeoutSeconds(pool.perRun) + pool.perRun.registrationTimeoutSeconds) });
        return r.ok === false ? { ok: false as const, reason: r.reason } : { ok: true as const, sealed: sealSecret(r.token, d.sealKey, hostId) };
    });
    if (!sealed.ok) throw new HostFailed('token_refused');
    // A class with a provider network policy: the environment's hosts are read once, in a step, so a retried create sends the same list.
    const egressHosts =
        hasProviderNetwork(pool.hostClass) && d.egressHosts
            ? await d.step('egress', () => d.egressHosts!.hostsFor(input.organizationId, input.environmentId), FLEET_STEP_RETRY)
            : undefined;
    if (spareOf && d.spares && pool.perRun.spares && provider.resume) {
        const resumed = await resumeSpare(input, pool, provider, spareOf, sealed.sealed, d);
        if (resumed) return { host: resumed, madeAt: startedAt, spare: true };
    }
    // The last time the loop saw, and the wait it went to: when the create that went through was sent (never a step of its own).
    let madeAt = startedAt;
    let waitedForRoom = false;
    for (let attempt = 0; ; attempt++) {
        const yields = waitedForRoom && !isRunHostKey(boundKey);
        const r = await d.step(`create:${attempt}`, async () => {
            // A suite shard's host (or a preview's) that waits for room leaves it to a Run of the pool that waits for a machine (the reconcile
            // pass orders the same way): the room a host's end frees goes to the Run, and the shard asks again a wait later.
            if (yields && (await runWaitsForMachine(poolId, d))) {
                d.log?.('fleet.host.yields_to_run', { hostId, poolId, attempt });
                return { ok: false as const, retryAfterMs: Math.max(t.pollMs, ROOM_WAIT_MS), code: 'run_waits_for_room', room: true };
            }
            try {
                const token = openSecret(sealed.sealed, d.sealKey, hostId);
                const host = await provider.create({
                    hostId,
                    clientToken: hostId,
                    cls: pool.hostClass,
                    ...(from ? { from } : {}),
                    bootstrap: { ...d.bootstrap, token },
                    tags: { installation: d.installation, pool: poolId, host: hostId },
                    ...(egressHosts ? { egressHosts } : {}),
                });
                // Recorded in its own retried step (host.created): a database error here would lose the providerId.
                return { ok: true as const, host };
            } catch (e) {
                // The provider's own answer, once per refused create: a host that ends provider_unavailable says why.
                if (isProviderError(e)) d.log?.('fleet.host.create_refused', { hostId, attempt, kind: e.kind, code: e.code, status: e.detail.status ?? null });
                // Kodus's own provider account refused (no balance, suspended, credentials): its own line, for ops.
                signalAccountRefusal(d.log, e, { hostId, poolId, purpose: 'run' });
                // A lost answer may hide a host the provider did make: adopt it now, not after a wait the registration window may not have.
                if (isProviderError(e) && e.retryable && provider.findByHost) {
                    const found = await provider.findByHost({ installation: d.installation, host: hostId }).catch((err: unknown) => {
                        d.log?.('fleet.host.adopt_lookup_failed', { hostId, attempt, cause: isProviderError(err) ? err.code : 'unknown' });
                        return null;
                    });
                    if (found) {
                        d.log?.('fleet.host.adopted', { hostId, providerId: found.providerId, attempt });
                        return { ok: true as const, host: found };
                    }
                }
                // The provider has no machine to give: a wait for room like a full account, not a try counted against createAttempts.
                if (isProviderError(e) && e.kind === 'capacity_unavailable') return { ok: false as const, retryAfterMs: Math.max(t.pollMs, e.detail.retryAfterMs ?? ROOM_WAIT_MS), code: e.code, room: true };
                if (isProviderError(e) && e.retryable) return { ok: false as const, retryAfterMs: e.detail.retryAfterMs ?? t.pollMs, code: e.code };
                // The account is full (another replica's host took the room the reconcile pass counted): the host waits for
                // room until its registration window ends, as a Run waits for capacity, instead of failing the Run.
                if (isProviderError(e) && e.kind === 'quota_exceeded' && ROOM_CODES.has(e.code)) return { ok: false as const, retryAfterMs: Math.max(t.pollMs, ROOM_WAIT_MS), code: e.code, room: true };
                if (isProviderError(e)) return { ok: false as const, fatal: e.kind === 'unauthorized' || e.kind === 'invalid_class' || e.kind === 'quota_exceeded' ? ('provider_refused' as const) : ('provider_unavailable' as const), code: e.code };
                throw e;
            }
        });
        if (r.ok) return { host: r.host, madeAt };
        if ('fatal' in r && r.fatal) throw new HostFailed(r.fatal);
        const waitsForRoom = 'room' in r && r.room === true;
        waitedForRoom = waitsForRoom;
        // The step kept a bare number before it also read whether the Run still asks (a workflow resumed from then has no `asked`: it asks).
        const seen = await d.step(`clock.create:${attempt}`, async (): Promise<{ now: number; asked: boolean } | number> => ({ now: d.now(), asked: waitsForRoom ? await d.store.demandLive(poolId, boundKey) : true }));
        const now = typeof seen === 'number' ? seen : seen.now;
        // A Run that stopped asking while its host waits for room needs no host: nothing was made, nothing failed.
        if (typeof seen !== 'number' && !seen.asked) throw new RunNoLongerAsks();
        // Room is waited for to the pool's room deadline (the Run waits in the queue meanwhile); any other refusal to the boot window.
        const limitMs = waitsForRoom ? roomWaitSeconds(pool.perRun) * 1000 : bootTimeoutSeconds(pool.perRun) * 1000;
        if ((!waitsForRoom && attempt + 1 >= t.createAttempts) || now + (r.retryAfterMs ?? 0) > startedAt + limitMs) throw new HostFailed('provider_unavailable', waitsForRoom);
        if (waitsForRoom) d.log?.('fleet.host.waiting_for_room', { hostId, poolId, attempt, code: r.code, waitedMs: now - startedAt });
        madeAt = now + (r.retryAfterMs ?? t.pollMs);
        await d.sleep(r.retryAfterMs ?? t.pollMs);
    }
}

/**
 * Takes one stopped spare of the host's environment and template and resumes it with this host's own bootstrap, within
 * SPARE_RESUME_LIMIT_MS (§7.0.2). One step: a replay returns what it found. A spare that does not reach `running` in time, or
 * fails, is destroyed, and the caller creates the host as before. null: no spare, or it did not come back.
 */
async function resumeSpare(input: PerRunHostInput, pool: HostPool, provider: HostProvider, template: string, sealed: string, d: PerRunHostDeps): Promise<ProviderHost | null> {
    const { hostId, poolId } = input;
    const r = await d.step('spare.resume', async (): Promise<{ host: ProviderHost; tag: string; ms: number } | { failed: string; tag: string } | null> => {
        const s = await d.spares!.take({ organizationId: input.organizationId, environmentId: input.environmentId ?? '', poolId, template, classHash: classHashOf(pool) });
        if (!s?.providerId) return null;
        const t0 = d.now();
        const until = t0 + SPARE_RESUME_LIMIT_MS;
        try {
            const token = openSecret(sealed, d.sealKey, hostId);
            let timer: NodeJS.Timeout | undefined;
            const limit = new Promise<never>((_, rej) => (timer = setTimeout(() => rej(new Error('resume_timeout')), SPARE_RESUME_LIMIT_MS)));
            let host = await Promise.race([provider.resume!(s.providerId, { cls: pool.hostClass, bootstrap: { ...d.bootstrap, token } }), limit]).finally(() => clearTimeout(timer));
            while (host.state !== 'running') {
                if (d.now() >= until) throw new Error('resume_timeout');
                await new Promise((res) => setTimeout(res, 1_000));
                const now = await provider.get(s.providerId);
                if (!now || now.state === 'gone' || now.state === 'failed') throw new Error('spare_gone');
                host = now;
            }
            return { host, tag: s.hostTag, ms: d.now() - t0 };
        } catch (e) {
            await settledCleanup(provider.destroy(s.providerId), 'spare_host_cleanup');
            await settledCleanup(d.spares!.drop(s.hostTag), 'spare_host_cleanup');
            return { failed: (e as Error).message || 'resume_failed', tag: s.hostTag };
        }
    });
    if (!r) return null;
    if ('failed' in r) {
        d.log?.('fleet.spare.resume_failed', { hostId, poolId, why: r.failed });
        return null;
    }
    d.log?.('fleet.spare.resumed', { hostId, poolId, providerId: r.host.providerId, ms: r.ms });
    return r.host;
}

/** Drops a taken spare's row once the host row names its provider id (the orphan pass then knows the machine by that id). */
async function dropSpareRow(providerId: string, d: PerRunHostDeps) {
    if (!d.spares) return;
    for (const s of await d.spares.all()) if (s.state === 'in_use' && s.providerId === providerId) await d.spares.drop(s.hostTag);
}

/**
 * Waits for the provider to report the host running (or for its cell to register, which proves the same), at most the pool's boot
 * budget from when the host was asked for, and returns when it did: the registration window counts from then. agent37 reports `running` when the guest is up, and its boots took 6 s to 11 min
 * on dev (2026-12-05); a window counted from the create had a slow boot eat it and the cell enroll after its deadline.
 */
type BootPoll = {
    h: ProviderHost | null;
    now: number;
    /** False: a Run's host whose Run no longer asks for it. Absent in a poll kept before this field existed. */
    asked?: boolean;
    /** The host's cell registered and is connected: the machine is up whatever the provider still says. Absent in an older poll. */
    cell?: boolean;
};

/**
 * Only a Run's host is given back while it boots: when the Run stops asking (its demand expired or failed: it gave up or ended), the host it
 * would be served on is destroyed now, not at ready (a boot is minutes of a pool slot nobody uses). A suite shard's or a warm host's key is
 * left alone: their demand is not this check's to read. Thrown inside the boot steps; the caller's teardown destroys what was made.
 */
const askedOf = async (input: PerRunHostInput, d: PerRunHostDeps): Promise<boolean | undefined> => (input.boundKey.startsWith(RUN_BOUND_PREFIX) ? d.store.demandLive(input.poolId, input.boundKey) : undefined);

async function waitRunning(input: PerRunHostInput, providerId: string, provider: HostProvider, pool: HostPool, startedAt: number, d: PerRunHostDeps, t: PerRunTiming): Promise<number> {
    const { hostId } = input;
    const deadline = startedAt + bootTimeoutSeconds(pool.perRun) * 1000;
    for (let i = 0; ; i++) {
        const seen = await d.step(
            `poll:${i}`,
            async (): Promise<BootPoll> => ({ h: await provider.get(providerId), now: d.now(), asked: await askedOf(input, d), cell: !!(await d.store.hostCell(hostId))?.connected }),
            FLEET_STEP_RETRY,
        );
        // A workflow that polled before this shape was deployed kept the provider's answer alone, with no time.
        const h = seen && 'now' in seen ? seen.h : (seen as unknown as ProviderHost | null);
        const now = seen && 'now' in seen ? seen.now : startedAt;
        // A registered cell is the host's own word that it runs: agent37 kept a host `provisioning` for 10 min after its cell
        // registered (dev 2026-12-07). Read before the Run's demand: a Run placed on the host stops renewing it while its claims run,
        // and serve() keeps the host for them.
        if (seen && 'now' in seen && seen.cell) {
            await d.step('host.bootstrapping', () => d.store.moveHost(hostId, 'bootstrapping', 'running'), FLEET_STEP_RETRY);
            return now;
        }
        if (seen && 'now' in seen && seen.asked === false) throw new RunNoLongerAsks();
        if (!h || h.state === 'gone' || h.state === 'failed' || h.state === 'stopped' || h.state === 'stopping') throw new HostFailed('host_lost');
        if (h.state === 'running') {
            await d.step('host.bootstrapping', () => d.store.moveHost(hostId, 'bootstrapping', 'running'), FLEET_STEP_RETRY);
            return now;
        }
        if (now >= deadline) throw new HostFailed('registration_timeout');
        await d.sleep(t.pollMs);
    }
}

/** What `systemctl --failed` lists (and a failed unit's name is all the log keeps of it): a strict unit name, at most this many. */
const FAILED_UNITS_MAX = 5;
const UNIT_NAME = /^\s*(?:[●*x]\s+)?([A-Za-z0-9_.@:\\-]{1,100}\.(?:service|socket|mount|timer|target|path|slice|scope|swap|device|automount))(?:\s|$)/;
export const REPAIR_READ_COMMAND = 'systemctl --failed --no-legend --no-pager';
export const REPAIR_COMMAND = "sudo sh -c 'systemctl reset-failed; systemctl start --no-block kodus-cell.service'";
const REPAIR_TIMEOUT_SECONDS = 20;

export function failedUnitsOf(output: string): string[] {
    const units: string[] = [];
    for (const line of output.split('\n')) {
        const m = UNIT_NAME.exec(line);
        if (m && !units.includes(m[1])) units.push(m[1]);
        if (units.length >= FAILED_UNITS_MAX) break;
    }
    return units;
}

/**
 * The start failures the cell logged. A cell that enrolled and then exits at start every time (dev 2026-12-04: a cell base gave it
 * a browser image by local id, which it refuses) never registers, and restarting it changes nothing: the host fails at once with
 * `cell_crashloop`, and the replacement, made from the same base, is not made. Read from the cell's journal, which systemd and
 * agent37's hostinit both answer (hostinit has no `systemctl show -p NRestarts`, and prefixes each line with its time and unit).
 */
export const CRASH_READ_COMMAND = 'sudo journalctl -u kodus-cell.service -n 200 --no-pager -o cat';
/** At least this many `cell.failed` lines: fewer may still be a unit it needs coming up late. */
export const CRASHLOOP_FAILURES = 3;

export function crashLoopOf(output: string): { failures: number; err: string } | null {
    let failures = 0;
    let err = '';
    for (const line of output.split('\n')) {
        const at = line.indexOf('{');
        if (at < 0) continue;
        try {
            const j = JSON.parse(line.slice(at)) as { msg?: unknown; err?: unknown };
            if (j && j.msg === 'cell.failed') {
                failures++;
                if (typeof j.err === 'string') err = j.err;
            }
        } catch {
            // not one of the cell's JSON lines
        }
    }
    if (failures < CRASHLOOP_FAILURES) return null;
    return { failures, err: scrubLogs(err).slice(0, HOST_LOG_PIECE_CHARS) };
}

/**
 * A host that is running but whose cell has not registered after `repairAfterSeconds`: a cell that failed its first start because one
 * of the units it requires did, never starts again (systemd's Restart=on-failure does not cover a start failed by a dependency;
 * measured on dev, 2026-12-03). One repair per host: the failed units are read, reset, and the cell is started. A cell that is
 * itself exiting at start (crashLoopOf) is not repaired: the step says so and the host fails. Best effort otherwise: a failure is
 * only logged, the host keeps waiting to its deadline. One step, so a resumed workflow does not run it again.
 */
async function repairHost(cur: PerRunHostInput, providerId: string, provider: HostProvider, d: PerRunHostDeps): Promise<{ crash?: { failures: number; err: string } } | undefined> {
    const exec = provider.exec?.bind(provider);
    if (!exec) return undefined;
    return d.step('repair', async () => {
        try {
            const crashRead = await exec(providerId, CRASH_READ_COMMAND, { timeoutSeconds: REPAIR_TIMEOUT_SECONDS });
            const crash = crashRead.timedOut ? null : crashLoopOf(crashRead.stdout);
            if (crash) {
                d.log?.('fleet.host.crashloop', { hostId: cur.hostId, providerId, boundKey: cur.boundKey, failures: crash.failures, err: crash.err });
                return { crash };
            }
        } catch (err) {
            // the repair below still runs
            d.log?.('fleet.host.crash_read_failed', { hostId: cur.hostId, providerId, cause: isProviderError(err) ? err.code : 'unknown' });
        }
        let units: string[] = [];
        let ok = false;
        try {
            const read = await exec(providerId, REPAIR_READ_COMMAND, { timeoutSeconds: REPAIR_TIMEOUT_SECONDS });
            units = failedUnitsOf(read.stdout);
            const fix = await exec(providerId, REPAIR_COMMAND, { timeoutSeconds: REPAIR_TIMEOUT_SECONDS });
            ok = !read.timedOut && !fix.timedOut && fix.exitCode === 0;
        } catch {
            ok = false;
        }
        d.log?.('fleet.host.repair', { hostId: cur.hostId, providerId, boundKey: cur.boundKey, failedUnits: units, ok });
        return {};
    });
}

/** Whether the cell registered within the window counted from `runningAt` (false: it did not, and nothing was changed on the host row). */
async function waitRegistered(cur: PerRunHostInput, providerId: string, provider: HostProvider, pool: HostPool, runningAt: number, d: PerRunHostDeps, t: PerRunTiming): Promise<boolean> {
    const timeoutMs = pool.perRun.registrationTimeoutSeconds * 1000;
    const deadline = runningAt + timeoutMs;
    const repairAt = runningAt + repairAfterSeconds(pool.perRun) * 1000;
    let repaired = false;
    for (let i = 0; ; i++) {
        const seen = await d.step(`registered:${i}`, async () => ({ cell: await d.store.hostCell(cur.hostId), now: d.now(), asked: await askedOf(cur, d) }), FLEET_STEP_RETRY);
        if (!seen.cell?.connected && seen.asked === false) throw new RunNoLongerAsks();
        if (seen.cell?.connected) {
            await d.step('host.ready', () => d.store.moveHost(cur.hostId, 'ready', 'registered'), FLEET_STEP_RETRY);
            return true;
        }
        if (seen.now >= deadline) return false;
        if (!repaired && seen.now >= repairAt) {
            repaired = true;
            // A step that ran before this shape was deployed returned nothing: no crash seen.
            if ((await repairHost(cur, providerId, provider, d))?.crash) throw new HostFailed('cell_crashloop');
        }
        await d.sleep(t.pollMs);
    }
}

/**
 * `adopt`: the host ran an environment's own setup (§8.2.4). When nothing asks for it any more, the template build is offered the
 * host; while the build holds its row `building` the host stays (past the Run ceiling, and with the cell gone: the seal stops it),
 * and the teardown below ends it once the row ends, whatever the build's outcome.
 */
async function serve(input: PerRunHostInput, pool: HostPool, provider: HostProvider, providerId: string, startedAt: number, d: PerRunHostDeps, t: PerRunTiming, adopt?: { source: 'template' | 'base'; adopted: boolean }): Promise<PerRunOutcome> {
    // A preview has its own limit, whatever a Run's is here. It counts from the app being up, this one from the host's create: the boot between them is added.
    const until = isPreviewHostKey(input.boundKey)
        ? startedAt + Math.max(pool.perRun.maxRunMinutes, PREVIEW_CEILING_MINUTES) * 60_000 + (bootTimeoutSeconds(pool.perRun) + pool.perRun.registrationTimeoutSeconds) * 1000
        : startedAt + pool.perRun.maxRunMinutes * 60_000;
    const ttl = hostTtlSecondsOf(pool.hostClass);
    let lastExtend = startedAt;
    let waitingSince: number | undefined;
    // The build took the host once: it is never offered again, whatever follows (its row ends, and the host ends with it).
    for (let i = 0; ; i++) {
        const s = await d.step(
            `serve:${i}`,
            async () => {
                const asked = await d.store.demandLive(input.poolId, input.boundKey);
                const claims = await d.store.liveClaimsOnHost(input.hostId);
                // A released builder's PR image push runs on after its release: read only when nothing else keeps the host.
                let pushes = !asked && claims === 0 ? await d.store.prPushesOnHost(input.hostId) : 0;
                // The hold is for a push only an e2e suite reads; a Run waiting for room in this pool needs the host more (per-run hosts
                // are never rebound), so the push is given up: its image is marked failed and its shards stop waiting for it.
                let released = false;
                if (pushes > 0 && (await d.store.runWaitingForRoom(input.poolId))) {
                    released = true;
                    pushes = 0;
                }
                // Read only when something would keep the host: a claim a finished consumer never released.
                const ended = !asked && claims > 0 && (await d.store.consumerEnded(input.hostId, input.boundKey, t.endedGraceMs));
                // Only a host a build adopted is held on a row: read once the setup is over, never for a Run's host.
                const building = adopt && !asked && claims === 0 ? await d.store.templateBuildOnHost(input.hostId) : false;
                return { asked, claims, pushes, released, ended, building, cell: await d.store.hostCell(input.hostId), now: d.now() };
            },
            FLEET_STEP_RETRY,
        );
        // The template build holds the host: it seals the cell and saves the disk from here. Nothing below ends or fails it until the row ends.
        if (s.building) {
            if (provider.extend && s.now - lastExtend >= t.extendEveryMs) {
                await d.step(`extend:${i}`, () => provider.extend!(providerId, ttl), FLEET_STEP_RETRY);
                lastExtend = s.now;
            }
            await d.sleep(t.serveCheckMs);
            continue;
        }
        if (adopt && !adopt.adopted && !s.asked && s.claims === 0 && s.pushes === 0) {
            waitingSince ??= s.now;
            if (s.now - waitingSince <= ADOPT_WAIT_MS) {
                const answer = await d.step(`adopt:${i}`, () => d.adopter!.adopt({ organizationId: input.organizationId, environmentId: input.environmentId ?? '', poolId: input.poolId, boundKey: input.boundKey, hostId: input.hostId, providerId, source: adopt.source, cellBase: cellBaseOf(pool.hostClass) ?? '' }), FLEET_STEP_RETRY);
                if (answer === 'adopted' || answer === 'wait') {
                    adopt.adopted = answer === 'adopted';
                    await d.sleep(t.serveCheckMs);
                    continue;
                }
            }
        }
        if (!s.asked && s.claims === 0 && s.pushes === 0) {
            if (s.released) {
                const abandoned = await d.step('host.push_abandoned', () => d.store.abandonPrPushesOnHost(input.hostId, PUSH_RELEASED_REASON), FLEET_STEP_RETRY);
                d.log?.('fleet.host.push_released', { hostId: input.hostId, poolId: input.poolId, boundKey: input.boundKey, abandoned });
            }
            await d.step('host.served', () => d.store.moveHost(input.hostId, 'terminating', 'served'), FLEET_STEP_RETRY);
            return { outcome: 'served' };
        }
        // Its Run or suite run is over (past the grace) and no demand asks for the host: what still holds it is a claim nobody released.
        if (!s.asked && s.ended) {
            await d.step('host.abandoned', () => d.store.moveHost(input.hostId, 'terminating', 'abandoned'), FLEET_STEP_RETRY);
            return { outcome: 'served' };
        }
        if (s.now >= until) {
            await d.step('host.expired', () => d.store.moveHost(input.hostId, 'terminating', 'expired'), FLEET_STEP_RETRY);
            return { outcome: 'expired' };
        }
        if (!s.cell) throw new HostFailed('host_lost');
        if (provider.extend && s.now - lastExtend >= t.extendEveryMs) {
            await d.step(`extend:${i}`, () => provider.extend!(providerId, ttl), FLEET_STEP_RETRY);
            lastExtend = s.now;
        }
        await d.sleep(t.serveCheckMs);
    }
}

/**
 * Retires the cell (cordon and revoke on the hub) and destroys the host, each on its own: a hub that does not
 * answer never keeps the machine alive, and a provider that fails never keeps the cell enrolled. What did not
 * go through is tried again after a durable sleep, for TEARDOWN_BOUND_MS; then the host row is marked failed
 * (`teardown_failed`) and the workflow ends in error, so an operator sees it.
 */
async function teardown(hostId: string, providerId: string | null, provider: HostProvider | undefined, d: PerRunHostDeps, failure?: HostFailure) {
    if (providerId && provider) await captureHostLogs(hostId, providerId, provider, d, failure);
    let retired = false;
    let destroyed = !(providerId && provider);
    let waited = 0;
    let lastError: unknown;
    for (let round = 0; ; round++) {
        // Round 0 keeps the step names a teardown always had.
        const n = round === 0 ? '' : `:${round}`;
        if (!retired) {
            try {
                await d.step(`retire${n}`, () => d.hub.retire(hostId), FLEET_STEP_RETRY);
                retired = true;
            } catch (e) {
                lastError = e;
            }
        }
        if (!destroyed) {
            try {
                await destroy(providerId!, provider!, n, d);
                destroyed = true;
            } catch (e) {
                lastError = e;
            }
        }
        if (retired && destroyed) {
            await d.step(`host.terminated${n}`, () => d.store.moveHost(hostId, 'terminated', 'destroyed'), FLEET_STEP_RETRY);
            return;
        }
        const wait = Math.min(TEARDOWN_FIRST_WAIT_MS * 2 ** round, TEARDOWN_MAX_WAIT_MS);
        if (waited + wait > TEARDOWN_BOUND_MS) break;
        await d.sleep(wait);
        waited += wait;
    }
    const what = [retired ? null : 'retire', destroyed ? null : 'destroy'].filter(Boolean).join(' and ');
    await d.step('host.teardown_failed', () => d.store.moveHost(hostId, 'failed', 'failed', { lastError: 'teardown_failed' }), FLEET_STEP_RETRY).catch(() => undefined);
    throw new Error(`perRun teardown of ${hostId} did not finish (${what}): ${(lastError as Error | undefined)?.message ?? 'unknown error'}`);
}

/**
 * Before a host on which something went wrong is destroyed, writes its cell journal and dmesg (host-logs.ts) to the fleet's
 * stdout, one log line per host line between `fleet.host_logs.begin` and `fleet.host_logs.end`: a clean host costs one read and
 * nothing else. Best effort, bounded by HOST_LOGS_TIMEOUT_MS, and every failure is only logged: it never keeps a host alive. Two
 * steps with fixed names, so a resumed teardown does not read the machine again once the lines were written.
 */
async function captureHostLogs(hostId: string, providerId: string, provider: HostProvider, d: PerRunHostDeps, failure?: HostFailure) {
    const log = d.log;
    if (!provider.exec || !log) return;
    try {
        const trouble = await d.step('hostlogs.read', async () => {
            const t = await d.store.hostTrouble(hostId);
            const host = await d.store.host(hostId);
            return {
                claimIds: t.claimIds,
                reasons: [...t.reasons, ...(failure ? [`host_${failure}`] : [])],
                organizationId: host?.organizationId ?? undefined,
                boundKey: host?.boundKey ?? undefined,
            };
        }, FLEET_STEP_RETRY);
        if (trouble.reasons.length === 0) return;
        await d.step('hostlogs.capture', async () => {
            const logs = await collectHostLogs(provider, providerId);
            const lines = hostLogLines(logs);
            log('fleet.host_logs.begin', {
                hostId,
                providerId,
                organizationId: trouble.organizationId,
                boundKey: trouble.boundKey,
                // The newest claims: a log line keeps a bounded number of values.
                claimIds: trouble.claimIds.slice(-20),
                reasons: trouble.reasons,
                lines: lines.length,
                truncated: logs.truncated,
                // What could not be read (a provider error code), under a name the logger keeps as text.
                unread: logs.error ?? undefined,
            });
            for (const l of lines) log('fleet.host_log', { hostId, ...l });
            log('fleet.host_logs.end', { hostId, lines: lines.length });
        });
    } catch (e) {
        log('fleet.host_logs.failed', { hostId, error: (e as Error).name });
    }
}

/** Asks the provider to destroy the host, then waits up to five minutes for it to be gone; a destroy the provider accepted counts. */
async function destroy(providerId: string, provider: HostProvider, n: string, d: PerRunHostDeps) {
    await d.step(`destroy${n}`, () => provider.destroy(providerId), FLEET_STEP_RETRY);
    for (let i = 0; i < 60; i++) {
        const gone = await d.step(`destroyed${n}:${i}`, async () => (await provider.get(providerId)) === null).catch(() => false);
        if (gone) break;
        await d.sleep(5_000);
    }
}
