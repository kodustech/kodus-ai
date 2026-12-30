import { isSha256Commit } from '@libs/runtime/contracts/commit-sha';
import { type ClaimState, isClaimStateIn, isFinalClaimState, LIVE_CLAIM_STATES, MACHINE_HOLDING_CLAIM_STATES, OPEN_CLAIM_STATES } from '@libs/runtime/contracts/enums';
import { type AcquireRequest, type Blocked, buildCacheLogFields, type Claim, claimCeilingSeconds, isolationUnavailable, machineMinutesExhausted, prImageUnavailable, readyTimeoutMinutes } from '@libs/runtime/environment';
import { type MachineSize, presetOfSize } from '@libs/runtime/contracts/machine-size';
import { isolationSatisfies } from '@libs/runtime/contracts/isolation';
import { LATEST_IMAGE } from '@libs/runtime/gate/gate';
import { type BootPhases, type ClaimRepo, type ClaimSubmodule, type ClaimRunIdentity, type ClaimSecret, type Envelope, type LayerBuild, MAX_SHARED_IMAGES, type MessageBody, recipeContentForCell, type RepoRef, SANDBOX_ENVIRONMENT_ID, type SharedImage, type ToolLayerPlan } from '@libs/runtime/protocol';
import { redactPatterns } from '@libs/runtime/redaction';
import { bootOutputOf } from '@libs/runtime/run/boot-failure';
import { type HubSource, isSourceKeyOf, LINK_SOURCE_REFUSED, type RepoSource, SOURCE_PRIMARY } from '../../shared/evidence/source-objects';
import { sourceLinkCommit } from '@libs/runtime/protocol/messages';
import { memberAliasOfReason } from '@libs/runtime/run/run-workspace';
import type { RuntimeMetrics } from '@libs/runtime/telemetry';
import { blockerSignatureClass, telemetryDetail, telemetryPhaseName } from '@libs/runtime/telemetry';
import { claimHeldMinutes, claimMbMinutes } from '@libs/runtime/api/domain/run-cost';
import { servesOrganization } from './claim-scope';
import { boundKeyOfRunSide } from '@libs/runtime/placement/candidate-pools';

import { claimIdFor } from '../../shared/claim-id';
import { DEFAULT_SANDBOX_MEMORY_MB } from '../../shared/config';
import { inSpan } from '../../shared/observability/tracing';
import { authoredFilesUnsupported, grantsSize, recipeCapabilityBlocker, sha256CommitsUnsupported, sizeUnavailable, submodulesUnsupported, supports, workspaceUnsupported } from '../cell-capabilities';
import type { CellConnection, CellConnectionRegistry } from '../gateway/cell-connections';
import type { CellSession, ClaimCause, ClaimMetering, ClaimRow, EvictedBuildStateRow, HubStore } from '../hub-store';
import { CellUnavailableError, ClaimRef, ClaimScopeError, HubLog, HubMetrics, ReadyOutcome } from '../hub-types';
import { ClaimEgressService, receivesApprovedHosts } from './claim-egress.service';
import { stillBuilding } from './claim-progress';
import { type ClaimDeadlines, freshDeadlines, readyWaitMs, retryDeadlines, ceilingMinutesOf } from './claim-deadlines';
import { CellMemoryBook, type MemoryAdmission, siblingKeysOf } from './cell-memory';
import type { PhysicalAdmissionTicket } from '../../shared/admission/admission-contract';
import type { TicketService } from './ticket.service';
import { settled, settledCleanup } from '../../shared/observability/degrade';
import type { MachineMinuteBudget } from './machine-minutes';
import type { ClaimSecretTokens } from './claim-secret-tokens';
import { ClaimSecretTokenError, claimTokenTtlSeconds } from './claim-secret-tokens';
import type { OrgSecretRefs } from './org-secret-refs';
import { ImageStoreService, isPrImageUnavailable, type PreparedImageStore } from './image-store.service';
import { type BuilderAcquire, ToolLayerService } from './tool-layers';

// The claim lifecycle on the hub: acquire (with rebind on a retry), the
// claim.ready / claim.failed outcome and release. The egress policy of a
// claim is ClaimEgressService's, bakes and pool targets ClaimImageService's.
// Every state change
// is compare-and-set in the store, so a release racing a boot, or a retried
// acquire racing the first one, can never resurrect or kill the other's claim.

const SETTLED_MAX = 10_000;


/** Claim ids are scoped by org: the same idempotency key in two orgs is two claims. */
/** The blocker kind of a workload change a ready claim reported (not a failure of the boot, not a violation). */
export const WORKLOAD_STATE_KIND = 'workload_state';
/** A workload signature: service:state:exit:restarts or cgroup:oom_kill:count, one token. */
const WORKLOAD_SIGNATURE = /^[A-Za-z0-9._:-]{1,200}$/;

export { claimIdFor };

/**
 * What the hub records per claim in runtime_claims.source_keys, by `primary` or member alias: the staged tarball's
 * content-addressed key (the relay reads it) and the SHA-256 and size the cell was told to check. Never sent to the cell.
 */
export type ClaimSourceObject = Pick<HubSource, 'key' | 'sha256' | 'size'>;

/** A forge token that is in fact a source ticket: a worker older than repoSource sends it as repoToken. */
export const SOURCE_TICKET_TOKEN_PREFIX = 'kodus-source:';

/**
 * A member repository as the worker hands it: the forge token, or the object the hub serves the cell (repoSource, from a
 * source ticket the worker redeemed). The cell gets `repoSource: 'hub'` with the digest and fetches it over /cells/source.
 */
export type AcquireRepo = Omit<ClaimRepo, 'repoToken' | 'repoSource' | 'repoSourceSha256' | 'repoSourceSize'> & { repoToken?: string; repoSource?: RepoSource };

/**
 * repo and repoToken: what the cell downloads; a sandbox claim (consumer
 * sandbox) has neither, its caller fetches its code itself. sandboxEgress:
 * the hosts a sandbox claim may reach (sandbox.acquire egressAllow), on top
 * of the hosts approved for sandboxes (never an environment's, G5).
 */
export type AcquireInput = AcquireRequest & { /** The size the environment chose (`size` may be its host's grant): the claim is billed at it. */ contractedSize?: MachineSize; expose: Claim['manifest']['expose']; repo?: RepoRef; repoToken?: string; sandboxEgress?: string[];
    /** In place of repoToken: the repository's tarball the hub holds for the claim (feature hubSource), or the forge's signed link (feature linkSource). */
    repoSource?: RepoSource;
    /** A sandbox claim that asked for the org's secrets (SandboxOpen.secrets). */
    sandboxSecrets?: boolean;
    /**
     * A sandbox claim's memory snapshots (feature snapshots): it prepares
     * its org's template under templateKey, starts from the newest template
     * of templateKey, or resumes the session resumeFrom.
     */
    sandboxSnapshot?: { prepares?: boolean; templateKey?: string; resumeFrom?: string };
    /**
     * A sandbox claim's planned tool layers (feature toolLayers): the CLI installs its caller would run. The hub
     * keys them for the cell it chose and the claim's Claim says which the cell held (tool-layers.ts).
     */
    sandboxToolLayers?: ToolLayerPlan[];
    /** A layer builder claim (feature toolLayers): the cell runs this install itself and no caller gets an op on it. */
    sandboxLayerBuild?: LayerBuild;
    admission?: PhysicalAdmissionTicket;
    /**
     * The other repositories of a multi-repository environment, each at the
     * claim's side's commit with that side's own token: sent only to a cell
     * whose hello names workspace. Never logged but by alias.
     */
    repos?: AcquireRepo[];
    /** The claim's repository's git submodules (claim.acquire submodules): sent only to a cell whose hello names submodules. */
    submodules?: ClaimSubmodule[];
};

/** The ids every claim log line carries. */
type ClaimIds = { claimId: string; cellId: string; runId?: string };

/**
 * claim.acquire recipe: the files only when there are any (the cell names authoredFiles, checked before). A committed
 * recipe's build files (`fill_missing`) go only to a cell that names authoredFilesFill: any other cell gets the recipe
 * with none of them and boots as before, the checkout's own files only.
 */
function claimRecipe(r: NonNullable<AcquireInput['recipe']>, fillSupported: boolean): MessageBody<'claim.acquire'>['recipe'] {
    const fill = r.filesMode === 'fill_missing';
    const files = r.files?.length && (!fill || fillSupported) ? r.files : undefined;
    return {
        path: r.path,
        // Keys only the worker reads stay out: a cell base older than them refuses them.
        content: r.content == null ? null : recipeContentForCell(r.content),
        ...(r.digest ? { digest: r.digest } : {}),
        ...(files ? { files: files.map((f) => ({ path: f.path, content: f.content })) } : {}),
        ...(files && fill ? { filesMode: 'fill_missing' as const } : {}),
    };
}

/**
 * A cell's text about a claim without any of the claim's download tokens
 * (its own repository's and every other one's), whatever the cell's own
 * redactor missed: what the hub records, logs and hands back never holds one.
 */
function withoutTokens<T>(value: T, req: Pick<AcquireInput, 'repoToken' | 'repos' | 'repoSource' | 'submodules'>): T {
    // A link is as secret as a token for its few minutes: the whole URL, and its token alone.
    const links = [req.repoSource, ...(req.repos ?? []).map((r) => r.repoSource)].flatMap((s) => (s?.kind === 'link' ? [s.url, new URL(s.url).searchParams.get('token') ?? ''] : []));
    const tokens = [req.repoToken ?? '', ...(req.repos ?? []).map((r) => r.repoToken ?? ''), ...(req.submodules ?? []).map((s) => s.repoToken), ...links].filter((t) => t.length >= 8).sort((a, b) => b.length - a.length);
    const text = JSON.stringify(value);
    if (text === undefined || !tokens.some((t) => text.includes(t))) return value;
    let out = text;
    for (const t of tokens) out = out.split(t).join('[redacted:repo_token]');
    return JSON.parse(out) as T;
}

/**
 * What the cell is told of a source: a staged one, where to fetch it (the hub) and the digest it checks before
 * extracting; a link, the forge's signed URL it downloads with no credential (sent to this claim's cell only, never
 * recorded or logged by the hub).
 */
type CellSource = { repoSource: 'hub'; repoSourceSha256: string; repoSourceSize: number } | { repoSource: 'link'; repoSourceUrl: string };
const cellSourceOf = (s: RepoSource): CellSource =>
    s.kind === 'link' ? { repoSource: 'link', repoSourceUrl: s.url } : { repoSource: 'hub', repoSourceSha256: s.sha256, repoSourceSize: s.size };

/** What a claim of a Run, a setup or a session downloads; only a sandbox claim has none. The object key never goes to the cell. */
function requireRepo(req: AcquireInput): { repo: RepoRef } & ({ repoToken: string } | CellSource) {
    if (!req.repo || (!req.repoToken && !req.repoSource)) throw new Error(`a ${req.consumer} claim needs its repository and download token`);
    return req.repoSource ? { repo: req.repo, ...cellSourceOf(req.repoSource) } : { repo: req.repo, repoToken: req.repoToken! };
}

