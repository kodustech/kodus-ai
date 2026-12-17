import { randomBytes } from 'crypto';

import { CACHE_NOT_SAVED_DETAIL } from '@libs/runtime/environment';
import { ProviderError } from '@libs/runtime/fleet/provider-error';
import type { HostProvider } from '@libs/runtime/fleet/host-provider';
import type { HostPool } from '@libs/runtime/fleet/pool';

import type { KeptBuildHostKey, KeptBuildHostStore } from './kept-build-hosts';
import { KeptResumeError, type SealCounts } from './setup-host';
import { templateNameOf } from './template-name';
import { IMAGE_BAKE_FAILURE, isPlatformBakeFailure, PLATFORM_BAKE_RETRY_HOURS, PROVIDER_BLOCKED_FAILURE, PROVIDER_TRANSIENT_FAILURE, SETUP_REFUSED_FAILURE, type TemplateStore } from './template-store';
import { WATCHDOG_FAILURE_PREFIX } from './template-watchdog';

// The environment template on the image provider (docs/runtime/host-providers.md §8.2): a
// setup host started from the cell base boots the environment on its default
// branch only (S-52: never PR code), bakes the images and seeds the data;
// then it is sealed (cell stopped, identity, token file and /tmp removed),
// saved as kodus-env-<org-hash>-<env-hash>-<fingerprint>, recorded, and the
// environment's older template is replaced. When the environment already has a
// ready template on this cell base, the setup host starts from that template
// instead of the base, so the build cache and the image layers are already on
// its disk; the older snapshot is deleted last, after the setup host that was
// created from it is destroyed. The setup host is destroyed whatever happens. The live SetupHostPort (enrolling
// the setup host, driving its setup, sealing it) is done by the provider's own adapter.

/** What a template build's host was created from: the environment's kept (stopped, resumed) host, its previous template, or the cell base. */
export type TemplateSource = 'kept' | 'template' | 'base';

/** A stopped host of this environment that the build may resume instead of creating one (docs/runtime/host-providers.md §8.2.3). */
export interface KeptHostRef {
    providerId: string;
    hostTag: string;
}

/** The setup host's life, as runtime-fleet drives it through the hub. Not built live yet. */
export interface SetupHostPort {
    /** Starts a setup host from the cell base, enrolled with a token bound to the template. */
    /**
     * `onWaitingForRoom`: called at each wait for room in the provider's account, before the host exists. The build touches its
     * row with it: the watchdog (template-watchdog.ts) reads an untouched row past its boot grace as a dead build.
     */
    boot(req: { hostId: string; organizationId: string; environmentId: string; poolId: string; fingerprint: string; base: string; from?: string; kept?: KeptHostRef; onWaitingForRoom?: () => Promise<void> }): Promise<{ providerId: string; source: TemplateSource }>;
    /** Waits for the environment's setup on that host; what it baked, and on which ref. */
    waitForBake(req: { hostId: string; organizationId: string; environmentId: string; /** Set for an adopted host: the environment's own setup it ran, whose record is read (8.2.4). */ setupKey?: string }): Promise<{ ok: true; /** The setup's bake was accepted: a template of it must hold images. */ baked?: true; fingerprint: string; ref: 'default_branch'; sha?: string; /** false: the build's cache export did not land (the setup record's timing.buildSteps.buildCache). */ cacheSaved?: false } | { ok: false; reason: string; /** The blocked setup's blocker, `<signature>: <message>`. */ cause?: string }>;
    /** Stops the cell and removes its identity, the token file and /tmp, so the saved disk holds none. */
    seal(hostId: string): Promise<SealCounts | void>;
    destroy(hostId: string): Promise<void>;
    /**
     * Optional (a port without it never keeps a host): ends the build's hold on the host without destroying it: the cell is retired
     * at the hub, and the host's provider id and tag are returned so the build can stop it. null: the host is not known.
     */
    release?(hostId: string): Promise<KeptHostRef | null>;
}

