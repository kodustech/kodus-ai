import type { ClaimBinding } from '@libs/runtime/contracts/environment-bindings';
import type { BlockerFixView } from '@libs/runtime/blockers/catalog';
import type { SessionOpenRequest, SessionOpenResult } from '@libs/runtime/contracts/login-session';
import type { BrowserExploreRequest, BrowserExploreResult } from '@libs/runtime/contracts/browser-exploration';
import type { BlockerKind, CellOwner, ClaimConsumer, ClaimSide, Expose as SharedExpose, VmHealth as SharedVmHealth } from '@libs/runtime/contracts/enums';
import type { EvidenceRef, Probe, ProbeResult } from '@libs/runtime/probe';
import type { MachineSize } from '@libs/runtime/contracts/machine-size';
import type { IsolationMinimum } from '@libs/runtime/contracts/isolation';
import type { BootPhases, BrowserRefusal, BuildSteps, CellFeature, ClaimCanary, ExitedService, ClaimRunIdentity, ClaimSourceRequest, ClaimSourceResult, EvidenceRequest, ExercisedRequest, ExercisedResult, FailureBundle, ProbeHold } from '@libs/runtime/protocol';

// The one door every consumer uses to get "this app up at this SHA"
// (docs §5, ADR-002). The control plane never talks to a cloud or a machine:
// it sends messages through the hub to the cell.

export type { ClaimSide };
/** @deprecated use ClaimSide (the gate's ProbeSide has no 'setup'). */
export type Side = ClaimSide;
export type Consumer = ClaimConsumer;
export type Expose = SharedExpose;

export interface AcquireRequest {
    environmentBindings?: ClaimBinding[];
    organizationId: string;
    environmentId: string;
    runId?: string;
    imageId?: string;
    ref: { side: ClaimSide; sha: string };
    consumer: Consumer;
    idempotencyKey: string;
    /** Keep the machines of a failed setup for diagnosis (setup only, never a PR). */
    diagnosticHold?: boolean;
    /** A setup of the default branch: its builds' cache becomes the environment's when each build finishes (setup only, never a PR). */
    seedsCache?: boolean;
    /**
     * A base built cold (runtime base claim only): the cell builds from the recipe at the claim's commit and takes no
     * bake, no pool machine and no shared image. A cell that does not name skipBake is not sent the claim: the hub
     * answers the blocker `skip_bake_unsupported`, and nothing was started.
     */
    skipBake?: boolean;
    /**
     * A Run's claim: how long the environment's active setup measured its boot (ms), read by the worker from the setup
     * record. The ready wait grows to it times RUN_BOOT_MEASURED_MARGIN (readyTimeoutMinutes), capped at a setup's wait.
     */
    setupBootMs?: number;
    /**
     * A template's setup (`template:<org>/<env>`, setup only): placement alone reads it, to reserve only the cell
     * bound to that key. The worker never sends it to the cell or the hub.
     */
    boundKey?: string;
    /**
     * A template's setup: the setup host it was made for (`templateSetupHostOf`). Placement refuses it, never waits,
     * when the cell bound to `boundKey` is another host (a later build's). Never sent to the cell or the hub.
     */
    templateHostId?: string;
    /**
     * A suite shard's claim (consumer `suite`): the suite run and the shard, which name the perRun host bound to it
     * (`suite:<org>/<suiteRun>/<shard>`). Placement alone reads them; the worker never sends them to the cell or the hub.
     */
    suiteRunId?: string;
    shard?: number;
    /**
     * A Run-mode suite shard's PR-side claim: the Run's own PR side builds the image and publishes it to the image store, so the
     * hub waits for it (up to its cap) and boots the shard from the pull; with none it refuses with the cause (`prImageUnavailable`)
     * and never builds the PR a second time in parallel. Absent: the claim builds when there is no image, as before.
     */
    awaitPrImage?: boolean;
    /**
     * With `awaitPrImage`: when the suite that asks ends (epoch ms). The hub waits for the image while it can still arrive and
     * never past this; absent, its own cap (RUNTIME_PR_IMAGE_WAIT_SECONDS) bounds the wait.
     */
    prImageDeadlineAt?: number;
    /**
     * A CI-mode suite's builder shard (docs/runtime/e2e-suites.md 10.3a): its PR side builds and pushes the PR image the other
     * shards wait for (`awaitPrImage`). Without it a suite claim may only read the PR repository, so no shard ever pushes.
     */
    buildsPrImage?: boolean;
    /**
     * With `awaitPrImage`: the hub refuses (`no_pr_image`) once no builder has started the PR image for this long, so a CI suite's
     * shard falls back to building the PR in minutes instead of at the suite's deadline. A build in progress is still waited for.
     */
    prImageNoBuilderMs?: number;
    /**
     * An environment's own setup (consumer `setup`, not a template build): the setup's key, which names the perRun host
     * bound to it (`setup:<org>/<hash>`). Placement alone reads it; the worker never sends it to the cell or the hub.
     */
    setupKey?: string;
    /**
     * A preview's claim (consumer `preview`): the preview and which start of it, which name the perRun host bound to it
     * (`boundKeyOfPreview`). Placement alone reads it; the worker never sends it to the cell or the hub.
     */
    previewStart?: { previewId: string; start: number };
    /** The default branch's recipe the cell boots with (content null: there is none), never the checkout's. */
    recipe?: RecipeForClaim;
    /** The environment's machine size for the workload's builds and services; absent: the cell's default. */
    size?: MachineSize;
    /**
     * The least isolation the claim's machines may run under
     * (docs/runtime/isolation-architecture.md C1): 'any' (the default when
     * absent), 'kernel' (gVisor or better), 'vm' (a microVM or a VM). The
     * claim goes only to a cell that satisfies it; with none connected it is
     * blocked (kind capacity), never placed lower.
     */
    isolation?: IsolationMinimum;
    /**
     * The Run's canaries (ADR-043) for the cell to plant in the workload; only a Run's claims carry
     * them. Decoys, never a real secret, but never logged, stored or returned either.
     */
    canaries?: ClaimCanary[];
    /**
     * The Run's drawn identifiers (S-36, runIdentityOf): the same on both sides, set by a cell
     * that names runIdentity in every service's env and as the hostname. Only a Run's claims carry them.
     */
    identity?: ClaimRunIdentity;
    /**
     * The PR side of a pull request from a fork (code nobody in the org wrote) or
     * from a bot account (code nobody in the org reviewed): the org's secrets and
     * the environment's approved egress hosts never reach its claim.
     */
    forkPullRequest?: boolean;
    /**
     * A preview claim of an environment an owner set to "same as the Run"
     * (docs/runtime/preview-urls.md §7): the org's secrets reach it as
     * placeholders, as a Run's do. Never on a fork's PR side.
     */
    previewSecrets?: boolean;
}