/** The source objects a claim's cell fetches from the hub, by `primary` and member alias; empty when every repository has a token. */
export function sourceKeysOf(req: Pick<AcquireInput, 'repoSource' | 'repos'>): Record<string, ClaimSourceObject> {
    const keys: Record<string, ClaimSourceObject> = {};
    const object = (s: HubSource): ClaimSourceObject => ({ key: s.key, sha256: s.sha256, size: s.size });
    // A link is not the hub's to serve: nothing of it is recorded.
    if (req.repoSource?.kind === 'hub') keys[SOURCE_PRIMARY] = object(req.repoSource);
    for (const r of req.repos ?? []) if (r.repoSource?.kind === 'hub') keys[r.alias] = object(r.repoSource);
    return keys;
}

/** The commit each staged source must be, by `primary` and member alias: the content-addressed key ends in it. */
function stagedCommits(req: Pick<AcquireInput, 'repoSource' | 'repos' | 'ref'>): Array<{ source: HubSource; sha: string }> {
    return [
        ...(req.repoSource?.kind === 'hub' ? [{ source: req.repoSource, sha: req.ref.sha }] : []),
        ...(req.repos ?? []).flatMap((r) => (r.repoSource?.kind === 'hub' ? [{ source: r.repoSource, sha: r.sha }] : [])),
    ];
}

/** The commit each link source must be pinned to, by `primary` and member alias. */
function linkedCommits(req: Pick<AcquireInput, 'repoSource' | 'repos' | 'ref'>): Array<{ url: string; sha: string }> {
    return [
        ...(req.repoSource?.kind === 'link' ? [{ url: req.repoSource.url, sha: req.ref.sha }] : []),
        ...(req.repos ?? []).flatMap((r) => (r.repoSource?.kind === 'link' ? [{ url: r.repoSource.url, sha: r.sha }] : [])),
    ];
}

/** A source object is refused before anything is recorded or sent: no catalog card, the claim is the platform's. */
function sourceUnavailable(message: string): Blocked {
    return { status: 'blocked', blockers: [{ kind: 'platform', signature: 'source_unavailable', message }] };
}

/**
 * Why a claim that never reported ready stopped at the hub's wait: the boot
 * outlived it. The wait is the consumer's (a setup's 45 min, a Run's 30), so
 * the words name whose; "the most a setup waits" on a Run's claim (calcom,
 * 2026-11-13) sent the owner to the wrong limit. A build the cell ran with no
 * state, because its disk floor had evicted it, says that too: that is why it
 * was long, and a new setup is what restores it.
 */
export function bootTimeoutMessage(waitedMs: number, consumer: AcquireInput['consumer'], buildStateEvictedAt?: string): string {
    const minutes = Math.round(waitedMs / 60_000);
    const whose = consumer === 'setup' ? 'the most a setup waits' : 'the most a boot of this claim waits';
    const why = buildStateEvictedAt
        ? `; it built with no cache: the cell removed this environment's build cache to free disk at ${buildStateEvictedAt}, and a new setup restores it`
        : '';
    return `the boot did not finish in ${minutes} min, ${whose}${why}`;
}

/**
 * A Run's PR side builds the pull request's commit on the environment's build
 * state (readyTimeoutMinutes). On a cell whose disk floor evicted that state
 * and no setup made it again (runtime_build_state_evictions), the build runs
 * cold: calcom's never booted and held a 16 GB cell for its whole 30 min wait
 * (measured on the dev cell, 2026-11-13). Refused before anything is taken or sent when
 * that cold build would pass the wait: the cell measured the build that made
 * the state (rebuildSeconds) at the wait or longer, or never measured it (a
 * cell that cannot say, or a state older than the measure). Since the cell
 * exports a cache at each seeding setup, a state it measured under the wait
 * boots. The Run ends partly tested with a platform blocker that names the
 * setup as the fix, never as the PR's failure (architecture review P3).
 */
export function evictedStateRefusal(evicted: EvictedBuildStateRow | null, waitMs: number): Blocked | undefined {
    if (!evicted) return undefined;
    if (evicted.rebuildSeconds !== undefined && evicted.rebuildSeconds * 1000 < waitMs) return undefined;
    return buildStateEvictedBlocker(evicted.evictedAt, evicted.rebuildSeconds, waitMs);
}

export function buildStateEvictedBlocker(evictedAt: string, rebuildSeconds?: number, waitMs?: number): Blocked {
    const cost = rebuildSeconds !== undefined && waitMs !== undefined
        ? `; its last build with no cache took ${Math.round(rebuildSeconds / 60)} min and a pull request's boot waits ${Math.round(waitMs / 60_000)} min`
        : '';
    return {
        status: 'blocked',
        blockers: [
            {
                kind: 'platform',
                signature: 'build_state_evicted',
                message: `the cell removed this environment's build cache to free disk at ${evictedAt} and no setup restored it since${cost}; the pull request would build with no cache, past its boot's wait. Run the setup again`,
            },
        ],
        buildStateEvictedAt: evictedAt,
    };
}

const released = (): Blocked => ({ status: 'blocked', blockers: [{ kind: 'platform', signature: 'claim_released', message: 'this claim was already released' }] });

/** The cell's nack code for a claim it has no room for (a slot or its memory). */
export const NO_CAPACITY = 'no_capacity';

/**
 * No room for the claim on the cell now: nothing was started, and
 * the worker waits and asks again (isCapacityWait). Never names the cell as
 * the one a boot failed on.
 */
export function noCapacity(cellId: string, message: string, fit?: Extract<MemoryAdmission, { kind: 'wait' }>): Blocked {
    return {
        status: 'blocked',
        blockers: [{ kind: 'resources', signature: NO_CAPACITY, message }],
        capacity: { cellId, ...(fit ? { needMb: fit.needMb, freeMb: fit.freeMb, allocatableMb: fit.allocatableMb, ahead: fit.ahead } : {}) },
    };
}

/** A claim larger than all the memory the cell may commit: waiting would not change it. */
function memoryUnavailable(fit: Extract<MemoryAdmission, { kind: 'too_large' }>): Blocked {
    return {
        status: 'blocked',
        blockers: [
            {
                kind: 'resources',
                signature: 'memory_unavailable',
                message: `the claim needs ${fit.needMb} MB of memory and this cell may commit ${fit.allocatableMb} MB to claims in all; choose a smaller machine size or a larger cell`,
            },
        ],
    };
}

/**
 * A Run whose two sides cannot be held together by any cell that may serve the
 * organization: waiting would not change it (the second side would wait for the
 * first until the Run expired), so it ends now naming what both need, what the
 * largest cell has and what to change.
 */
function pairUnavailable(fit: Extract<MemoryAdmission, { kind: 'pair_too_large' }>, side: string): Blocked {
    const [pr, base] = side === 'pr' ? [fit.ownMb, fit.otherMb] : [fit.otherMb, fit.ownMb];
    return {
        status: 'blocked',
        blockers: [
            {
                kind: 'resources',
                signature: 'memory_unavailable',
                message: `the Run needs ${fit.needMb} MB for its two sides together (${pr} MB for the pull request, ${base} for the base) and no cell that may serve this organization can hold both (the largest commits ${fit.allocatableMb} MB); choose a smaller machine size for the environment`,
            },
        ],
    };
}

/** Why a claim with environment bindings is not sent. Names no binding. */
function bindingRefusal(bindings: ReadonlyArray<{ consumer: string }>, permitted: boolean): string {
    if (!permitted) return 'This environment has secrets or test accounts (Variables & Secrets) that this kind of run may not receive, so the app was not started.';
    const what = bindings.some((b) => b.consumer === 'app') ? 'a secret for the app' : 'secrets or test accounts';
    return `This environment has ${what} (Variables & Secrets), and the test machine cannot receive secrets, so the app was not started.`;
}

export class ClaimService {
    tickets?: TicketService;
    /** claim.ready / claim.failed already taken, by claimId: a resend (the cell lost the ack) is acked again. Bounded. */
    private readonly settledClaimOutcomes = new Map<string, { type: 'claim.ready' | 'claim.failed'; cellId: string }>();
    /** Acquire rounds in flight on this replica: a duplicate acquire of the same claim joins the first. */
    private readonly inFlight = new Map<string, Promise<Claim | Blocked>>();
    /** What the cells this replica holds may still take, by memory. */
    readonly memory = new CellMemoryBook();
    /** The environment's approved egress hosts, to the claims that may have them. */
    readonly egress: ClaimEgressService;
    /** Tool layers: what a review's acquire carries and answers, and the builders the cell asks for. */
    readonly layers: ToolLayerService;

    constructor(
        private readonly store: HubStore,
        private readonly connections: CellConnectionRegistry,
        private readonly metrics: RuntimeMetrics,
        private readonly hubMetrics: HubMetrics,
        private readonly log: HubLog,
        private readonly opts: { readyTimeoutMs?: number; now: () => Date; machineMinutes?: MachineMinuteBudget; secrets?: OrgSecretRefs; secretTokens?: ClaimSecretTokens; sandboxMemoryMb?: number; imageStore?: ImageStoreService; bootPhasesOf?: (claimId: string, orgId: string) => BootPhases | undefined;
            /** The Runtime bucket the source relay reads (its prefix scopes a staged key); absent: every repoSource is refused. */
            sourceStore?: { prefix: string } },
    ) {
        this.egress = new ClaimEgressService(store, connections, log, () => this.opts.now());
        this.layers = new ToolLayerService(store, this.egress, connections, log, () => this.opts.now(), (cellId, req) => this.acquireBuilder(cellId, req), (ref) => this.release(ref));
    }

    /** Claims whose acquire carried a store grant (and whether it carried the PR image's digests), until their claim.ready is read. */
    private readonly storeOffered = new Map<string, 'grant' | 'digests'>();

    private get now() {
        return this.opts.now;
    }

    /**
     * The one way this service moves a claim: the store's guarded transition,
     * with why. A move that happened is counted by state and reason and
     * logged, so a claim's history is in the logs and its cause in the row.
     */
    private async move(ids: ClaimIds, from: readonly ClaimState[], to: ClaimState, cause: ClaimCause): Promise<boolean> {
        const moved = await this.store.transitionClaim(ids.claimId, from, to, cause);
        if (moved) {
            // A claim that left the live states stops renewing its store credential, and a PR image it never finished is failed.
            if (!LIVE_CLAIM_STATES.includes(to)) {
                void this.opts.imageStore?.onClaimEnded(ids.claimId);
                void this.revokeSecretTokens(ids);
            }
            this.hubMetrics.claimTransition({ to, reason: cause.reason });
            this.log('info', 'claim.transition', { ...ids, to, reason: cause.reason, ...(cause.detail ? { detail: telemetryDetail(cause.detail) } : {}) });
        }
        return moved;
    }

    /**
     * The claim a worker names, checked against the tenant it says it serves:
     * another org, or another Run, is a ClaimScopeError, never acted on.
     */
    async scoped(ref: ClaimRef): Promise<ClaimRow | null> {
        const claim = await this.store.claim(ref.claimId);
        if (!claim) return null;
        if (claim.orgId !== ref.organizationId || (ref.runId !== undefined && (ref.runId ?? null) !== (claim.runId ?? null))) {
            this.metrics.recordProtocolViolation({ cellId: claim.cellId, code: 'claim_scope' });
            this.log('warn', 'claim.scope_refused', { claimId: ref.claimId, cellId: claim.cellId, runId: claim.runId ?? undefined });
            throw new ClaimScopeError('the claim is not this tenant’s');
        }
        return claim;
    }