export interface BuildTemplateDeps {
    store: TemplateStore;
    provider: HostProvider;
    setupHosts: SetupHostPort;
    /** The saved snapshot of the cell release and kit setup hosts start from (kodus-cell-<release>-<kit>). */
    cellBase: string;
    /**
     * The port a build that adopts a host (`BuildTemplateRequest.adopt`, §8.2.4) reads the bake from and seals through: the same
     * as `setupHosts` except that the bake is read from the environment's own setup record. Absent: `setupHosts`.
     */
    adoptedHosts?: Pick<SetupHostPort, 'waitForBake' | 'seal'>;
    /** Kept build hosts (§8.2.3): with it, a pool whose `perRun.keepBuildHost` is set keeps the host of a good build stopped. Absent: every setup host is destroyed. */
    kept?: KeptBuildHostStore;
    /** Said, not silent: a previous snapshot that could not be deleted. */
    log?(msg: string, fields: Record<string, unknown>): void;
    poll: { sleep(ms: number): Promise<void>; attempts: number; intervalMs?: number; /** How long a kept host's stop is awaited: attempts and interval (default 30 x 3 s). */ stop?: { attempts: number; intervalMs: number }; /** How often a build waiting for its bake checks that its row is still its own (default 30 s). */ reapCheckMs?: number };
}

export interface BuildTemplateRequest {
    organizationId: string;
    environmentId: string;
    poolId: string;
    pool: HostPool;
    /** The template's row fingerprint: the key of the build inputs, or, for a freshness rebuild of an unchanged key, a value of its own. */
    fingerprint: string;
    /** The key the template's bake must report (host-providers.md §8.2.2); the fingerprint when absent. */
    inputKey?: string;
    /**
     * Called once the row's `begin` has been decided (the template row is `building`, or another build holds it): what a Run host waits
     * on to see the build (template-trigger.ts). `began`: false when another build holds the row (a caller that holds a host for the build asks).
     */
    begun?: (began?: boolean) => void;
    /**
     * The environment's own default-branch setup already ran on this host (a per-run host, bound `setup:<org>/<hash>`, §8.2.4), and it
     * ended active: the build takes the host instead of booting one. No boot, no destroy (the per-run workflow owns the host and
     * ends it once this row is no longer `building`), no kept host, and the replaced snapshot is left to the stranded pass because the
     * host was made from it and still runs. `source`: what the host was created from, as a boot would say.
     */
    adopt?: { hostId: string; providerId: string; source: TemplateSource; /** The environment's own setup the host ran (its command key): the only record whose bake counts. */ setupKey: string };
}

/** `source`: what the setup host was created from; absent when no host was made (reused, refused, or the boot itself threw). */
export type BuildTemplateResult =
    | { ok: true; name: string; reused: boolean; source?: TemplateSource; /** true: the template is ready but its build cache was not saved, so a PR build starts cold. */ cacheNotSaved?: true }
    | { ok: false; reason: 'org_not_admitted' | 'no_images' | 'already_building' | 'bake_failed' | 'template_empty' | 'not_default_branch' | 'fingerprint_mismatch' | 'save_failed' | 'build_error' | 'provider_blocked' | 'provider_transient' | 'superseded' | 'setup_refused' | typeof IMAGE_BAKE_FAILURE; cause?: string; source?: TemplateSource };

/** Why a step threw, safe to log and store: a provider's code, or one of this module's own error words; never a free message. */
function causeOf(e: unknown): string {
    if (e instanceof ProviderError) return e.code;
    const m = e instanceof Error ? e.message : '';
    return /^[a-z][a-z0-9_]{2,40}$/.test(m) ? m : 'unexpected';
}

/**
 * The provider refused the account, not this build: its credit ran out (a 402) or its credentials were refused. A quota
 * (quota_exceeded) can be a passing limit, such as active sandboxes, and backs off as any failure does.
 */
const isAccountRefusal = (e: unknown): boolean => e instanceof ProviderError && e.kind === 'unauthorized';

/** The provider asked to try again (`try_again`, a host mesh not ready): nothing the environment did, so the store backs it off minutes. */
const isProviderTransient = (e: unknown): boolean => e instanceof ProviderError && e.kind === 'transient';