export interface RecipeForClaim {
    path: string;
    /** null or absent: the default branch has no recipe. */
    content?: string | null;
    digest?: string;
    /** The files Kody wrote with an authored recipe (only with a content), written by the cell under .kodus/ before it boots. */
    files?: Array<{ path: string; content: string }>;
    /**
     * `fill_missing`: `files` are a committed recipe's build files (read at its commit) that the cell lays only where the
     * checkout has none, never over a file the PR has. Absent: Kody's authored files (a file with other bytes fails the claim).
     */
    filesMode?: 'create' | 'fill_missing';
}

export interface Claim {
    /**
     * What the owning cell negotiated: `browserExplore`, local native browser exploration; `claimSource`, the
     * checkout of the base side read and searched on its machine; `loginSessions`, a sign-in kept
     * per claim and role (session.open; docs/runtime/environment-login.md); `environmentBindings`, the environment's credentials
     * read in the cell. Each absent when the cell does not name it, and the last two when the hub cannot mint their token.
     */
    capabilities?: { browserExplore?: 'v1'; claimSource?: 'v1'; loginSessions?: 'v1'; environmentBindings?: 'v1' };
    /**
     * The environment gives this claim's app a secret (an `app` binding): its cell refuses every command, browser exploration,
     * and browser or shell probe on it (credential_scope), since each could show the value. HTTP and SQL probes play.
     */
    holdsAppSecret?: true;
    /**
     * The claim holds a credential other than a login's: its cell refuses every browser exploration on it (credential_scope,
     * the cell's onlyLoginBindings), which reaches the worker as `transport_lost`. A sign-in (session.open) still runs.
     */
    refusesLooks?: true;
    /**
     * The Run's drawn identifiers the cell set in this claim's workload (AcquireRequest.identity);
     * absent when it did not (an older cell, a setup): the workload keeps the recipe's own values.
     */
    identity?: ClaimRunIdentity;
    claimId: string;
    cellId: string;
    cellOwner: CellOwner;
    leaseExpiresAt: string;
    hardExpiresAt: string;
    observer: { id: string; state: 'creating' | 'ready' | 'failed' };
    manifest: {
        services: { name: string; health: 'ok' | 'failed' }[];
        expose: Expose[];
        imageId: string;
        seedSha: string;
    };
    /**
     * The cell had removed this environment's build state to free disk (its
     * heartbeat evictedBuildStates) and no setup made it again: the claim's
     * builds ran with no state, so the boot was cold. ISO time of the eviction.
     */
    buildStateEvictedAt?: string;
    /** The hub granted this claim a read of the environment's build cache (its image store grant names `cache`): a build that imports nothing then is a cache that does not reach it. */
    cacheGranted?: boolean;
    /** How long the claim took on the cell (claim.ready.timing), in ms; absent from a cell that does not send it. */
    timing?: { prepareMs: number; bootMs?: number; buildMs?: number; upMs?: number; seedMs?: number; readyMs?: number; snapshotMs?: number; buildSteps?: BuildSteps; phases?: BootPhases };
    /**
     * A sandbox claim that planned tool layers on a cell that keeps them: what the cell held of each
     * (hit: mounted read-only, with where its CLI is; miss: the caller installs). Never content.
     */
    toolLayers?: { id: string; state: 'hit' | 'miss'; binaryPath?: string; interpreter?: string }[];
}