    /**
     * An unsolicited `blocked` frame (claimId, no re): the cell reports a
     * security violation on one of its live claims. The claim becomes
     * compromised (it takes no step; its machines stay as evidence until the
     * claim is released), the blocker is recorded for the Run, and every wait
     * on the claim on this connection ends with it. Idempotent: a resend is
     * acked again. Returns the claim when this frame compromised it (null when
     * refused, or for a resend).
     */
    async onUnsolicitedBlocked(conn: CellConnection, msg: Envelope<'blocked'>): Promise<ClaimRow | null> {
        const cellId = conn.cred.cellId;
        const body = msg.body as MessageBody<'blocked'>;
        if (body.kind !== 'security_violation') {
            this.connections.nack(conn, msg.id, 'unsolicited_blocked', 'only a security_violation is reported without a request');
            return null;
        }
        const claim = msg.claimId ? await this.store.claim(msg.claimId) : null;
        if (!claim || claim.cellId !== cellId || !isClaimStateIn(MACHINE_HOLDING_CLAIM_STATES, claim.state)) {
            this.log('warn', 'claim.violation_refused', { cellId, claimId: msg.claimId, state: claim?.state });
            this.connections.nack(conn, msg.id, 'unknown_claim', 'claim is not live on this cell');
            return null;
        }
        const first = await this.move({ claimId: claim.claimId, cellId, runId: claim.runId ?? undefined }, LIVE_CLAIM_STATES, 'compromised', { reason: 'security_violation', detail: body.signature });
        if (!first && (await this.store.claim(claim.claimId))?.state !== 'compromised') {
            this.connections.nack(conn, msg.id, 'unknown_claim', 'claim is not live on this cell');
            return null;
        }
        // Recorded on every delivery (idempotent), so a crash between the transition and this write is healed by the resend.
        await this.store.recordClaimBlocker({
            claimId: claim.claimId,
            orgId: claim.orgId,
            runId: claim.runId,
            cellId,
            side: claim.side,
            kind: body.kind,
            signature: body.signature,
            message: body.message,
            at: this.now().toISOString(),
        });
        this.connections.ack(conn, msg.id);
        if (!first) return null;
        // A preview claim's event is counted where=preview (docs/runtime/preview-urls.md §5.3): the worker stops the preview on it.
        this.metrics.recordSecurityEvent({ orgId: claim.orgId, kind: 'exfiltration', where: claim.consumer === 'preview' ? 'preview' : claim.side });
        this.log('error', 'claim.compromised', { cellId, claimId: claim.claimId, runId: claim.runId ?? undefined, side: claim.side, signature: body.signature });
        const waiting = conn.readies.get(claim.claimId);
        if (waiting) {
            conn.readies.delete(claim.claimId);
            clearTimeout(waiting.timer);
            waiting.resolve({ type: 'failed', body: { kind: 'security_violation', signature: body.signature, reason: body.message } });
        }
        for (const [stepId, s] of conn.steps) {
            if (s.claimId !== claim.claimId) continue;
            conn.steps.delete(stepId);
            clearTimeout(s.timer);
            s.resolve({ type: 'compromised', signature: body.signature });
        }
        return claim;
    }

    /**
     * Why a claim did not boot, kept with the claim (runtime_claim_blockers):
     * the kind and signature the cell sent, the error line and the last 40
     * lines of the build or compose output, redacted again with the token
     * patterns (the cell's claim redactor ran first). Never fails the
     * acquire: an unwritten row is logged and the blocker still goes back.
     */
    private async recordBootBlocker(
        ids: ClaimIds & { orgId: string },
        side: string,
        b: { kind: string; signature: string; message: string; bundle?: MessageBody<'claim.failed'>['bundle'] },
    ): Promise<void> {
        try {
            const clean = (text: string) => redactPatterns(text).text;
            const out = bootOutputOf(b, clean);
            const message = out.errorLine ?? clean(b.message ?? '').split(/\r?\n/).find((l) => l.trim()) ?? '';
            await this.store.recordClaimBlocker({
                claimId: ids.claimId,
                orgId: ids.orgId,
                runId: ids.runId ?? null,
                cellId: ids.cellId,
                side,
                kind: b.kind,
                signature: b.signature,
                message: message.slice(0, 1_024),
                ...(out.logTail.length ? { logTail: out.logTail } : {}),
                at: this.now().toISOString(),
            });
        } catch (e) {
            this.log('warn', 'claim.blocker_unrecorded', { ...ids, kind: b.kind, signature: b.signature, error: (e as Error).message });
        }
    }

    /**
     * A change in a ready claim's workload (claim.progress phase workload_state, feature workloadWatch): a service the
     * kernel killed for memory, exited or restarted, or the claim's cgroup oom_kill count moved. Lines are the
     * signature, then a one-line message. Kept as a blocker row of kind workload_state, once per signature, where the
     * Run trace reads it; it moves nothing: the claim stays ready and the Run decides on its own checks. Best effort.
     */
    async recordWorkloadState(claim: ClaimRow, lines: readonly string[] | undefined): Promise<boolean> {
        const [signature, message] = lines ?? [];
        if (!signature || !WORKLOAD_SIGNATURE.test(signature) || !isClaimStateIn(LIVE_CLAIM_STATES, claim.state)) return false;
        const clean = redactPatterns(message ?? '').text.slice(0, 1_024);
        try {
            await this.store.recordClaimBlocker({
                claimId: claim.claimId,
                orgId: claim.orgId,
                runId: claim.runId,
                cellId: claim.cellId,
                side: claim.side,
                kind: WORKLOAD_STATE_KIND,
                signature,
                message: clean,
                at: this.now().toISOString(),
            });
        } catch (e) {
            this.log('warn', 'claim.workload_state_unrecorded', { claimId: claim.claimId, signature, error: (e as Error).message });
            return false;
        }
        this.log('warn', 'claim.workload_state', { cellId: claim.cellId, claimId: claim.claimId, runId: claim.runId ?? undefined, side: claim.side, signature });
        return true;
    }

    /**
     * claim.memory: what the claim's round used, kept on its row next to what admission counted (metering), and one
     * log line with both, so the sizing of an environment can be read from its Runs. Numbers only.
     */
    async recordMemoryUsed(claim: ClaimRow, used: MessageBody<'claim.memory'>): Promise<boolean> {
        const recorded = await this.store.recordClaimMemory(claim.claimId, claim.cellId, { peakMb: used.peakMb, ...(used.readyPeakMb !== undefined ? { readyPeakMb: used.readyPeakMb } : {}), oomKills: used.oomKills });
        this.log('info', 'claim.memory', {
            cellId: claim.cellId,
            claimId: claim.claimId,
            runId: claim.runId ?? undefined,
            orgId: claim.orgId,
            environmentId: claim.environmentId ?? undefined,
            side: claim.side,
            consumer: claim.consumer ?? undefined,
            peakMb: used.peakMb,
            readyPeakMb: used.readyPeakMb,
            oomKills: used.oomKills,
            countedBootMb: claim.metering?.bootMb ?? undefined,
            countedReadyMb: claim.metering?.readyMb ?? undefined,
            recorded,
        });
        return recorded;
    }

    /** The violation recorded on a compromised claim (its signature), for a step that asks for it later. */
    async violationOf(claimId: string): Promise<string | undefined> {
        return (await this.store.claimBlockers([claimId])).find((b) => b.kind === 'security_violation')?.signature;
    }

    /** A bound claim (or held, for exec), live before its hard expiry; null otherwise. */
    async findActiveClaim(ref: ClaimRef, opts: { allowHeld?: boolean } = {}): Promise<ClaimRow | null> {
        const claim = await this.scoped(ref);
        if (!claim) return null;
        if (!(claim.state === 'bound' || (opts.allowHeld && claim.state === 'held'))) return null;
        if (Date.parse(claim.hardExpiresAt) <= this.now().getTime()) return null;
        return claim;
    }

    /**
     * claim.acquire on a cell held by this replica. The ack only means
     * "accepted"; the claim is bound on claim.ready and fails on claim.failed.
     */
    acquire(cellId: string, req: AcquireInput): Promise<Claim | Blocked> {
        const claimId = claimIdFor(req.organizationId, req.idempotencyKey);
        const joined = this.inFlight.get(claimId);
        if (joined !== undefined) {
            this.log('info', 'claim.acquire.joined', { cellId, claimId, runId: req.runId });
            return joined;
        }
        const round = inSpan('runtime.hub.claim.acquire', { 'runtime.cell.id': cellId, 'runtime.claim.id': claimId, 'runtime.claim.side': req.ref.side }, () =>
            this.acquireRound(cellId, claimId, req),
        ).finally(() => this.inFlight.delete(claimId));
        this.inFlight.set(claimId, round);
        return round;
    }

    /** A layer builder: a sandbox claim with only its layerBuild, on the cell that asked for the build. */
    private acquireBuilder(cellId: string, req: BuilderAcquire): Promise<Claim | Blocked> {
        return this.acquire(cellId, {
            organizationId: req.organizationId,
            environmentId: SANDBOX_ENVIRONMENT_ID,
            imageId: 'sandbox',
            ref: { side: 'pr', sha: '0'.repeat(40) },
            consumer: 'sandbox',
            idempotencyKey: req.idempotencyKey,
            expose: [],
            sandboxLayerBuild: req.sandboxLayerBuild,
        });
    }

    /**
     * One acquire round: the checks before anything is taken, the cell's
     * memory, this round recorded (a retry rebinds the claim), then the
     * claim.acquire and its claim.ready or claim.failed.
     */
    private async acquireRound(cellId: string, claimId: string, req: AcquireInput): Promise<Claim | Blocked> {
        const session = await this.store.session(cellId);
        if (!session) throw new CellUnavailableError(cellId);
        if (!servesOrganization(session, req.organizationId)) {
            // Claims of an org only go to that org's cells or to managed cells.
            this.metrics.recordProtocolViolation({ cellId, code: 'cross_org_claim' });
            throw new ClaimScopeError('cell does not serve this organization');
        }
        const conn = this.connections.require(cellId);
        let at = this.now().getTime();
        const ids = { cellId, claimId, runId: req.runId, orgId: req.organizationId, environmentId: req.environmentId };
        // A test account this claim cannot get (the cell reads no environment credential or keeps no login session, or this hub
        // mints no token) is left out of the claim and of the token: the worker withholds just those roles (Claim.capabilities) and
        // the Run goes on. An app's or a suite's own secret is never left out: without it the app under test is another app, so
        // refusalBeforeAdmission blocks that claim.
        if (req.environmentBindings?.length) {
            const can = claimCapabilities(session.features, !!this.opts.secretTokens).capabilities;
            const kept = req.environmentBindings.filter((b) => (b.consumer === 'login' ? can?.loginSessions : b.consumer === 'probe' ? can?.environmentBindings : true));
            if (kept.length < req.environmentBindings.length) {
                this.log('warn', 'claim.account_bindings_dropped', { ...ids, dropped: req.environmentBindings.length - kept.length });
                const { environmentBindings: _dropped, ...rest } = req;
                req = kept.length ? { ...rest, environmentBindings: kept } : rest;
            }
        }
        const refused = await this.refusalBeforeAdmission(session, ids, req);
        if (refused) return refused;
        // The image store's credential, and for a suite shard the PR image its builder is pushing (waited for here, before any
        // minute or memory is held). Any failure is its own: undefined, and the claim builds as it always did.
        const prepared = await this.opts.imageStore?.prepare(session, req, { claimId, cellId });
        // A Run's shard whose PR image is not there is refused with the cause: it never rebuilds the PR in parallel.
        if (prepared && isPrImageUnavailable(prepared)) return prImageUnavailable(prepared.unavailable);
        const store = prepared as PreparedImageStore | undefined;
        if (store) at = this.now().getTime();
        // The wait above can last minutes: the cell may have gone meanwhile (a retired host). Nothing is reserved, admitted or
        // recorded for a cell the hub no longer holds; the claim was never written, so the caller asks again with the same key.
        if (this.opts.imageStore) {
            const still = this.connections.get(cellId);
            if (still !== conn || !(await this.store.session(cellId))) {
                this.log('warn', 'claim.acquire.cell_gone_while_preparing', ids);
                throw new CellUnavailableError(cellId);
            }
        }
        const overBudget = await this.reserveMachineMinutes(ids, req);
        if (overBudget) return overBudget;
        // Until the claim.acquire goes out, every way out gives the round's minutes back.
        const giveBack = () => this.opts.machineMinutes?.store.cancel(claimId).catch((e: unknown) => this.log('warn', 'claim.machine_minutes_cancel_failed', { ...ids, error: (e as Error).message }));
        const admitted = await this.admitMemory(session, ids, req, at);
        if ('status' in admitted) {
            await giveBack();
            return admitted;
        }
        let deadlines: ClaimDeadlines | Blocked;
        try {
            deadlines = await this.recordRound(cellId, claimId, req, at, ids, admitted.metering, ceilingMinutesOf(req.consumer, session));
        } catch (e) {
            this.memory.forget(cellId, claimId);
            await giveBack();
            throw e;
        }
        if ('status' in deadlines) {
            this.memory.forget(cellId, claimId);
            await giveBack();
            return deadlines;
        }
        return this.sendAndAwaitReady(conn, session, ids, req, at, deadlines, store);
    }

