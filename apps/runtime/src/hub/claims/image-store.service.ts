import type { ClaimState } from '@libs/runtime/contracts/enums';
import { LIVE_CLAIM_STATES } from '@libs/runtime/contracts/enums';
import { type Consumer, readyTimeoutMinutes } from '@libs/runtime/environment';
import { RUNTIME_LIMITS } from '@libs/runtime/health/stuck';
import { boundKeyKind, type GrantRepo, type ImageStoreConfig, type ImageStoreProvider, planGrant, PR_IMAGE_PUSH_HOLD_MS, type StoreGrant } from '@libs/runtime/fleet/image-store';
import type { ImageStoreGrant, MessageBody, SharedImage } from '@libs/runtime/protocol';

import { degrade } from '../../shared/observability/degrade';
import { supports } from '../cell-capabilities';
import type { CellSession, ClaimRow } from '../hub-store';
import type { HubLog } from '../hub-types';

// The hub's side of the shared image store (docs/runtime/shared-image-store.md): it mints a short-lived credential
// with the claim, scoped from the claim's own bound key, renews it with the claim's lease, records the digest of the
// PR image the builder pushed and gives it to the suite's shards. The store only makes things faster: every failure
// here is logged and counted and the claim goes on without it, building as before.

/** The 48 h hard end of a PR image row (the design's section 5 item 6). */
export const PR_IMAGE_HARD_TTL_MS = 48 * 3_600_000;

export interface PrImage {
    fingerprint: string;
    digest: string;
    bytes: number;
    pushMs: number;
}

export type PrImageState = 'pending' | 'ready' | 'failed';

export interface PrImageRow {
    orgId: string;
    environmentId: string;
    prSha: string;
    state: PrImageState;
    builderClaim: string;
    images: PrImage[];
    reason?: string | null;
}

/** What the hub keeps of a grant: never the token. */
export interface GrantRecord {
    claimId: string;
    orgId: string;
    environmentId: string;
    poolId: string;
    provider: string;
    sha: string;
    repos: GrantRepo[];
    issuedAt: string;
    expiresAt: string;
    renewals: number;
}

/** Grants audited and PR image rows: the port the Pg store and the in-memory double (hub/testing.ts) implement. */
export interface ImageStoreBook {
    recordGrant(g: GrantRecord): Promise<void>;
    /** The grant of a claim that was not revoked. */
    grantOf(claimId: string): Promise<GrantRecord | null>;
    /** Moves the expiry forward and counts the renewal; false when the grant is unknown or revoked. */
    renewGrant(claimId: string, expiresAt: string): Promise<boolean>;
    revokeGrant(claimId: string, at: string): Promise<void>;
    /** The builder claim asks to push: `pending` unless the sha already has a ready image. */
    startPrImage(r: { orgId: string; environmentId: string; prSha: string; builderClaim: string; expiresAt: string }): Promise<void>;
    /** Only the row's builder claim, only while pending: true when it settled the row. */
    finishPrImage(r: { orgId: string; environmentId: string; prSha: string; builderClaim: string; state: 'ready' | 'failed'; images: PrImage[]; reason?: string }): Promise<boolean>;
    /** The builder ended without a result: its pending rows are failed. */
    failPendingOf(builderClaim: string, reason: string): Promise<number>;
    /** The builder claims of the rows still pending (a row of a builder that is gone is the sweep's to end). */
    pendingBuilders(): Promise<string[]>;
    prImage(orgId: string, environmentId: string, prSha: string): Promise<PrImageRow | null>;
    /** How many claims were granted a push to this sha's PR repository since `since` (the audit's rows, no extra state). */
    prPushAttempts(orgId: string, environmentId: string, prSha: string, since: string): Promise<number>;
}

/** The pool's `imageStore` block, as the fleet stored it with the pool's spec. */
export interface PoolImageStores {
    imageStoreOf(poolId: string): Promise<ImageStoreConfig | null>;
}

export interface ImageStoreMetrics {
    imageStoreGrant(outcome: 'minted_read' | 'minted_write' | 'renewed' | 'failed' | 'no_provider'): void;
    imageStorePrImage(outcome: 'ready' | 'failed' | 'waited_ready' | 'waited_failed' | 'waited_timeout'): void;
}