/** A claim's claim.ready.timing: the cell agent's prepare time and the driver's boot phases, in ms. */
export type ClaimTiming = NonNullable<Claim['timing']>;

/**
 * A claim.renew through the hub. `renewed`: the lease now ends at
 * leaseExpiresAt, never past hardExpiresAt (atCeiling: it reached it, so a
 * later renew cannot move it). `gone`: the claim was released, finished or is
 * unknown to its cell; there is nothing left to keep.
 */
export type LeaseRenewal = { status: 'renewed'; leaseExpiresAt: string; hardExpiresAt: string; atCeiling: boolean } | { status: 'gone' };

/**
 * Why a claim did not come up, typed (docs §5 Blocker). `kind` is one of
 * BLOCKER_KINDS; a kind this side does not know reads `unknown`
 * (typed-blocker.ts blockerKindOf, at the worker's border with the hub).
 * `title`, `evidence` and `fixes` are the shared catalog's card
 * (libs/runtime/blockers/catalog.ts), filled where the blocker is classified;
 * absent on a blocker nothing classified yet. The blocker's id, state and
 * seen counts live in the setup record, never here.
 */
export interface Blocker {
    kind: BlockerKind;
    signature: string;
    message: string;
    /** The card's plain-language title (a template of checked identifiers, S-23). */
    title?: string;
    evidence?: BlockerEvidenceOfClaim;
    /** The catalog's fixes, in order, the first one recommended. */
    fixes?: BlockerFixView[];
    /** The repository of a multi-repository environment the blocker is about (its alias); absent: the claim's own, or not known. */
    alias?: string;
    /** The cell's redacted failure bundle of a setup claim. */
    bundle?: FailureBundle;
    /** Where the failed boot spent its time until it stopped (claim.failed phases). */
    phases?: BootPhases;
}

/** What the blocker was read from (docs §5 evidence): the matched lines, redacted by the cell. */
export interface BlockerEvidenceOfClaim {
    /** The step whose output the lines came from, when a step was the source. */
    stepId?: string;
    lines: string[];
    /** The egress proxy's lines about the denied hosts, when the blocker is outbound access. */
    proxyLog?: string[];
    service?: string;
}