    /**
     * The org's machine minutes for this round: its consumer's whole ceiling,
     * reserved before the cell's memory is taken or anything is recorded or
     * sent. A day that cannot hold it refuses the claim (machine_minutes_exhausted);
     * the round counts what it held once its claim ends (pg-machine-minutes.store.ts).
     */
    private async reserveMachineMinutes(ids: ClaimIds & { orgId: string }, req: AcquireInput): Promise<Blocked | undefined> {
        const budget = this.opts.machineMinutes;
        if (!budget) return undefined;
        const decision = await budget.store.reserve({ claimId: ids.claimId, organizationId: req.organizationId, needSeconds: claimCeilingSeconds(req.consumer), limitMinutes: budget.limitMinutes });
        if (decision.allowed === false) {
            this.log('warn', 'claim.machine_minutes_exhausted', { ...ids, consumer: req.consumer, spentMinutes: decision.spentMinutes, limitMinutes: decision.limitMinutes, needMinutes: decision.needMinutes });
            return machineMinutesExhausted(decision);
        }
        return undefined;
    }

    /**
     * A repository source the claim cannot use, refused before anything is recorded or sent (source_unavailable):
     * a source ticket sent as a forge token (a worker older than repoSource: the cell would hand it to the forge),
     * a staged source on a hub with no source store (the relay could serve nothing), a cell that does not name
     * hubSource, a key outside this org's sources or of another commit.
     */
    private sourceRefusal(session: CellSession, ids: ClaimIds & { orgId: string }, req: AcquireInput): Blocked | undefined {
        if (req.consumer === 'sandbox') return undefined;
        const tokens = [req.repoToken, ...(req.repos ?? []).map((r) => r.repoToken)];
        if (tokens.some((t) => t?.startsWith(SOURCE_TICKET_TOKEN_PREFIX))) {
            this.log('warn', 'claim.source_ticket_as_token', ids);
            return sourceUnavailable('the worker is too old for a source ticket');
        }
        // A link goes only to a cell that names linkSource, and only pinned to the claim's commits (the product checked
        // its host and commit; the hub checks again). A cell without it: the worker stages the source and asks again.
        const linked = linkedCommits(req);
        if (linked.length && !supports(session, 'linkSource')) {
            this.log('warn', 'claim.link_source_unsupported', ids);
            return { status: 'blocked', blockers: [{ kind: 'platform', signature: LINK_SOURCE_REFUSED, message: 'the cell is too old to download a source from the forge\'s link' }] };
        }
        if (linked.some(({ url, sha }) => sourceLinkCommit(url) !== sha)) {
            this.log('warn', 'claim.source_link_refused', ids);
            return sourceUnavailable('the source link is not of this claim\'s commit');
        }
        const staged = stagedCommits(req);
        if (!staged.length) return undefined;
        const store = this.opts.sourceStore;
        if (!store) {
            this.log('warn', 'claim.source_store_missing', ids);
            return sourceUnavailable('this hub has no source store to serve the repository from');
        }
        // The cell fetches these from the hub (/cells/source): only a cell that names hubSource can, and only this org's objects of these commits.
        if (!supports(session, 'hubSource')) {
            this.log('warn', 'claim.hub_source_unsupported', ids);
            return sourceUnavailable('the cell is too old to download from the hub');
        }
        if (staged.some(({ source, sha }) => !isSourceKeyOf(store, req.organizationId, source.key) || !source.key.endsWith(`/${sha}.tar.gz`))) {
            this.log('warn', 'claim.source_key_refused', ids);
            return sourceUnavailable('the source object is not this claim\'s');
        }
        return undefined;
    }

    /**
     * What refuses the claim before anything is taken, recorded or sent: an
     * isolation the cell does not satisfy, a recipe the cell cannot read, an
     * admission ticket that is required or no longer valid, a machine size the
     * cell does not grant, authored files the cell cannot write.
     */
    private async refusalBeforeAdmission(session: CellSession, ids: ClaimIds & { orgId: string }, req: AcquireInput): Promise<Blocked | undefined> {
        const { cellId, claimId } = ids;
        // First, before any ticket is prepared or anything recorded or sent.
        const sourceRefused = this.sourceRefusal(session, ids, req);
        if (sourceRefused) return sourceRefused;
        if (!isolationSatisfies(session.isolation, req.isolation)) {
            // Never placed lower: the worker routes the claim to a cell that satisfies it, so
            // this cell changed since, or the claim came through a path that does not route by it.
            this.log('warn', 'claim.isolation_unavailable', { ...ids, isolation: req.isolation, cellIsolation: session.isolation ?? null });
            return isolationUnavailable(req.isolation!, 'this cell');
        }
        // Older cells must not silently ignore executable recipe fields.
        const recipeBlocker = recipeCapabilityBlocker(session, req.recipe);
        if (recipeBlocker) {
            this.log('warn', 'claim.recipe_capability_refused', { cellId, claimId, runId: req.runId, signature: recipeBlocker.blockers[0].signature });
            return recipeBlocker;
        }
        if (!req.admission && this.memory.ticketMemberReserved(cellId, claimId)) {
            return {
                status: 'blocked',
                blockers: [{ kind: 'platform', signature: 'admission_ticket_required', message: 'this claim belongs to a physical admission ticket' }],
            };
        }
        if (
            req.admission &&
            (!this.tickets ||
                req.admission.cellId !== cellId ||
                !(await this.tickets.authorizeAcquire(req.admission, req)) ||
                !this.tickets.prepare(req.admission, claimId))
        ) {
            return {
                status: 'blocked',
                blockers: [{ kind: 'platform', signature: 'admission_ticket_invalid', message: 'the physical admission ticket is no longer valid; Run again' }],
            };
        }
        if (req.size && !grantsSize(session, req.size)) {
            // Never sent without the size (the workload would boot at the cell's default and
            // die of memory), nor to a cell that cannot read it: the worker routes a sized
            // claim to a cell that grants it, so this is a cell that changed since.
            this.log('warn', 'claim.size_unavailable', { ...ids, memoryMb: req.size.memoryMb, cpus: req.size.cpus });
            return sizeUnavailable(session, req.size);
        }
        if (req.recipe?.files?.length && req.recipe.filesMode !== 'fill_missing' && !supports(session, 'authoredFiles')) {
            // Never booted without them: the recipe names files only they provide. Nothing was sent or recorded.
            this.log('warn', 'claim.authored_files_unsupported', { ...ids, files: req.recipe.files.length });
            return authoredFilesUnsupported();
        }
        if (req.skipBake && !supports(session, 'skipBake')) {
            // Nothing was sent or recorded: a cell that does not name the field would refuse it at decode.
            this.log('warn', 'claim.skip_bake_unsupported', ids);
            return { status: 'blocked', blockers: [{ kind: 'platform', signature: 'skip_bake_unsupported', message: 'this cell cannot build a claim without its bake' }] };
        }
        if (req.consumer === 'sandbox' && !supports(session, 'sandbox')) {
            // Nothing was sent or recorded: the worker picks a cell that names it.
            this.log('warn', 'claim.sandbox_unsupported', ids);
            return { status: 'blocked', blockers: [{ kind: 'platform', signature: 'sandbox_unsupported', message: 'this cell runs no code sandboxes' }] };
        }
        if (req.sandboxLayerBuild && !supports(session, 'toolLayers')) {
            // Nothing was sent or recorded: only a cell that named toolLayers is asked to build one.
            this.log('warn', 'claim.tool_layers_unsupported', ids);
            return { status: 'blocked', blockers: [{ kind: 'platform', signature: 'tool_layers_unsupported', message: 'this cell keeps no tool layers' }] };
        }
        if (req.environmentBindings?.length) {
            const permitted = (req.consumer === 'suite' || req.consumer === 'runtime' || (req.consumer === 'preview' && req.previewSecrets)) && req.ref.side !== 'setup' && !req.forkPullRequest &&
                req.environmentBindings.every(b => (b.consumer === 'app' && (req.consumer !== 'suite' || !!b.service)) || (req.consumer === 'suite' ? b.consumer === 'suite' : req.consumer === 'runtime' && (b.consumer === 'probe' || b.consumer === 'login')));
            // A login binding goes only to a cell that names loginSessions: an older one would refuse the consumer at decode.
            const loginOk = !req.environmentBindings.some(b => b.consumer === 'login') || supports(session, 'loginSessions');
            if (!permitted || !loginOk || !supports(session, 'environmentBindings') || !this.opts.secretTokens)
                return { status: 'blocked', blockers: [{ kind: 'platform', signature: 'environment_binding_unavailable', message: bindingRefusal(req.environmentBindings, permitted) }] };
        }
        if (req.consumer === 'suite' && !supports(session, 'suite')) {
            // Nothing was sent or recorded: a cell that does not name the feature would refuse the consumer at decode.
            this.log('warn', 'claim.suite_unsupported', ids);
            return { status: 'blocked', blockers: [{ kind: 'platform', signature: 'suite_unsupported', message: 'this cell runs no e2e suite shards' }] };
        }
        if (req.consumer === 'preview' && !supports(session, 'preview')) {
            // Nothing was sent or recorded: a cell without the feature never routes the preview.
            this.log('warn', 'claim.preview_unsupported', ids);
            return { status: 'blocked', blockers: [{ kind: 'platform', signature: 'preview_unsupported', message: 'this cell serves no previews' }] };
        }
        if ((req.sandboxSnapshot?.prepares || req.sandboxSnapshot?.resumeFrom) && !supports(session, 'snapshots')) {
            // A template or a session lives on a cell that keeps memory snapshots; a
            // templateKey alone is only a hint and goes to no cell that cannot read it.
            this.log('warn', 'claim.snapshots_unsupported', ids);
            return { status: 'blocked', blockers: [{ kind: 'platform', signature: 'snapshot_unsupported', message: 'this cell keeps no memory snapshot' }] };
        }
        if (req.repos?.length && !supports(session, 'workspace')) {
            // A cell that cannot fetch them would boot the claim's own repository alone, which is not the system.
            this.log('warn', 'claim.workspace_unsupported', { ...ids, repos: req.repos.map((r) => r.alias) });
            return workspaceUnsupported(req.repos.map((r) => r.alias));
        }
        if (req.submodules?.length && !supports(session, 'submodules')) {
            // A cell that cannot fetch them would boot with the submodules' directories empty.
            this.log('warn', 'claim.submodules_unsupported', { ...ids, submodules: req.submodules.map((s) => s.path) });
            return submodulesUnsupported(req.submodules.map((s) => s.path));
        }
        const sha256 = [req.ref, ...(req.repos ?? []), ...(req.submodules ?? [])].filter((r) => isSha256Commit(r.sha));
        if (sha256.length && !supports(session, 'sha256Commits')) {
            // Nothing was sent or recorded: a cell that does not name the feature would refuse the frame at decode.
            this.log('warn', 'claim.sha256_commits_unsupported', { ...ids, commits: sha256.length });
            return sha256CommitsUnsupported();
        }
        if (req.consumer === 'runtime' && req.ref.side === 'pr') {
            const evicted = await this.evictedBuildState(cellId, req);
            const refusal = evictedStateRefusal(evicted, readyTimeoutMinutes(req.consumer, req.ref.side, req.setupBootMs) * 60_000);
            if (refusal) {
                this.log('warn', 'claim.build_state_evicted', { ...ids, evictedAt: evicted!.evictedAt, rebuildSeconds: evicted!.rebuildSeconds ?? null });
                return refusal;
            }
        }
        return undefined;
    }

