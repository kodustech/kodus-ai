import type { BudgetCause, ErrorCause, TimeoutCause } from '@libs/runtime/contracts/enums';
import type { KeptCheckOutcome } from '@libs/runtime/contracts/kept-check';
import type { FileOfOtherEnvironment } from '@libs/runtime/contracts/other-environments';
import type { SetupRecipeOrigin } from '@libs/runtime/contracts/runtime-commands';
import type {
    RecipeChangedPath,
    RunTrigger,
} from '@libs/runtime/contracts/enums';

import type { RunBootFailure } from './boot-failure';
import type { ClaimReadyTiming } from './environment-setup';

import type { RunReproduction } from './reproduction';
import type { IntentCheckState, ReportExercised, Uncovered } from './run-report';
import type {
    CheckConclusion,
    ProbeVerdict,
    RunState,
    VerdictState,
} from './run-state';

// The Run projection in the Runtime Postgres (`runtime.runtime_runs`, docs §8,
// adapters/pg-run-projection.store.ts). The runtime-worker writes it from the
// same DBOS step as each transition; the API and the product worker only read
// it, with the read-only role. The DBOS workflow is the source of truth.

export interface RuntimeRunProjection {
    runId: string;
    attempt: number;
    correlationId: string;
    organizationId: string;
    teamId: string;
    repositoryId: string;
    repositoryName: string;
    prNumber: number;
    headSha: string;
    baseSha: string;
    /** PR target ref recorded at admission; legacy Runs remain absent, never backfilled. */
    baseBranch?: string;
    /**
     * The PR's title when the Run was requested, one clean line of untrusted
     * text (pr-title.ts displayPrTitle), shown as text only: the Runs list
     * names the Run by it. In `report` (not a column: nothing filters or sorts
     * on it). Older Runs and requests without a title have none, never backfilled.
     */
    prTitle?: string;
    environmentId: string;
    imageId: string;
    state: RunState;
    verdictState?: VerdictState;
    phase?: string;
    reason?: string;
    check?: { conclusion: CheckConclusion; title: string };
    findings?: ProbeVerdict[];
    probes?: ProbeVerdict[];
    uncoveredEntryPoints?: string[];
    /** Why each of `uncoveredEntryPoints` was not tested (run-report.ts UncoveredSchema), as the PR comment says it. */
    uncovered?: Uncovered[];
    /** What started the Run: a PR event, an `@kody runtime` comment, Run again, or a simulation. */
    trigger?: RunTrigger;
    /** Each finding's redacted observer probe and historical recipe metadata; public reproduction exports data only. */
    reproduction?: RunReproduction;
    /**
     * Why the Run halted: where a canary was seen (ADR-043), or the side whose
     * claim the cell reported exfiltrating (kind exfiltration, signature = the
     * alert kind). Never the value or the host.
     */
    securityEvent?: {
        kind: 'canary' | 'exfiltration';
        where: string;
        at: string;
        signature?: string;
    };
    cellOwner?: 'kodus' | 'customer';
    /**
     * The recipe the Run booted with: the one the environment setup recorded
     * from the default branch (§6), never the PR's copy. `prChangesRecipe`
     * marks a PR that edits `.kodus/workspace.yaml` (that edit is not used).
     */
    recipe?: {
        sha: string;
        state: 'found' | 'absent';
        digest?: string;
        prChangesRecipe: boolean;
        /** Where the recipe came from (absent: committed in the repository, at `path`). The Run page says so. */
        origin?: SetupRecipeOrigin;
        path?: string;
    };
    /**
     * Recipe files the PR changes whose PR copy the Run never boots (S-19,
     * recipeFilesChangedBy). The comment, the check and the Run page say that
     * the base's recipe is used instead.
     */
    recipeChangedInPr?: RecipeChangedPath[];
    /**
     * The PR is in this member repository of a multi-repository environment:
     * its recipeChangedInPr were not applied at all (only the primary's recipe boots).
     */
    recipeChangedInMember?: string;
    /**
     * nothing_to_test: each changed file and why a parser judged that it
     * changes nothing that runs (entry-points/no-effect.ts). The comment and
     * the Run page name them.
     */
    noRuntimeEffect?: { file: string; why: string }[];
    /** Which changed lines ran (run-report.ts ReportExercisedSchema); in `report`, absent on older Runs. */
    exercised?: ReportExercised;
    /**
     * What this Run made of each kept check it carried (docs/runtime/kept-checks.md §5), in
     * the order played; in `report`. Absent: the Run carried none.
     */
    keptChecks?: KeptCheckOutcome[];
    /**
     * What the intent oracle did on this Run (docs/runtime/intent-oracle.md): its
     * state, the author's version, how many probes it kept and dropped; in `report`.
     * Absent on Runs before it and on an external finding's.
     */
    intentChecks?: { state: IntentCheckState; version?: string; probes: number; dropped: number };
    publishStartedAt?: string;
    published?: string[];
    requestedAt: string;
    startedAt?: string;
    /**
     * When the machines were asked for; the 45 min limit counts from here (§3).
     * A Run that waited for room on a cell moves it to when both sides had
     * room (ADR-070): the wait is not boot time.
     */
    bootingAt?: string;
    /**
     * While the Run waits for room on a cell (phase `capacity`, ADR-070): the
     * side that waits, since when, and what the cell said (memory the claim
     * needs and has free, claims that asked first). null once it had room.
     */
    capacityWait?: {
        side: 'base' | 'pr';
        since: string;
        /** The last refusal; the 45 min limit counts from no earlier than this while the Run waits. */
        at?: string;
        signature: string;
        message: string;
        cellId?: string;
        needMb?: number;
        freeMb?: number;
        allocatableMb?: number;
        ahead?: number;
        /** no_capacity: the hosts that could take the claim, all full (CapacityWait.hosts). */
        hosts?: number;
        /** org_capacity: the most machines the org may hold on shared hosts at once. */
        cap?: number;
        /** When the first of those machines is given back at the latest (an upper bound). */
        nextFreeAt?: string;
    } | null;
    /**
     * While the Run waits in the Runs queue for a slot (state `queued`): the limit that holds it, written by the
     * worker's queue line (run-engine.service.ts) when it changes. `organization`: the org's Runs in progress
     * hold all RUNTIME_ORG_CONCURRENCY slots; `global`: all RUNTIME_GLOBAL_CONCURRENCY slots are taken. null once
     * the line released the Run; absent where the line never wrote one (durable admission, older Runs).
     */
    queueWait?: RunQueueWait | null;
    /** How long the Run waited for room before its machines booted, in ms (ADR-070). */
    capacityWaitMs?: number;
    /** When each side waited and was admitted (`SideCapacityTimeline`); in `report`. */
    capacity?: RunCapacityTimeline;
    /** What the planner planned (`RunPlanReport`); in `report`. */
    plan?: RunPlanReport;
    /**
     * From bootingAt until both sides were ready, in ms: the environment's
     * time to ready. Set only when both booted; a side that could not boot
     * has no ready time to count.
     */
    bootMs?: number;
    /** Each side's claim.ready.timing (the cell's prepare time and the driver's boot phases), when its cell reported one. */
    bootTiming?: Partial<Record<'base' | 'pr', ClaimReadyTiming>>;
    /**
     * The comment's phases on this Run, in ms, set when both sides booted:
     * `boot` until the base was ready, `apply` how much longer the PR took.
     * The environment's next Runs estimate their own from these.
     */
    phaseMs?: { boot: number; apply: number };
    /**
     * Where each side's image builds spent their time, as BuildKit measured
     * them (claim.ready timing.buildSteps), for the sides whose cell sent it.
     * Step names are Dockerfile lines, redacted and cut to 160 characters.
     */
    buildSteps?: RunBuildSteps[];
    /**
     * What the build cache did for each side's builds (claim.ready timing.buildSteps.buildCache, docs/runtime/build-cache.md "Signals"),
     * for the sides whose cell sent it; one entry per service when the cell reported per service.
     */
    buildCache?: RunBuildCache[];
    /**
     * The commands the agent ran on the base machine to look around before it
     * wrote its probes, in order. Each one's output (redacted, bounded) is
     * evidence at {orgId}/{runId}/base/{stepId}/output; the model's own
     * words are never kept.
     */
    exploration?: ExploredCommand[];
    /**
     * A plan the agent made while the PR side booted, never used because the
     * PR side did not boot (or the Run ended first): what it spent, so the
     * overlap's cost shows on the Run (run-orchestrator.ts, early-plan.ts).
     */
    unusedPlan?: { inputTokens: number; outputTokens: number; probes: number };
    /**
     * Why the side that decided the Run did not boot (could_not_boot, a PR that
     * does not boot, or a PR boot the cell could not finish): the catalog's
     * cause, the line it read it from and the tail of the build or compose
     * output, redacted (boot-failure.ts). Shown only: no verdict reads it.
     */
    bootFailure?: RunBootFailure;
    /**
     * What the cell reported of the Run's workloads (a service the kernel OOM-killed, one that exited or restarted, the claim's cgroup
     * oom_kill count moving), whatever the Run's checks failed on: the side, the signature and the one-line message, at most 8, redacted.
     * Written when the Run ends; shown only, no verdict reads it.
     */
    workloadStates?: Array<{ side: 'base' | 'pr'; signature: string; message: string }>;
    /** A side whose builds ran with no cache: the cell had evicted the environment's build state (when). The comment and the page say so. */
    coldBuild?: { side: 'base' | 'pr'; cause: 'build_state_evicted'; evictedAt: string };
    /** The environment's test accounts (names, never a value) this Run's machines could not receive: withheld on both sides. Shown only. */
    undeliveredAccounts?: string[];
    /** Changed files no check of this Run covers that another environment of the repository tests: named, never counted as untested here. */
    filesOfOtherEnvironments?: FileOfOtherEnvironment[];
    /** An errored Run stopped because an LLM budget was spent: which one. Shown as a specific line, never as the generic error. */
    budgetCause?: BudgetCause;
    /** An errored Run: why, as a closed cause chosen by the worker from code (ERROR_CAUSES). Absent on Runs written before it. */
    errorCause?: ErrorCause;
    /** An errored Run stopped because the organization's model provider ran out of quota (not Kodus's budget): when it comes back, ISO, if the provider said. */
    providerQuota?: { resetsAt?: string };
    /** A timed_out Run: waited for capacity (queue or a cell's room) or ran too long. Absent: ran too long. */
    timeoutCause?: TimeoutCause;
    finishedAt?: string;
    updatedAt: string;
}