export interface Blocked {
    status: 'blocked';
    blockers: Blocker[];
    /** The failed claim kept for a diagnostic hold until hardExpiresAt (exec and release only). */
    held?: { claimId: string; cellId: string; hardExpiresAt: string };
    /** The cell the claim was booting on when it failed or timed out: it may hold what the build left (its state, its cache). */
    cellId?: string;
    /** As Claim.buildStateEvictedAt: the boot that failed or timed out built with no state, because the cell had evicted it. */
    buildStateEvictedAt?: string;
    /**
     * The boot timed out while the cell's own progress said an image build was still running (a build step, not
     * compose up or the first healthy answer). A fact the hub reads from the cell's claim.progress, never from
     * anything the PR printed; it tells a wait that ran out building from one that ran out never becoming healthy.
     */
    buildingAtTimeout?: true;
    /**
     * Nothing was started because no cell had room for the claim now
     * (ADR-070): the worker waits and asks again (isCapacityWait). The
     * numbers are the cell's memory, when it was memory and not a slot.
     */
    capacity?: CapacityWait;
}

/** Why a claim waits for room on a cell (Blocked.capacity), in MB. */
export interface CapacityWait {
    cellId?: string;
    needMb?: number;
    freeMb?: number;
    allocatableMb?: number;
    /** Claims that asked this cell before this one and still wait: they go first. */
    ahead?: number;
    /** no_capacity: the hosts that could take the claim, all full. */
    hosts?: number;
    /** org_capacity: the most machines the org may hold on shared hosts at once. */
    cap?: number;
    /**
     * When the first of those machines is given back at the latest (ISO): the earliest hard expiry
     * of a live claim on them. An upper bound; a machine usually frees sooner, and others may wait first.
     */
    nextFreeAt?: string;
    /**
     * The environment's template is being built and the Run's host starts from it: the refusal lasts as long as the
     * build, so the worker's wait for room is held open for it (capacity-wait.ts templateWaitMaxMs).
     */
    awaitingTemplate?: true;
    /**
     * The claim's own host is being made (the fleet created it at the provider and it has not registered yet): the account
     * had room, so the worker's wait for room is held open for the boot (capacity-wait.ts hostBootWaitMaxMs).
     */
    hostProvisioning?: true;
}

/**
 * The signatures of a claim that waited for room, never started: no cell had
 * a slot or the memory (no_capacity), or the org holds its cap of shared
 * machines (org_capacity). Never a failure of the claim: wait and ask again.
 */
export const CAPACITY_WAIT_SIGNATURES = ['no_capacity', 'org_capacity'] as const;

/** A blocked acquire that only waited for room (CAPACITY_WAIT_SIGNATURES): ask again later. */
export const isCapacityWait = (r: Claim | Blocked): r is Blocked =>
    (r as Blocked).status === 'blocked' &&
    (r as Blocked).blockers.length > 0 &&
    (r as Blocked).blockers.every((b) => b.kind === 'resources' && (CAPACITY_WAIT_SIGNATURES as readonly string[]).includes(b.signature));

/** image.bake: only for a default-branch commit, never tied to a PR claim (S-52). */
export interface BakeRequest {
    organizationId: string;
    environmentId: string;
    recipeSha: string;
    sha: string;
    /** The setup claim that booted this commit, when the bake follows a setup. */
    claimId?: string;
    /**
     * A multi-repository environment's bake key (contracts/workspace refsDigest):
     * only for a setup claim that carried other repositories, never for one of one.
     */
    refsDigest?: string;
}

export type BakeOutcome = { status: 'accepted' } | { status: 'refused'; code: string; message: string };

/**
 * pool.target to the cell that ran the setup: keep `size` clean machines
 * ready for the environment, made from its latest bake there (S-52). Sent
 * right after image.bake is accepted, so the cell waits for that bake.
 */
export interface PoolTargetRequest {
    organizationId: string;
    environmentId: string;
    size: number;
    /** The environment's machine size: the pool's machines are made at it, so its Runs' sized claims adopt them. Absent: the cell's default. */
    machineSize?: MachineSize;
    cellId: string;
    /** The setup claim, only to find the hub replica that holds the cell. */
    claimId: string;
}

/**
 * The hub's refusal of a sized environment's pool on a cell too old to make
 * pool machines at a size (no poolMachineSize in its hello): it drained the
 * default-size pool, which no Run of that environment could adopt.
 */
export const POOL_SIZE_UNSUPPORTED = 'pool_size_unsupported';

export type VmHealth = SharedVmHealth;