export interface PreparedImageStore {
    grant: StoreGrant;
    /** The PR image's digests the claim pulls instead of building (a suite shard), when the builder's are ready. */
    prImages?: SharedImage[];
}

/** A shard that must have the PR image and got none: the refusal carries the cause ("PR image unavailable: <cause>"). */
export interface PrImageUnavailable {
    unavailable: string;
}

export const isPrImageUnavailable = <T extends object>(p: T | PrImageUnavailable): p is PrImageUnavailable => !Array.isArray(p) && 'unavailable' in p;

export type StoreAsk = {
    organizationId: string;
    environmentId: string;
    consumer: string;
    ref: { side: 'base' | 'pr' | 'setup'; sha: string };
    /** A Run's claim: the setup's measured boot, which stretches its ready wait (readyTimeoutMinutes). */
    setupBootMs?: number;
    /**
     * A Run-mode suite shard (its PR side builds the image on its own machine): it waits for that image, bounded by the cap, and is
     * refused with the cause when there is none, never building the PR a second time in parallel.
     */
    awaitPrImage?: boolean;
    /**
     * With `awaitPrImage`: when the asking suite ends (epoch ms). The wait lasts while the image can still arrive and never past
     * this (nor past SUITE_STAGE_HARD_MS from its start); absent, the hub's own cap (RUNTIME_PR_IMAGE_WAIT_SECONDS) bounds it.
     */
    prImageDeadlineAt?: number;
    /** A CI-mode suite's builder shard (e2e-suites.md 10.3a): it builds the PR side and pushes the image its siblings await. */
    buildsPrImage?: boolean;
    /**
     * With `awaitPrImage`: how long the wait lasts while no builder has started the PR image at all (no row). A CI suite's builder
     * asks at the same time as its siblings, so a row still absent after this means none is coming: the shard is refused
     * (`no_pr_image`) and builds the PR itself, instead of waiting out the suite's deadline. A pending build is still waited for.
     */
    prImageNoBuilderMs?: number;
};

/** How long a failed `builder_ended` row is given to be taken up again by a new builder before a waiting shard believes it. */
export const PR_IMAGE_STALE_GRACE_MS = 90_000;
export { PR_IMAGE_PUSH_HOLD_MS };
/** How many builders may be granted a push for one sha in a day: a failed image is restarted by a new builder only this often. */
export const PR_IMAGE_MAX_ATTEMPTS_PER_DAY = 3;
/**
 * The ceiling when the last builder ended without a result (`builder_ended`: its claim ended, a host lost, a Run timed
 * out): the platform's failure, not the PR's, so it does not spend the PR's 3 attempts. Still bounded: a sha whose
 * builders keep dying is not restarted forever.
 */
export const PR_IMAGE_MAX_ATTEMPTS_ABSOLUTE = 8;
/** The longest a claim's first credential lives (bootGrantTtlSeconds). */
export const MAX_BOOT_GRANT_TTL_SECONDS = 90 * 60;

/**
 * How long a claim's first credential lives: the whole boot (its ready wait) and ten minutes for the export after it,
 * never less than the pool's token life nor more than MAX_BOOT_GRANT_TTL_SECONDS. BuildKit's client reads the registry
 * token once, when the build starts, so the renewals the cell writes during the build never reach it: on dev
 * (2026-11-28) a template build's cache export at minute 39 got 401 with the token minted at its start, and no cache was
 * ever stored. Renewals after that keep the pool's short life; the token is scoped to the claim's own repositories.
 */
export function bootGrantTtlSeconds(tokenTtlSeconds: number, req: Pick<StoreAsk, 'consumer' | 'ref' | 'setupBootMs'>): number {
    const boot = readyTimeoutMinutes(req.consumer as Consumer, req.ref.side, req.setupBootMs) * 60 + 10 * 60;
    return Math.max(tokenTtlSeconds, Math.min(boot, MAX_BOOT_GRANT_TTL_SECONDS));
}

/** A held builder's credential must outlive the end of its hold by this much, or the sweep renews it. */
const HELD_GRANT_MARGIN_MS = 60_000;

/** How often the hub renews the credential of a claim that is still booting. */
export const BOOTING_GRANT_REFRESH_MS = 120_000;

const toWire = (g: StoreGrant): ImageStoreGrant => ({ endpoint: g.endpoint, prefix: g.prefix, token: g.token, expiresAt: g.expiresAt, repos: g.repos });