    /**
     * The cell's memory for the claim, checked and taken with no await in
     * between, before anything is recorded or sent; and what this round holds,
     * recorded with it once (the Run's cost is priced from it).
     */
    private async admitMemory(session: CellSession, ids: ClaimIds & { orgId: string }, req: AcquireInput, at: number): Promise<Blocked | { metering: ClaimMetering }> {
        const { cellId, claimId } = ids;
        const siblingKeys = siblingKeysOf(req.runId, req.idempotencyKey);
        const sizeMb = this.sizeMbOf(session, req);
        // A Run whose image is pinned to a bake (not `latest`) boots its base from it, unless the base is built cold or spans repositories (the bake holds one commit of one repository).
        const bootsBake = req.consumer === 'runtime' && !!req.imageId && req.imageId !== LATEST_IMAGE && !req.skipBake && !req.repos?.length;
        const memoryClaim = { claimId, runId: req.runId, side: req.ref.side, consumer: req.consumer, sizeMb, ...(bootsBake ? { bootsBake } : {}), ...(siblingKeys.length ? { siblingClaimIds: siblingKeys.map((k) => claimIdFor(req.organizationId, k)) } : {}) };
        // A host bound to this side alone (a pair split across hosts): the other side boots on its own host, so nothing is set aside for it here.
        const side = req.ref.side;
        // A base built cold has its own key beside the sides' (placement side 'cold').
        const placedAs = side === 'base' && req.skipBake ? 'cold' : side;
        const alone = !!req.runId && (placedAs === 'base' || placedAs === 'pr' || placedAs === 'cold') && !!session.boundKey && session.boundKey === boundKeyOfRunSide(req.organizationId, req.runId, placedAs);
        let fit = this.memory.admit(cellId, memoryClaim, at, alone ? { pairFitsElsewhere: true } : {});
        if (fit.kind === 'pair_too_large') {
            // This cell cannot hold both sides together; refused only when no other cell that may serve the org can either.
            const elsewhere = await this.store.anotherCellMayHold(req.organizationId, cellId, fit.needMb);
            if (!elsewhere) {
                this.log('warn', 'claim.pair_unavailable', { ...ids, side: req.ref.side, needMb: fit.needMb, allocatableMb: fit.allocatableMb });
                return pairUnavailable(fit, req.ref.side);
            }
            fit = this.memory.admit(cellId, memoryClaim, this.now().getTime(), { pairFitsElsewhere: true });
        }
        if (fit.kind === 'too_large') {
            this.log('warn', 'claim.memory_unavailable', { ...ids, needMb: fit.needMb, allocatableMb: fit.allocatableMb });
            return memoryUnavailable(fit);
        }
        if (fit.kind === 'wait') {
            this.hubMetrics.claimCapacityWait({ consumer: req.consumer });
            this.log('info', 'claim.no_capacity', { ...ids, side: req.ref.side, consumer: req.consumer, needMb: fit.needMb, freeMb: fit.freeMb, allocatableMb: fit.allocatableMb, ahead: fit.ahead });
            const why = fit.ahead ? `${fit.ahead} claim(s) asked this cell first and still wait` : `the claim needs ${fit.needMb} MB of memory and ${fit.freeMb} of the cell's ${fit.allocatableMb} MB are free`;
            // A sandbox does not wait in the cell's line (cell-memory.ts): its caller opens another later.
            const then = req.consumer === 'sandbox' ? 'open the sandbox again later' : 'the claim waits for room';
            return noCapacity(cellId, `${why}; nothing was started, ${then}`, fit);
        }
        if (fit.kind === 'admitted') this.log('info', 'claim.memory_admitted', { ...ids, side: req.ref.side, needMb: fit.needMb, siblingMb: fit.siblingMb });
        const sizes = fit.kind === 'admitted' ? this.memory.sizesOf(cellId, { side: req.ref.side, consumer: req.consumer, sizeMb, bootsBake }) : null;
        if (sizes && req.admission) sizes.bootMb = this.memory.ticketOf(req.admission)?.bootMb ?? sizes.bootMb;
        // The vCPUs the claim runs with (the usage report's vCPU·min): its size's, else (a sandbox)
        // the cell's sandbox size's, else the cell's default size's when its hello says it; none
        // from a cell that does not.
        const workloadMemoryMb = sizeMb ?? session.defaultClaimSize?.memoryMb;
        const cpus = req.size?.cpus ?? (req.consumer === 'sandbox' ? session.sandboxClaimSize?.cpus : undefined) ?? session.defaultClaimSize?.cpus;
        const machineSize = req.contractedSize ? presetOfSize(req.contractedSize) : null;
        return {
            metering: {
                driver: session.driver,
                bootMb: sizes?.bootMb ?? null,
                readyMb: sizes?.readyMb ?? null,
                allocatableMb: sizes?.allocatableMb ?? null,
                ...(cpus ? { cpus } : {}),
                ...(workloadMemoryMb ? { workloadMemoryMb } : {}),
                ...(machineSize ? { machineSize } : {}),
            },
        };
    }

    /**
     * The memory the claim is admitted at: its size's; for a code sandbox that
     * asks none, the cell's sandbox size (hello capabilities.sandboxSize), else
     * the hub's (RUNTIME_SANDBOX_MEMORY_MB), never the cell's default Run size
     * (the dev cell admitted a sandbox at 12288 MB while its blank commits 2048).
     * Undefined: the cell's default.
     */
    private sizeMbOf(session: CellSession, req: AcquireInput): number | undefined {
        if (req.size) return req.size.memoryMb;
        if (req.consumer !== 'sandbox') return undefined;
        return session.sandboxClaimSize?.memoryMb ?? this.opts.sandboxMemoryMb ?? DEFAULT_SANDBOX_MEMORY_MB;
    }