/** A probe result with the health of the machine it ran against (step.result.vmHealth). */
export type ProbeOutcome = ProbeResult & {
    vmHealth: VmHealth;
    /** The compose services that had exited when the probe got no HTTP answer (a cell that names serviceStates); absent otherwise. */
    services?: ExitedService[];
    /** The captured names (ProbeHold) whose value the cell kept because the redaction masks it; never a value. */
    held?: string[];
};

/** Why a claim has no memory snapshot (EnvError snapshot_unavailable): no feature in the cell's hello, a refusal, a result with none. */
export type SnapshotUnavailableCause = 'no_feature' | 'refused' | 'no_snapshot';
/** The cell's nack codes for claim.snapshot that mean it keeps none for this claim; `hub_refused`: the hub answered 409. */
export type SnapshotRefusal = 'snapshot_unsupported' | 'not_template_source' | 'snapshot_refused' | 'not_implemented' | 'not_supported' | 'hub_refused';

export type EnvError =
    /** This current cell cannot prove exec stays inside an isolated workload. */
    | { code: 'workload_exec_unavailable' }
    /** The claim's cell cannot run a command in a named compose service (it does not name execService): nothing ran. */
    | { code: 'exec_service_unavailable' }
    | { code: 'lease_expired' }
    /** The observer gave no result and the cell reports the machine OOM, crashed or gone. */
    | { code: 'vm_unhealthy'; stepId: string; vmHealth: Exclude<VmHealth, 'ok'>; services?: ExitedService[] }
    | { code: 'cell_unavailable'; cellId: string }
    | { code: 'timeout'; afterMs: number }
    /** browserRefusal: why a browser probe round could not play, when the cell said (feature browserRefusal): a closed category, never the page's URL. */
    | { code: 'transport_lost'; stepId: string; services?: ExitedService[]; browserRefusal?: BrowserRefusal }
    /** The cell saw the claim's code exfiltrate (blocked security_violation): the claim runs nothing more. */
    | { code: 'security_violation'; claimId: string; signature: string }
    /** The claim's cell cannot take files (it answered the upload not_implemented or not_supported): nothing was written. */
    | { code: 'upload_unavailable' }
    /**
     * No memory snapshot of the claim was kept, and the connection was fine: the cell does not name the snapshots feature (nothing
     * was sent), it refused this one (`refusal`: its nack code), or its result carried none. Never a lost connection (transport_lost).
     */
    | { code: 'snapshot_unavailable'; cause: SnapshotUnavailableCause; refusal?: SnapshotRefusal }
    /** An upload that wrote nothing: a ref that is no object of the claim's org, or bytes the cell refused (over the bound, not the digest, a write the machine refused). */
    | { code: 'upload_failed'; stepId: string; reason: string };

/**
 * upload (docs §5): files written into the claim's checkout from the evidence
 * store, the protocol's `upload` frame. stepId is the cell's idempotency key;
 * each path is relative to the checkout (no `.` or `..` segment), at most 256 files.
 */
export interface UploadRequest {
    stepId: string;
    files: Array<{ path: string; contentRef: string; sha256?: string; mode?: number }>;
}

/**
 * status (docs §5): how an environment boots, from what the product already
 * keeps (its setup record: state, image, cell, the week's setup boots, the open
 * blockers); never a call to a cell or a cloud. not_set_up: no setup of that org's
 * environment was ever recorded.
 */
export interface EnvironmentHealth {
    environmentId: string;
    state: 'setting_up' | 'active' | 'blocked' | 'not_set_up';
    /** Setup boots of the last 7 days. */
    boots7d: number;
    /** The share of them that became ready; absent: no boot in the week. */
    bootRate7d?: number;
    /** Their median time to ready; absent: none became ready. */
    readyP50Ms?: number;
    imageId?: string;
    cellId?: string;
    /** Grouped by signature, the most frequent first. */
    blockers: Array<{ signature: string; kind: BlockerKind; count: number; lastAt: string }>;
}