export class ImageStoreService {
    constructor(
        private readonly deps: {
            book: ImageStoreBook;
            pools: PoolImageStores;
            /** The provider for a config's kind, or undefined when this hub cannot serve it (no signing key). */
            providerFor: (config: ImageStoreConfig) => ImageStoreProvider | undefined;
            claimState: (claimId: string) => Promise<ClaimState | null>;
            /**
             * The claim row, to tell a builder released after its boot (its PR image push may still be running) from one that
             * ended without a build. Without it, an ended builder is always taken as having no push.
             */
            claimOf?: (claimId: string) => Promise<(Pick<ClaimRow, 'state' | 'readyAt' | 'releasedAt' | 'stateChangedAt'> & Partial<Pick<ClaimRow, 'cellId'>>) | null>;
            /** The cell's session, to renew a held builder's credential (the sweep); without it a held credential is not renewed. */
            sessionOf?: (cellId: string) => Promise<CellSession | null>;
            metrics: ImageStoreMetrics;
            log: HubLog;
            now: () => Date;
            /** The longest a shard waits for its builder's image (RUNTIME_PR_IMAGE_WAIT_SECONDS). */
            waitMs: number;
            pollMs?: number;
            /** How often the credential of a booting claim is renewed (default BOOTING_GRANT_REFRESH_MS). */
            refreshMs?: number;
            sleep?: (ms: number) => Promise<void>;
        },
    ) {}