/** One side's boot builds, step by step (see `buildSteps`). */
export interface RunBuildSteps {
    side: 'base' | 'pr';
    /** Steps over every build of the boot, those that finished, came from the cache, failed. */
    steps: number;
    done: number;
    cached: number;
    errored: number;
    /** The steps that ran longest (cached ones did not run), slowest first, at most 8. */
    slowest: Array<{ service: string; name: string; ms: number }>;
}

/** One side's build cache signal (see `buildCache`). */
export interface RunBuildCache {
    side: 'base' | 'pr';
    service?: string;
    input: 'cold' | 'state_seed' | 'state_overlay' | 'none';
    imported: 'hit' | 'not_found' | 'error' | 'off';
    exported: 'landed' | 'failed' | 'off';
    /** First 16 hex characters of the digest of the dependency manifests the build read (feature buildManifests); absent from a cell that does not send it. */
    manifests?: string;
    /** How many files that digest covers. */
    manifestFiles?: number;
}

/** One command the agent ran on the base machine while it explored (see `exploration`). */
export interface ExploredCommand {
    /** Its place in the agent's list. */
    index: number;
    /** The exec step: the key of its output evidence. */
    stepId: string;
    /** As the agent wrote it, token patterns and canaries redacted, at most 300 characters. */
    command: string;
    /** The command's exit status; absent when it never ran (see `error`). */
    exitCode?: number;
    /** Why the command never ran or never answered (the environment's error code). */
    error?: string;
    durationMs?: number;
    /** A non-zero exit, or an error: what the agent read is not what the app has. */
    failed: boolean;
}