    /**
     * The claim.acquire of a recorded round and what the cell answers: the ack
     * only means "accepted"; the claim is bound on claim.ready and fails on
     * claim.failed.
     */
    private async sendAndAwaitReady(conn: CellConnection, session: CellSession, ids: ClaimIds & { orgId: string; environmentId: string }, req: AcquireInput, at: number, deadlines: ClaimDeadlines, store?: PreparedImageStore): Promise<Claim | Blocked> {
        const { cellId, claimId } = ids;
        const { leaseExpiresAt, hardExpiresAt } = deadlines;
        // A new round: what the cell settled for this claimId before no longer answers it.
        this.settledClaimOutcomes.delete(claimId);
        // From claim.acquire to claim.ready (machines, code, observer), never past the claim's ceiling.
        const ready = this.awaitReady(conn, claimId, readyWaitMs(req.consumer, deadlines, at, req.ref.side, req.setupBootMs));
        if (store) this.storeOffered.set(claimId, store.prImages?.length ? 'digests' : 'grant');
        // A diagnostic hold is only ever asked for a setup claim that is not a PR.
        const hold = req.diagnosticHold === true && req.consumer === 'setup' && req.ref.side !== 'pr';
        // Optional work a cell that cannot read the field simply goes without (the cache is seeded at the bake).
        const seedsCache = req.seedsCache === true && req.consumer === 'setup' && req.ref.side !== 'pr' && supports(session, 'seedsCache');
        this.log('info', 'claim.acquire', {
            ...ids,
            side: req.ref.side,
            consumer: req.consumer,
            sha: req.ref.sha,
            expose: req.expose.length,
            ...(req.size ? { memoryMb: req.size.memoryMb, cpus: req.size.cpus } : {}),
            // The other repositories by alias and commit; their tokens never reach a log line.
            ...(req.repos?.length ? { repos: req.repos.map((r) => `${r.alias}@${r.sha.slice(0, 12)}`) } : {}),
        });
        // The approved hosts travel with the acquire: a build that starts at once (a Dockerfile's
        // apk add) already has them. Unreadable, a cell that cannot decode the field, or the PR side
        // of a fork: the claim starts on the base list, and the push after ready (or a later approval)
        // still reaches a claim that may have them.
        const approvals = receivesApprovedHosts({ side: req.ref.side, forkPullRequest: req.forkPullRequest });
        // Tool layers: keyed for this cell, or undefined (the cell keeps no layers, or none are planned). The caller's
        // egressAllow carries the registry hosts its installs need, as it always did; once claim.ready says which layers
        // are held, the host of a held layer is taken out again (ToolLayerService.settle), since a hit needs no network.
        const layers = req.consumer === 'sandbox' ? this.layers.keyed(session, conn, req) : undefined;
        const egress = req.sandboxLayerBuild
            // A builder reaches its one registry host (plus the cell's own platform lists) and nothing the org approved.
            ? { allow: [req.sandboxLayerBuild.registry.toLowerCase()], inspect: [] }
            : req.consumer === 'sandbox'
            ? await this.egress.sandboxEgressOf(req.organizationId, req.sandboxEgress ?? [], ids)
            : approvals && supports(session, 'egressAllow') ? await this.egress.approvedEgressOf(req.organizationId, req.environmentId, ids) : { allow: [], inspect: [] };
        const egressAllow = egress.allow;
        // Feature egressTiers: the approvals made as inspected, and the org's switch for the Kodus
        // recommended list (D2), sent only when it is off. A fork's PR side gets no approval but keeps the list.
        const tiers = supports(session, 'egressTiers');
        const recommendedOff = tiers && !(await this.egress.recommendedEnabledOf(req.organizationId, ids));
        const egressTiers = {
            ...(tiers && egress.inspect.length ? { egressInspect: egress.inspect } : {}),
            ...(recommendedOff ? { egressRecommended: false } : {}),
        };
        // The Run's decoys, to a cell that plants them; never logged here. A cell that
        // cannot read the field plants none, and the worker still checks every boundary for them.
        const canaries = req.consumer !== 'setup' && req.canaries?.length && supports(session, 'canaries') ? req.canaries.map((c) => ({ slot: c.slot, value: c.value })) : [];
        // The Run's drawn identifiers (S-36), to a cell that sets them; the claim says whether it did.
        const identity = runIdentityFor(session, req);
        // The org's secrets by reference, to a cell that gives each a placeholder; never their value. With them, the token
        // minted for this claim's org that the cell's injector reads them with (to a cell that names secretToken).
        const { secrets, secretsToken } = await this.secretsFor(session, req, ids, hardExpiresAt);
        // Another cell's bakes of the environment, to a cell that pulls them; never to a setup.
        const sharedImages = await this.sharedImagesFor(session, req, ids);
        let reply: Envelope;
        try {
            if (req.admission && (!(await this.tickets!.authorizeAcquire(req.admission, req)) || !this.tickets!.consume(req.admission, claimId)))
                throw new CellUnavailableError('the physical admission ticket is no longer valid');
            const bindingToken = req.environmentBindings?.length ? await this.opts.secretTokens!.mint({
                organizationId: req.organizationId, claimId: ids.claimId, ttlSeconds: claimTokenTtlSeconds(new Date(hardExpiresAt), this.now()),
                environment: { id: req.environmentId, refs: req.environmentBindings.flatMap(b => [b.ref + '-v' + b.version, ...(b.emailRef ? [b.emailRef + '-v1'] : [])]) },
            }) : undefined;
            if (bindingToken || secretsToken) await this.store.markClaimSecrets(ids.claimId);
            // Before the frame: the cell may ask /cells/source on any replica as soon as it reads it.
            const sourceKeys = req.consumer === 'sandbox' ? {} : sourceKeysOf(req);
            if (Object.keys(sourceKeys).length) await this.store.markClaimSourceKeys(ids.claimId, sourceKeys);
            reply = req.consumer === 'sandbox'
                ? await this.connections.request(
                      cellId,
                      'sandbox.acquire',
                      {
                          orgId: req.organizationId,
                          hardExpiresAt,
                          leaseExpiresAt,
                          ...(egressAllow.length ? { egressAllow } : {}),
                          ...egressTiers,
                          ...(req.size ? { size: { memoryMb: req.size.memoryMb, cpus: req.size.cpus } } : {}),
                          ...(secrets.length ? { secrets } : {}),
                          ...(secretsToken ? { secretsToken } : {}),
                          ...sandboxSnapshotFields(req.sandboxSnapshot, supports(session, 'snapshots')),
                          ...(layers ? { toolLayers: layers.map((l) => ({ key: l.key, id: l.plan.id })) } : {}),
                          ...(req.sandboxLayerBuild ? { layerBuild: req.sandboxLayerBuild } : {}),
                      },
                      claimId,
                  )
                : await this.connections.request(
                cellId,
                'claim.acquire',
                {
                    orgId: req.organizationId,
                    ...(bindingToken ? { bindingToken, environmentBindings: req.environmentBindings } : {}),
                    environmentId: req.environmentId,
                    ...(req.runId ? { runId: req.runId } : {}),
                    imageId: req.imageId ?? 'latest',
                    side: req.ref.side,
                    sha: req.ref.sha,
                    consumer: req.consumer,
                    ...requireRepo(req),
                    expose: req.expose,
                    hardExpiresAt,
                    leaseExpiresAt,
                    ...(hold ? { diagnosticHold: true } : {}),
                    ...(seedsCache ? { seedsCache: true } : {}),
                    ...(req.skipBake ? { skipBake: true } : {}),
                    ...(req.recipe ? { recipe: claimRecipe(req.recipe, supports(session, 'authoredFilesFill')) } : {}),
                    ...(egressAllow.length ? { egressAllow } : {}),
                    ...egressTiers,
                    // The environment's machine size, which the cell grants (checked above).
                    ...(req.size ? { size: { memoryMb: req.size.memoryMb, cpus: req.size.cpus } } : {}),
                    ...(canaries.length ? { canaries } : {}),
                    ...(identity ? { identity } : {}),
                    // Only to a cell whose hello names workspace (refused before admission otherwise).
                    ...(req.repos?.length ? { repos: req.repos.map((r) => ({ alias: r.alias, repo: r.repo, sha: r.sha, ...(r.repoSource ? cellSourceOf(r.repoSource) : { repoToken: r.repoToken! }) })) } : {}),
                    // Only to a cell whose hello names submodules (refused before admission otherwise).
                    ...(req.submodules?.length ? { submodules: req.submodules.map((s) => ({ path: s.path, repo: s.repo, sha: s.sha, repoToken: s.repoToken })) } : {}),
                    ...(secrets.length ? { secrets } : {}),
                    ...(secretsToken ? { secretsToken } : {}),
                    ...(sharedImages.length ? { sharedImages } : {}),
                    ...(store ? { imageStore: ImageStoreService.wire(store) } : {}),
                },
                claimId,
            );
        } catch (e) {
            this.forgetReady(conn, claimId);
            this.memory.forget(cellId, claimId);
            if (e instanceof ClaimSecretTokenError) {
                // The secret store refused or was unreachable before anything reached the cell: the store's fault, by its code.
                await this.move(ids, ['pending'], 'failed', { reason: 'secret_token_unminted', detail: e.code });
                this.log('error', 'claim.bindings.token_unminted', { ...ids, code: e.code });
                throw e;
            }
            await this.move(ids, ['pending'], 'failed', { reason: 'acquire_unanswered' });
            this.log('warn', 'claim.acquire.unanswered', { ...ids, error: (e as Error).message });
            throw e;
        }
        if (reply.type !== 'ack') {
            this.forgetReady(conn, claimId);
            this.memory.forget(cellId, claimId);
        }
        if (reply.type === 'blocked' || reply.type === 'nack') return this.refusedAcquire(ids, req, reply);
        // The store credential outlives a boot only if renewed meanwhile: the owner's claim.renew reaches a bound claim alone.
        const stopRefresh = store && this.opts.imageStore && !req.consumer.startsWith('sandbox')
            ? this.opts.imageStore.keepFresh(claimId, session, (grant) => settledCleanup(this.connections.request(cellId, 'claim.renew', { leaseExpiresAt, imageStoreGrant: grant }, claimId), 'image_store_renew', { claimId }))
            : undefined;
        let outcome: ReadyOutcome;
        try {
            outcome = await ready;
        } finally {
            stopRefresh?.();
        }
        const result = await this.readyOutcome(session, ids, req, at, deadlines, hold, approvals, outcome, store);
        if (!layers || 'status' in result) return result;
        const toolLayers = await this.layers.settle({ ids: { cellId, claimId, orgId: req.organizationId }, layers, asked: req.sandboxEgress ?? [], states: outcome.type === 'ready' ? outcome.body.toolLayers : undefined, build: true });
        return { ...result, toolLayers };
    }

    /**
     * The environment's baked images another cell of the org pushed (runtime_shared_images), for a claim's builds
     * (feature bakeShare). A setup builds what the environment keeps and gets none. Unreadable: none, logged; the
     * cell builds as it would have.
     */
    private async sharedImagesFor(session: CellSession, req: AcquireInput, ids: ClaimIds & { orgId: string }): Promise<SharedImage[]> {
        if (req.consumer === 'setup' || req.skipBake || !supports(session, 'bakeShare')) return [];
        try {
            return await this.store.sharedImages(req.organizationId, req.environmentId, MAX_SHARED_IMAGES);
        } catch (e) {
            this.log('warn', 'claim.shared_images.unread', { ...ids, error: (e as Error).message });
            return [];
        }
    }

    /**
     * The org's secrets a claim gets (docs/runtime/sandbox.md): a cell that
     * names the feature secrets; a claim that may have the org's approved
     * hosts (never the PR side of a fork: code nobody in the org wrote);
     * a sandbox only when its caller asked. Unreadable, the claim starts
     * without them, as with its approved hosts (logged).
     */
    private async secretsFor(session: CellSession, req: AcquireInput, ids: ClaimIds & { orgId: string }, hardExpiresAt: string): Promise<{ secrets: ClaimSecret[]; secretsToken?: string }> {
        const none = { secrets: [] as ClaimSecret[] };
        if (!this.opts.secrets || !supports(session, 'secrets')) return none;
        // A preview is someone driving the app by hand: no org secret unless an owner set its environment to "same as the Run" (decision 4).
        if (req.consumer === 'preview' && req.previewSecrets !== true) return none;
        if (req.consumer === 'sandbox' ? req.sandboxSecrets !== true : !receivesApprovedHosts({ side: req.ref.side, forkPullRequest: req.forkPullRequest })) return none;
        let secrets: ClaimSecret[];
        try {
            secrets = await this.opts.secrets.secretsOf(req.organizationId);
            // Ids only: names and hosts are the org's configuration, the value is never here.
            if (secrets.length) this.log('info', 'claim.secrets', { ...ids, secrets: secrets.length });
        } catch (e) {
            this.log('error', 'claim.secrets.unread', { ...ids, error: (e as Error).message });
            return none;
        }
        // A cell that names secretToken holds no OpenBao identity: it reads with the token minted for this claim. One that
        // does not (older, or a dedicated cell with a static identity) gets the secrets alone.
        if (!secrets.length || !this.opts.secretTokens || !supports(session, 'secretToken')) return { secrets };
        try {
            const ttlSeconds = claimTokenTtlSeconds(new Date(hardExpiresAt), this.now());
            const secretsToken = await this.opts.secretTokens.mint({ organizationId: req.organizationId, claimId: ids.claimId, ttlSeconds });
            this.log('info', 'claim.secrets.token_minted', { ...ids, ttlSeconds });
            return { secrets, secretsToken };
        } catch (e) {
            // Nothing could read them: the claim starts without (as when the references are unreadable).
            this.log('error', 'claim.secrets.token_unminted', { ...ids, code: e instanceof Error && 'code' in e ? String((e as { code: unknown }).code) : 'error' });
            return none;
        }
    }

    /** The claim left its live states: its secrets token ends now (best effort; its TTL is the backstop). */
    private async revokeSecretTokens(ids: ClaimIds): Promise<void> {
        if (!this.opts.secretTokens) return;
        try {
            await this.opts.secretTokens.revoke(ids.claimId);
        } catch (e) {
            this.log('warn', 'claim.secrets.token_unrevoked', { ...ids, code: e instanceof Error && 'code' in e ? String((e as { code: unknown }).code) : 'error' });
        }
    }