    /**
     * The grant for a claim about to be acquired, and the digests it pulls. undefined: no store for this claim (the pool has
     * none, the cell does not name the feature, the claim has no bound key of its org, anything failed): it builds as before.
     * Awaits the builder's push for a suite shard, so it runs before the claim is admitted, holding no memory while it waits.
     */
    async prepare(session: CellSession, req: StoreAsk, ids: { claimId: string; cellId: string }): Promise<PreparedImageStore | PrImageUnavailable | undefined> {
        if (!supports(session, 'imageStore') || !session.poolId || !['runtime', 'setup', 'suite'].includes(req.consumer)) return undefined;
        const kind = boundKeyKind(req.organizationId, session.boundKey);
        if (!kind) return undefined;
        const log = (level: 'info' | 'warn', msg: string, extra: Record<string, unknown> = {}) => this.deps.log(level, msg, { ...ids, orgId: req.organizationId, environmentId: req.environmentId, ...extra });
        try {
            const config = await this.deps.pools.imageStoreOf(session.poolId);
            if (!config) {
                // Said once per claim: without it a setup's "build cache not saved" had no cause in the hub's logs.
                log('info', 'image_store.none_on_pool', { poolId: session.poolId });
                return undefined;
            }
            const provider = this.deps.providerFor(config);
            if (!provider) {
                log('warn', 'image_store.no_provider', { provider: config.provider });
                this.deps.metrics.imageStoreGrant('no_provider');
                return undefined;
            }
            let repos = planGrant({ organizationId: req.organizationId, environmentId: req.environmentId, boundKey: session.boundKey, side: req.ref.side, sha: req.ref.sha, ...(req.buildsPrImage === true && req.awaitPrImage !== true ? { buildsPrImage: true } : {}) }, provider.endpointFor(config).prefix);
            if (!repos) return undefined;
            // A Run's shard waits for its PR side's image before anything is minted: a refusal leaves no credential behind.
            let prImages: PrImage[] | undefined;
            if (kind === 'suite') {
                const waited = await this.awaitPrImages(req, ids.claimId, log);
                if (waited && isPrImageUnavailable(waited)) return waited;
                prImages = waited as PrImage[] | undefined;
            } else if (kind === 'run' && req.ref.side === 'pr' && repos.some((r) => r.scope === 'pr' && r.push)) {
                // A Run's PR claim for a sha whose image is already ready (an earlier Run pushed it, row not expired): it pulls that
                // image instead of rebuilding and re-pushing it, which finishPrImage would ignore anyway (it settles only a pending row).
                // No push right, so no startPrImage below; a pending, failed or absent row keeps today's pr:rw.
                const ready = await this.deps.book.prImage(req.organizationId, req.environmentId, req.ref.sha);
                if (ready?.state === 'ready' && ready.images.length > 0) {
                    prImages = ready.images;
                    repos = repos.map((r) => (r.scope === 'pr' ? { ...r, push: false } : r));
                    log('info', 'image_store.pr_image_reused', { builderClaim: ready.builderClaim, images: ready.images.length });
                }
            }
            const writes = repos.some((r) => r.push);
            const now = this.deps.now();
            const grant = await provider.grant(config, { claimId: ids.claimId, organizationId: req.organizationId, repos, ttlSeconds: bootGrantTtlSeconds(config.tokenTtlSeconds, req) }, now);
            await this.deps.book.recordGrant({ claimId: ids.claimId, orgId: req.organizationId, environmentId: req.environmentId, poolId: session.poolId, provider: provider.kind, sha: req.ref.sha, repos, issuedAt: now.toISOString(), expiresAt: grant.expiresAt, renewals: 0 });
            this.deps.metrics.imageStoreGrant(writes ? 'minted_write' : 'minted_read');
            log('info', 'image_store.grant', { kind, repos: repos.map((r) => `${r.scope}:${r.push ? 'rw' : 'r'}`), expiresAt: grant.expiresAt });
            if (writes && repos.some((r) => r.scope === 'pr' && r.push)) {
                // A failed row is the new builder's to restart, a bounded number of times a day (this grant is one of the attempts).
                const row = await this.deps.book.prImage(req.organizationId, req.environmentId, req.ref.sha);
                if (row?.state === 'failed') {
                    const attempts = await this.deps.book.prPushAttempts(req.organizationId, req.environmentId, req.ref.sha, new Date(now.getTime() - 24 * 3_600_000).toISOString());
                    // A builder that reported a failure spent one of the PR's attempts; one that ended without a word is ours.
                    const ceiling = row.reason === 'builder_ended' ? PR_IMAGE_MAX_ATTEMPTS_ABSOLUTE : PR_IMAGE_MAX_ATTEMPTS_PER_DAY;
                    if (attempts > ceiling) {
                        log('warn', 'image_store.pr_image_retry_exhausted', { attempts, ceiling, lastReason: row.reason ?? null, lastBuilderClaim: row.builderClaim });
                        return { grant, ...(prImages?.length ? { prImages: prImages.map((i) => ({ fingerprint: i.fingerprint, digest: i.digest })) } : {}) };
                    }
                }
                await this.deps.book.startPrImage({ orgId: req.organizationId, environmentId: req.environmentId, prSha: req.ref.sha, builderClaim: ids.claimId, expiresAt: new Date(now.getTime() + PR_IMAGE_HARD_TTL_MS).toISOString() });
            }
            return { grant, ...(prImages?.length ? { prImages: prImages.map((i) => ({ fingerprint: i.fingerprint, digest: i.digest })) } : {}) };
        } catch (e) {
            this.deps.metrics.imageStoreGrant('failed');
            degrade('image_store_grant', e, { claimId: ids.claimId });
            log('warn', 'image_store.grant_failed', { error: (e as Error).message });
            return undefined;
        }
    }

    /** The wire form of a prepared store, for claim.acquire. */
    static wire(p: PreparedImageStore): { grant: ImageStoreGrant; prImages?: SharedImage[] } {
        return { grant: toWire(p.grant), ...(p.prImages ? { prImages: p.prImages } : {}) };
    }