/** One probe the planner planned and the checks accepted, as `plan` keeps it: shape only, never headers or bodies. */
export interface PlanReportProbe {
    id: string;
    entryPoint: string;
    via?: string;
    alsoVia?: string[];
    kind: string;
    /** "METHOD /path" of an http probe's own request; absent for the other kinds. */
    request?: string;
    givenCount: number;
    /** Each given request as "METHOD /path". */
    given?: string[];
    /** The status the probe's assertions expect, when it has any. */
    assertionStatus?: number;
}

/**
 * What the planner planned on this Run, compact (under ~8 KB): the accepted probes, what it could not prove, what
 * the checks refused, the reconnaissance's doubts and each exploration command with its exit and the head of its
 * redacted output. In `report`; built by apps/runtime worker/run/plan-report.ts.
 */
export interface RunPlanReport {
    plannerVersion?: string;
    /** The Run whose accepted plan this one reuses: no round, no exploration. */
    reusedFrom?: string;
    /** Planner rounds asked (model calls through the harness); absent when the planner did not count them. */
    rounds?: number;
    /** What the planner understood the PR to change, one line (RuntimeRunReport.changeIntent). */
    changeIntent?: string;
    explored: number;
    probes: PlanReportProbe[];
    probesOmitted?: number;
    cannotProve: string[];
    rejected: string[];
    /** The reconnaissance pass: probes sent to base once, how many had a doubt, whether a round revised the plan. */
    recon?: { probes: number; doubts: number; revised: boolean; unplayed?: number };
    /** The entry candidates the planner was shown per unmapped file (route and whether its handler calls the changed function); cut before probes when the block is over budget. */
    candidates?: Record<string, Array<{ route: string; calls: 'yes' | 'no' | 'unknown' }>>;
    exploration: Array<{ index: number; command: string; exitCode?: number; error?: string; stepId: string }>;
}