export interface ExecRequest {
    suiteBindings?: true;
    /** Hub-side execution policy only; never sent in a cell frame. */
    executionScope?: 'workload';
    stepId: string;
    command: string;
    cwd?: string;
    timeoutMs: number;
    /** What the cell captures around the command (execCast) and the grants it uploads with; a cell without the feature captures nothing. */
    evidence?: EvidenceRequest;
    /**
     * The alias of another repository of a multi-repository claim whose code
     * the command runs on (the PR's, when the PR is in a member): the cell runs
     * it where that repository was built. Absent: the claim's own repository.
     */
    repository?: string;
    /**
     * The compose service whose container the command runs in (exec.service,
     * feature execService): the suite's `service:`. Absent: the recipe's public
     * service. A cell that does not name the feature is never sent it: the
     * answer is exec_service_unavailable.
     */
    service?: string;
}

export interface StepResult {
    stepId: string;
    exitCode: number;
    stdout: string;
    stderr: string;
    truncated: boolean;
    durationMs: number;
    transport: 'ok' | 'lost';
    /** Values the cell replaced with [redacted:<rule>] in this result (S-51). */
    redactions?: number;
    /** What the cell uploaded with the step's grants (the cast); absent: not captured. */
    refs?: EvidenceRef[];
}

/** What the caller of an acquire knows that the request does not carry; never sent to a cell. */
export interface AcquireOptions {
    /**
     * When the claim's boot must be ready (epoch ms). Set when the claim's boot
     * began on an earlier call (a worker that restarted mid-boot): the call waits
     * only what is left of the ready wait, and answers boot_timeout once it has
     * passed. Absent: the hub's whole ready wait, as on a first call.
     */
    readyBy?: number;
}

export interface EnvironmentRuntime {
    /** Local UI exploration only: never returned to the replay gate. */
    exploreBrowser?(claimId: string, request: BrowserExploreRequest, stepId: string): Promise<BrowserExploreResult | EnvError>;
    /** Learned login: sign the claim in as a role with a script; the session stays in the cell (environment-login.md). */
    openSession?(claimId: string, request: SessionOpenRequest, stepId: string): Promise<SessionOpenResult | EnvError>;
    acquire(req: AcquireRequest, opts?: AcquireOptions): Promise<Claim | Blocked>;
    /**
     * Runs on the claim's observer, outside the VM (ADR-053).
     * `hold`: values the cell keeps of the answer or writes into the request (contracts/probe-given.ts); a cell that cannot keeps none.
     */
    probe(claimId: string, probe: Probe, stepId: string, evidence?: EvidenceRequest, hold?: ProbeHold): Promise<ProbeOutcome | EnvError>;
    /** Runs inside the VM: setup and internal evidence only. */
    exec(claimId: string, req: ExecRequest): Promise<StepResult | EnvError>;
    /**
     * machine.reset from outside the guest; imageId pins the acquired image for this Run (ADR-050).
     * With roundSnapshotId the claim's machine comes back from that round snapshot (kind memory)
     * instead of its compose volumes.
     */
    reset(claimId: string, imageId?: string, roundSnapshotId?: string): Promise<void | EnvError>;
    /**
     * claim.snapshot round: the claim's workload kept as a memory snapshot at its first ready, which
     * later resets name. Absent where the environment keeps none; a cell without snapshots answers an EnvError.
     */
    snapshotRound?(claimId: string, stepId: string): Promise<{ id: string; ms: number } | EnvError>;
    /**
     * claim.exercised on the PR claim (feature exercisedLines): which changed lines its services ran.
     * Undefined when the cell does not name the feature, so nothing was asked. Absent where the
     * environment cannot ask.
     */
    exercisedLines?(claimId: string, stepId: string, request: ExercisedRequest): Promise<ExercisedResult | undefined | EnvError>;
    /**
     * claim.source on the base claim (feature claimSource): its checkout listed, read or searched on the machine. Undefined when
     * the cell does not name the feature or could not read it. Absent where the environment cannot ask.
     */
    source?(claimId: string, stepId: string, request: ClaimSourceRequest): Promise<ClaimSourceResult | undefined | EnvError>;
    release(claimId: string): Promise<void>;
    /** Writes files into the claim's checkout (the protocol's upload); absent where a driver has none. */
    upload?(claimId: string, req: UploadRequest): Promise<void | EnvError>;
    /** The environment's health (EnvironmentHealth), read only for that org; absent where a driver has none. */
    status?(req: { organizationId: string; environmentId: string }): Promise<EnvironmentHealth>;
    /** claim.renew: more lease for a claim its owner still uses, never past its hard ceiling; absent where leases are not renewed. */
    renew?(claimId: string, consumer: Consumer): Promise<LeaseRenewal | EnvError>;
    /** Asks the cell to bake the environment image (S-52); absent where there is no bake. */
    bake?(req: BakeRequest): Promise<BakeOutcome>;
    poolTarget?(req: PoolTargetRequest): Promise<BakeOutcome>;
    /** Where an acquire's preparation is (the cell's claim.progress), while it runs; null when unknown. */
    progress?(req: { organizationId: string; idempotencyKey: string }): Promise<ClaimProgress | null>;
}