    /**
     * The shard's wait for its PR's image: none when no builder asked to push, the digests when ready, nothing (it builds)
     * when the push failed, the builder's claim ended without a result, or the wait passed its cap. A shard that must have the
     * image (`awaitPrImage`) waits also for a builder that has not started, and ends with the cause instead of building.
     */
    private async awaitPrImages(req: StoreAsk, claimId: string, log: (l: 'info' | 'warn', m: string, e?: Record<string, unknown>) => void): Promise<PrImage[] | PrImageUnavailable | undefined> {
        const strict = req.awaitPrImage === true && req.ref.side === 'pr';
        const sleep = this.deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
        const started = this.deps.now().getTime();
        // The bound is the suite's deadline when it gave one (the image may arrive until the suite is over), else the hub's cap.
        const limitMs = strict && req.prImageDeadlineAt !== undefined ? Math.min(req.prImageDeadlineAt - started, RUNTIME_LIMITS.suiteStageHardMs) : this.deps.waitMs;
        const refuse = (cause: string, row?: PrImageRow | null): PrImageUnavailable => {
            log('warn', 'image_store.pr_image_unavailable', { cause, reason: row?.reason ?? null, rowState: row?.state ?? null, builderClaim: row?.builderClaim ?? null, waitedMs: this.deps.now().getTime() - started });
            return { unavailable: cause };
        };
        let waited = false;
        // True once this shard saw the row pending: a failure it watched happen is this attempt's, believed at once.
        let sawPending = false;
        let builderMissingSince: number | undefined;
        for (;;) {
            const elapsed = this.deps.now().getTime() - started;
            const row = await this.deps.book.prImage(req.organizationId, req.environmentId, req.ref.sha);
            let capCause: string | undefined;
            if (!row) {
                if (!strict) return undefined;
                capCause = 'no_pr_image';
                if (req.prImageNoBuilderMs !== undefined && elapsed >= req.prImageNoBuilderMs) {
                    this.deps.metrics.imageStorePrImage('waited_timeout');
                    return refuse(capCause);
                }
            } else if (row.state === 'ready') {
                this.deps.metrics.imageStorePrImage(waited ? 'waited_ready' : 'ready');
                return row.images;
            } else if (row.state === 'failed') {
                // A PR side that built nothing has no image to wait for: the shard builds, as it always did.
                if (!strict || row.reason === 'nothing_built') {
                    this.deps.metrics.imageStorePrImage(waited ? 'waited_failed' : 'failed');
                    return undefined;
                }
                // A row an earlier attempt of this PR left failed (never seen pending here) or a builder that ended silently is the
                // new builder's to restart: believed only after a grace. A push failure this shard watched is believed at once.
                // A builder that ended before this wait began is an earlier Run's: this Run's own PR side may still be waiting for its
                // host (dev 2026-12-02: a template rebuild held it 18 min, the grace refused the shards and 74 specs were not_run), so
                // that row is believed only at the cap, as a wait for an image that never comes is.
                const earlierBuilder = row.reason === 'builder_ended' && !sawPending;
                if (!earlierBuilder && ((row.reason !== 'builder_ended' && sawPending) || elapsed >= PR_IMAGE_STALE_GRACE_MS)) {
                    this.deps.metrics.imageStorePrImage(waited ? 'waited_failed' : 'failed');
                    return refuse(row.reason ?? 'failed', row);
                }
                capCause = row.reason;
            } else {
                sawPending = true;
                // Pending: the builder may have ended through a path that never told this service (a revocation, a lease sweep).
                const builder = await this.deps.claimState(row.builderClaim);
                // A builder with no claim row yet is still starting: its row is started in its own prepare, before its claim is written
                // (a CI suite's builder asks at the same moment as its siblings; dev 2026-12-09 a sibling saw it 13 ms in and ended it).
                // Believed gone only after the grace, from the first time this wait saw it missing.
                if (builder === null) builderMissingSince ??= elapsed;
                const starting = builder === null && elapsed - builderMissingSince! < PR_IMAGE_STALE_GRACE_MS;
                if (!starting && (builder === null || !LIVE_CLAIM_STATES.includes(builder))) {
                    // Released after its boot: the cell's push may still run, and its result arrives after the release, until the hold.
                    if (!(await this.pushMayRun(row.builderClaim))) {
                        await this.endBuilder(row.builderClaim);
                        // The builder is gone and no hold remains: nothing can still push this image, so a shard that must have it stops
                        // here (no grace for a new builder: the row's only builder is the one this wait just watched end).
                        if (strict) {
                            this.deps.metrics.imageStorePrImage(waited ? 'waited_failed' : 'failed');
                            return refuse('builder_ended', row);
                        }
                        continue;
                    }
                }
                capCause = 'wait_timeout';
            }
            if (elapsed >= limitMs) {
                this.deps.metrics.imageStorePrImage('waited_timeout');
                log('warn', 'image_store.pr_image_wait_timeout', { builderClaim: row?.builderClaim, waitedMs: elapsed });
                return strict ? refuse(capCause, row) : undefined;
            }
            waited = true;
            await sleep(this.deps.pollMs ?? 2_000);
        }
    }