    /** The cell answered the claim.acquire with a blocker or a nack: the claim is blocked, and a nack for room waits. */
    private async refusedAcquire(ids: ClaimIds & { orgId: string }, req: AcquireInput, reply: Envelope): Promise<Blocked> {
        if (reply.type === 'blocked') {
            const b = withoutTokens(reply.body as MessageBody<'blocked'>, req);
            await this.move(ids, ['pending'], 'blocked', { reason: 'cell_blocked', detail: b.signature });
            await this.recordBootBlocker(ids, req.ref.side, { kind: b.kind, signature: b.signature, message: b.message });
            this.log('warn', 'claim.blocked', { ...ids, kind: b.kind, signature: blockerSignatureClass(b.signature) });
            const alias = memberAliasOfReason(b.message, req.repos);
            const blocker = { kind: b.kind, signature: b.signature, message: b.message, ...(alias ? { alias } : {}) };
            return { status: 'blocked', blockers: [blocker] };
        }
        const b = withoutTokens(reply.body as MessageBody<'nack'>, req);
        await this.move(ids, ['pending'], 'blocked', { reason: 'cell_refused', detail: b.code });
        this.log('warn', 'claim.acquire.nacked', { ...ids, code: b.code });
        // The cell's own ledger had no room (a slot, or memory the hub did not see yet): wait, never a failure.
        if (b.code === NO_CAPACITY) return noCapacity(ids.cellId, `the cell has no room for the claim now (${b.message}); nothing was started, ${req.consumer === 'sandbox' ? 'open the sandbox again later' : 'the claim waits for room'}`);
        return { status: 'blocked', blockers: [{ kind: 'platform', signature: b.code, message: b.message }] };
    }

    /** What an accepted claim.acquire became: bound on claim.ready, held or failed on claim.failed, failed when the cell never said. */
    private async readyOutcome(
        session: CellSession,
        ids: ClaimIds & { orgId: string; environmentId: string },
        req: AcquireInput,
        at: number,
        deadlines: ClaimDeadlines,
        hold: boolean,
        approvals: boolean,
        outcome: ReadyOutcome,
        store?: PreparedImageStore,
    ): Promise<Claim | Blocked> {
        const { cellId, claimId } = ids;
        const { leaseExpiresAt, hardExpiresAt } = deadlines;
        const waitedMs = this.now().getTime() - at;
        // Not ready: the cell no longer counts it (or never did); ready: the cell's report counts it.
        if (outcome.type !== 'ready') this.memory.forget(cellId, claimId);
        this.hubMetrics.claimReadyWait(waitedMs, { outcome: outcome.type, consumer: req.consumer, driver: session.driver });
        if (outcome.type === 'released') {
            this.log('info', 'claim.released_while_booting', { ...ids, waitedMs });
            return released();
        }
        if (outcome.type === 'lost') {
            await this.move(ids, ['pending'], 'failed', { reason: 'not_ready', detail: outcome.why });
            this.log('error', 'claim.not_ready', { ...ids, waitedMs, why: outcome.why });
            if (outcome.why === 'timeout') {
                // The boot outlived the ceiling: stop it now instead of at the next heartbeat's reconcile (which sends it again if this one is lost).
                void settledCleanup(this.connections.request(cellId, 'claim.release', {}, claimId), 'claim_release', { claimId });
                const evicted = await this.buildStateEvictedAt(cellId, req);
                // Where the cell's own progress was when the wait ran out: an image build still running, or not.
                const lastPhases = this.opts.bootPhasesOf?.(claimId, ids.orgId);
                const building = stillBuilding(lastPhases);
                return {
                    status: 'blocked',
                    // The phases the cell last sent (claim.progress) are all that is known of where the boot was: the host's journal dies with it.
                    blockers: [{ kind: 'resources', signature: 'boot_timeout', message: bootTimeoutMessage(waitedMs, req.consumer, evicted), ...(lastPhases?.length ? { phases: lastPhases } : {}) }],
                    cellId,
                    ...(evicted ? { buildStateEvictedAt: evicted } : {}),
                    ...(building ? { buildingAtTimeout: true as const } : {}),
                };
            }
            if (outcome.why === 'disconnected') {
                return { status: 'blocked', blockers: [{ kind: 'platform', signature: 'cell_lost', message: 'the cell disconnected while the claim was booting' }] };
            }
            return { status: 'blocked', blockers: [{ kind: 'platform', signature: 'claim_not_ready', message: 'the cell did not report the claim ready' }] };
        }
        if (outcome.type === 'failed') {
            const { kind, signature, reason, bundle, held, phases } = withoutTokens(outcome.body, req);
            // A member repository's failure names it at the start of the reason: the blocker carries its alias.
            const alias = memberAliasOfReason(reason, req.repos);
            const blocker = { kind, signature, message: reason, ...(bundle ? { bundle } : {}), ...(alias ? { alias } : {}), ...(phases?.length ? { phases } : {}) };
            const detail = `${kind}/${signature}`;
            // Recorded before the claim moves on, held or failed: the proof outlives the cell's cleanup.
            await this.recordBootBlocker(ids, req.ref.side, blocker);
            if (held && hold && (await this.move(ids, ['pending'], 'held', { reason: 'held_for_diagnosis', detail }))) {
                // The cell kept the machines: exec and release only, until hardExpiresAt.
                this.log('warn', 'claim.held', { ...ids, kind, signature, waitedMs, hardExpiresAt });
                return { status: 'blocked', blockers: [blocker], held: { claimId, cellId, hardExpiresAt }, cellId };
            }
            await this.move(ids, ['pending'], 'failed', { reason: 'boot_failed', detail });
            const evicted = await this.buildStateEvictedAt(cellId, req);
            this.log('warn', 'claim.failed', { ...ids, kind, signature: blockerSignatureClass(signature), waitedMs, ...(phases?.length ? { slowestPhases: phases.slice(0, 3).map((p) => `${telemetryPhaseName(p.name)}:${p.ms}`) } : {}) });
            return { status: 'blocked', blockers: [blocker], cellId, ...(evicted ? { buildStateEvictedAt: evicted } : {}) };
        }
        const start = outcome.body.start;
        if (!(await this.move(ids, ['pending'], 'bound', { reason: 'ready', ...(start ? { start } : {}) }))) {
            // Released (or rebound elsewhere) while the cell was booting: the machines go back.
            this.log('warn', 'claim.ready_after_release', { ...ids, waitedMs });
            // A release the cell does not ack is sent again by the next heartbeat's reconcile: the claim is no longer live here.
            await settledCleanup(this.connections.request(cellId, 'claim.release', {}, claimId), 'claim_release', { claimId });
            return released();
        }
        const { manifest, observer, timing } = outcome.body;
        // The phases as numbers; the build steps (names) go with the claim to the Run, not into this line.
        const { buildSteps, phases: named, ...phases } = timing ?? { prepareMs: 0 };
        // The image store's grant names the build cache for this claim: a build that imports nothing then is a cache that does not reach it.
        const cacheGranted = !!store?.grant.repos.some((r) => r.scope === 'cache' && r.pull);
        this.log('info', 'claim.ready', {
            ...ids,
            waitedMs,
            ...(timing ? phases : {}),
            // Where the boot went, in words (claim.ready timing.phases): the slowest few.
            // A phase named from a Dockerfile line is repository text: telemetry says "build step" (telemetryPhaseName).
            ...(named?.length ? { slowestPhases: named.slice(0, 3).map((p) => `${telemetryPhaseName(p.name)}:${p.ms}`) } : {}),
            ...(buildSteps ? { buildSteps: buildSteps.steps, buildStepsCached: buildSteps.cached, slowestBuildStepMs: buildSteps.slowest[0]?.ms ?? 0 } : {}),
            // What the build cache did (claim.ready timing.buildSteps.buildCache): where the build began, what its import answered, whether its export landed.
            ...buildCacheLogFields(buildSteps?.buildCache),
            ...(buildSteps?.buildCache ? { cacheGranted } : {}),
            services: manifest.services.length,
            seedSha: manifest.seedSha,
        });
        this.hubMetrics.claimBootPhases(timing, { consumer: req.consumer, driver: session.driver });
        this.hubMetrics.claimBuild(buildSteps, timing?.buildMs, { side: req.ref.side, consumer: req.consumer });
        // A suite shard the store was offered to: did it pull the PR image or build it, and for how long (docs/runtime/shared-image-store.md section 9).
        const offered = this.storeOffered.get(claimId);
        this.storeOffered.delete(claimId);
        if (offered && req.consumer === 'suite') this.hubMetrics.imageStoreShard({ offered: offered === 'digests', phases: named, buildMs: timing?.buildMs });
        this.hubMetrics.claimExport(named, { consumer: req.consumer, driver: session.driver });
        this.hubMetrics.claimStarted(start, { consumer: req.consumer });
        // A claim created after an approval gets the environment's approved hosts now, not only the base list.
        if (approvals && req.consumer !== 'sandbox') await this.egress.pushApprovedHosts(cellId, claimId, req.organizationId, req.environmentId, ids);
        // A boot that built on a cell which had evicted the environment's build state ran cold: the Run says so.
        const evicted = timing?.buildMs ? await this.buildStateEvictedAt(cellId, req) : undefined;
        return {
            claimId,
            cellId,
            cellOwner: session.owner,
            ...claimCapabilities(session.features, !!this.opts.secretTokens),
            ...withRunIdentity(runIdentityFor(session, req)),
            leaseExpiresAt,
            hardExpiresAt,
            observer: { id: observer.id, state: observer.state },
            manifest: { services: manifest.services, expose: manifest.expose, imageId: manifest.imageId, seedSha: manifest.seedSha },
            ...(timing ? { timing } : {}),
            ...(cacheGranted ? { cacheGranted } : {}),
            ...(evicted ? { buildStateEvictedAt: evicted } : {}),
        };
    }

    /** The cell's eviction row for this environment, with its rebuild cost; a store that fails says nothing (the claim boots). */
    private async evictedBuildState(cellId: string, req: AcquireInput): Promise<EvictedBuildStateRow | null> {
        try {
            return await this.store.evictedBuildState(cellId, req.organizationId, req.environmentId);
        } catch (e) {
            this.hubMetrics.backgroundError('build_state_evictions');
            this.log('warn', 'claim.build_state_eviction.unread', { cellId, error: (e as Error).message });
            return null;
        }
    }

    /** When the cell evicted this environment's build state (runtime_build_state_evictions); a store that fails says nothing. */
    private async buildStateEvictedAt(cellId: string, req: AcquireInput): Promise<string | undefined> {
        try {
            return (await this.store.evictedBuildStateAt(cellId, req.organizationId, req.environmentId)) ?? undefined;
        } catch (e) {
            this.hubMetrics.backgroundError('build_state_evictions');
            this.log('warn', 'claim.build_state_eviction.unread', { cellId, error: (e as Error).message });
            return undefined;
        }
    }