/** A claim's preparation as its cell reports it: each phase and the last lines of the running one. */
export type ClaimProgress = {
    phases: Array<{ phase: string; state: 'started' | 'done'; at: string; ms?: number }>;
    lines: string[];
    updatedAt: string;
    /** Where the boot spent its time so far (claim.progress phases), when the cell sent it. */
    bootPhases?: BootPhases;
};

/** How long a claim's lease lasts before it must be renewed, by consumer. */
// A setup's lease is its whole ceiling: nothing sends claim.renew while it boots, and a
// large build (Grafana's backend: ~35 min) outlives a shorter lease and is swept mid-build.
// A sandbox's lease matches the review's sandbox lease (30 min); its ceiling the E2B sandbox's order of magnitude.
// A preview's lease is its idle stop (15 min, renewed by the edge's traffic) and its ceiling one start (2 h): docs/runtime/preview-urls.md §5.2.
// A suite shard's lease is a Run's; its ceiling is the PR build's 45 min plus the suite run's 60 min total (docs/runtime/e2e-suites.md 12.1), inside a perRun host's 120 (maxRunMinutes).
/**
 * A claim's first lease, by consumer. A setup's lease is its whole ceiling (the hub never caps it below the ceiling the
 * cell takes): nothing renews a setup while it builds, so a shorter lease let the cell sweep its machines mid-boot (dev,
 * 2026-11-28: the ceiling went to 75 min and the 45 min lease removed the app container during compose up at minute 45).
 */
export const LEASE_TTL_MINUTES: Record<Consumer, number> = { runtime: 45, setup: 75, mcp: 120, custom_agent: 30, sandbox: 30, preview: 15, suite: 45 };
/** When a claim's machines are destroyed whatever the lease says, by consumer. */
/**
 * A setup's ceiling holds a cold seed of a heavy repository: the first template of an environment (or the first on a
 * new cell base) builds from no cache, seeds the build state and exports images and cache. Dev, 2026-11-28: a
 * 7-service monorepo built in 39.5 min (12 of them exporting layers) and its compose and seeds came on top, so the 44
 * min wait ended every attempt. It stays inside a perRun host's 120 min life.
 */
export const HARD_EXPIRY_MINUTES: Record<Consumer, number> = { runtime: 60, setup: 75, mcp: 240, custom_agent: 45, sandbox: 45, preview: 120, suite: 105 };
/**
 * The ceiling a cell that does not know a raised ceiling still enforces, and the one the Go cell falls back to for a
 * consumer its table does not name (generated into constants_gen.go, never written there by hand).
 */
export const CLAIM_CEILING_FALLBACK_MINUTES = 45;
/**
 * A consumer whose HARD_EXPIRY_MINUTES was raised past what a released cell enforces: the hub gives it the long ceiling
 * only on a cell that names `feature` in its hello, and `olderCellMinutes` to any other (a cell before it nacks
 * ceiling_exceeded). Raising any ceiling needs an entry here and a new hello feature (docs/runtime/knobs.md).
 */
export const CLAIM_CEILING_FEATURE_GATES: Partial<Record<Consumer, { feature: CellFeature; olderCellMinutes: number }>> = {
    setup: { feature: 'longSetup', olderCellMinutes: CLAIM_CEILING_FALLBACK_MINUTES },
};
/**
 * What the last RELEASED cell enforces per consumer: a checked-in snapshot, edited on purpose when a cell release
 * carries a raised ceiling (setup is 45 because the released cell predates longSetup). The snapshot test fails a
 * HARD_EXPIRY_MINUTES raised past it without a gate.
 */