    /**
     * The claim's credential renewed on a timer while the claim boots: the owner's claim.renew only reaches a bound claim, and the
     * PR side's build outlasts a credential's life, so its push after the build found the token expired. `send` gives the cell the
     * renewed grant. Returns the stop, called when the claim is ready or failed.
     */
    keepFresh(claimId: string, session: CellSession, send: (grant: ImageStoreGrant) => Promise<unknown>): () => void {
        let timer: ReturnType<typeof setTimeout> | undefined;
        let stopped = false;
        const renew = async () => {
            try {
                const grant = await this.renewal({ claimId }, session);
                if (grant && !stopped) await send(grant);
            } catch (e) {
                degrade('image_store_renew', e, { claimId });
                this.deps.log('warn', 'image_store.booting_renew_failed', { claimId, error: (e as Error).message });
            }
            if (!stopped) tick();
        };
        const tick = () => {
            timer = setTimeout(() => void renew(), this.deps.refreshMs ?? BOOTING_GRANT_REFRESH_MS);
        };
        tick();
        return () => {
            stopped = true;
            if (timer) clearTimeout(timer);
        };
    }

    /** The claim's credential renewed with its lease (claim.renew imageStoreGrant); undefined when it has none or cannot be renewed. */
    async renewal(claim: Pick<ClaimRow, 'claimId'>, session: CellSession | null): Promise<ImageStoreGrant | undefined> {
        if (!session || !supports(session, 'imageStore')) return undefined;
        try {
            const rec = await this.deps.book.grantOf(claim.claimId);
            if (!rec) return undefined;
            const config = await this.deps.pools.imageStoreOf(rec.poolId);
            const provider = config ? this.deps.providerFor(config) : undefined;
            if (!config || !provider) return undefined;
            const now = this.deps.now();
            // A claim that may push its PR image is renewed for at least the hold after its release: the cell pushes after the
            // release, and no renewal reaches it then (the pool's token life is 15 min at most).
            const pusher = rec.repos.some((r) => r.scope === 'pr' && r.push);
            const ttlSeconds = pusher ? Math.max(config.tokenTtlSeconds, PR_IMAGE_PUSH_HOLD_MS / 1000 + 300) : config.tokenTtlSeconds;
            const grant = await provider.grant(config, { claimId: rec.claimId, organizationId: rec.orgId, repos: rec.repos, ttlSeconds }, now);
            if (!(await this.deps.book.renewGrant(rec.claimId, grant.expiresAt))) return undefined;
            this.deps.metrics.imageStoreGrant('renewed');
            return toWire(grant);
        } catch (e) {
            this.deps.metrics.imageStoreGrant('failed');
            degrade('image_store_renew', e, { claimId: claim.claimId });
            this.deps.log('warn', 'image_store.renew_failed', { claimId: claim.claimId, error: (e as Error).message });
            return undefined;
        }
    }

    /**
     * The claim ended: no more renewals. A builder released after its boot keeps its credential and its pending PR image: the cell
     * pushes after the release (it holds the images for it) and reports `image.pushed` to a released claim. Any other end (the
     * boot failed, a lease sweep, a revocation) revokes the credential and fails the image at once.
     */
    async onClaimEnded(claimId: string): Promise<void> {
        try {
            if (await this.pushMayRun(claimId)) {
                this.deps.log('info', 'image_store.push_in_flight', { claimId, holdMs: PR_IMAGE_PUSH_HOLD_MS });
                return;
            }
            await this.endBuilder(claimId);
        } catch (e) {
            degrade('image_store_revoke', e, { claimId });
            this.deps.log('warn', 'image_store.revoke_failed', { claimId, error: (e as Error).message });
        }
    }

    /**
     * Whether a pending PR image of this ended claim may still be pushed: the claim was released after its boot finished (its
     * PR push starts when the boot ends), it still holds its push credential, and the hold after the release has not passed.
     */
    private async pushMayRun(claimId: string): Promise<boolean> {
        const claim = await this.deps.claimOf?.(claimId);
        if (!claim || claim.state !== 'released' || !claim.readyAt) return false;
        const rec = await this.deps.book.grantOf(claimId);
        if (!rec || !rec.repos.some((r) => r.scope === 'pr' && r.push)) return false;
        const since = Date.parse(claim.releasedAt ?? claim.stateChangedAt ?? '');
        // No end time to count the hold from: not held.
        return !Number.isNaN(since) && this.deps.now().getTime() - since < PR_IMAGE_PUSH_HOLD_MS;
    }