/** Ends the stored failure of a build that started from the previous template: the next attempt starts from the cell base. */
export const TEMPLATE_SOURCED_FAILURE = '@template';
/** A provider's saved-image `reason` for a save it cancelled while keeping the machine: the one failure the build asks again for. */
export const SAVE_CANCELLED = 'cancelled';

export async function buildEnvironmentTemplate(req: BuildTemplateRequest, d: BuildTemplateDeps): Promise<BuildTemplateResult> {
    // A pool that names orgs (admission.allowOrgs) builds templates only for them; without it, every org the product admits.
    if (req.pool.admission && !req.pool.admission.allowOrgs.includes(req.organizationId)) return { ok: false, reason: 'org_not_admitted' };
    const images = d.provider.images;
    if (!images) return { ok: false, reason: 'no_images' };
    const name = templateNameOf(req.organizationId, req.environmentId, req.fingerprint, d.cellBase);
    const key = { organizationId: req.organizationId, environmentId: req.environmentId, poolId: req.poolId, fingerprint: req.fingerprint };
    // Ready on another cell base is not this template: its disk holds the old cell (template-store.ts).
    const adopted = req.adopt;
    const found = await d.store.find(req.organizationId, req.environmentId, req.poolId, req.fingerprint);
    if (found?.state === 'ready' && found.cellBase === d.cellBase) return { ok: true, name: found.name, reused: true };
    // The environment's previous ready template on this base holds the build cache and the image layers of its last
    // setup: starting from it makes the new setup incremental. Another base's template holds another cell and is never
    // a source; a snapshot the provider no longer has is not either.
    // The base rebuilt under the same name (a new revision) makes the previous template hold the old cell code too: it is no source either.
    const baseRevision = (
        await images.get(d.cellBase).catch((e: unknown) => {
            d.log?.('template.base_revision_unreadable', { environmentId: req.environmentId, poolId: req.poolId, cellBase: d.cellBase, cause: causeOf(e) });
            return null;
        })
    )?.revision;
    const previousRevision = await d.store.readyBaseRevision(req.organizationId, req.environmentId, req.poolId, d.cellBase);
    const baseRebuilt = !!baseRevision && !!previousRevision && baseRevision !== previousRevision;
    const previous = baseRebuilt || adopted ? null : await d.store.readyName(req.organizationId, req.environmentId, req.poolId, d.cellBase);
    // A build that started from the template and failed leaves a marker: the next attempt goes cold from the base, so a
    // template that cannot build never blocks rebuilds.
    const lastFailure = adopted ? null : await d.store.lastFailure(req.organizationId, req.environmentId, req.poolId, d.cellBase);
    const from = previous && previous !== name && !lastFailure?.endsWith(TEMPLATE_SOURCED_FAILURE) && (await images.get(previous))?.state === 'ready' ? previous : undefined;
    // One host per attempt: the hub enrolls a host id once, so a retry of the same template needs its own.
    const hostId = adopted?.hostId ?? `tpl-${randomBytes(12).toString('hex')}`;
    const keepCfg = req.pool.perRun.keepBuildHost;
    // An adopted host is never kept: it is not this build's to stop (and a setup host's disk is not the kept host's).
    const keeping = !adopted && !!(d.kept && keepCfg && d.provider.stop && d.provider.resume && d.setupHosts.release);
    const keptKey: KeptBuildHostKey = { organizationId: req.organizationId, environmentId: req.environmentId, poolId: req.poolId };
    // The row names the setup host before it exists: the orphan pass spares it while the template builds.
    const began = await d.store.begin({ ...key, name, cellBase: d.cellBase, setupHostId: hostId, inputKey: req.inputKey ?? req.fingerprint, ...(baseRevision ? { baseRevision } : {}) });
    req.begun?.(!!began);
    if (!began) return { ok: false, reason: 'already_building' };
    // The environment's own stopped host, if one waits: claimed once, so a build that finds it busy or missing creates a host as before.
    // A store that cannot be read means no kept host: the build creates one, as before, and says why.
    const taken = keeping
        ? await d.kept!.take(keptKey, d.cellBase, hostId, keepCfg!.idleDays * 86_400_000).catch((e: unknown) => {
              d.log?.('template.kept_take_failed', { environmentId: req.environmentId, poolId: req.poolId, cause: causeOf(e) });
              return null;
          })
        : null;
    let source: TemplateSource | undefined = adopted?.source;
    const fail = async (reason: Exclude<BuildTemplateResult, { ok: true }>['reason'], cause?: string) => {
        const failure = `${cause ? `${reason}:${cause}` : reason}${source === 'template' || source === 'kept' ? TEMPLATE_SOURCED_FAILURE : ''}`;
        const stop = await d.store.fail(key, failure, hostId);
        // A stopped failed image bake is Kodus's, so it is an alarm (it resumes by itself). A stopped setup failure is the
        // environment's: its page says so and its admin retries; paging the team for every customer setup would bury the alarm.
        const platform = isPlatformBakeFailure(failure);
        if (stop)
            d.log?.('template.retries_stopped', { environmentId: req.environmentId, poolId: req.poolId, fingerprint: req.fingerprint, cellBase: d.cellBase, consecutiveFailures: stop.stopped, reason, ...(cause ? { cause } : {}), resume: platform ? `after_${PLATFORM_BAKE_RETRY_HOURS}h_new_cell_base_new_fingerprint_or_explicit_retry` : 'new_cell_base_new_fingerprint_or_explicit_retry', ...(platform ? { alarm: true } : {}) });
        return { ok: false as const, reason, ...(cause ? { cause } : {}), ...(source ? { source } : {}) };
    };
    const REAPED = { reaped: true } as const;
    const SUPERSEDED = { ok: false as const, reason: 'superseded' as const };
    /** The bake's answer, or REAPED as soon as the row is no longer this build's (checked every reapCheckMs). */
    async function untilReaped<T>(waiting: Promise<T>): Promise<T | typeof REAPED> {
        let done = false;
        const watch = (async () => {
            for (;;) {
                await d.poll.sleep(d.poll.reapCheckMs ?? 30_000);
                if (done || !(await d.store.stillBuilding(key, hostId))) return REAPED;
            }
        })();
        try {
            return await Promise.race([waiting, watch]);
        } finally {
            done = true;
        }
    }
    // The snapshots this build replaced. They are deleted after the setup host is gone: the host was created from one of them.
    let retired: string[] = [];
    let result!: BuildTemplateResult;
    let providerId: string | undefined;
    // A host is kept only after its seal: a sealed disk holds no identity, so the resume enrolls it with the new bootstrap (docs 8.2.3).
    let sealed = false;
    try {
        const booted = adopted ? { providerId: adopted.providerId, source: adopted.source } : await d.setupHosts.boot({ hostId, organizationId: req.organizationId, environmentId: req.environmentId, poolId: req.poolId, fingerprint: req.fingerprint, base: d.cellBase, ...(from ? { from } : {}), ...(taken ? { kept: { providerId: taken.providerId, hostTag: taken.hostTag } } : {}), onWaitingForRoom: () => d.store.touch(key, hostId) });
        providerId = booted.providerId;
        source = booted.source;
        result = await build(providerId);
    } catch (e) {
        // A throw from any step (the seal, the save, the provider) records the row failed, never left building, with why. The
        // provider's account refusing (quota, credit, credentials) is its own reason: the store backs it off for hours, not minutes.
        // A kept host that could not come back is no fault of the environment: its row and host are gone, so the failure carries the watchdog's
        // prefix, which `holds` does not back off from, and the next pass builds again with a host of its own.
        if (e instanceof KeptResumeError) {
            await d.store.fail(key, `${WATCHDOG_FAILURE_PREFIX}kept_resume_failed:${e.why}`, hostId);
            d.log?.('template.kept_resume_failed', { environmentId: req.environmentId, poolId: req.poolId, why: e.why });
            result = { ok: false, reason: 'build_error', cause: 'kept_resume_failed', source: 'kept' };
        } else if (isAccountRefusal(e)) result = await fail(PROVIDER_BLOCKED_FAILURE, (e as ProviderError).code);
        else result = isProviderTransient(e) ? await fail(PROVIDER_TRANSIENT_FAILURE, (e as ProviderError).code) : await fail('build_error', causeOf(e));
    } finally {
        // A good build's host is kept stopped when the pool asks for it; any other host (a failed build, a full pool, a stop that failed) is destroyed.
        const retained = keeping && sealed && result?.ok === true && !!providerId && (await keepHost(providerId));
        if (!retained && !adopted) {
            await d.setupHosts.destroy(hostId).finally(async () => {
                // A host released for keeping is no longer the port's to find; the provider is asked for it by id. The row of a host taken or resumed goes with it.
                if (keeping && providerId)
                    await d.provider.destroy(providerId).catch((e: unknown) => d.log?.('template.kept_destroy_failed', { environmentId: req.environmentId, poolId: req.poolId, cause: causeOf(e) }));
                for (const id of new Set([taken?.providerId, providerId]))
                    if (id) await d.kept?.drop(keptKey, id).catch((e: unknown) => d.log?.('template.kept_drop_failed', { environmentId: req.environmentId, poolId: req.poolId, cause: causeOf(e) }));
            });
        }
    }
    // A delete that fails leaves the row unmarked: the rebuild pass deletes it later (TemplateStore.strandedSnapshots). A name another
    // pool still serves stays: a template name carries no pool.
    for (const older of retired) {
        // An adopted host was made from the snapshot it replaces and still runs: the stranded pass deletes it later, once the host is gone.
        if (adopted) {
            d.log?.('template.retire_deferred', { environmentId: req.environmentId, poolId: req.poolId });
            break;
        }
        if (await d.store.nameInUse(older).catch(() => true)) continue;
        await images
            .remove(older)
            .then(() => d.store.markSnapshotGone(older))
            .catch((e) => d.log?.('template.retire_failed', { environmentId: req.environmentId, poolId: req.poolId, cause: causeOf(e) }));
    }
    return result;

    /** Retires the host's cell, records it as kept, stops it and waits for `stopped`: only from then can it be resumed. */
    async function keepHost(providerId: string): Promise<boolean> {
        const cfg = keepCfg!;
        try {
            const released = await d.setupHosts.release!(hostId);
            if (!released || released.providerId !== providerId) return false;
            if (!(await d.kept!.keep({ ...keptKey, providerId, hostTag: released.hostTag, cellBase: d.cellBase }, cfg.maxHosts))) {
                d.log?.('template.keep_skipped', { environmentId: req.environmentId, poolId: req.poolId, reason: 'pool_full_or_env_taken' });
                return false;
            }
            await d.provider.stop!(providerId);
            const wait = d.poll.stop ?? { attempts: 30, intervalMs: 3_000 };
            for (let i = 0; i < wait.attempts; i++) {
                const h = await d.provider.get(providerId);
                if (!h || h.state === 'gone' || h.state === 'failed') return false;
                if (h.state === 'stopped') return await d.kept!.markStopped(keptKey, providerId);
                await d.poll.sleep(wait.intervalMs);
            }
            d.log?.('template.keep_failed', { environmentId: req.environmentId, poolId: req.poolId, cause: 'stop_timeout' });
            return false;
        } catch (e) {
            d.log?.('template.keep_failed', { environmentId: req.environmentId, poolId: req.poolId, cause: causeOf(e) });
            return false;
        }
    }

    async function build(providerId: string): Promise<BuildTemplateResult> {
        const hosts = adopted ? (d.adoptedHosts ?? d.setupHosts) : d.setupHosts;
        const bake = await untilReaped(hosts.waitForBake({ hostId, organizationId: req.organizationId, environmentId: req.environmentId, ...(adopted ? { setupKey: adopted.setupKey } : {}) }));
        // The watchdog ended this build (dev 2026-11-28: the pool moved to a new cell base) or another build took the row: stop
        // waiting now, write nothing and save nothing (the row and the snapshot name are the next build's), and free the environment.
        if ('reaped' in bake) return SUPERSEDED;
        // The blocked setup's cause goes into the row (the environment screen shows it). A setup the product refused before any boot
        // (SETUP_REFUSED_SIGNATURES) stops at once on every pool: another host, pool or try gets the same answer.
        if (bake.ok === false) return await fail(bake.reason === SETUP_REFUSED_FAILURE ? SETUP_REFUSED_FAILURE : 'bake_failed', bake.cause ?? (bake.reason !== 'bake_failed' ? bake.reason : undefined));
        if (bake.ref !== 'default_branch') return await fail('not_default_branch');
        if (bake.fingerprint !== (req.inputKey ?? req.fingerprint)) return await fail('fingerprint_mismatch');
        if (!(await d.store.stillBuilding(key, hostId))) return SUPERSEDED;
        let counts: SealCounts | void;
        try {
            counts = await hosts.seal(hostId);
        } catch (e) {
            // The cell's bake ended with no image (cell.seal nack bake_failed_<reason>): nothing is saved or promoted, and the row says why.
            // The cell's error text (relayed by the hub, redacted) goes into the cause: the host is deleted next, and its log with it.
            // The setup was ready and its bake accepted, so this is Kodus's failure, not the environment's (IMAGE_BAKE_FAILURE): a Run
            // never tells the user to fix the setup for it, the build is tried again by itself, and the log is an alarm.
            const why = e instanceof Error ? /^bake_failed_([a-z_]{1,40})$/.exec(e.message)?.[1] : undefined;
            if (why) {
                const detail = typeof (e as { detail?: unknown }).detail === 'string' ? (e as { detail: string }).detail : undefined;
                d.log?.('template.bake_failed', { environmentId: req.environmentId, poolId: req.poolId, reason: why, ...(detail ? { detail } : {}), alarm: true });
                return await fail(IMAGE_BAKE_FAILURE, detail ? `${why}: ${detail}` : why);
            }
            throw e;
        }
        sealed = true;
        // The saved disk keeps the baked images only as tarballs the cell wrote before the seal. A bake that was accepted whose images
        // are not there (dev 2026-11-26 empty catalog, 2026-11-29 images dropped) is no template: every Run host would build cold.
        if (bake.baked && counts && counts.bakeImagesKept === 0 && (counts.bakeImagesWanted ?? 1) > 0) {
            d.log?.('template.empty', { environmentId: req.environmentId, poolId: req.poolId, wanted: counts.bakeImagesWanted });
            return await fail('template_empty', counts.bakeImagesWanted !== undefined ? `wanted_${counts.bakeImagesWanted}` : undefined);
        }
        const saveImage = async () => {
            let image = await images.save({ providerId, name });
            for (let i = 0; image.state === 'saving' && i < d.poll.attempts; i++) {
                await d.poll.sleep(d.poll.intervalMs ?? 10_000);
                image = (await images.get(name)) ?? { name, state: 'failed' };
            }
            return image;
        };
        let image = await saveImage();
        // The provider cancelled the save and kept the machine (seen in dev 2026-12-03: "archival snapshot ... did not complete
        // (status=cancelled); machine kept alive"): the bake is fine, so the failed name is removed and the save is asked once more
        // instead of holding the environment for the failure backoff.
        if (image.state === 'failed' && image.reason === SAVE_CANCELLED) {
            d.log?.('template.save_retry', { environmentId: req.environmentId, poolId: req.poolId, reason: image.reason });
            // A name that cannot be removed is said, not silent: the save below then fails on it and says why.
            await images.remove(name).catch((e: unknown) => d.log?.('template.save_retry_remove_failed', { environmentId: req.environmentId, poolId: req.poolId, cause: causeOf(e) }));
            image = await saveImage();
        }
        if (image.state !== 'ready') return await fail('save_failed', image.state === 'saving' ? 'timeout' : image.reason);
        retired = (await d.store.promote(key, bake.sha)).filter((older) => older !== name);
        // Ready, never failed for it; the warning says the next PR build starts without the cache this one should have left.
        if (bake.cacheSaved === false) d.log?.('template.cache_not_saved', { environmentId: req.environmentId, poolId: req.poolId, warning: CACHE_NOT_SAVED_DETAIL });
        return { ok: true, name, reused: false, ...(source ? { source } : {}), ...(bake.cacheSaved === false ? { cacheNotSaved: true as const } : {}) };
    }
}