    /**
     * Records this round of the claim, pending on `cellId`, and returns the
     * deadlines its claim.acquire carries. A claim already released answers
     * claim_released; a compromised one answers its violation and is never
     * rebound (its machines stay as evidence until it is released).
     *
     * A retry (the claim exists: the earlier round was lost, failed, or went
     * to another cell) is rebound here, and its claim.ready must come from
     * this cell now. Only the deadlines of a retry are made to match what a
     * cell that rejoins the claim enforces (retryDeadlines): the rest of the
     * first round's body, which such a cell also keeps, may differ from this
     * one without harm. Its egressAllow is replaced by the push after ready;
     * seedsCache only saves a later build its layers (the bake seeds the
     * cache anyway); size and recipe were the environment's a moment
     * earlier and the hub reports neither; and a diagnostic hold is honoured
     * only when this round asked for it, otherwise the claim fails and the
     * heartbeat reconcile releases the machines the cell kept.
     */
    private async recordRound(cellId: string, claimId: string, req: AcquireInput, at: number, ids: ClaimIds, metering: ClaimMetering, ceilingMinutes?: number): Promise<ClaimDeadlines | Blocked> {
        const fresh = freshDeadlines(req.consumer, at, ceilingMinutes);
        const inserted = await this.store.insertClaim({
            claimId,
            cellId,
            orgId: req.organizationId,
            environmentId: req.environmentId,
            runId: req.runId,
            side: req.ref.side,
            state: 'pending',
            consumer: req.consumer,
            metering,
            forkPullRequest: req.forkPullRequest === true,
            ...fresh,
        });
        if (inserted) return fresh;
        const existing = await this.store.claim(claimId);
        if (!existing || isFinalClaimState(existing.state)) return released();
        if (existing.environmentId && existing.environmentId !== req.environmentId) throw new ClaimScopeError('the claim belongs to another environment');
        if (existing.state === 'compromised') {
            this.log('warn', 'claim.rebind_refused', { ...ids, previousState: existing.state });
            const signature = (await this.violationOf(claimId)) ?? 'unknown';
            return { status: 'blocked', blockers: [{ kind: 'security_violation', signature, message: 'the cell reported a security violation on this claim; it is kept as evidence and never acquired again' }] };
        }
        // A round the cell refused for room never ran there: the claim starts its lifetime now.
        const neverRan = existing.state === 'blocked' && existing.reasonDetail === NO_CAPACITY;
        const deadlines = retryDeadlines(neverRan ? { ...existing, cellId: '' } : existing, cellId, fresh, at);
        if (!(await this.store.rebindClaim(claimId, { cellId, ...deadlines, metering }))) return released();
        this.log('info', 'claim.rebound', {
            ...ids,
            previousCellId: existing.cellId,
            previousState: existing.state,
            keptDeadlines: deadlines.hardExpiresAt === existing.hardExpiresAt,
        });
        return deadlines;
    }

    private awaitReady(conn: CellConnection, claimId: string, timeoutMs: number): Promise<ReadyOutcome> {
        // Registered before the request goes out: claim.ready may arrive right after the ack.
        const previous = conn.readies.get(claimId);
        if (previous) {
            clearTimeout(previous.timer);
            previous.resolve({ type: 'lost', why: 'superseded' });
        }
        return new Promise<ReadyOutcome>((resolve) => {
            const timer = setTimeout(() => {
                if (conn.readies.get(claimId)?.timer === timer) conn.readies.delete(claimId);
                resolve({ type: 'lost', why: 'timeout' });
            }, this.opts.readyTimeoutMs ?? timeoutMs);
            conn.readies.set(claimId, { resolve, timer });
        });
    }

    private forgetReady(conn: CellConnection, claimId: string) {
        this.storeOffered.delete(claimId);
        const r = conn.readies.get(claimId);
        if (r) clearTimeout(r.timer);
        conn.readies.delete(claimId);
    }

    /** A claim.ready or claim.failed frame from a cell. */
    async onOutcome(conn: CellConnection, msg: Envelope<'claim.ready'> | Envelope<'claim.failed'>): Promise<void> {
        const cellId = conn.cred.cellId;
        const prior = msg.claimId ? this.settledClaimOutcomes.get(msg.claimId) : undefined;
        if (prior && prior.cellId === cellId) {
            // A resend: the cell did not get our ack. Idempotent by claimId.
            if (prior.type !== msg.type) return this.connections.nack(conn, msg.id, 'claim_settled', `claim already settled by ${prior.type}`);
            this.log('info', `${msg.type}.duplicate`, { cellId, claimId: msg.claimId });
            return this.connections.ack(conn, msg.id);
        }
        const claim = msg.claimId ? await this.store.claim(msg.claimId) : null;
        const waiting = msg.claimId ? conn.readies.get(msg.claimId) : undefined;
        // Only the cell that holds the claim, on the connection the claim.acquire went out on.
        if (!claim || claim.cellId !== cellId || claim.state !== 'pending' || !waiting) {
            this.log('warn', `${msg.type}.refused`, { cellId, claimId: msg.claimId, runId: claim?.runId ?? undefined, state: claim?.state });
            return this.connections.nack(conn, msg.id, 'unknown_claim', 'claim is not pending on this connection');
        }
        conn.readies.delete(claim.claimId);
        clearTimeout(waiting.timer);
        this.settledClaimOutcomes.set(claim.claimId, { type: msg.type, cellId });
        if (this.settledClaimOutcomes.size > SETTLED_MAX) this.settledClaimOutcomes.delete(this.settledClaimOutcomes.keys().next().value!);
        this.connections.ack(conn, msg.id);
        waiting.resolve(
            msg.type === 'claim.ready'
                ? { type: 'ready', body: msg.body as MessageBody<'claim.ready'> }
                : { type: 'failed', body: msg.body as MessageBody<'claim.failed'> },
        );
    }

    /**
     * The machine time of a claim this replica just released, as the usage
     * report counts it (claimMbMinutes, claimHeldMinutes): a claim without its
     * metering facts counts nothing, never a guess.
     */
    private countMachineTime(claim: ClaimRow) {
        const now = this.now();
        const usage = {
            claimId: claim.claimId,
            cellId: claim.cellId,
            side: claim.side,
            state: claim.state,
            driver: claim.metering?.driver ?? null,
            bootMb: claim.metering?.bootMb ?? null,
            readyMb: claim.metering?.readyMb ?? null,
            allocatableMb: claim.metering?.allocatableMb ?? null,
            cpus: claim.metering?.cpus ?? null,
            admittedAt: claim.admittedAt ?? null,
            readyAt: claim.readyAt ?? null,
            releasedAt: now.toISOString(),
            stateChangedAt: claim.stateChangedAt ?? null,
            hardExpiresAt: claim.hardExpiresAt,
        };
        const mb = claimMbMinutes(usage, now);
        const held = claimHeldMinutes(usage, now);
        const owner = this.connections.get(claim.cellId)?.cred.owner ?? 'kodus';
        this.hubMetrics.machineTime({ gbMinutes: mb === null ? 0 : mb / 1024, ...(held !== null && usage.cpus ? { vcpuMinutes: held * usage.cpus } : {}) }, { consumer: claim.consumer, owner, orgId: claim.orgId });
    }

    /**
     * Ends a claim. The state moves first (any open state → released), so a
     * claim.ready arriving after this is refused and the cell gets the
     * machines back; a boot waiting on this replica returns at once.
     */
    async release(ref: ClaimRef): Promise<void> {
        const claim = await this.scoped(ref);
        if (!claim || isFinalClaimState(claim.state)) return;
        const ids = { cellId: claim.cellId, claimId: claim.claimId, runId: claim.runId ?? undefined };
        const moved = await this.move(ids, OPEN_CLAIM_STATES, 'released', { reason: 'released' });
        if (moved) this.countMachineTime(claim);
        this.memory.forget(claim.cellId, claim.claimId);
        const conn = this.connections.get(claim.cellId);
        const waiting = conn?.readies.get(claim.claimId);
        if (conn && waiting) {
            conn.readies.delete(claim.claimId);
            clearTimeout(waiting.timer);
            waiting.resolve({ type: 'released' });
        }
        this.settledClaimOutcomes.delete(claim.claimId);
        try {
            const reply = await this.connections.request(claim.cellId, 'claim.release', {}, claim.claimId);
            if (reply.type === 'ack')
                this.tickets?.noteReleased(claim.cellId, claim.claimId);
            this.log('info', 'claim.release', { ...ids, moved, reply: reply.type });
        } catch (e) {
            // The cell's lease, dead-man and the reaper clean it up.
            this.log('warn', 'claim.release', { ...ids, moved, error: (e as Error).message });
        }
    }

    /**
     * Heartbeat reconciliation: a claim the cell still holds that the hub has
     * finished (or never knew) gets claim.release. A claim the hub thinks bound
     * that the cell no longer reports is only logged (it may be booting).
     */
    async reconcile(conn: CellConnection, reported: Array<{ claimId: string }>): Promise<void> {
        const cellId = conn.cred.cellId;
        const live = new Map((await this.store.liveClaimsOfCell(cellId)).map((c) => [c.claimId, c] as const));
        for (const { claimId } of reported) {
            if (live.has(claimId)) continue;
            const row = await this.store.claim(claimId);
            // A compromised claim's machines are evidence: only the Run's end (or the reaper) releases them.
            if (row && row.cellId === cellId && isClaimStateIn(MACHINE_HOLDING_CLAIM_STATES, row.state)) continue;
            this.hubMetrics.claimReconciled();
            this.log('warn', 'claim.reconciled_release', { cellId, claimId, state: row?.state ?? 'unknown' });
            // Not awaited: the heartbeat's frame chain never waits on a cell's ack. A lost one is sent again on the next heartbeat that reports the claim.
            void settledCleanup(this.connections.request(cellId, 'claim.release', {}, claimId), 'claim_release', { claimId });
        }
        const reportedIds = new Set(reported.map((r) => r.claimId));
        for (const c of live.values()) {
            if (c.state === 'bound' && !reportedIds.has(c.claimId)) this.log('warn', 'claim.missing_on_cell', { cellId, claimId: c.claimId, runId: c.runId ?? undefined });
        }
    }
}

/** sandbox.acquire's snapshot fields, to a cell that names snapshots only (a templateKey alone is dropped elsewhere: the sandbox boots cold). */
function sandboxSnapshotFields(s: AcquireInput['sandboxSnapshot'], cellKeepsSnapshots: boolean): { prepares?: true; templateKey?: string; resumeFrom?: string } {
    if (!s || !cellKeepsSnapshots) return {};
    if (s.resumeFrom) return { resumeFrom: s.resumeFrom };
    return { ...(s.prepares ? { prepares: true as const } : {}), ...(s.templateKey ? { templateKey: s.templateKey } : {}) };
}

/**
 * The Run's drawn identifiers a claim carries (S-36): a Run's claim on a cell
 * that names runIdentity, never a setup's (its workload may be baked) nor an
 * older cell's (its strict decoder refuses the field). The Claim says the
 * same, so the probes expect the values only where the cell set them.
 */
function runIdentityFor(session: CellSession, req: AcquireInput): ClaimRunIdentity | undefined {
    if (req.consumer !== 'runtime' || !req.identity || !supports(session, 'runIdentity')) return undefined;
    return { hostname: req.identity.hostname, user: req.identity.user, domain: req.identity.domain };
}

const withRunIdentity = (identity: ClaimRunIdentity | undefined) => (identity ? { identity } : {});

/**
 * What a claim's cell may be asked beyond the base protocol (Claim.capabilities): none when it names none. `mints`: this
 * hub can mint the token a claim reads its environment credentials with; without it, or on a cell that reads none, no account reaches a claim.
 */
function claimCapabilities(features: readonly string[] | undefined, mints: boolean): Pick<Claim, 'capabilities'> {
    const credentials = mints && !!features?.includes('environmentBindings');
    const capabilities = {
        ...(features?.includes('browserExplore') ? { browserExplore: 'v1' as const } : {}),
        ...(features?.includes('claimSource') ? { claimSource: 'v1' as const } : {}),
        ...(credentials ? { environmentBindings: 'v1' as const } : {}),
        ...(credentials && features?.includes('loginSessions') ? { loginSessions: 'v1' as const } : {}),
    };
    return Object.keys(capabilities).length ? { capabilities } : {};
}