    /**
     * The end of every hold: a pending row whose builder claim is no longer live and not held (the hold passed, or it never was)
     * is failed and its credential revoked. Read from the rows, so it survives a hub restart and needs no waiting shard.
     * Returns the claims it ended.
     */
    async sweepHeldBuilders(send?: (cellId: string, claimId: string, grant: ImageStoreGrant) => Promise<unknown>): Promise<string[]> {
        const ended: string[] = [];
        for (const claimId of await this.deps.book.pendingBuilders()) {
            const state = await this.deps.claimState(claimId);
            if (state !== null && LIVE_CLAIM_STATES.includes(state)) continue;
            if (await this.pushMayRun(claimId)) {
                await this.renewHeld(claimId, send);
                continue;
            }
            try {
                await this.endBuilder(claimId);
                ended.push(claimId);
            } catch (e) {
                degrade('image_store_revoke', e, { claimId });
                this.deps.log('warn', 'image_store.revoke_failed', { claimId, error: (e as Error).message });
            }
        }
        return ended;
    }

    /**
     * A held builder's push credential renewed while the hold lasts: nothing renews it after the release (the lease keeper's renewals
     * stop with the claim), and a token that expires inside the hold cuts the push the hold keeps alive. Renewed (for the hold's length,
     * see `renewal`) only when the grant would end before the hold plus a minute, and sent to the cell that holds the images.
     */
    private async renewHeld(claimId: string, send?: (cellId: string, claimId: string, grant: ImageStoreGrant) => Promise<unknown>): Promise<void> {
        try {
            const claim = await this.deps.claimOf?.(claimId);
            const rec = await this.deps.book.grantOf(claimId);
            if (!claim?.cellId || !rec || !send || !this.deps.sessionOf) return;
            const holdEnd = Date.parse(claim.releasedAt ?? claim.stateChangedAt ?? '') + PR_IMAGE_PUSH_HOLD_MS;
            if (Date.parse(rec.expiresAt) >= holdEnd + HELD_GRANT_MARGIN_MS) return;
            const grant = await this.renewal({ claimId }, await this.deps.sessionOf(claim.cellId));
            if (grant) {
                await send(claim.cellId, claimId, grant);
                this.deps.log('info', 'image_store.held_grant_renewed', { claimId, expiresAt: grant.expiresAt });
            }
        } catch (e) {
            degrade('image_store_renew', e, { claimId });
            this.deps.log('warn', 'image_store.renew_failed', { claimId, error: (e as Error).message });
        }
    }

    /** The builder is done for good: its credential revoked and a PR image it never finished failed, so its shards stop waiting. */
    private async endBuilder(claimId: string): Promise<void> {
        const rec = await this.deps.book.grantOf(claimId);
        if (rec) {
            await this.deps.book.revokeGrant(claimId, this.deps.now().toISOString());
            const config = await this.deps.pools.imageStoreOf(rec.poolId);
            await (config ? this.deps.providerFor(config) : undefined)?.revoke(claimId);
        }
        if ((await this.deps.book.failPendingOf(claimId, 'builder_ended')) > 0) this.deps.metrics.imageStorePrImage('failed');
    }

    /** `image.pushed` from the builder's cell: recorded only for the claim that asked to push this sha. */
    async onPushed(claim: ClaimRow, body: MessageBody<'image.pushed'>): Promise<'recorded' | 'ignored'> {
        const rec = await this.deps.book.grantOf(claim.claimId);
        if (!rec || !claim.environmentId || !rec.repos.some((r) => r.scope === 'pr' && r.push)) return 'ignored';
        const state = body.status === 'ok' && body.images.length > 0 ? 'ready' : 'failed';
        const settled = await this.deps.book.finishPrImage({ orgId: claim.orgId, environmentId: claim.environmentId, prSha: rec.sha, builderClaim: claim.claimId, state, images: body.images, ...(body.reason ? { reason: body.reason } : {}) });
        if (!settled) return 'ignored';
        if (state === 'failed') this.deps.log('warn', 'image_store.pr_image_failed', { claimId: claim.claimId, orgId: claim.orgId, environmentId: claim.environmentId, sha: rec.sha, reason: body.reason ?? null, status: body.status, images: body.images.length });
        this.deps.metrics.imageStorePrImage(state);
        return 'recorded';
    }
}