/** Why a queued Run waits for a slot (see `queueWait`); the global case names no count of other orgs' Runs. */
export type RunQueueWait = { limit: 'organization'; running: number; max: number } | { limit: 'global'; max: number };

/** One side's wait for room and admission, as the worker knows it (see `capacity`). */
export interface SideCapacityTimeline {
    /** When the side first asked for room. */
    waitedFrom: string;
    /** When the cell admitted the claim; absent when the wait ended without it. */
    admittedAt?: string;
    waitedMs: number;
    /** Acquire rounds asked (1: admitted on the first). */
    rounds?: number;
    /** When the acquire answered ready (or blocked), the boot included. */
    readyAt?: string;
    cellId?: string;
    /** The signature of the last refusal while it waited. */
    lastRefusal?: string;
    /** When the fleet was asked for a host, and when it was ready: not known to the worker today (hub and fleet keep them); never set. */
    hostRequestedAt?: string;
    hostReadyAt?: string;
}

/** How each side's wait for room was spent, from the worker's own clock. */
export type RunCapacityTimeline = Partial<Record<'base' | 'pr', SideCapacityTimeline>>;

export interface RunKey {
    organizationId: string;
    repositoryId: string;
    prNumber: number;
}

export interface RunListFilter {
    organizationId: string;
    repositoryId?: string;
    /** Only these repositories (the caller's repository scope). An empty list matches nothing. */
    repositoryIds?: string[];
    prNumber?: number;
    environmentId?: string;
    /** Runs requested at or after this ISO time. */
    requestedSince?: string;
    /** Only Runs started this way. */
    trigger?: RunTrigger;
    /** Never Runs in these states (dropped before the limit). */
    exceptStates?: readonly RunState[];
    limit?: number;
}

/** Scopes a read to one tenant: a Run of another org reads as absent. */
export interface RunScope {
    organizationId: string;
}

/** Bounded reads must pass cancellation and client/server deadlines to the backend. */
export interface RunReadOptions {
    timeoutMs: number;
    signal?: AbortSignal;
    view?: 'external_verification';
}

/** What a reader of the projection may do (the API, the product worker): never write (ADR-025). */
export interface RunProjectionReader {
    get(
        runId: string,
        scope?: RunScope,
        options?: RunReadOptions,
    ): Promise<RuntimeRunProjection | null>;
    /** Runs of this PR that are not terminal yet. */
    findLive(key: RunKey): Promise<RuntimeRunProjection[]>;
    list(filter: RunListFilter): Promise<RuntimeRunProjection[]>;
    /** Live Runs of one org, or of every org (the global stop). */
    listLive(organizationId?: string): Promise<RuntimeRunProjection[]>;
}

/** The runtime-worker's side: it alone writes the projection. */
export interface RunProjectionStore extends RunProjectionReader {
    upsert(runId: string, patch: Partial<RuntimeRunProjection>): Promise<void>;
    /**
     * Moves the Run to `patch.state` with the rest of the patch, in one
     * conditional write: only while the Run is not terminal, or already in
     * that same state (a step that died after writing it). False when another
     * writer ended the Run first: nothing of the patch is written.
     */
    moveState(runId: string, patch: Partial<RuntimeRunProjection> & Pick<RuntimeRunProjection, 'state'>): Promise<boolean>;
}

/** States of a Run that still holds (or waits for) machines. */
export const LIVE_RUN_STATES: readonly RunState[] = [
    'queued',
    'awaiting_approval',
    'booting',
    'testing',
];

export const MAX_RUN_LIST_LIMIT = 200;