export const RELEASED_CELL_CEILINGS: Record<Consumer, number> = { runtime: 60, setup: 45, mcp: 240, custom_agent: 45, sandbox: 45, preview: 120, suite: 105 };
/**
 * How long the hub waits from claim.acquire to claim.ready, by consumer. A
 * Run boots on a baked image; a setup builds from zero, so it waits until a
 * minute before its own ceiling, never past it (the cell destroys the
 * machines at hardExpiresAt). The worker's call waits a minute more.
 */
const PR_BUILD_READY_TIMEOUT_MINUTES_VALUE = 30;
export const READY_TIMEOUT_MINUTES: Record<Consumer, number> = {
    runtime: 15,
    setup: HARD_EXPIRY_MINUTES.setup - 1,
    mcp: 15,
    custom_agent: 15,
    // One tool container and no build: a sandbox is ready in seconds, or never.
    sandbox: 2,
    // A preview's PR side builds the pull request's commit, as the Run's did.
    preview: PR_BUILD_READY_TIMEOUT_MINUTES_VALUE,
    // A suite shard's PR side builds the commit under the Run's 45 min boot budget (docs/runtime/e2e-suites.md 12.1).
    suite: 45,
};
/**
 * A Run's PR side does not boot on the baked image: the cell builds the pull
 * request's commit. On a heavy repository that build is the boot (demo-directus:
 * 13 min 37 s, and the Run gave up at 15 min in the second the build ended).
 * It waits twice as long as the base side, and still ends half an hour before
 * the claim's hard ceiling, which is left for the probes.
 */
export const PR_BUILD_READY_TIMEOUT_MINUTES = PR_BUILD_READY_TIMEOUT_MINUTES_VALUE;

/**
 * Both sides of a Run can build cold on one host (the environment's template is still building, so the host boots from
 * the cell base): each side then takes longer than the setup's lone boot measured. The Run waits this much longer.
 */
export const RUN_BOOT_MEASURED_MARGIN = 1.5;

/**
 * READY_TIMEOUT_MINUTES for one claim: the PR side of a Run waits for its build. A Run whose environment's setup
 * measured a boot (`setupBootMs`, the active setup's boot step) waits at least that boot times the margin, never
 * less than the default and never more than a setup waits (READY_TIMEOUT_MINUTES.setup): the setup proved the
 * environment boots in that time, so a Run that waited less could never boot it.
 */
export function readyTimeoutMinutes(consumer: Consumer, side?: string, setupBootMs?: number): number {
    const base = consumer === 'runtime' && side === 'pr' ? PR_BUILD_READY_TIMEOUT_MINUTES : READY_TIMEOUT_MINUTES[consumer];
    if (consumer !== 'runtime' || !Number.isFinite(setupBootMs) || (setupBootMs as number) <= 0) return base;
    return Math.min(READY_TIMEOUT_MINUTES.setup, Math.max(base, Math.ceil(((setupBootMs as number) * RUN_BOOT_MEASURED_MARGIN) / 60_000)));
}

/**
 * When a claim's boot must be ready, from the hard ceiling its boot round was
 * given (the hub sets hardExpiresAt to the round's start plus
 * HARD_EXPIRY_MINUTES and keeps it for a retried round on the same cell):
 * the round's start plus the claim's ready wait.
 */
export function readyDeadlineOf(hardExpiresAt: string, consumer: Consumer, side?: string, setupBootMs?: number): number {
    return Date.parse(hardExpiresAt) - HARD_EXPIRY_MINUTES[consumer] * 60_000 + readyTimeoutMinutes(consumer, side, setupBootMs) * 60_000;
}

/** A boot that outlived its ready wait, as the hub answers it (kind resources, boot_timeout). */
export function bootTimedOut(consumer: Consumer, side?: string, setupBootMs?: number): Blocked {
    const minutes = readyTimeoutMinutes(consumer, side, setupBootMs);
    return { status: 'blocked', blockers: [{ kind: 'resources', signature: 'boot_timeout', message: `the boot did not finish in ${minutes} min, the most a boot of this claim waits` }] };
}

export const isBlocked = (r: Claim | Blocked): r is Blocked => (r as Blocked).status === 'blocked';
export const isEnvError = (r: unknown): r is EnvError =>
    typeof r === 'object' && r !== null && 'code' in r && !('stepId' in r && 'executor' in r);
