import { byTestTitle, eligibleTitle, fullyQuarantined, MOCHA_HOOK_TITLE as HOOK_TITLE, quarantineSignature } from '@libs/runtime/suite/quarantine';
import { createHash } from 'crypto';
import type { PgSuiteQuarantine } from './pg-suite-quarantine';
import { SUITE_ARTIFACT_BUDGET_BYTES } from '@libs/runtime/contracts/evidence';
import { SUITE_MAIN_RERUN_HOSTS } from '@libs/runtime/protocol/recipe';
import type { RuntimeSuiteRequested } from '@libs/runtime/contracts/runtime-commands';
import { type AcquireRequest, type Blocked, type Claim, type EnvironmentRuntime, isBlocked, prImageUnavailableMessage } from '@libs/runtime/environment';
import type { EnvError, StepResult } from '@libs/runtime/environment';
import {
    artifactOwner,
    balanceSpecs,
    type BaselineEvidence,
    type Classification,
    type SuiteDiagnosis,
    BASELINE_MAX_COMMITS_BEHIND,
    classifyFailures,
    errorSignature,
    estimateDurations,
    estimateTotalMs,
    failFast,
    isEnvironmentFailure,
    hostsToAsk,
    MASS_FAILURE_RATIO,
    RERUN_BUDGET,
    consistentFailureAt,
    mainOutcomeAt,
    singleFailure,
    mainSpecHistory,
    needsMainRerun,
    orderBin,
    parseJUnit,
    parseMochawesome,
    perSpecOverheadMs,
    planReruns,
    queuePlan,
    runnerCapabilities,
    withBatchOverride,
    type SuiteBatchOverride,
    QUEUE_BATCH_MAX_SPECS,
    QUEUE_BATCH_TARGET_MS,
    QUEUE_MIN_PULL_MS,
    QUEUE_IDLE_POLL_MS,
    pullDueMs,
    QUEUE_TAIL_HELPERS,
    batchCapMs,
    splitAtCap,
    queueEntries,
    type Rerun,
    shardCount,
    notRunCauseOf,
    SHARD_CLAIM_KEY,
    SHARD_START_KEY,
    PULL_START_KEY,
    shardStartMs,
    sickShards,
    shardTargetMs,
    spreadOnto,
    suiteDigestOf,
    suiteVerdictOf,
    suppressibleAssertion,
    type QuarantineDecision,
    type SpecResult,
    type SpecStats,
    type SuiteFailure,
    type SuiteSelectionReport,
    type SuiteSpecFile,
    testKey,
    type TestResult,
} from '@libs/runtime/suite';

import { collectCoverage, type CoverageMapRecord, coverageDirOf } from './coverage-collector';
import { type DetachedOutcome, runDetached, safeResultsGlob } from './detached-exec';
import type { BaselineSpec, PgSuiteBaselines } from './pg-suite-baselines';
import type { PgSuiteMainResults } from './pg-suite-main-results';
import type { PgSuiteQueue } from './pg-suite-queue';
import type { PgSuiteRuns, SuiteArtifactsDropped, SuitePhase, SuiteRunState, SuiteSpecStatus } from './pg-suite-runs';
import type { PgSuiteSpecStats } from './pg-suite-spec-stats';
import type { SuiteArtifactKeeper } from './suite-artifacts';
import { cleanSpecResult } from './result-hygiene';
import { execInService } from './suite-environment';
import { containerExitedCause, DIAGNOSTICS_COMMAND, type ServiceDiagnostics, directModeOf, downServicesOf, downTargetsOf, loopbackPortsOf, type ForwardTarget, forwardDownCause, forwardTargetsOf, isForwardReset, parseServiceDiagnostics, isMemoryDeath, probeCommand, serviceDeathOf } from './suite-forward';
import type { Canary } from '../canary/canary';
import type { SuiteShardHost } from '../../shared/persistence/suite-demand';
import type { RunClaims } from '../run/ports';
import { acquireWaitingForRoom } from '../env/capacity-wait';
import { CellUnavailableError } from '../../shared/errors';
import { claimIdFor } from '../../shared/claim-id';
import { redactPatterns } from '@libs/runtime/redaction';
import { shardBlockerOf } from '@libs/runtime/run/boot-failure';
import { redactCanaries } from '../canary/canary';
import { degrade, observed, settled, settledCleanup } from '../../shared/observability/degrade';

export type { SuiteShardHost };

// The suite engine's first pass (docs/runtime/e2e-suites.md sections 2.2, 6, 9.2, 11 and 14): plan the shards from the
// stored durations, ask the fleet for one host per shard, run each shard's specs detached in its own claim, read the
// runner's result files as they appear and store each spec's result at once. A plain module with ports (the stores,
// the demand, the environment, a clock): no DBOS and no I/O of its own; a workflow wraps it later, as `runRuntimeRun`
// wraps a Run.

/** What the engine reads of the recipe's `suite` block (the loader resolves defaults and checks the limits). */
export interface SuiteConfig {
    runner: 'cypress' | 'playwright' | 'custom';
    /** The runner command; `{specs}` is filled with the shard's spec files. */
    command: string;
    cwd?: string;
    env: Record<string, string>;
    /** Where the runner writes its result files (JUnit XML, or Mochawesome JSON), relative to `cwd`. */
    resultsGlob: string;
    /** The cap of one shard's command (the recipe's `timeout.shard`). */
    shardTimeoutMs: number;
    /** The recipe's `timeout.spec`: a pull that runs longer than this for each of its specs is stopped and its stuck spec is `not_run`, so one spec never holds a shard past it. Absent: no such cap. */
    specTimeoutMs?: number;
    /** `suite.shards`: a ceiling. */
    maxShards: number;
    /** `suite.results.artifacts`: the directories the runner writes screenshots, videos and traces to; the artifacts of failed specs are kept from them. */
    artifacts?: readonly string[];
    /** `suite.service`: the compose service every command of the suite runs in (the command, its polls and kill, the result, artifact and coverage reads). Absent: the recipe's public service. */
    service?: string;
    /** `suite.gate`: `strict` fails the run on any unclassified failure; default leaves it neutral (D4). */
    gate?: 'default' | 'strict';
    /** Standalone CI can report the runner's failures independently of attribution. */
    ciTests?: boolean;
    /** `suite.fail_fast`: false turns the ratio stop off (the environment stop stays). Absent: on. */
    failFast?: boolean;
    /**
     * `suite.batch` of a committed or submitted recipe: the most specs, and the estimated work, one runner command takes. Absent:
     * the engine sizes every pull from the measured durations (section 6.2). Coverage, a late runner and a pull near the shard's cap
     * still take one spec.
     */
    batch?: SuiteBatchOverride;
}

export interface SuiteInputs {
    quarantineSnapshot?: Map<string, import('@libs/runtime/suite').QuarantinedTest[]>;
    onTestsFailed?: (
        planned: readonly string[],
        quarantined: ReadonlyMap<
            string,
            ReadonlyArray<{ title: string; signature: string }>
        >,
    ) => Promise<void>;
    config: SuiteConfig;
    /** The spec files this run executes, relative to `config.cwd` (the whole suite, or the selection). */
    specs: readonly SuiteSpecFile[];
    /** Main commits the template is ahead of the PR's merge base (8.2); absent: counted from `mainHistory`, else 0. */
    baseDrift?: number;
    /** Specs the PR's diff reaches (the coverage map, entry points): a pass on a main that is ahead only confirms a regression for these. */
    diffReachedSpecs?: readonly string[];
    /** Partial reach still proves a regression, but cannot prove a spec was unaffected. */
    diffReachComplete?: boolean;
    /**
     * The main branch's commits, its head first (`mainSha`), newest to oldest, at least as far back as the PR's merge base
     * and the baseline window: how far main is ahead of the merge base (8.2) and how old a baseline is are counted in it.
     */
    mainHistory?: readonly string[];
    /** The digest of the whole suite (the block and the full spec list); absent: of `config` and `specs`. A selection passes the whole suite's. */
    suiteDigest?: string;
    /** How the specs were chosen (the whole suite with the reason, or the selection): kept on the run for its check. */
    selection?: SuiteSelectionReport;
    /**
     * When the suite must be over, as the clock's `now()` counts (epoch ms): a suite that runs as a stage of a Run (Run mode) shares
     * the Run's 45 minutes (design 12.1), so no wait, command or re-run goes past it; what did not run is `not_run`. Absent: only the recipe's own caps.
     */
    deadlineAt?: number;
    /**
     * Aborted when the suite is cancelled (a newer push on the PR, the PR closed, the Run stopped): every command is stopped, no
     * claim is taken after it, nothing is re-run or classified, and the run ends `cancelled` with its claims and demand released.
     */
    signal?: AbortSignal;
    /** The risk-first order inside a shard (6.1): the specs red on the previous push first, then those that cover the diff. The balance is untouched. */
    order?: {
        failedBefore: readonly string[];
        diffCoverage: Readonly<Record<string, number>>;
    };
    /**
     * A baseline collects the files each spec exercises (6.1, D10): each spec runs as a command of its own, alone against the
     * service, with `NODE_V8_COVERAGE` set, and the map is recorded with the baseline. Ignored in a PR run, which never pays for it.
     */
    coverage?: boolean;
    /** The Run's canaries when the suite is a stage of a Run: one in an artifact halts the suite (section 13). */
    canaries?: readonly Canary[];
    /** The bytes of artifacts the run keeps in all; absent: `SUITE_ARTIFACT_BUDGET_BYTES` (200 MiB). */
    artifactBudgetBytes?: number;
}

/** Whether the environment has a ready template to start a main host from, and a way to ask for a build (9.5). */
export interface SuiteTemplates {
    hasReady(organizationId: string, environmentId: string): Promise<boolean>;
    requestBuild?(organizationId: string, environmentId: string): Promise<void>;
}

/** The fleet's demand for a suite run's hosts (`PgSuiteDemand` bound to the pool the environment runs on). */
export interface SuiteHostDemand {
    request(d: { organizationId: string; environmentId: string; suiteRunId: string; shards: readonly number[] }): Promise<void>;
    status(): Promise<SuiteShardHost[]>;
    end(): Promise<void>;
    endShard?(shard: number): Promise<void>;
    /** The hosts the pool's provider account holds awake at once; undefined: no limit known. Absent: no limit. */
    maxHosts?(): Promise<number | undefined>;
    /** The hosts this run's organization may plan for on the pool, its fair share beside other orgs' demand; undefined or absent: no share known. */
    fairShare?(): Promise<number | undefined>;
}

export interface SuiteEngineDeps {
    env: Pick<EnvironmentRuntime, 'acquire' | 'exec' | 'release'>;
    runs: Pick<
        PgSuiteRuns,
        | 'create'
        | 'get'
        | 'finish'
        | 'savePlan'
        | 'recordResults'
        | 'recordArtifacts'
    > &
        Partial<
            Pick<
                PgSuiteRuns,
                | 'markRunning'
                | 'markShard'
                | 'results'
                | 'closeShards'
                | 'recordShardDiagnostics'
                | 'recordShardBlocker'
            >
        >;
    /**
     * The claims the hub still holds for the run (`runtime_claims` by run id, the suite run id): what the run gives back when it
     * ends, beyond the ones this engine knows. A restarted process lost its list, and an acquire in flight when the run ended has
     * no entry yet; the hub's rows are the whole truth. Absent: only the claims this engine took are released.
     */
    claims?: Pick<RunClaims, 'forRun'> & Partial<Pick<RunClaims, 'workloadStates'>>;
    /**
     * The spec queue of the run (section 6, dynamic queue): the first pass seeds it with every spec and each shard pulls the next
     * ones until it is empty, so a slow shard never becomes the tail and a lost shard's claims go back to the others after a lease.
     * Absent: the plan is fixed per shard as before (the specs' own engine tests).
     */
    queue?: Pick<
        PgSuiteQueue,
        | 'seed'
        | 'claimNext'
        | 'renew'
        | 'complete'
        | 'release'
        | 'giveBack'
        | 'requeueExpired'
        | 'counts'
        | 'leftovers'
    >;
    stats: Pick<PgSuiteSpecStats, 'read' | 'record'>;
    demand: SuiteHostDemand;
    clock: { now(): number; sleep(ms: number): Promise<void> };
    /**
     * Calls `fn` every `ms` of real time until the returned stop is called. The pace of a wait that is one long call: the hub
     * holds a Run's PR-side shard acquire while the PR image builds, and the shard's host demand is asked for again meanwhile.
     * Absent: setInterval.
     */
    ticker?: SuiteTicker;
    /** How many hosts the pool can start now; absent: no limit but the suite's own ceiling. */
    headroom?(): Promise<number>;
    /** Absent: a template is taken to be ready. */
    templates?: SuiteTemplates;
    /** The baselines of main commits: a baseline run records one, a PR run reads the one of its merge base. Absent: none is kept or used. */
    baselines?: Pick<PgSuiteBaselines, 'record' | 'findAmong'>;
    /**
     * What main said of each spec (7.2): a baseline and the main re-run of a PR record there; the main re-run reuses a stored result for the
     * same (environment, main sha, spec, suite digest) instead of starting a host, and the classifier reads the spec's history. Absent: main is re-run every time.
     */
    quarantine?: Pick<
        PgSuiteQuarantine,
        'observeTest' | 'observeMain' | 'quarantinedTests' | 'registerSpecs'
    >;
    mainResults?: Pick<PgSuiteMainResults, 'record' | 'at' | 'history'>;
    /** Where a baseline's coverage map is kept; absent: none is kept. */
    maps?: { record(m: CoverageMapRecord): Promise<{ stored: boolean }> };
    /** Keeps the artifacts of failed specs as evidence; absent: none are kept. */
    artifacts?: Pick<SuiteArtifactKeeper, 'keep'>;
    /** Where the one structured line of a confirmed-down service's diagnostics goes (numbers and process names only); absent: not logged. */
    log?: (line: Record<string, unknown>) => void;
    /**
     * CI mode: the first shard whose host came builds the PR side and pushes it, the others pull it (10.3a). Absent: every shard
     * builds the PR side itself; on a large image the push and pull cost more than the parallel builds they save.
     */
    sharedPrImage?: boolean;
    shortCypressBatches?: boolean;
}

/** How long the engine waits for the hosts it asked for before it goes on with the ones that came (design section 5). */
export const HOST_WAIT_MS = 10 * 60_000;

/**
 * How long a suite waits in the fleet's queue when it has no deadline of its own. A shard still `queued` waits for room in
 * the provider account (a Run or a template build holds it): that is not a host that never came, so `HOST_WAIT_MS` only
 * starts once the fleet makes the host. Bounded by the suite's deadline, or this.
 */
export const QUEUE_WAIT_MS = 60 * 60_000;

/** The most hosts a plan grows to for short batches, within the recipe's `suite.shards`, the pool and the specs. */
export const SHORT_BATCH_MAX_HOSTS = 10;
/** The estimated work each host of such a plan gets. A host's first spec runs cold, so its real share is longer than this. */
export const SHORT_BATCH_HOST_WORK_MS = 75_000;

/** Waiting for a host: queued in the fleet or on its way. */
export const waitingHost = (state: SuiteShardHost['state']): boolean => state === 'queued' || state === 'starting';

/** Why no host came: the fleet's failure reason when it gave one (a short code such as registration_timeout), else that none came in time. Codes and words only. */
export function noHostCause(hosts: ReadonlyArray<SuiteShardHost | undefined>, stillWaiting: boolean): { code: string; detail: string } {
    const failed = hosts.find((h) => h?.state === 'failed');
    if (failed) {
        const reason = (failed.failure ?? 'unknown').replace(/[^A-Za-z0-9_.:-]/g, '').slice(0, 60) || 'unknown';
        return { code: `host_failed:${reason}`, detail: `the fleet could not start a host (${reason})` };
    }
    if (stillWaiting) return { code: 'host_wait_timeout', detail: `no host was ready within ${Math.round(HOST_WAIT_MS / 60_000)} min` };
    return { code: 'host_missing', detail: 'the fleet reported no host for the run' };
}

/**
 * A suite claim on its own perRun host. The fleet reports a host ready once its cell registered, which can be before
 * the cell told the hub its room: the reservation then answers "no capacity, host starting". A refusal for room is a
 * pause (ADR-070), so it is asked again with the same idempotency key until `until`, as every other claim does.
 */
/** CI mode (10.3a): how long a shard waits for its builder sibling to start the PR image before it builds the PR itself. */
export const CI_PR_IMAGE_NO_BUILDER_MS = 3 * 60_000;

export async function acquireSuiteClaim(
    env: Pick<EnvironmentRuntime, 'acquire'>,
    req: AcquireRequest,
    clock: { now(): number; sleep(ms: number): Promise<void> },
    until: number,
): Promise<Claim | Blocked> {
    for (;;) {
        try {
            return (await acquireWaitingForRoom(env, req, { until, now: () => new Date(clock.now()), sleep: (ms) => clock.sleep(ms) })).claim;
        } catch (e) {
            // The shard's host is its own and was placed: a cell the hub does not hold right now is one reconnecting
            // (a worker that restarts resumes the suite at once, before the cells are back on a hub that restarted with
            // it). Asked again with the same key until the deadline, never the end of the whole suite.
            if (!(e instanceof CellUnavailableError) || clock.now() + SHARD_CELL_RETRY_MS > until) throw e;
            await clock.sleep(SHARD_CELL_RETRY_MS);
        }
    }
}
export type SuiteTicker = (ms: number, fn: () => void) => () => void;
const intervalTicker: SuiteTicker = (ms, fn) => {
    const timer = setInterval(fn, ms);
    timer.unref?.();
    return () => clearInterval(timer);
};
/**
 * The platform's own boot steps (the blocker catalog's platformStepRule): a claim that ends on one of them failed on Kodus's side
 * (a transient tarball stream cancel, a cell race), so asking again plausibly fixes it. cell_lost is not here: the acquire's own wait covers it.
 */
const RETRIABLE_BOOT_STEPS: ReadonlySet<string> = new Set(['org_key', 'claim_keys', 'claim_network', 'create_workload', 'create_observer', 'repo_source', 'repo_fetch', 'repo_upload', 'workdir', 'source_unavailable']);
/** A shard whose claim failed on a boot step asks again this many times, each with its own idempotency key (`:${attempt}`), before it gives up. */
export const SHARD_BOOT_RETRIES = 1;
/** The claim ended on the platform's own boot step and nothing else: a retry on the shard's host plausibly fixes it. */
const isRetriableBoot = (b: Blocked): boolean => b.blockers.length > 0 && b.blockers.every((x) => (x.kind === 'platform' || x.kind === 'resources') && RETRIABLE_BOOT_STEPS.has(x.signature));
/** The pause before a shard asks again for a cell the hub does not hold. */
const SHARD_CELL_RETRY_MS = 10_000;
const HOST_POLL_MS = 5_000;

/** The longest spec's estimate, for `shardCount`; nothing when no duration is known. */
const longestOf = (d: ReadonlyMap<string, number> | undefined): { longestMs?: number } => (d && d.size > 0 ? { longestMs: Math.max(...d.values()) } : {});
/** The demand row lives 120 s unless asked again; the engine asks again at this pace while the run lives. */
const DEMAND_REFRESH_MS = 45_000;
/** A shard waiting for its claim says so at this pace (a fresh host waited 20 minutes in silence). */
export const CLAIM_WAIT_LOG_MS = 60_000;
/** The workload_state entries a down service's diagnostics keep, and the longest one. */
const CAUSE_MAX_ENTRIES = 8;
const CAUSE_MAX_CHARS = 240;
/** One workload_state row as a line: `signature: message`, on one line and bounded. */
const causeLine = (x: { signature: string; message: string }): string => `${x.signature}${x.message ? `: ${x.message}` : ''}`.replace(/\s+/g, ' ').slice(0, CAUSE_MAX_CHARS);
/** The service a workload_state signature names (`app:oom_killed:137:0` is `app`); the claim's own cgroup count and the cell's cap notices are the claim's. */
const workloadServiceOf = (signature: string): string => /^([A-Za-z0-9._-]+):(?:oom_killed|exited|restarting|restarted):/.exec(signature)?.[1] ?? 'claim';
const READ_TIMEOUT_MS = 60_000;
/** One chunk of a result file larger than an exec's 16 KiB stdout: its base64 (16 000 characters) fits the cap. */
export const RESULT_CHUNK_BYTES = 12_000;
/** The largest result file read in chunks (about 90 reads). */
export const RESULT_FILE_MAX_BYTES = 1024 * 1024;
/** The read of a down service's memory facts is short: the service may be hung. */
const DIAGNOSTICS_TIMEOUT_MS = 10_000;
/** How long a shard's command waits for the services the suite container forwards to localhost to answer, and the pause between two probes. */
export const FORWARD_WAIT_MS = 90_000;
const FORWARD_POLL_MS = 5_000;
/** The re-run phase's own cap (design 9.4). */
export const RERUN_TIMEOUT_MS = 12 * 60_000;
/** The extra hosts of a run, beside the plan's shards 0..N-1: the fresh host an infra or unrun spec is retried on, and the template host of main. */
export const FRESH_HOST_SHARD = 62;
/** The first of main's re-run hosts; the others follow it (63..63 + SUITE_MAIN_RERUN_HOSTS - 1). */
export const MAIN_HOST_SHARD = 63;

/**
 * Main's failed specs split over at most SUITE_MAIN_RERUN_HOSTS hosts, balanced by their stored durations (by size before any is
 * stored), never a host with nothing to run. Specs the run did not list keep their own group at the end, one per host.
 */
export function mainRerunGroups(specs: readonly string[], listed: readonly SuiteSpecFile[], stats: SpecStats): string[][] {
    const hosts = Math.max(1, Math.min(SUITE_MAIN_RERUN_HOSTS, specs.length));
    const wanted = new Set(specs);
    const files = listed.filter((f) => wanted.has(f.path));
    const known = new Set(files.map((f) => f.path));
    const groups: string[][] = balanceSpecs(files, stats, hosts).bins.map((b) => [...b.specs]);
    specs.filter((s) => !known.has(s)).forEach((s, i) => groups[i % hosts].push(s));
    return groups.filter((g) => g.length > 0);
}
/** Attempts to get a main host before main is given up on (9.5). */
const MAIN_HOST_ATTEMPTS = 2;
/** A spec path the engine puts in a command: no character the shell would read. */
const SPEC_SAFE = /^[A-Za-z0-9_./@+-]{1,256}$/;

export interface FirstPassSpec {
    spec: string;
    shard: number;
    status: SuiteSpecStatus;
    /** The runner's own result: absent for a spec that did not run. */
    result?: SpecResult;
}

export interface SuiteOutcome {
    suiteRunId: string;
    state: SuiteRunState;
    /** The run was already finished when asked again: nothing ran. */
    replayed: boolean;
    /** A canary was found in an artifact: the suite stopped, and a Run that holds it halts (section 13). */
    leaked?: boolean;
    firstPass: FirstPassSpec[];
    /** Whose fault each red test is (9.3); absent for a baseline, which is never classified. */
    classification?: Classification;
}

const quote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
const answered = (r: StepResult | EnvError): r is StepResult => 'transport' in r && r.transport === 'ok';

/** `{specs}` filled by the runner's capability: Cypress takes a comma list, Playwright and custom runners the files as arguments. */
export const fillSpecs = (config: Pick<SuiteConfig, 'runner' | 'command'>, specs: readonly string[]): string =>
    config.command.replace(/\{specs\}/g, specs.join(runnerCapabilities(config.runner).specsSeparator));

/** A short name of a pulled batch, the same for the same specs: it keeps a replayed pull's step ids apart from an earlier one's. */
const batchTag = (specs: readonly string[]): string => createHash('sha256').update(specs.join('\n')).digest('hex').slice(0, 8);

/** A runner reports a spec relative to its own directory or to the repository; the planned path is the one that is stored. */
function plannedNameOf(reported: string, planned: ReadonlySet<string>): string {
    if (planned.has(reported)) return reported;
    for (const p of planned) if (p.endsWith(`/${reported}`) || reported.endsWith(`/${p}`)) return p;
    return reported;
}

/** The longest cause stored with an `infra` spec. */
const MAX_INFRA_CAUSE = 300;
const ERROR_LINE = /error|missing|not found|cannot|failed|denied|refused|killed/i;

/**
 * Why a runner reported nothing, in one line: the reason, the exit status and the last line of its log that names an
 * error (else its last line). Every spec of the shard was stored `infra` with nothing more, so a suite that never ran
 * (a Cypress binary the image left out, kr-mono on dev) gave the person nothing to act on.
 */
export function infraCause(reason: string, exitCode: number | undefined, logTail: string | undefined): string {
    const lines = (logTail ?? '').split('\n').map((l) => l.trim()).filter(Boolean);
    const line = [...lines].reverse().find((l) => ERROR_LINE.test(l)) ?? lines.at(-1);
    return `${reason}${exitCode !== undefined ? ` (exit ${exitCode})` : ''}${line ? `: ${line}` : ''}`.slice(0, MAX_INFRA_CAUSE);
}

/** What a command run on a claim produced: the specs the runner reported and those it did not, with why. */
interface Ran {
    done: Map<string, SpecResult>;
    missing: Map<string, 'not_run' | 'infra'>;
    /** Why the runner reported nothing for the `infra` specs: the reason, the exit status and its last error line. */
    cause?: string;
    /** The command was stopped at the timeout it was given (not cancelled, not finished): the cap of the pull, the shard or the deadline. */
    timedOut?: true;
    /** The stop did not end the runner (it outlived TERM and KILL, or the kill was not answered): nothing else may start on this claim. */
    survived?: true;
}

/** The files of one run of a command, as the engine reads them. */
interface Collector {
    phase: SuitePhase;
    shard: number;
    claimId: string;
    /** Added to the command's environment (a baseline's coverage directory). */
    env?: Record<string, string>;
    planned: ReadonlySet<string>;
    done: Map<string, SpecResult>;
    seen: Set<string>;
    reads: number;
    /** Probes of the forwarded ports sent on this command, for their step ids. */
    probes?: number;
    /** Aborted when a forwarded service stops answering: the command is stopped and what it left is `infra`. */
    abort?: AbortController;
    /** Set with the cause when a forwarded service stopped answering while the command ran. */
    forwardDown?: string;
    /** True for a spec another host of the run reported first: its report here is not a second result. */
    skip?: (spec: string) => boolean;
    /** Called at every poll of the command: a shard pulling from the queue renews its lease there. */
    beat?: () => Promise<void>;
}

/** One shard's pull while its command runs. */
interface Pull {
    /** In the order the runner takes them. */
    specs: readonly string[];
    since: number;
    dueMs: number;
    /** What its own host reported. */
    done: Map<string, SpecResult>;
    giveUp: AbortController;
    /** The idle shard that runs what is left of it too; `ended` settles with its command. */
    helper?: { done: Map<string, SpecResult>; giveUp: AbortController; ended: Promise<void> };
}

/** Every spec of a helped pull has a result from one of its two hosts: both commands stop. */
function stopWhenCovered(p: Pull): void {
    if (!p.helper || !p.specs.every((s) => p.done.has(s) || p.helper!.done.has(s))) return;
    p.giveUp.abort();
    p.helper.giveUp.abort();
}

interface ShardRun {
    shard: number;
    planned: string[];
    claimId?: string;
    releaseWhenIdle?: boolean;
    /** This clean shard left the queue to re-run a spec from a different PR host. */
    retrySpec?: string;
    done: Map<string, SpecResult>;
    /** Specs that ended without a result, and why. */
    missing: Map<string, 'not_run' | 'infra'>;
    /** Why the runner reported nothing (Ran.cause), stored with each `infra` spec. */
    cause?: string;
    /** When the shard first asked for its claim, and how long the claim took to turn ready (`SHARD_CLAIM_KEY`). */
    claimAskedAt?: number;
    claimMs?: number;
    /** When the shard's claim turned ready, and when its last result was read: the wall time the stats learn each spec's cost from. */
    startedAt?: number;
    lastResultAt?: number;
    /** When the shard's first results were read, and the durations they reported: the shard's start (`shardStartMs`) is what came before them. */
    firstResultAt?: number;
    firstDurationsMs?: number[];
    /** When the shard took a later pull (its second or more) whose results have not come yet, and what such pulls cost before their first results (`PULL_START_KEY`). */
    pullAt?: number;
    pullStartsMs?: number[];
    /** The claim was refused: its specs stay up for the siblings, and are `infra` if none takes them. */
    blocked?: boolean;
}

interface RunCtx {
    /** How much one pull takes (`pullSize`): the shard's share of the run, in two pulls when a later pull's start is cheap. Absent: the queue's defaults. */
    pull?: { targetMs: number; maxSpecs: number; unknownMs?: number };
    /** First queue request in the short-batch policy, measured on the worker clock. */
    shortBatches?: { firstPullAt?: number; shards: number };
    reserve?: number;
    /** The other idle shards that stay to run the last pulls a second time (`QUEUE_TAIL_HELPERS`). */
    helpers?: Set<number>;
    /** The pull each shard is running now, for the idle shard that may run an overdue one beside it (`helpOverdue`). */
    pulls: Map<number, Pull>;
    earlyRetries: Map<string, Promise<Ran>>;
    knownOnMain?: Map<string, { title: string; signature: string }>;
    pulling?: Set<number>;
    quarantined?: Awaited<ReturnType<PgSuiteQuarantine['quarantinedTests']>>;
    /** The last moment the run waits in the fleet's queue, set by its first host wait: one bound for the whole run, not one per wait. */
    queueUntil?: number;
    req: RuntimeSuiteRequested;
    inputs: SuiteInputs;
    side: 'pr' | 'base';
    sha: string;
    stats: SpecStats;
    shards: Map<number, ShardRun>;
    /** Every claim the run holds, released at the end. */
    claims: string[];
    /** The shards whose demand row is kept alive while the run lives. */
    demandShards: Set<number>;
    lastDemandAt: number;
    /** Specs in the order they finished in the first pass, across shards: what fail fast reads (6.1). */
    finished: Array<{ spec: string; failed: boolean; ignored?: boolean }>;
    /** Specs the environment stop of fail fast left unrun. */
    environmentDown: Set<string>;
    /** Aborted when fail fast stops the first pass: every shard's command is stopped. */
    stop: AbortController;
    /** Aborted when the run's own row is found ended (an operator marked it cancelled by hand): read as a cancel, so the run stops asking for hosts. */
    halted: AbortController;
    /** The specs fail fast left unrun: they are `not_run` and are not given a fresh host either. */
    skipped: Set<string>;
    /** Specs stopped at the recipe's spec cap: `not_run` with the cause `spec_timeout`, and no fresh host. */
    specTimedOut: Set<string>;
    /** Specs a shard left unrun when it hit its time cap: `not_run` with the cause `shard_timeout`. */
    shardCapped: Set<string>;
    /** Time spent waiting for hosts, how the last wait ended, and the signature of a refused claim: what `suite.diagnosis` says. */
    hostWaitMs: number;
    lastHostWait?: { code: string; detail: string };
    refusedClaim?: string;
    /** What the PR run was judged against: the baseline it could use (7.1) and how far main was ahead of the merge base (8.2). */
    judged?: { baselineSha?: string; baseDrift: number };
    /** The merge base's baseline, looked up once before a PR run's first pass: fail fast reads it, and so does the classifier. */
    baselineLookup?: { baseline?: BaselineEvidence; baseDrift: number };
    /** The files each spec exercised, read from its dumps (a baseline with coverage only); a spec whose dumps could not be read is absent. */
    coverage: Map<string, string[]>;
    /** The artifact bytes kept so far, and the chain that keeps shards' reservations in order. */
    artifactBytes: number;
    artifactChain: Promise<void>;
    /** A canary was found in an artifact. */
    leaked: boolean;
    /**
     * The specs of shards whose command has not started (the claim is still booting, or was refused), by the shard that owns them. A
     * shard that finishes early takes a share of them and runs them on the PR build it holds; the late shard then runs what is left.
     */
    pending: Map<string, number>;
    /** Resolved when every spec of a shard was taken by a sibling: its claim is no longer waited for. */
    drained: Map<number, () => void>;
    cleaned: boolean;
    /** The ports each claim's suite container forwards to localhost (the recipe's expose list), and the claims where one was found not answering, with the cause. */
    forwards: Map<string, ForwardTarget[]>;
    forwardDown: Map<string, string>;
    /** The `<claim>|<service>` pairs whose diagnostics were already read: once per claim per service. */
    diagnosed: Set<string>;
    /** The shard each claim of the run serves, and the claims whose workload rows were already attached: once per claim, at its shard's end or at the run's. */
    claimShards: Map<string, number>;
    workloadNoted: Set<string>;
    /** The claims whose suite container has no Kodus forwarder: no pre-shard gate, and the mid-run probe asks only the ports the failing tests hit. */
    direct: Set<string>;
    /** Set when a Run's shard was refused because its PR image is not there ("PR image unavailable: <cause>"): those specs are `not_run`, never retried on a cold host. */
    prImageCause?: string;
    /**
     * CI mode (docs/runtime/e2e-suites.md 10.3a): the shard that builds the PR side, once; the other shards wait for the image it
     * pushes to the image store. Unset outside CI mode, or once that image could not come (`ciBuildEach`): then every shard builds.
     */
    prBuilderShard?: number;
    ciBuildEach?: boolean;
    /** Some host of this run came up: the fleet's queue moves, so a host asked later waits its own queue bound. */
    hadHost?: boolean;
    /** The time the run's hosts were held, summed over hosts (a baseline and a first pass count as `firstPass`). */
    hostMs: { firstPass: number; rerun: number };
}

/** The test's last failed attempt as a signature: what makes two failures "the same". */
const signatureOf = (t: TestResult) => errorSignature([...t.attempts].reverse().find((a) => a.status === 'failed')?.error);

export function reusableMainTest(t: TestResult): boolean {
    // Mochawesome represents pending tests with a skipped attempt.
    const expected = t.status === 'pending' ? 'skipped' : t.status;
    return !t.quarantineIneligible && t.attempts.length === 1 && t.attempts[0].status === expected;
}

export function indexRerun(tests: readonly TestResult[]) {
    const byTitle = new Map<string, TestResult | null>();
    let hook: TestResult | undefined;
    for (const test of tests) {
        byTitle.set(test.title, byTitle.has(test.title) ? null : test);
        if (!hook && test.status === 'failed' && HOOK_TITLE.test(test.title)) hook = test;
    }
    return { byTitle, hook };
}

export function testRerun(title: string, index: ReturnType<typeof indexRerun>, firstSignature?: string): Rerun {
    const test = index.byTitle.get(title);
    if (test === undefined) {
        // A failing hook explains the missing test but cannot inherit its exception.
        const fallback = missingTestRerun(title, index.hook);
        return fallback.result === 'failed' ? { ...fallback, quarantineMismatch: true } : fallback;
    }
    if (!test || (test.status !== 'passed' && test.status !== 'failed'))
        return { result: 'not_run', missingTitle: true };
    if (test.status === 'passed') {
        // A runner can report failed native attempts before the successful retry.
        const retried = test.attempts.some((attempt) => attempt.status === 'failed');
        const mismatch = test.quarantineIneligible ||
            (retried && (!firstSignature || quarantineSignature(test.attempts) !== firstSignature));
        return mismatch ? { result: 'passed', quarantineMismatch: true } : { result: 'passed' };
    }
    return {
        result: 'failed', errorSignature: signatureOf(test), timedOut: false,
        ...(test.quarantineIneligible || !quarantineSignature(test.attempts) ? { quarantineMismatch: true } : {}),
    };
}

/**
 * What a re-run says of a failed test its spec reported without it. The runner names a hook only when it fails, and a failed hook
 * replaces the tests it stops: a failed hook in the re-run is the test failing there (the spec is red before reaching it, dev
 * 2026-12-09: main's `"before each" hook: … for "<test>"` against the PR's `<test>`); with none, a hook from the first pass
 * passed this time, and a test is genuinely missing (`not_run`).
 */
export function missingTestRerun(title: string, hook?: TestResult): Rerun {
    if (hook) return { result: 'failed', errorSignature: signatureOf(hook), timedOut: false };
    return HOOK_TITLE.test(title) ? { result: 'passed' } : { result: 'not_run', missingTitle: true };
}

/** Reasons that are no loss of evidence: a passed spec's files are never kept, and a file of no spec is no spec's. */
const NOT_A_LOSS = new Set(['passed_spec', 'unattributed']);

/** The files left out of each failed spec, counted by reason; the owner of a file is found as the keeper found it. */
export function droppedOf(dropped: ReadonlyArray<{ path: string; reason: string }>, specs: readonly string[]): Map<string, SuiteArtifactsDropped> {
    const bySpec = new Map<string, SuiteArtifactsDropped>();
    for (const d of dropped) {
        if (NOT_A_LOSS.has(d.reason)) continue;
        const spec = artifactOwner(d.path, specs);
        if (!spec) continue;
        const counts = bySpec.get(spec) ?? {};
        counts[d.reason] = (counts[d.reason] ?? 0) + 1;
        bySpec.set(spec, counts);
    }
    return bySpec;
}

export class SuiteEngine {
    constructor(private readonly d: SuiteEngineDeps) {}

    async run(req: RuntimeSuiteRequested, inputs: SuiteInputs): Promise<SuiteOutcome> {
        const { runs, clock } = this.d;
        const created = await runs.create({
            suiteRunId: req.suiteRunId,
            organizationId: req.organizationId,
            environmentId: req.environmentId,
            repositoryId: req.repositoryId,
            mode: req.mode,
            ...(req.prNumber !== undefined ? { prNumber: req.prNumber } : {}),
            ...(req.prSha ? { prSha: req.prSha } : {}),
            ...(req.mergeSha ? { mergeSha: req.mergeSha } : {}),
            ...(req.benchmark ? { benchmark: req.benchmark } : {}),
            ...(req.manualCi ? { manualCi: true } : {}),
            ...(req.mergeBase ? { mergeBase: req.mergeBase } : {}),
            mainSha: req.mainSha,
            requestedAt: new Date(req.requestedAt),
            ...(inputs.selection ? { selection: inputs.selection } : {}),
        });
        if (!created.created) {
            const held = await runs.get(req.organizationId, req.suiteRunId);
            if (held?.finishedAt) return { suiteRunId: req.suiteRunId, state: held.state, replayed: true, firstPass: [] };
        }
        const side = req.mode === 'baseline' ? 'base' : 'pr';
        let ctx: RunCtx | undefined;
        try {
            if (!req.benchmark) await this.d.quarantine?.registerSpecs(req,inputs.specs.map(s => s.path));
            ctx = await this.begin(req, inputs, side);
            return await this.drive(ctx);
        } catch (e) {
            // However the run threw, its row is closed: a person never sees it running for good.
            await settledCleanup(runs.finish(req.organizationId, req.suiteRunId, 'errored', new Date(clock.now()), ctx ? this.machineOf(ctx) : {}), 'suite_run_finish');
            throw e;
        } finally {
            await this.cleanup(req, ctx);
        }
    }

    private async begin(req: RuntimeSuiteRequested, inputs: SuiteInputs, side: 'base' | 'pr'): Promise<RunCtx> {
        const { clock } = this.d;
        return {
            req,
            inputs,
            side,
            sha:
                side === 'base'
                    ? req.mainSha
                    : (req.mergeSha ?? (req.prSha as string)),
            ...(this.d.quarantine
                ? { quarantined: inputs.quarantineSnapshot ?? await this.d.quarantine.quarantinedTests(req) }
                : {}),
            stats: await this.d.stats.read(
                {
                    organizationId: req.organizationId,
                    environmentId: req.environmentId,
                },
                [
                    ...inputs.specs.map((s) => s.path),
                    SHARD_START_KEY,
                    SHARD_CLAIM_KEY,
                    PULL_START_KEY,
                ],
            ),
            shards: new Map(),
            claims: [],
            demandShards: new Set(),
            pulls: new Map(),
            lastDemandAt: clock.now(),
            finished: [],
            environmentDown: new Set(),
            stop: new AbortController(),
            halted: new AbortController(),
            skipped: new Set(),
            specTimedOut: new Set(),
            shardCapped: new Set(),
            hostWaitMs: 0,
            coverage: new Map(),
            artifactBytes: 0,
            artifactChain: Promise.resolve(),
            earlyRetries: new Map(),
            leaked: false,
            pending: new Map(),
            drained: new Map(),
            cleaned: false,
            forwards: new Map(),
            forwardDown: new Map(),
            diagnosed: new Set(),
            claimShards: new Map(),
            workloadNoted: new Set(),
            direct: new Set(),
            hostMs: { firstPass: 0, rerun: 0 },
        };
    }

    private async drive(ctx: RunCtx): Promise<SuiteOutcome> {
        const { req } = ctx;
        if (req.mode !== 'baseline') ctx.baselineLookup = await this.baselineOf(ctx);
        ctx.knownOnMain = await this.failuresMainHas(ctx);
        await this.firstPass(ctx);
        const firstPass = this.firstPassOf(ctx);
        // A canary in an artifact halts the suite: nothing is re-run or judged.
        if (ctx.leaked) return await this.concludeLeaked(ctx, firstPass);
        // Cancelled: what ran is stored as it ran; nothing is re-run or judged.
        if (this.cancelled(ctx)) return await this.concludeCancelled(ctx, firstPass);
        // Only publish a definitive failure here. Missing reports still get the normal recovery pass.
        if (
            req.mode === 'ci' &&
            ctx.inputs.config.ciTests &&
            ctx.inputs.onTestsFailed &&
            this.hasActiveFailure(ctx, firstPass) &&
            firstPass.every((s) => s.result)
        ) {
            await ctx.inputs.onTestsFailed(
                ctx.inputs.specs.map((s) => s.path),
                ctx.quarantined ?? new Map(),
            );
            if (this.cancelled(ctx))
                return await this.concludeCancelled(ctx, firstPass);
        }
        if (req.mode === 'baseline') await this.retryBaselineLoss(ctx, firstPass);
        const classification = req.mode === 'baseline' ? undefined : await this.rerunPhase(ctx, firstPass);
        if (ctx.leaked) return await this.concludeLeaked(ctx, firstPass);
        if (this.cancelled(ctx)) return await this.concludeCancelled(ctx, firstPass);
        return await this.conclude(ctx, firstPass, classification);
    }

    /**
     * A baseline is the whole suite on main: specs the environment lost (a host, a runner, a service that stopped answering) are run
     * once more on a fresh host rather than recorded as an incomplete baseline. What the fresh host loses too stays lost.
     */
    private async retryBaselineLoss(ctx: RunCtx, firstPass: FirstPassSpec[]): Promise<void> {
        const lost = firstPass.filter((s) => (s.status === 'infra' || s.status === 'not_run') && !ctx.skipped.has(s.spec)).map((s) => s.spec);
        if (lost.length === 0 || this.cancelled(ctx)) return;
        const fresh = await this.freshHostPass(ctx, lost);
        if (!fresh) return;
        for (const entry of firstPass) {
            const r = fresh.ran.done.get(entry.spec);
            if (r && (entry.status === 'infra' || entry.status === 'not_run')) Object.assign(entry, { shard: FRESH_HOST_SHARD, status: r.status, result: r });
        }
    }

    /** Runs `work` and adds the time it held a host to the run's machine time: `firstPass` for the shards, `rerun` for everything after. */
    private async held<T>(ctx: RunCtx, kind: 'firstPass' | 'rerun', work: () => Promise<T>): Promise<T> {
        const at = this.d.clock.now();
        try {
            return await work();
        } finally {
            ctx.hostMs[kind] += Math.max(0, this.d.clock.now() - at);
        }
    }

    /** What a run ends with beside its state: the machine time it measured. */
    private machineOf(ctx: RunCtx) {
        return { firstPassMs: Math.round(ctx.hostMs.firstPass), rerunMs: Math.round(ctx.hostMs.rerun) };
    }

    // ---- plan, hosts

    /** The pull queue for this run. A benchmark that asks to reuse the runner runs each host's specs in one runner call instead (the fixed plan). */
    private queueOf(ctx: RunCtx): SuiteEngineDeps['queue'] {
        return ctx.req.benchmark?.reuseRunner ? undefined : this.d.queue;
    }

    private async firstPass(ctx: RunCtx): Promise<void> {
        const { req, inputs } = ctx;
        const queue = this.queueOf(ctx);
        // Never more shards than the account can hold awake at once: a plan past it holds the hosts that came and waits for ones
        // that cannot come until it ends (one 32 GB agent37 account fits one host). A smaller plan runs, longer.
        // Nor more than its organization's fair share of the pool while other orgs ask for it: two suites of one org once planned every host
        // for an hour, and other orgs' Runs ended in `capacity`. Alone on the pool, the share is the whole pool.
        const ceiling = async (read: (() => Promise<number | undefined>) | undefined) => (await read?.().catch((e: unknown) => { degrade('suite_demand', e); return undefined; })) ?? Number.MAX_SAFE_INTEGER;
        const headroom = Math.min((await this.d.headroom?.()) ?? Number.MAX_SAFE_INTEGER, await ceiling(this.d.demand.maxHosts?.bind(this.d.demand)), await ceiling(this.d.demand.fairShare?.bind(this.d.demand)));
        // The stored times are the wall time a spec costs a shard after the runner started; the start itself is stored once per shard (SHARD_START_KEY, see `wallObservations`).
        const timeLeftMs = inputs.deadlineAt !== undefined ? inputs.deadlineAt - clockNow(this.d) : undefined;
        const totalMs = estimateTotalMs(inputs.specs, ctx.stats);
        const wanted = shardCount({
            totalMs,
            maxShards: inputs.config.maxShards,
            headroom,
            specCount: inputs.specs.length,
            targetShardMs: shardTargetMs({ shardTimeoutMs: inputs.config.shardTimeoutMs, ...(timeLeftMs !== undefined ? { timeLeftMs } : {}) }),
            ...(ctx.stats[SHARD_START_KEY] ? { startMs: ctx.stats[SHARD_START_KEY].p50Ms } : {}),
            ...(ctx.stats[SHARD_CLAIM_KEY] ? { claimMs: ctx.stats[SHARD_CLAIM_KEY].p50Ms } : {}),
            ...longestOf(estimateDurations(inputs.specs, ctx.stats)),
        });
        // Allow for the initial Cypress start on top of one minute of spec work per extra host.
        // Grow only a measured Cypress CI plan. Never shrink an existing plan or exceed its limits.
        const pullStartMs = ctx.stats[PULL_START_KEY]?.p50Ms;
        // A recipe that names its batch keeps it: the short batches are the deployment's own sizing, not the customer's.
        const short = this.d.shortCypressBatches && req.mode === 'ci' && runnerCapabilities(inputs.config.runner).shortBatches && !inputs.config.batch
            && queue && ctx.stats[SHARD_START_KEY] && totalMs !== undefined && totalMs >= 6 * QUEUE_MIN_PULL_MS
            && pullStartMs !== undefined && pullStartMs <= QUEUE_MIN_PULL_MS / 2;
        const target = short ? Math.max(wanted, Math.min(SHORT_BATCH_MAX_HOSTS, inputs.config.maxShards, inputs.specs.length, Math.ceil(totalMs / SHORT_BATCH_HOST_WORK_MS))) : wanted;
        let asked = hostsToAsk(target, headroom);
        if (short) {
            ctx.pull = { targetMs: QUEUE_MIN_PULL_MS, maxSpecs: QUEUE_BATCH_MAX_SPECS };
            ctx.shortBatches = { shards: asked };
        } else if (queue && ctx.stats[SHARD_START_KEY] && !this.collectsCoverage(ctx)) {
            const entries = queueEntries({ specs: inputs.specs, stats: ctx.stats, failedBefore: inputs.order?.failedBefore ?? [], diffCoverage: inputs.order?.diffCoverage ?? {} });
            const plan = queuePlan(entries, asked, totalMs, pullStartMs, inputs.config.batch);
            asked = plan.shards;
            ctx.pull = plan.pull;
        } else if (queue && inputs.config.batch) {
            // Nothing measured yet: the recipe's batch over the queue's defaults (coverage still pulls one spec at a time).
            ctx.pull = withBatchOverride({ targetMs: QUEUE_BATCH_TARGET_MS, maxSpecs: QUEUE_BATCH_MAX_SPECS }, inputs.config.batch);
        }
        const shards = Array.from({ length: asked }, (_, i) => i);
        const first = balanceSpecs(inputs.specs, ctx.stats, asked);
        await this.d.runs.savePlan(req.organizationId, req.suiteRunId, first.bins.map((b, i) => ({ shard: i, specs: b.specs })));
        await this.requestDemand(ctx, shards);
        // Asked again while the hosts come: a demand row lasts 120 s, and a host that registers after it lapsed is ended
        // as served the moment it is ready. Narrowed to the hosts that came once the wait ends.
        ctx.demandShards = new Set(shards);

        // With the queue a shard starts as soon as its own host is up, and the others join as theirs come (joinLate): waiting for
        // every asked host held the ones that came idle. Two suites of one environment asked 20 hosts each of an account that holds
        // 25 awake, and the first held 19 hosts idle for 8 minutes waiting for its 20th (dev 2026-12-09, suite 45daffa0).
        const ready = await this.waitForHosts(ctx, shards, false, undefined, queue ? 'any' : 'all');
        // CI mode: the first shard whose host came builds the PR side; the others wait for its image (10.3a).
        if (req.mode === 'ci' && this.d.sharedPrImage === true && ready.length > 1) ctx.prBuilderShard = Math.min(...ready);
        // With the queue the shards that came pull what they can run; the plan below is only an estimate that the run's record rewrites to who ran what.
        const plan = ready.length === 0 ? [] : queue ? ready.map((shard) => ({ shard, specs: [] as string[] })) : spreadOnto(inputs.specs, ctx.stats, ready);
        if (plan.length > 0 && ready.length !== asked) await this.d.runs.savePlan(req.organizationId, req.suiteRunId, [...plan, ...shards.filter((s) => !ready.includes(s)).map((shard) => ({ shard, specs: [] as string[] }))]);
        // No host came at all: every spec is infra, on shard 0, for the fresh-host retry.
        const runs: ShardRun[] = (plan.length === 0 ? [{ shard: 0, specs: inputs.specs.map((s) => s.path) }] : plan).map((p) => ({ shard: p.shard, planned: p.specs, done: new Map(), missing: new Map() }));
        for (const r of runs) ctx.shards.set(r.shard, r);
        // With the queue a shard whose host comes after the wait still joins: its demand stays asked while specs are queued.
        const late = plan.length > 0 && queue ? shards.filter((s) => !ready.includes(s)) : [];
        ctx.demandShards = new Set(plan.length === 0 ? [] : [...ready, ...late]);
        if (plan.length === 0) {
            for (const p of runs[0].planned) runs[0].missing.set(p, 'infra');
            await this.recordNoHost(ctx);
        } else if (queue) {
            await this.runQueued(ctx, runs, late);
        } else {
            for (const r of runs) for (const spec of r.planned) ctx.pending.set(spec, r.shard);
            await Promise.all(runs.map(async (r) => {
                await this.held(ctx, 'firstPass', async () => {
                    await this.driveShard(ctx, r);
                    await this.keepArtifacts(ctx, r);
                });
            }));
        }
        // What no shard took: a shard whose claim was refused leaves its specs `infra` (the fresh host retries them), the rest `not_run`.
        for (const [spec, owner] of ctx.pending) {
            const shard = ctx.shards.get(owner);
            if (shard && !shard.missing.has(spec)) shard.missing.set(spec, shard.blocked && !ctx.prImageCause ? 'infra' : 'not_run');
        }
        ctx.pending.clear();
        // No PR image: a cold host would rebuild the PR the Run already built, so nothing is retried on a fresh host (fail fast's rule).
        if (ctx.prImageCause) for (const shard of ctx.shards.values()) for (const spec of shard.missing.keys()) ctx.skipped.add(spec);
        await this.recordMissing(ctx);
    }

    /**
     * The artifacts of the shard's failed specs (7, D8), read while the shard's claim is still held and before a re-run can
     * overwrite them: a PR run only, and only when the recipe names the directories. Shards take the budget in turn. A keeper that
     * fails loses the artifacts, never the result. A canary found stops every shard's command and ends the run (13).
     */
    private keepArtifacts(ctx: RunCtx, shard: ShardRun): Promise<void> {
        if (this.usesCredentials(ctx)) return Promise.resolve();
        const keeper = this.d.artifacts;
        const dirs = ctx.inputs.config.artifacts ?? [];
        const failed = [...shard.done].filter(([, r]) => r.status === 'failed').map(([spec]) => spec);
        if (!keeper || dirs.length === 0 || ctx.req.mode === 'baseline' || ctx.req.mode === 'shadow' || !shard.claimId || failed.length === 0) return Promise.resolve();
        const claimId = shard.claimId;
        const turn = ctx.artifactChain.then(async () => {
            const remaining = (ctx.inputs.artifactBudgetBytes ?? SUITE_ARTIFACT_BUDGET_BYTES) - ctx.artifactBytes;
            const kept = await settled(
                keeper.keep({
                    organizationId: ctx.req.organizationId,
                    suiteRunId: ctx.req.suiteRunId,
                    side: ctx.side,
                    shard: shard.shard,
                    claimId,
                    ...(ctx.inputs.config.cwd ? { cwd: ctx.inputs.config.cwd } : {}),
                    dirs,
                    specs: shard.planned,
                    failed,
                    remainingBytes: Math.max(0, remaining),
                    ...(ctx.inputs.canaries?.length ? { canaries: ctx.inputs.canaries } : {}),
                }),
                'suite_artifacts',
                { claimId },
            );
            if (!kept) return;
            ctx.artifactBytes += kept.keptBytes;
            const bySpec = new Map<string, Array<{ name: string; key: string; contentType: string; bytes: number }>>();
            for (const a of kept.artifacts) bySpec.set(a.spec, [...(bySpec.get(a.spec) ?? []), { name: a.name, key: a.key, contentType: a.contentType, bytes: a.bytes }]);
            // What was left out of a failed spec, by reason: the page says so instead of showing a spec with fewer files than it left.
            const droppedBySpec = droppedOf(kept.dropped, shard.planned);
            const specs = new Set([...bySpec.keys(), ...droppedBySpec.keys()]);
            if (specs.size > 0) {
                const rows = [...specs].map((spec) => ({ spec, artifacts: bySpec.get(spec) ?? [], ...(droppedBySpec.has(spec) ? { dropped: droppedBySpec.get(spec)! } : {}) }));
                await settled(this.d.runs.recordArtifacts(ctx.req.organizationId, ctx.req.suiteRunId, { phase: 'shard', shard: shard.shard }, rows), 'suite_artifacts', { claimId });
            }
            if (kept.leaked) {
                ctx.leaked = true;
                ctx.stop.abort();
            }
        });
        // The chain only orders the turns; a turn's failure reaches the shard that awaits `turn`.
        ctx.artifactChain = observed(turn).then(() => undefined);
        return turn;
    }

    /** True (and the run halted) when the run's own row has ended while the run still lives: someone closed it from outside the engine. A read that fails says nothing. */
    private async rowEnded(ctx: RunCtx): Promise<boolean> {
        const row = await this.d.runs.get(ctx.req.organizationId, ctx.req.suiteRunId).catch((e: unknown) => { degrade('suite_demand', e); return undefined; });
        if (!row || !row.finishedAt) return false;
        ctx.halted.abort();
        this.d.log?.({ msg: 'suite.row_ended_by_hand', suiteRunId: ctx.req.suiteRunId, 'kodus.organization.id': ctx.req.organizationId, state: row.state });
        return true;
    }

    private async requestDemand(ctx: RunCtx, shards: readonly number[]): Promise<void> {
        await this.d.demand.request({ organizationId: ctx.req.organizationId, environmentId: ctx.req.environmentId, suiteRunId: ctx.req.suiteRunId, shards });
        ctx.lastDemandAt = this.d.clock.now();
    }

    private async keepDemand(ctx: RunCtx): Promise<void> {
        if (this.d.clock.now() - ctx.lastDemandAt < DEMAND_REFRESH_MS || ctx.demandShards.size === 0 || this.cancelled(ctx)) return;
        // Taken before the call: shards waiting side by side ask once per pace, not once each.
        ctx.lastDemandAt = this.d.clock.now();
        // A row ended by hand is a cancel: the demand is not asked for again, and the run winds down as a cancelled one.
        if (await this.rowEnded(ctx)) return;
        await this.requestDemand(ctx, [...ctx.demandShards]);
    }

    /**
     * Asks for the run's hosts again at the refresh pace until the returned stop is called: around a shard's acquire, which the
     * hub may hold for the whole PR build (dev 2026-11-30: held 29 minutes, the demand lapsed after 2 and the fleet ended the
     * hosts as served). keepDemand itself skips a call that comes before the pace.
     */
    private keepDemandWhileWaiting(ctx: RunCtx): () => void {
        return (this.d.ticker ?? intervalTicker)(DEMAND_REFRESH_MS, () => void settled(this.keepDemand(ctx), 'suite_demand'));
    }

    /**
     * A bounded line at the log pace for as long as a shard waits for its claim (the hub holds the acquire while the host boots or
     * the PR image builds): the run, the shard, the acquire's key and how long it has waited. Stopped by the returned function.
     */
    private logClaimWaiting(ctx: RunCtx, shard: number, idempotencyKey: string): () => void {
        const since = this.d.clock.now();
        const claimId = claimIdFor(ctx.req.organizationId, idempotencyKey);
        return (this.d.ticker ?? intervalTicker)(CLAIM_WAIT_LOG_MS, () => this.d.log?.({ msg: 'suite.claim_waiting', suiteRunId: ctx.req.suiteRunId, 'kodus.organization.id': ctx.req.organizationId, shard, idempotencyKey, claimId, waitedMs: this.d.clock.now() - since }));
    }

    private watchClaimWait(ctx: RunCtx, shard: number, idempotencyKey: string): () => void {
        const stopDemand = this.keepDemandWhileWaiting(ctx);
        const stopLog = this.logClaimWaiting(ctx, shard, idempotencyKey);
        return () => {
            stopDemand();
            stopLog();
        };
    }

    /** The shards whose host is up; waits until each asked shard is up or failed, or the wait runs out. */
    private async waitForHosts(ctx: RunCtx, asked: readonly number[], own = false, giveUp?: AbortSignal, until: 'all' | 'any' = 'all'): Promise<number[]> {
        const started = this.d.clock.now();
        const ready = await this.waitForHostsInner(ctx, asked, own, giveUp, until);
        ctx.hostWaitMs += Math.max(0, this.d.clock.now() - started);
        return ready;
    }

    /**
     * `own`: a host asked after the first pass (the fresh host, main's) waits in the fleet's queue from when it is asked, not
     * against the first pass's bound: that bound had passed by the re-runs of a long suite, so main's host was given up on before
     * its first status read and every failure stayed unconfirmed (dev 2026-12-08, suite 3c025dc4).
     */
    private async waitForHostsInner(ctx: RunCtx, asked: readonly number[], own = false, giveUp?: AbortSignal, until: 'all' | 'any' = 'all'): Promise<number[]> {
        const { clock } = this.d;
        // A queue that never gave the run any host is not waited out a second time by a later host.
        const hard = ctx.inputs.deadlineAt ?? (own && ctx.hadHost ? clock.now() + QUEUE_WAIT_MS : (ctx.queueUntil ??= clock.now() + QUEUE_WAIT_MS));
        let deadline = Math.min(clock.now() + HOST_WAIT_MS, hard);
        for (;;) {
            const status = await this.d.demand.status();
            const state = (s: number) => status.find((h) => h.shard === s)?.state ?? 'starting';
            if (this.cancelled(ctx)) {
                ctx.lastHostWait = { code: 'cancelled', detail: 'the run was cancelled while it waited for a host' };
                return [];
            }
            if (giveUp?.aborted) return [];
            const waiting = asked.filter((s) => waitingHost(state(s)));
            // Every shard still waiting is in the fleet's queue: the host wait has not begun, so it restarts from now.
            if (waiting.length > 0 && waiting.every((s) => state(s) === 'queued')) deadline = Math.min(Math.max(deadline, clock.now() + HOST_WAIT_MS), hard);
            if (waiting.length === 0 || clock.now() >= deadline || (until === 'any' && asked.some((s) => state(s) === 'ready'))) {
                const ready = asked.filter((s) => state(s) === 'ready');
                if (ready.length > 0) ctx.hadHost = true;
                if (ready.length === 0) ctx.lastHostWait = noHostCause(asked.map((s) => status.find((h) => h.shard === s)), waiting.length > 0);
                return ready;
            }
            await clock.sleep(HOST_POLL_MS);
            await this.keepDemand(ctx);
        }
    }

    /** One more host beside the plan's (the fresh host, main's): its demand row, its wait, its claim. Undefined when it did not come or was blocked. */
    private async extraHost(ctx: RunCtx, shard: number, side: 'pr' | 'base', sha: string, attempt: number, bound?: { until: number; giveUp: AbortSignal }): Promise<string | undefined> {
        const { req } = ctx;
        ctx.demandShards.add(shard);
        await this.requestDemand(ctx, [shard]);
        if (!(await this.waitForHosts(ctx, [shard], true, bound?.giveUp)).includes(shard) || this.cancelled(ctx) || bound?.giveUp.aborted) return undefined;
        const stopKeeping = this.watchClaimWait(ctx, shard, `suite:${req.suiteRunId}:${shard}:${attempt}`);
        const acquiring = acquireSuiteClaim(this.d.env, {
            organizationId: req.organizationId,
            environmentId: req.environmentId,
            runId: req.suiteRunId,
            ref: { side, sha },
            consumer: 'suite',
            idempotencyKey: `suite:${req.suiteRunId}:${shard}:${attempt}`,
            suiteRunId: req.suiteRunId,
            shard,
            ...this.prImageAsk(ctx, side),
        }, this.d.clock, Math.min(this.claimDeadline(ctx, this.awaitsPrImage(ctx, side)), bound?.until ?? Infinity));
        // A cancel (or the caller giving up) does not wait for the hub's answer (the PR build may hold it for the whole deadline): released when it comes.
        const cancel = this.cancelWait(ctx, bound?.giveUp);
        const claim = await Promise.race([acquiring, cancel.cancelled]).finally(() => {
            cancel.stop();
            stopKeeping();
        });
        if (claim === 'cancelled') {
            void settledCleanup(acquiring.then((c) => this.adopt(ctx, c, false)), 'suite_cleanup');
            return undefined;
        }
        if (isBlocked(claim)) return undefined;
        ctx.claims.push(claim.claimId);
        ctx.claimShards.set(claim.claimId, shard);
        this.noteForwards(ctx, claim);
        return claim.claimId;
    }

    /**
     * How long a shard's claim may wait: for room on its host, the host wait, never past the suite's deadline. A Run's PR-side shard
     * also waits for the PR image its Run's PR side is still building (the hub holds the acquire for it), so it is bounded by the
     * suite's deadline alone while one is awaited (the hub gets the same deadline, `prImageDeadlineAt`, and stops its own wait there or
     * as soon as the image cannot come): a build of 12 minutes is not a host that never came. One rule, no fixed cap of its own.
     */
    private claimDeadline(ctx: RunCtx, awaitingImage = false): number {
        const now = this.d.clock.now();
        return awaitingImage && ctx.inputs.deadlineAt !== undefined ? ctx.inputs.deadlineAt : Math.min(now + HOST_WAIT_MS, ctx.inputs.deadlineAt ?? Infinity);
    }

    /** The PR image wait a shard's acquire asks of the hub: the suite's deadline, so the hub waits as long as the suite lives. */
    private prImageAsk(ctx: RunCtx, side: 'pr' | 'base', shard?: number): { awaitPrImage: true; prImageDeadlineAt?: number; prImageNoBuilderMs?: number } | Record<string, never> {
        if (!this.awaitsPrImage(ctx, side, shard)) return {};
        return {
            awaitPrImage: true,
            ...(ctx.inputs.deadlineAt !== undefined ? { prImageDeadlineAt: ctx.inputs.deadlineAt } : {}),
            // CI mode: the builder is a sibling asked at the same moment; no image row after this means it never started (Run mode's
            // PR side may still be waiting for its own host, so it keeps the deadline).
            ...(ctx.req.mode === 'ci' ? { prImageNoBuilderMs: CI_PR_IMAGE_NO_BUILDER_MS } : {}),
        };
    }

    /**
     * A Run's PR-side shard takes the PR image its Run's PR side publishes, and never builds the PR itself. In CI mode one shard
     * builds the PR side and the others take its image; a host with no image store builds anyway (the hub grants no wait).
     */
    private awaitsPrImage(ctx: RunCtx, side: 'pr' | 'base', shard?: number): boolean {
        if (side !== 'pr') return false;
        if (ctx.req.mode === 'run') return true;
        return ctx.req.mode === 'ci' && shard !== undefined && ctx.prBuilderShard !== undefined && shard !== ctx.prBuilderShard && !ctx.ciBuildEach;
    }

    /** CI mode's builder shard (10.3a): it pushes the PR image the other shards await; once every shard builds, nobody waits for it. */
    private buildsPrImage(ctx: RunCtx, side: 'pr' | 'base', shard: number): boolean {
        return ctx.req.mode === 'ci' && side === 'pr' && ctx.prBuilderShard === shard && !ctx.ciBuildEach;
    }

    // ---- one shard

    private async driveShard(ctx: RunCtx, shard: ShardRun): Promise<void> {
        const { req } = ctx;
        const queued = !!this.queueOf(ctx);
        for (const s of shard.planned) {
            if (!SPEC_SAFE.test(s)) {
                shard.missing.set(s, 'not_run');
                ctx.pending.delete(s);
            }
        }
        if (!queued && shard.planned.every((s) => !SPEC_SAFE.test(s))) return;
        // Fail fast stopped the first pass before this shard got its host: no claim, nothing runs.
        if (ctx.stop.signal.aborted || this.cancelled(ctx)) {
            for (const s of shard.planned) if (SPEC_SAFE.test(s)) shard.missing.set(s, 'not_run');
            for (const s of shard.planned) ctx.pending.delete(s);
            return;
        }
        // The shard's host is bound to the shard (`suite:<org>/<run>/<shard>`), not to the key: a retry under a new key lands on the same host.
        const baseKey = `suite:${req.suiteRunId}:${shard.shard}`;
        let claim: Claim | Blocked | 'drained' | 'cancelled';
        let lastKey: string | undefined;
        shard.claimAskedAt ??= this.d.clock.now();
        for (let attempt = 0; ; attempt++) {
            const idempotencyKey = attempt === 0 ? baseKey : `${baseKey}:${attempt}`;
            lastKey = idempotencyKey;
            const awaitedBuilder = req.mode === 'ci' && this.awaitsPrImage(ctx, ctx.side, shard.shard);
            const acquiring = acquireSuiteClaim(this.d.env, {
                organizationId: req.organizationId,
                environmentId: req.environmentId,
                runId: req.suiteRunId,
                ref: { side: ctx.side, sha: ctx.sha },
                consumer: 'suite',
                idempotencyKey,
                suiteRunId: req.suiteRunId,
                shard: shard.shard,
                ...this.prImageAsk(ctx, ctx.side, shard.shard),
                ...(this.buildsPrImage(ctx, ctx.side, shard.shard) ? { buildsPrImage: true } : {}),
                // A bot's PR side runs as a fork's: no org secret, no approved egress host.
                ...(ctx.side === 'pr' && req.prAuthorIsBot === true ? { forkPullRequest: true } : {}),
            }, this.d.clock, this.claimDeadline(ctx, this.awaitsPrImage(ctx, ctx.side, shard.shard)));
            // A claim that boots for long (the PR build on its host) is not waited for once siblings have taken all of its specs.
            const drained = new Promise<'drained'>((resolve) => ctx.drained.set(shard.shard, () => resolve('drained')));
            // A cancel (the Run ended, a newer push, the row closed by hand) is not waited out either: the hub may hold the acquire
            // for the whole PR build, and the run ends only once every shard has, so its siblings' claims stayed taken meanwhile.
            const cancel = this.cancelWait(ctx);
            const stopKeeping = this.watchClaimWait(ctx, shard.shard, idempotencyKey);
            claim = await Promise.race([acquiring, drained, cancel.cancelled]).finally(() => {
                cancel.stop();
                stopKeeping();
            });
            if (claim === 'cancelled') {
                // It still comes up some day: released the moment it does. Its specs were not run.
                void settledCleanup(acquiring.then((c) => this.adopt(ctx, c, false)), 'suite_cleanup');
                for (const s of shard.planned) if (SPEC_SAFE.test(s)) shard.missing.set(s, 'not_run');
                for (const s of shard.planned) ctx.pending.delete(s);
                await this.markShard(ctx, shard.shard, 'finished');
                return;
            }
            if (claim === 'drained') {
                // It still comes up some day: released the moment it does.
                void settledCleanup(acquiring.then((c) => this.adopt(ctx, c, false)), 'suite_cleanup');
                // Nothing is left for it: its row is done, so the stuck detector never reads it as a shard still waiting.
                await this.markShard(ctx, shard.shard, 'finished');
                return;
            }
            // A boot that failed on the platform's side is asked again once, on the shard's own host: the failed claim is released first
            // so its host serves the retry. The new key is a new claim: the hub may answer the old key with the failed claim it recorded.
            // CI mode: the builder's image did not come. This shard builds the PR itself, and so does every shard after it.
            if (isBlocked(claim) && awaitedBuilder && prImageUnavailableMessage(claim) && !ctx.stop.signal.aborted && !this.cancelled(ctx)) {
                ctx.ciBuildEach = true;
                this.d.log?.({ msg: 'suite.ci_pr_image_fallback', suiteRunId: req.suiteRunId, shard: shard.shard, cause: prImageUnavailableMessage(claim) });
                await settledCleanup(this.d.env.release(claim.held?.claimId ?? claimIdFor(req.organizationId, idempotencyKey)), 'suite_cleanup');
                continue;
            }
            if (!isBlocked(claim) || attempt >= SHARD_BOOT_RETRIES || !isRetriableBoot(claim) || ctx.stop.signal.aborted || this.cancelled(ctx) || ctx.prImageCause) break;
            const failedId = claim.held?.claimId ?? claimIdFor(req.organizationId, idempotencyKey);
            this.d.log?.({ msg: 'suite.shard_boot_retry', suiteRunId: req.suiteRunId, shard: shard.shard, attempt: attempt + 1, signature: claim.blockers[0]?.signature });
            await settledCleanup(this.d.env.release(failedId), 'suite_cleanup', { claimId: failedId });
        }
        if (isBlocked(claim)) {
            // Its specs stay up for the siblings that are still running; what nobody takes is `infra` at the end of the pass.
            shard.blocked = true;
            await this.recordBlocker(ctx, shard, claim, lastKey ?? baseKey);
            ctx.prImageCause ??= prImageUnavailableMessage(claim);
            // The shard gave up: its host is no longer asked for (keepDemand would hold it idle until the run ends).
            ctx.demandShards.delete(shard.shard);
            return;
        }
        this.adopt(ctx, claim, true);
        this.noteForwards(ctx, claim);
        shard.claimId = claim.claimId;
        ctx.claimShards.set(claim.claimId, shard.shard);
        shard.startedAt = this.d.clock.now();
        shard.claimMs = shard.startedAt - (shard.claimAskedAt ?? shard.startedAt);
        // What a sibling took while the claim booted is theirs; the rest is this shard's from now on.
        for (const s of shard.planned) ctx.pending.delete(s);
        const runnable = shard.planned.filter((s) => SPEC_SAFE.test(s));
        // The claim is ready (the app is up on the host): from here to the end is the shard's own time, as the page shows it.
        await this.markShard(ctx, shard.shard, 'running');
        try {
            if (queued) {
                (ctx.pulling ??= new Set()).add(shard.shard);
                try {
                    await this.pullLoop(ctx, shard, claim.claimId);
                } finally {
                    ctx.pulling.delete(shard.shard);
                    // Its place among the helpers goes to the next shard that runs out of specs.
                    ctx.helpers?.delete(shard.shard);
                    if (ctx.reserve === shard.shard) delete ctx.reserve;
                }
            } else {
                if (runnable.length > 0) await this.runShard(ctx, shard, claim.claimId, runnable);
                await this.stealPending(ctx, shard, claim.claimId);
            }
        } finally {
            // A shard that ends with claims it did not finish (an error, a lost host) gives them back at once instead of after the lease.
            if (queued) await settledCleanup(this.d.queue!.release(req.organizationId, req.suiteRunId, shard.shard, new Date(this.d.clock.now())), 'suite_queue');
            await settledCleanup(this.recordWorkload(ctx, shard.shard, shard.claimId!), 'suite_workload_states', { claimId: shard.claimId! });
            await this.markShard(ctx, shard.shard, 'finished');
            // Baselines retry missing work on a fresh host, never on this claim.
            if (shard.releaseWhenIdle || req.mode === 'baseline') {
                this.freeShardHost(ctx, shard.shard);
                delete shard.claimId;
                if (this.d.demand.endShard) await settledCleanup(this.d.demand.endShard(shard.shard), 'suite_cleanup');
            }
        }
    }

    /** No host came: the wait that ended and why, on shard 0's blocker and in one log line, so the run carries the cause. A failed write degrades. */
    private async recordNoHost(ctx: RunCtx): Promise<void> {
        const cause = ctx.lastHostWait ?? { code: 'host_missing', detail: 'no host came' };
        this.d.log?.({ msg: 'suite.no_host', suiteRunId: ctx.req.suiteRunId, 'kodus.organization.id': ctx.req.organizationId, code: cause.code, waitedMs: ctx.hostWaitMs });
        if (this.d.runs.recordShardBlocker === undefined) return;
        await settled(this.d.runs.recordShardBlocker(ctx.req.organizationId, ctx.req.suiteRunId, 0, { kind: 'host', signature: cause.code, message: cause.detail }), 'suite_shard_blocker');
    }

    /**
     * Names why a shard's claim was refused: one structured line and the blocker on the shard's row, in the same safe projection a Run's
     * boot failure uses (the catalog's kind, signature and title, redacted), never the cell's raw message. A failed write degrades.
     */
    private async recordBlocker(ctx: RunCtx, shard: ShardRun, claim: Blocked, idempotencyKey: string): Promise<void> {
        const first = claim.blockers[0];
        const claimId = claim.held?.claimId ?? claimIdFor(ctx.req.organizationId, idempotencyKey);
        const canaries = [...(ctx.inputs.canaries ?? [])];
        const clean = (text: string) => redactCanaries(redactPatterns(text).text, canaries);
        const blocker = shardBlockerOf(first, clean);
        ctx.refusedClaim = blocker.signature;
        this.d.log?.({ msg: 'suite.shard_blocked', suiteRunId: ctx.req.suiteRunId, 'kodus.organization.id': ctx.req.organizationId, shard: shard.shard, claimId, kind: blocker.kind, signature: blocker.signature, message: blocker.message });
        if (this.d.runs.recordShardBlocker === undefined) return;
        await settled(this.d.runs.recordShardBlocker(ctx.req.organizationId, ctx.req.suiteRunId, shard.shard, blocker), 'suite_shard_blocker', { claimId });
    }

    /** The ports the claim's suite container forwards to localhost: the recipe's expose list, which the forwarder was written from. */
    private noteForwards(ctx: RunCtx, claim: Claim): void {
        const targets = forwardTargetsOf(claim.manifest.expose, ctx.inputs.config.service);
        if (targets.length > 0) ctx.forwards.set(claim.claimId, targets);
    }

    /** A claim that came up: held (and released at the end), or, after the run ended or when it is not wanted, released now. */
    private adopt(ctx: RunCtx, claim: Claim | Blocked, wanted: boolean): void {
        if (isBlocked(claim)) return;
        if (wanted && !ctx.cleaned) ctx.claims.push(claim.claimId);
        else void settledCleanup(this.d.env.release(claim.claimId), 'suite_cleanup', { claimId: claim.claimId });
    }

    // ---- the dynamic queue (section 6)

    /**
     * The first pass with the queue: every spec goes in once, longest first (red before and covering the diff first), and each shard
     * that has a host pulls the next ones until it is empty. What nobody finished is reported where it belongs: a spec nobody took is
     * `not_run` (`infra` when no shard got its claim), one a lost shard held past its attempts is `infra` for the fresh host.
     */
    private async runQueued(ctx: RunCtx, runs: readonly ShardRun[], late: readonly number[] = []): Promise<void> {
        const { req, inputs } = ctx;
        const q = this.d.queue!;
        const safe = inputs.specs.filter((s) => SPEC_SAFE.test(s.path));
        for (const s of inputs.specs) {
            if (SPEC_SAFE.test(s.path)) continue;
            runs[0].planned.push(s.path);
            runs[0].missing.set(s.path, 'not_run');
        }
        await q.seed(req.organizationId, req.suiteRunId, queueEntries({ specs: safe, stats: ctx.stats, failedBefore: inputs.order?.failedBefore ?? [], diffCoverage: inputs.order?.diffCoverage ?? {} }));
        await Promise.all([
            ...runs.map((r) => this.queuedShard(ctx, r)),
            ...late.map((shard) => this.joinLate(ctx, shard)),
        ]);
        const allBlocked = runs.every((r) => r.blocked);
        // A spec nobody ever held (no shard could start) is recorded on the shard the balance gives it, not on shard 0: the stored plan
        // keeps the spread the run asked for, by the stored durations, else by size, the same rule a fixed plan follows.
        const balanced = new Map(spreadOnto(inputs.specs, ctx.stats, runs.map((r) => r.shard)).flatMap((p) => p.specs.map((spec) => [spec, p.shard] as const)));
        for (const l of await q.leftovers(req.organizationId, req.suiteRunId)) {
            const owner = (l.claimedBy !== undefined ? ctx.shards.get(l.claimedBy) : undefined) ?? ctx.shards.get(balanced.get(l.spec) ?? -1) ?? runs[0];
            if (!owner.planned.includes(l.spec)) owner.planned.push(l.spec);
            owner.missing.set(l.spec, l.state === 'queued' ? (allBlocked && !ctx.prImageCause ? 'infra' : 'not_run') : 'infra');
        }
        await this.adoptStored(ctx, runs);
        await this.d.runs.savePlan(req.organizationId, req.suiteRunId, [...ctx.shards.values()].map((s) => ({ shard: s.shard, specs: s.planned })));
    }

    /**
     * A shard whose host was not up when the host wait ended: it keeps watching its host while specs are still queued, and once the
     * host is up it pulls from the queue like the others. Dropped (its demand no longer asked) when the queue has nothing left to
     * hand out, its host failed, or the run stopped. The provider made 4 of 6 shard hosts 11 to 15 minutes after they were asked,
     * past the 10-minute wait, and each was destroyed on arrival while 2 shards ran 74 specs (dev 2026-12-08, suite cea68aca).
     */
    private async joinLate(ctx: RunCtx, shard: number): Promise<void> {
        const { req } = ctx;
        const clock = this.d.clock;
        try {
            for (;;) {
                if (ctx.stop.signal.aborted || this.cancelled(ctx) || ctx.leaked) return;
                if ((ctx.inputs.deadlineAt ?? Infinity) <= clock.now()) return;
                if ((await this.d.queue!.counts(req.organizationId, req.suiteRunId)).queued === 0) return;
                const state = (await this.d.demand.status()).find((h) => h.shard === shard)?.state;
                if (state === 'ready') {
                    const run: ShardRun = { shard, planned: [], done: new Map(), missing: new Map() };
                    ctx.shards.set(shard, run);
                    this.d.log?.({ msg: 'suite.shard_joined_late', suiteRunId: req.suiteRunId, 'kodus.organization.id': req.organizationId, shard });
                    await this.queuedShard(ctx, run);
                    return;
                }
                if (state !== undefined && !waitingHost(state)) return;
                await clock.sleep(HOST_POLL_MS);
                await this.keepDemand(ctx);
            }
        } finally {
            if (!ctx.shards.has(shard)) ctx.demandShards.delete(shard);
        }
    }

    /**
     * A workflow step that ran again after a crash finds its queue part done: the specs an earlier attempt finished are not pulled
     * again, so their stored results are read back into the shard that ran them, and the run judges the whole suite, not the rest.
     */
    private async adoptStored(ctx: RunCtx, runs: readonly ShardRun[]): Promise<void> {
        const seen = new Set([...ctx.shards.values()].flatMap((s) => s.planned));
        if (ctx.inputs.specs.every((s) => seen.has(s.path)) || !this.d.runs.results) return;
        const stored = (await this.d.runs.results(ctx.req.organizationId, ctx.req.suiteRunId)).filter((r) => r.phase === 'shard');
        for (const r of stored) {
            if (seen.has(r.spec)) continue;
            const shard = ctx.shards.get(r.shard) ?? runs[0];
            shard.planned.push(r.spec);
            if (r.status === 'passed' || r.status === 'failed' || r.status === 'skipped') shard.done.set(r.spec, { spec: r.spec, status: r.status, durationMs: r.durationMs, tests: r.tests as TestResult[], ...(r.errorSignature ? { errorSignature: r.errorSignature } : {}) });
            else shard.missing.set(r.spec, r.status);
        }
    }

    /**
     * One shard's pulls: take the next specs, run them in the shard's claim (the PR build is already there), store what they report,
     * and go again, until the queue is empty. A pull that finds nothing while siblings still hold claims waits and looks again, so a
     * sibling that dies has its specs picked up here once its lease lapses. A shard that lost its host or its runner gives its unfinished
     * specs back (another shard takes them) and stops: a host that failed once is not trusted with the rest of the queue.
     */
    private async pullLoop(ctx: RunCtx, shard: ShardRun, claimId: string): Promise<void> {
        const { req, inputs } = ctx;
        const q = this.d.queue!;
        const org = req.organizationId;
        const clock = this.d.clock;
        const durations = estimateDurations(inputs.specs, ctx.stats);
        const beat = () => settled(q.renew(org, req.suiteRunId, shard.shard, new Date(clock.now())), 'suite_queue', { claimId });
        const timedCypress = req.mode === 'ci' && runnerCapabilities(inputs.config.runner).resultsAtSpecEnd;
        const end = Math.min((shard.startedAt ?? clock.now()) + inputs.config.shardTimeoutMs, inputs.deadlineAt ?? Infinity);
        for (let batchNo = 0; ; ) {
            if (ctx.stop.signal.aborted || this.cancelled(ctx) || ctx.leaked) return;
            if (clock.now() >= end) return;
            await q.requeueExpired(org, req.suiteRunId, new Date(clock.now()));
            const now = clock.now();
            const left = end - now;
            if (left <= 0) return;
            // A nearly expired shard can claim several specs and time out before Cypress writes any results.
            // Yield only to a runner already pulling with a full batch left. The last runner can still make progress.
            const nearCap = timedCypress && left < QUEUE_MIN_PULL_MS;
            if (nearCap && (inputs.deadlineAt ?? Infinity) - clock.now() >= QUEUE_MIN_PULL_MS) {
                const hasTime = [...(ctx.pulling ?? [])].some((other) => {
                    const start = ctx.shards.get(other)?.startedAt;
                    return other !== shard.shard && start !== undefined && start + inputs.config.shardTimeoutMs - clock.now() >= QUEUE_MIN_PULL_MS;
                });
                if (hasTime) {
                    shard.releaseWhenIdle = !shard.missing.size && [...shard.done.values()].every((r) => r.status === 'passed');
                    return;
                }
            }
            // A late runner starts with one spec while warm siblings pull the rest.
            if (ctx.shortBatches) ctx.shortBatches.firstPullAt ??= now;
            const late = batchNo === 0 && ctx.shortBatches?.firstPullAt !== undefined && now - ctx.shortBatches.firstPullAt >= QUEUE_MIN_PULL_MS;
            // The queue includes the spec that crosses its target. Reserve half the remaining
            // time for that overshoot and Cypress startup, without increasing the normal pull.
            const targetMs = ctx.pull?.targetMs ?? QUEUE_BATCH_TARGET_MS;
            const bounded = timedCypress && left < 2 * targetMs;
            const batch = await q.claimNext({
                organizationId: org,
                suiteRunId: req.suiteRunId,
                shard: shard.shard,
                now: new Date(now),
                ...ctx.pull,
                ...(ctx.shortBatches ? { sharedBy: ctx.shortBatches.shards } : {}),
                ...(bounded ? { targetMs: Math.max(1, Math.floor(left / 2)) } : {}),
                ...(nearCap || late || this.collectsCoverage(ctx) ? { maxSpecs: 1 } : {}),
            });
            if (batch.length === 0) {
                const c = await q.counts(org, req.suiteRunId);
                // Nothing is queued any more: a shard whose claim is still booting is not waited for.
                if (c.queued === 0) for (const resolve of ctx.drained.values()) resolve();
                if (c.queued === 0 && c.claimed === 0) return;
                // Keep one idle baseline runner for work returned by a lost sibling.
                if (c.queued === 0 && req.mode === 'baseline') {
                    // A runner that started later has more of its shard timeout left.
                    const reserve = ctx.reserve === undefined ? undefined : ctx.shards.get(ctx.reserve);
                    if (!reserve || (reserve.startedAt ?? 0) < (shard.startedAt ?? 0)) ctx.reserve = shard.shard;
                    if (ctx.reserve !== shard.shard) return;
                }
                // One runner stays available for abandoned work. A mixed host can retry its own
                // single failure after saving artifacts, but must never take another host's failure.
                if (c.queued === 0 && req.mode === 'ci' && !shard.missing.size) {
                    const reports = [...shard.done.values()];
                    const clean = reports.every((r) => r.status === 'passed');
                    if (clean || reports.some((r) => r.status === 'passed')) {
                        ctx.reserve ??= shard.shard;
                        if (ctx.reserve !== shard.shard) {
                            const failures = reports.filter((r) => r.status === 'failed');
                            const spec = clean ? this.idleRetry(ctx) : failures.length === 1 ? this.idleRetry(ctx, failures[0].spec) : undefined;
                            if (spec) {
                                shard.retrySpec = spec;
                                return;
                            }
                            if (clean && ctx.shortBatches) {
                                if (timedCypress && this.tailHelper(ctx, shard.shard)) {
                                    const helped = await this.helpOverdue(ctx, shard, claimId, left);
                                    if (helped === 'survived') return;
                                    if (helped) continue;
                                    // A pull nobody helps yet may still turn overdue: wait for it, then give the host back.
                                    if ([...ctx.pulls.values()].some((p) => !p.helper && Number.isFinite(p.dueMs))) {
                                        await clock.sleep(QUEUE_IDLE_POLL_MS);
                                        await this.keepDemand(ctx);
                                        continue;
                                    }
                                }
                                shard.releaseWhenIdle = true;
                                return;
                            }
                        }
                    }
                }
                if (c.queued === 0 && timedCypress && ctx.reserve === shard.shard) {
                    const helped = await this.helpOverdue(ctx, shard, claimId, left);
                    if (helped === 'survived') return;
                    if (helped) continue;
                }
                await clock.sleep(QUEUE_IDLE_POLL_MS);
                await this.keepDemand(ctx);
                continue;
            }
            if (req.mode === 'baseline' && ctx.reserve === shard.shard) delete ctx.reserve;
            shard.planned.push(...batch);
            const n = batchNo++;
            // A later pull's start is the runner's alone (the app is up): measured, so a costly one stops the shares from being split.
            if (n > 0) shard.pullAt = clock.now();
            const ordered = orderBin(batch, { failedBefore: inputs.order?.failedBefore ?? [], diffCoverage: inputs.order?.diffCoverage ?? {}, durations: Object.fromEntries(durations ?? []) });
            // The recipe's spec cap bounds the pull: one spec that hangs must not hold the shard up to its own cap.
            const capMs = batchCapMs(batch.length, inputs.config.specTimeoutMs);
            const budget = capMs !== undefined && capMs < left ? capMs : left;
            // The key names the batch, not only its number: a replayed step (the worker restarted mid-pass) counts from 0 again but
            // pulls other specs, and the cell refuses a step id it saw with another command (step_conflict), which ended every shard
            // at its first pull and left the queue to the fresh host (dev 2026-12-08, suite 45c59a93).
            const tag = batchTag(batch);
            const pull: Pull = { specs: ordered, since: clock.now(), dueMs: pullDueMs(batch.map((s) => ctx.stats[s]?.p50Ms), ((n === 0 ? ctx.stats[SHARD_START_KEY] : undefined) ?? ctx.stats[PULL_START_KEY])?.p50Ms) ?? Infinity, done: new Map(), giveUp: new AbortController() };
            ctx.pulls.set(shard.shard, pull);
            const pullBeat = async () => {
                stopWhenCovered(pull);
                await beat();
            };
            const ran = this.collectsCoverage(ctx)
                ? await this.runWithCoverage(ctx, claimId, shard.shard, ordered[0], `${req.suiteRunId}-${shard.shard}-c${n}-${tag}`, budget, beat)
                : await this.runSpecs(ctx, { claimId, shard: shard.shard }, 'shard', ordered, `${req.suiteRunId}-${shard.shard}-q${n}-${tag}`, { timeoutMs: budget, crashRetries: 1, clear: false, beat: pullBeat, signal: pull.giveUp.signal, done: pull.done, skip: (spec) => !!pull.helper?.done.has(spec) });
            ctx.pulls.delete(shard.shard);
            const outrun = await this.settleHelped(shard, pull, ran);
            // The cap ended it (not the shard's cap or the deadline): what the runner had not started goes back to the others.
            // Only the command's own timeout at the pull's cap counts: a runner that exited, a gate wait or a crash retry never does.
            // At the shard's own cap what it did not run goes back too: a sibling with time left takes it instead of the fresh host.
            const returned = !ran.timedOut ? await this.giveBackUnreported(ctx, shard, ran) : budget < left ? await this.giveBackAfterCap(ctx, shard, ran, ordered) : ran.survived ? [] : await this.handBackAtShardCap(ctx, shard, ran);
            shard.pullAt = undefined;
            for (const [spec, r] of ran.done) shard.done.set(spec, r);
            for (const [spec, why] of ran.missing) shard.missing.set(spec, why);
            if (ran.cause) shard.cause = ran.cause;
            const lost = [...ran.missing].filter(([, why]) => why === 'infra').map(([spec]) => spec);
            await q.complete(org, req.suiteRunId, batch.filter((s) => !lost.includes(s) && !returned.includes(s)), new Date(clock.now()));
            // A runner that outlived the stop is still in the container: a second one must not start beside it, so this shard pulls no more.
            if (lost.length === 0) {
                if (ran.survived) return;
                // This host ran far behind its specs' times: it takes no more, and is given back when what it reported is green.
                if (outrun) {
                    shard.releaseWhenIdle = !shard.missing.size && [...shard.done.values()].every((r) => r.status === 'passed');
                    return;
                }
                // Another live runner can pick up omitted reports. Avoid reclaiming them immediately
                // on the same runner, but let the last worker retry on its own.
                if (!ran.timedOut && returned.length && [...(ctx.pulling ?? [])].some(other => other !== shard.shard)) return;
                continue;
            }
            // The host or the runner failed: the specs go back to the others; what has no attempt left stays infra here, for the fresh host.
            const gone = await q.release(org, req.suiteRunId, shard.shard, new Date(clock.now()), lost);
            for (const spec of gone.requeued) {
                shard.missing.delete(spec);
                shard.planned = shard.planned.filter((s) => s !== spec);
            }
            return;
        }
    }

    /**
     * A command that ended on its own and left specs out (no result file read for them) in a run where some host reported others: they
     * go back to the queue, each spending an attempt, and a living shard runs them in a minute, where the fresh host of 9.2 took a boot
     * and a build (dev 2026-12-11: one spec held a green run 6 min). Past its attempts a spec stays `not_run`, for the fresh host.
     */
    private async giveBackUnreported(ctx: RunCtx, shard: ShardRun, ran: Ran): Promise<string[]> {
        // A runner that reported nothing at all is the host's fault only while the suite's command is known to work elsewhere.
        const works = ran.done.size > 0 || [...ctx.shards.values()].some((s) => s.done.size > 0);
        if (ran.survived || !works || ctx.stop.signal.aborted || this.cancelled(ctx)) return [];
        const specs = [...ran.missing].filter(([, why]) => why === 'not_run').map(([spec]) => spec);
        if (specs.length === 0) return [];
        const back = (await this.d.queue!.release(ctx.req.organizationId, ctx.req.suiteRunId, shard.shard, new Date(this.d.clock.now()), specs)).requeued;
        for (const spec of back) {
            ran.missing.delete(spec);
            shard.planned = shard.planned.filter((s) => s !== spec);
        }
        return back;
    }

    /** Whether this idle shard is one of the few that stay for the last pulls. */
    private tailHelper(ctx: RunCtx, shard: number): boolean {
        ctx.helpers ??= new Set();
        if (ctx.helpers.has(shard)) return true;
        if (ctx.helpers.size >= QUEUE_TAIL_HELPERS - 1) return false;
        ctx.helpers.add(shard);
        return true;
    }

    /**
     * An idle shard (`ctx.reserve` or one of `ctx.helpers`) runs what is left of the pull furthest past its time (`pullDueMs`) beside the
     * host that holds it, from its last spec back; each spec takes the result that comes first, and both stop once every spec has one.
     * The slow host is never stopped before that, so a spec that is slow everywhere loses nothing. A host whose CPU the provider gave
     * to others held a 14 s spec for 410 s while seven siblings sat done, and the PR took twice its time (dev 2026-12-23, suite 462672f7).
     */
    private async helpOverdue(ctx: RunCtx, shard: ShardRun, claimId: string, leftMs: number): Promise<boolean | 'survived'> {
        const { req } = ctx;
        const now = this.d.clock.now();
        const over = ([, p]: [number, Pull]) => now - p.since - p.dueMs;
        const late = [...ctx.pulls].filter((x) => x[0] !== shard.shard && !x[1].helper && over(x) > 0).sort((a, b) => over(b) - over(a))[0];
        if (!late) return false;
        const [slow, pull] = late;
        const specs = pull.specs.filter((s) => !pull.done.has(s)).reverse();
        if (specs.length === 0) return false;
        this.d.log?.({ msg: 'suite.pull_overdue', suiteRunId: req.suiteRunId, 'kodus.organization.id': req.organizationId, shard: slow, helper: shard.shard, specs: specs.length, ranMs: now - pull.since, dueMs: pull.dueMs });
        const done = new Map<string, SpecResult>();
        const giveUp = new AbortController();
        const beat = async () => {
            stopWhenCovered(pull);
            // The held specs stay the slow shard's while this one runs them, also once its own command ended.
            await settled(this.d.queue!.renew(req.organizationId, req.suiteRunId, slow, new Date(this.d.clock.now())), 'suite_queue', { claimId });
        };
        const running = this.runSpecs(ctx, { claimId, shard: shard.shard }, 'shard', specs, `${req.suiteRunId}-${shard.shard}-h${slow}-${batchTag(specs)}`, { timeoutMs: leftMs, crashRetries: 0, clear: false, beat, signal: giveUp.signal, done, skip: (spec) => pull.done.has(spec) });
        pull.helper = { done, giveUp, ended: running.then(() => undefined, () => undefined) };
        const ran = await running;
        for (const [spec, result] of ran.done) {
            shard.planned.push(spec);
            shard.done.set(spec, result);
        }
        stopWhenCovered(pull);
        return ran.survived ? 'survived' : true;
    }

    /** Ends a helped pull: what the helper reported is no longer this shard's. True when the helper's results ended this host's command. */
    private async settleHelped(shard: ShardRun, pull: Pull, ran: Ran): Promise<boolean> {
        const h = pull.helper;
        if (!h) return false;
        const outrun = pull.giveUp.signal.aborted && [...ran.missing.keys()].some((s) => h.done.has(s));
        if ([...ran.missing.keys()].every((s) => h.done.has(s))) h.giveUp.abort();
        await h.ended;
        for (const spec of h.done.keys()) {
            ran.missing.delete(spec);
            shard.planned = shard.planned.filter((s) => s !== spec);
        }
        return outrun;
    }

    /**
     * The specs a capped pull never started return to the queue (another shard, or this one, runs them) without spending an
     * attempt; the stuck one stays `not_run` with the cause `spec_timeout` and gets no fresh host. Returns the specs that went back.
     */
    private async giveBackAfterCap(ctx: RunCtx, shard: ShardRun, ran: Ran, ordered: readonly string[]): Promise<string[]> {
        const { stuck, giveBack } = splitAtCap(ordered, new Set(ran.done.keys()), { ordered: runnerCapabilities(ctx.inputs.config.runner).runsInOrder });
        for (const spec of stuck) {
            if (ran.missing.get(spec) !== 'not_run') continue;
            ctx.skipped.add(spec);
            ctx.specTimedOut.add(spec);
        }
        const specs = giveBack.filter((s) => ran.missing.get(s) === 'not_run');
        // Specs a runner that takes them in order never started are returned whole; with a parallel runner any of them may have been the one that hung, so each spends its attempt.
        const q = this.d.queue!;
        const inOrder = runnerCapabilities(ctx.inputs.config.runner).runsInOrder;
        const back = inOrder ? await q.giveBack(ctx.req.organizationId, ctx.req.suiteRunId, shard.shard, specs) : (await q.release(ctx.req.organizationId, ctx.req.suiteRunId, shard.shard, new Date(this.d.clock.now()), specs)).requeued;
        for (const spec of back) {
            ran.missing.delete(spec);
            shard.planned = shard.planned.filter((s) => s !== spec);
        }
        return back;
    }

    /**
     * The shard's own cap stopped its pull: the specs it did not finish go back to the queue (each spends the attempt it was handed
     * out with, since the runner may have been in any of them) and a sibling still inside its cap runs them. What has no attempt
     * left stays `not_run` here. Returns the specs that went back.
     */
    private async handBackAtShardCap(ctx: RunCtx, shard: ShardRun, ran: Ran): Promise<string[]> {
        const specs = [...ran.missing].filter(([, why]) => why === 'not_run').map(([spec]) => spec);
        if (specs.length === 0) return [];
        const back = (await this.d.queue!.release(ctx.req.organizationId, ctx.req.suiteRunId, shard.shard, new Date(this.d.clock.now()), specs)).requeued;
        for (const spec of back) {
            ran.missing.delete(spec);
            ctx.shardCapped.delete(spec);
            shard.planned = shard.planned.filter((s) => s !== spec);
        }
        return back;
    }

    /**
     * A shard that finished its own specs takes half of the specs of shards whose command has not started, and runs them in its claim
     * (it holds the PR build): a host that boots late no longer leaves its specs `not_run` while the siblings sit idle. It goes on while
     * the shard's own cap and the suite's deadline leave time, and takes nothing once the run is cut short.
     */
    private async stealPending(ctx: RunCtx, shard: ShardRun, claimId: string): Promise<void> {
        if (this.collectsCoverage(ctx)) return;
        for (let round = 1; ; round++) {
            if (ctx.stop.signal.aborted || this.cancelled(ctx) || ctx.leaked) return;
            const left = Math.min(ctx.inputs.config.shardTimeoutMs - (this.d.clock.now() - (shard.startedAt ?? this.d.clock.now())), (ctx.inputs.deadlineAt ?? Infinity) - this.d.clock.now());
            if (left <= 0 || ctx.pending.size === 0) return;
            const taken = this.takeShare(ctx, shard);
            if (taken.length === 0) return;
            await this.d.runs.savePlan(ctx.req.organizationId, ctx.req.suiteRunId, [...ctx.shards.values()].map((s) => ({ shard: s.shard, specs: s.planned })));
            const durations = estimateDurations(ctx.inputs.specs, ctx.stats);
            const ordered = orderBin(taken, { failedBefore: ctx.inputs.order?.failedBefore ?? [], diffCoverage: ctx.inputs.order?.diffCoverage ?? {}, durations: Object.fromEntries(durations ?? []) });
            const ran = await this.runSpecs(ctx, { claimId, shard: shard.shard }, 'shard', ordered, `${ctx.req.suiteRunId}-${shard.shard}-t${round}`, { timeoutMs: left, crashRetries: 1, clear: false });
            for (const [spec, r] of ran.done) shard.done.set(spec, r);
            for (const [spec, why] of ran.missing) shard.missing.set(spec, why);
            if (ran.cause) shard.cause = ran.cause;
        }
    }

    /** Half of the pending specs (every other one, longest first, so both halves weigh alike; the last one whole), moved to `shard`'s plan. */
    private takeShare(ctx: RunCtx, shard: ShardRun): string[] {
        const durations = estimateDurations(ctx.inputs.specs, ctx.stats);
        const weight = (s: string) => durations?.get(s) ?? 0;
        const pending = [...ctx.pending.keys()].filter((s) => SPEC_SAFE.test(s)).sort((a, b) => weight(b) - weight(a) || (a < b ? -1 : 1));
        const taken = pending.length === 1 ? pending : pending.filter((_, i) => i % 2 === 0);
        for (const spec of taken) {
            const owner = ctx.shards.get(ctx.pending.get(spec)!);
            ctx.pending.delete(spec);
            if (owner) owner.planned = owner.planned.filter((s) => s !== spec);
            shard.planned.push(spec);
            if (owner && owner.planned.length === 0) ctx.drained.get(owner.shard)?.();
        }
        return taken;
    }

    /** When a shard's claim was ready and when its specs ended: best effort, a failed write never fails the run. */
    private async markShard(ctx: RunCtx, shard: number, moment: 'running' | 'finished'): Promise<void> {
        const marked = this.d.runs.markShard?.(ctx.req.organizationId, ctx.req.suiteRunId, shard, moment, new Date(this.d.clock.now()));
        if (marked) await settled(marked, 'suite_shard_mark');
        // The run is `requested` until a shard has its host; from then its results stream in, so it is `running` (it stayed `requested` to the end, dev 2026-12-03).
        const running = moment === 'running' ? this.d.runs.markRunning?.(ctx.req.organizationId, ctx.req.suiteRunId) : undefined;
        if (running) await settled(running, 'suite_run_mark_running');
    }

    private async runShard(ctx: RunCtx, shard: ShardRun, claimId: string, runnable: readonly string[]): Promise<void> {
        const { req, inputs } = ctx;
        const durations = estimateDurations(inputs.specs, ctx.stats);
        const ordered = orderBin(runnable, { failedBefore: inputs.order?.failedBefore ?? [], diffCoverage: inputs.order?.diffCoverage ?? {}, durations: Object.fromEntries(durations ?? []) });
        if (this.collectsCoverage(ctx)) return this.driveShardWithCoverage(ctx, shard, claimId, ordered);
        // A crash re-runs what the runner had not reported, once, in the same claim.
        const ran = await this.runSpecs(ctx, { claimId, shard: shard.shard }, 'shard', ordered, `${req.suiteRunId}-${shard.shard}`, { timeoutMs: inputs.config.shardTimeoutMs, crashRetries: 1, clear: false });
        for (const [spec, r] of ran.done) shard.done.set(spec, r);
        for (const [spec, why] of ran.missing) shard.missing.set(spec, why);
        if (ran.cause) shard.cause = ran.cause;
    }

    /** Only a baseline collects: a PR run never sets `NODE_V8_COVERAGE` and never runs a spec alone for it. */
    private usesCredentials(ctx: RunCtx): boolean {
        return !!(Object.keys(ctx.req.bindings?.credentials ?? {}).length || Object.keys(ctx.req.bindings?.app ?? {}).length);
    }

    private collectsCoverage(ctx: RunCtx): boolean {
        return !this.usesCredentials(ctx) && ctx.req.mode === 'baseline' && ctx.inputs.coverage === true;
    }

    /**
     * A baseline shard with coverage: each spec is a command of its own, one after the other (a service never sees two specs at
     * once, so the dumps of a spec are its own), with `NODE_V8_COVERAGE` on a directory of that spec; its dumps are read and
     * removed when the command ends. The shard's cap is shared by all of them. A spec whose dumps cannot be read has no entry:
     * the map is then incomplete, never guessed.
     */
    private async driveShardWithCoverage(ctx: RunCtx, shard: ShardRun, claimId: string, ordered: readonly string[]): Promise<void> {
        const { req, inputs } = ctx;
        const startedAt = this.d.clock.now();
        for (const [i, spec] of ordered.entries()) {
            const left = inputs.config.shardTimeoutMs - (this.d.clock.now() - startedAt);
            if (left <= 0) {
                shard.missing.set(spec, 'not_run');
                continue;
            }
            const ran = await this.runWithCoverage(ctx, claimId, shard.shard, spec, `${req.suiteRunId}-${shard.shard}-c${i}`, left);
            for (const [s, r] of ran.done) shard.done.set(s, r);
            for (const [s, why] of ran.missing) shard.missing.set(s, why);
            if (ran.cause) shard.cause = ran.cause;
        }
    }

    /** One spec as a command of its own with `NODE_V8_COVERAGE` on a directory of that spec; its dumps are read (and removed) when the command ends. */
    private async runWithCoverage(ctx: RunCtx, claimId: string, shard: number, spec: string, key: string, timeoutMs: number, beat?: () => Promise<void>): Promise<Ran> {
        const dir = coverageDirOf(key);
        const ran = await this.runSpecs(ctx, { claimId, shard }, 'shard', [spec], key, { timeoutMs, crashRetries: 1, clear: false, env: { NODE_V8_COVERAGE: dir }, ...(beat ? { beat } : {}) });
        if (ran.done.has(spec)) {
            const files = await collectCoverage(this.execIn(ctx.inputs.config), claimId, key, dir);
            if (files) ctx.coverage.set(spec, files);
        }
        return ran;
    }

    /**
     * Runs `specs` in a claim and reads what the runner reports. A crashed runner is asked again for what it had not
     * reported (`crashRetries` times, in the same claim); a shard past its timeout, a finished command that left a
     * spec out and a runner or host that never reported are `not_run` and `infra`, never a failure.
     */
    private async runSpecs(ctx: RunCtx, host: { claimId: string; shard: number }, phase: SuitePhase, specs: readonly string[], keyBase: string, o: { timeoutMs: number; crashRetries: number; clear: boolean; env?: Record<string, string>; beat?: () => Promise<void>; signal?: AbortSignal; done?: Map<string, SpecResult>; skip?: (spec: string) => boolean }): Promise<Ran> {
        const col: Collector = { phase, shard: host.shard, claimId: host.claimId, ...(o.env ? { env: o.env } : {}), ...(o.beat ? { beat: o.beat } : {}), ...(o.skip ? { skip: o.skip } : {}), planned: new Set(specs), done: o.done ?? new Map(), seen: new Set(), reads: 0, abort: new AbortController() };
        if (o.signal?.aborted) col.abort!.abort();
        else o.signal?.addEventListener('abort', () => col.abort!.abort(), { once: true });
        const missing = new Map<string, 'not_run' | 'infra'>();
        // A re-run starts from an empty results directory: the runner writes the same file names again.
        if (o.clear) await this.clearResults(ctx, host.claimId, keyBase);
        let remaining = [...specs];
        let cause: string | undefined;
        for (let attempt = 0; attempt <= o.crashRetries && remaining.length > 0; attempt++) {
            // Time the run may still use: past its deadline nothing starts, and a command is cut at it.
            const timeoutMs = Math.min(o.timeoutMs, (ctx.inputs.deadlineAt ?? Infinity) - this.d.clock.now());
            if (timeoutMs <= 0) {
                for (const s of remaining) missing.set(s, 'not_run');
                return { done: col.done, missing };
            }
            // The services the suite reaches through localhost must answer before the command starts; one that does not is the environment's fault.
            const down = await this.forwardGate(ctx, col, attempt === 0 ? keyBase : `${keyBase}-r${attempt}`);
            if (down) {
                for (const s of remaining) missing.set(s, 'infra');
                return { done: col.done, missing, cause: down };
            }
            const out = await this.runCommand(ctx, col, remaining, attempt === 0 ? keyBase : `${keyBase}-r${attempt}`, timeoutMs);
            remaining = remaining.filter((s) => !col.done.has(s));
            // A service stopped answering while the command ran: the specs it left, and the one that hit it, are infra, not red tests.
            if (col.forwardDown) {
                ctx.forwardDown.set(col.claimId, col.forwardDown);
                for (const s of remaining) missing.set(s, 'infra');
                // A service the kernel killed for memory is killed again on a host of the same size: none of its specs goes to the fresh host.
                if (isMemoryDeath(col.forwardDown)) for (const s of remaining) ctx.skipped.add(s);
                return { done: col.done, missing, cause: col.forwardDown };
            }
            if (out.outcome === 'finished' || out.outcome === 'timeout' || out.outcome === 'cancelled') {
                for (const s of remaining) missing.set(s, 'not_run');
                if (out.outcome === 'timeout' && phase === 'shard' && o.timeoutMs >= ctx.inputs.config.shardTimeoutMs) for (const s of remaining) ctx.shardCapped.add(s);
                return { done: col.done, missing, ...(out.outcome === 'timeout' ? { timedOut: true as const } : {}), ...(out.outcome !== 'finished' && out.survived ? { survived: true as const } : {}) };
            }
            if (out.outcome === 'infra') {
                for (const s of remaining) missing.set(s, 'infra');
                return { done: col.done, missing, cause: infraCause(out.reason, out.exitCode, out.logTail) };
            }
            // crashed: the loop asks once more for what is left.
            cause = infraCause('crashed', undefined, out.logTail);
        }
        for (const s of remaining) missing.set(s, 'infra');
        return { done: col.done, missing, ...(cause ? { cause } : {}) };
    }

    /** Asks the suite container which forwarded services do not answer. Undefined when it cannot tell (no node, no answer): the suite then runs as before. */
    private async probeForwards(ctx: RunCtx, col: Collector, targets: readonly ForwardTarget[], key: string, gate = false): Promise<string[] | undefined> {
        const r = await this.execIn(ctx.inputs.config).exec(col.claimId, { stepId: `${key}:probe:${col.probes ?? 0}`, command: probeCommand(targets, { gate }), ...(ctx.inputs.config.cwd ? { cwd: ctx.inputs.config.cwd } : {}), timeoutMs: READ_TIMEOUT_MS });
        col.probes = (col.probes ?? 0) + 1;
        if (!answered(r) || r.exitCode !== 0) return undefined;
        if (directModeOf(r.stdout)) ctx.direct.add(col.claimId);
        return downTargetsOf(r.stdout);
    }

    /** Waits (bounded) until every forwarded service answers. The cause when one still does not, which every later command on the claim shares. */
    private async forwardGate(ctx: RunCtx, col: Collector, key: string): Promise<string | undefined> {
        const targets = ctx.forwards.get(col.claimId);
        if (!targets) return undefined;
        if (ctx.direct.has(col.claimId)) return undefined;
        const known = ctx.forwardDown.get(col.claimId);
        if (known) return known;
        const until = Math.min(this.d.clock.now() + FORWARD_WAIT_MS, ctx.inputs.deadlineAt ?? Infinity);
        for (;;) {
            const down = await this.probeForwards(ctx, col, targets, key, true);
            if (!down || down.length === 0) return undefined;
            if (this.d.clock.now() + FORWARD_POLL_MS > until || this.cancelled(ctx)) {
                const cause = forwardDownCause(down);
                ctx.forwardDown.set(col.claimId, cause);
                await this.diagnoseDown(ctx, col, targets, down, key);
                return cause;
            }
            await this.d.clock.sleep(FORWARD_POLL_MS);
            await this.keepDemand(ctx);
            await col.beat?.();
        }
    }

    /** The environment's exec for the suite's commands: in the recipe's service when it names one. */
    private execIn(config: Pick<SuiteConfig, 'service'>): Pick<EnvironmentRuntime, 'exec'> {
        return execInService(this.d.env, config.service);
    }

    private async clearResults(ctx: RunCtx, claimId: string, key: string): Promise<void> {
        const { config } = ctx.inputs;
        // The glob goes into a shell unquoted (it must expand): only a plain path pattern inside the cwd ever reaches it.
        if (!safeResultsGlob(config.resultsGlob)) return;
        await this.execIn(config).exec(claimId, { stepId: `${key}:clear`, command: `rm -f -- ${config.resultsGlob}`, ...(config.cwd ? { cwd: config.cwd } : {}), timeoutMs: READ_TIMEOUT_MS });
    }

    private async runCommand(ctx: RunCtx, col: Collector, specs: readonly string[], key: string, timeoutMs: number): Promise<DetachedOutcome> {
        const { config } = ctx.inputs;
        // Keeps the capacity asked for and the specs' lease: a sibling shard takes over specs whose lease ran out.
        const stillRunning = async () => {
            await this.keepDemand(ctx);
            await col.beat?.();
        };
        const out = await runDetached({
            env: this.d.env,
            claimId: col.claimId,
            ...(config.service ? { service: config.service } : {}),
            key,
            command: fillSpecs(config, specs),
            ...(config.cwd ? { cwd: config.cwd } : {}),
            envVars: { ...config.env, ...col.env },
            ...(Object.keys(ctx.req.bindings?.credentials ?? {}).length ? { suiteBindings: true as const } : {}),
            resultsGlob: config.resultsGlob,
            timeoutMs,
            // Only the first pass is cut short by fail fast; the fresh host and the re-runs go on after it.
            ...this.signalOf(ctx, col),
            now: this.d.clock.now,
            sleep: this.d.clock.sleep,
            onPoll: async (p) => {
                await this.ingest(ctx, col, p.resultFiles, key);
                await stillRunning();
            },
            onRefused: stillRunning,
        });
        // What the command wrote last, between the final poll and its end.
        if (out.outcome !== 'infra') await this.ingest(ctx, col, out.resultFiles, key);
        return out;
    }

    /**
     * One result file's text. An exec keeps 16 KiB of stdout (the cell's kodyexec cap), and a report with long errors is larger
     * (a failed `cy.click()` prints the element's HTML for every attempt): such a file was dropped at every poll and its spec
     * ended `not_run` though it ran (dev 2026-12-09, a 4-test spec never reported in 14 runs). A truncated read is read again in
     * base64 chunks that fit the cap, up to RESULT_FILE_MAX_BYTES. Undefined: not readable yet (tried again at the next poll).
     */
    private async readResultFile(ctx: RunCtx, col: Collector, f: string, key: string): Promise<string | undefined> {
        const exec = (command: string) => this.execIn(ctx.inputs.config).exec(col.claimId, { stepId: `${key}:read:${++col.reads}`, command, ...(ctx.inputs.config.cwd ? { cwd: ctx.inputs.config.cwd } : {}), timeoutMs: READ_TIMEOUT_MS });
        const r = await exec(`cat -- ${quote(f)}`);
        if (!answered(r) || r.exitCode !== 0) return undefined;
        if (!r.truncated) return r.stdout;
        const size = await exec(`wc -c < ${quote(f)}`);
        const bytes = answered(size) && size.exitCode === 0 ? Number.parseInt(size.stdout.trim(), 10) : NaN;
        if (!Number.isFinite(bytes) || bytes > RESULT_FILE_MAX_BYTES) {
            degrade('suite_artifacts', new Error(`result file unreadable or over ${RESULT_FILE_MAX_BYTES} bytes: ${Number.isFinite(bytes) ? bytes : 'size unknown'}`), { claimId: col.claimId });
            return undefined;
        }
        const parts: Buffer[] = [];
        for (let at = 0; at < bytes; at += RESULT_CHUNK_BYTES) {
            const c = await exec(`tail -c +${at + 1} -- ${quote(f)} | head -c ${RESULT_CHUNK_BYTES} | base64 | tr -d '\\n'`);
            if (!answered(c) || c.exitCode !== 0 || c.truncated) return undefined;
            const chunk = Buffer.from(c.stdout.trim(), 'base64');
            // An interrupted read or a file that grew since wc must be polled again.
            if (chunk.length !== Math.min(RESULT_CHUNK_BYTES, bytes - at)) return undefined;
            parts.push(chunk);
        }
        return Buffer.concat(parts).toString('utf8');
    }

    /** Reads the result files not read yet, parses them and stores each spec's result. A file that cannot be read or parsed yet is tried again at the next poll. */
    private async ingest(ctx: RunCtx, col: Collector, files: readonly string[], key: string): Promise<void> {
        const fresh: SpecResult[] = [];
        // The workload rows are read at most once per poll (per call), however many specs failed in it.
        const deaths: { read?: Promise<string | undefined> } = {};
        for (const f of files) {
            if (col.seen.has(f)) continue;
            const text = await this.readResultFile(ctx, col, f, key);
            if (text === undefined) continue;
            let parsed: SpecResult[];
            try {
                parsed = f.endsWith('.json') ? parseMochawesome(text) : parseJUnit(text, { strict: ctx.inputs.config.gate === 'strict' });
            } catch (e) {
                // Tried again at the next poll; counted so a result file that never parses is seen.
                degrade('suite_artifacts', e, { claimId: col.claimId });
                continue;
            }
            // Some reporters create a valid but empty document before the first test finishes.
            if (parsed.length === 0) continue;
            col.seen.add(f);
            for (const p of parsed) {
                const spec = plannedNameOf(p.spec, col.planned);
                // A spec red on a reset connection to localhost is believed only when the forwarded services still answer; else the environment lost it.
                if (col.planned.has(spec) && !col.done.has(spec) && (col.forwardDown || (await this.forwardLost(ctx, col, p, key)) || (await this.serviceDied(ctx, col, p, deaths)))) continue;
                // A file of an earlier run in the same directory, or a spec this run was not asked for, is not this run's result.
                if (!col.planned.has(spec) || col.done.has(spec) || col.skip?.(spec)) continue;
                // Titles and errors are the customer's code talking: redacted and bounded before anything stores them; a canary halts the suite.
                const { result, leaked } = cleanSpecResult({ ...p, spec }, ctx.inputs.canaries ?? []);
                if (leaked) ctx.leaked = true;
                col.done.set(spec, result);
                fresh.push(result);
                if (this.failsFast(ctx, col)) {
                    // Not judged: a red that only says a local service did not answer (the app may still be warming up, or the PR took it down).
                    const environment = isEnvironmentFailure(result);
                    const known = ctx.quarantined?.get(spec);
                    const quarantinedFailure =
                        result.status === 'failed' &&
                        fullyQuarantined(result.tests, known) &&
                        !ctx.specTimedOut.has(spec);
                    ctx.finished.push({
                        spec,
                        failed: result.status === 'failed',
                        ...(environment
                            ? { ignored: true, environment: true }
                            : quarantinedFailure
                              ? { ignored: true }
                              : {}),
                    });
                }
            }
        }
        if (fresh.length === 0) return;
        const first = col.phase === 'shard' && col.shard !== FRESH_HOST_SHARD ? ctx.shards.get(col.shard) : undefined;
        if (first) {
            first.lastResultAt = this.d.clock.now();
            if (first.firstResultAt === undefined) {
                first.firstResultAt = first.lastResultAt;
                first.firstDurationsMs = fresh.map((r) => r.durationMs);
            }
            if (first.pullAt !== undefined) {
                (first.pullStartsMs ??= []).push(Math.max(0, Math.round(first.lastResultAt - first.pullAt - fresh.reduce((a, r) => a + r.durationMs, 0))));
                first.pullAt = undefined;
            }
        }
        await this.d.runs.recordResults(ctx.req.organizationId, ctx.req.suiteRunId, { phase: col.phase, shard: col.shard }, fresh.map((r) => ({ spec: r.spec, status: r.status, durationMs: r.durationMs, ...(r.errorSignature ? { errorSignature: r.errorSignature } : {}), tests: r.tests })));
        await this.checkFailFast(ctx, col, key);
    }

    /**
     * True when `p` failed and the cell reported a service of this claim dead (OOM-killed or exited) after ready, whatever the spec's own error
     * says (a dead emulator shows as URL assertions and `cy.wait()` timeouts as often as a reset connection): the command is stopped and the
     * spec, and every one it left, is `infra` with the service and the reason as the cause. It is independent of the forwarded-port probe: a
     * service the recipe does not expose, or a suite container without the forwarder, is covered too. A read that fails or finds nothing
     * changes nothing. The rows are read once per poll (`deaths` memoizes the read of one `ingest` call), not once per failed spec.
     */
    private async serviceDied(ctx: RunCtx, col: Collector, p: SpecResult, deaths: { read?: Promise<string | undefined> }): Promise<boolean> {
        if (p.status !== 'failed') return false;
        deaths.read ??= this.readServiceDeath(ctx, col);
        const cause = await deaths.read;
        if (!cause) return false;
        col.forwardDown = cause;
        col.abort?.abort();
        return true;
    }

    private async readServiceDeath(ctx: RunCtx, col: Collector): Promise<string | undefined> {
        const read = this.d.claims?.workloadStates?.(ctx.req.organizationId, col.claimId, CAUSE_MAX_ENTRIES);
        if (!read) return undefined;
        const rows = (await settled(read, 'suite_forward_diagnostics', { claimId: col.claimId })) ?? [];
        return serviceDeathOf(rows);
    }

    /** True when `p` looks like a dead forward and the probe confirms it: the command is then stopped and the spec is left for `infra`. */
    private async forwardLost(ctx: RunCtx, col: Collector, p: SpecResult, key: string): Promise<boolean> {
        const all = ctx.forwards.get(col.claimId);
        if (!all || !isForwardReset(p)) return false;
        // Without Kodus's forwarder only the ports the failing tests reached on 127.0.0.1 are asked: no other port was ever meant to answer there.
        const hit = loopbackPortsOf(p);
        const targets = ctx.direct.has(col.claimId) ? all.filter((t) => hit.includes(t.port)) : all;
        if (targets.length === 0) return false;
        const down = await this.probeForwards(ctx, col, targets, key);
        if (!down || down.length === 0) return false;
        col.forwardDown = forwardDownCause(down);
        col.abort?.abort();
        await this.diagnoseDown(ctx, col, targets, down, key);
        return true;
    }

    /**
     * One bounded, read-only exec in each service the probe confirmed down (once per claim and service): cgroup memory numbers and the
     * biggest processes by name, stored with the shard and logged as one line. Only numbers and process names leave the container.
     * A failure of the read or the write degrades; it never changes the verdict.
     */
    private async diagnoseDown(ctx: RunCtx, col: Collector, targets: readonly ForwardTarget[], down: readonly string[], key: string): Promise<void> {
        const services = downServicesOf(down, targets).filter((service) => !ctx.diagnosed.has(`${col.claimId}|${service}`));
        for (const service of services) ctx.diagnosed.add(`${col.claimId}|${service}`);
        await Promise.all(services.map((service) => this.diagnoseService(ctx, col, service, key)));
    }

    /** What the cell reported of the claim's workload, as `signature: message` (the hub's rows, never log text); empty when it cannot be read. */
    private async workloadCause(ctx: RunCtx, col: Collector): Promise<string[]> {
        const read = this.d.claims?.workloadStates?.(ctx.req.organizationId, col.claimId, CAUSE_MAX_ENTRIES);
        if (!read) return [];
        const rows = (await settled(read, 'suite_forward_diagnostics', { claimId: col.claimId })) ?? [];
        return rows.slice(0, CAUSE_MAX_ENTRIES).map(causeLine);
    }

    /**
     * Whatever the cell reported of a claim's workload (a service the kernel OOM-killed, one that exited or kept restarting, the claim's
     * cgroup oom_kill count moving) is attached to the claim's shard when the shard ends, whatever its specs failed on: a service that
     * died shows as login timeouts and nothing else, so the spec errors cannot be the only evidence. One diagnostics entry per service
     * (`claim` for the cgroup's own count), each with its `signature: message` lines and `reported`, once per claim, and not again when a
     * down service's diagnostics already carry the rows. A failed read or write degrades.
     */
    private async recordWorkload(ctx: RunCtx, shard: number, claimId: string): Promise<void> {
        if (ctx.workloadNoted.has(claimId)) return;
        ctx.workloadNoted.add(claimId);
        if (this.d.claims?.workloadStates === undefined) return;
        const rows = (await settled(this.d.claims.workloadStates(ctx.req.organizationId, claimId, CAUSE_MAX_ENTRIES), 'suite_workload_states', { claimId })) ?? [];
        const canaries = [...(ctx.inputs.canaries ?? [])];
        const byService = new Map<string, string[]>();
        for (const row of rows.slice(0, CAUSE_MAX_ENTRIES)) {
            const service = workloadServiceOf(row.signature);
            byService.set(service, [...(byService.get(service) ?? []), redactCanaries(redactPatterns(causeLine(row)).text, canaries)]);
        }
        for (const [service, cause] of byService) {
            const diagnostics = { service, top: [], cause, claimId, reported: true as const };
            this.d.log?.({ msg: 'suite.workload_state', suiteRunId: ctx.req.suiteRunId, 'kodus.organization.id': ctx.req.organizationId, claimId, shard, service, cause });
            if (this.d.runs.recordShardDiagnostics === undefined) continue;
            await settled(this.d.runs.recordShardDiagnostics(ctx.req.organizationId, ctx.req.suiteRunId, shard, diagnostics), 'suite_workload_states', { claimId });
        }
    }

    private async diagnoseService(ctx: RunCtx, col: Collector, service: string, key: string): Promise<void> {
        const cause = await this.workloadCause(ctx, col);
        const store = (d: ServiceDiagnostics) => this.storeDiagnostics(ctx, col, cause.length > 0 ? { ...d, cause } : d);
        const r = await settled(this.d.env.exec(col.claimId, { stepId: `${key}:diag:${service}`, command: DIAGNOSTICS_COMMAND, service, timeoutMs: DIAGNOSTICS_TIMEOUT_MS }), 'suite_forward_diagnostics', { claimId: col.claimId });
        // A service that cannot be read leaves an explicit marker, never nothing: the dead service is often the one that cannot answer.
        if (!r) return store({ service, top: [], unreadable: 'error' });
        if (!answered(r)) return store({ service, top: [], unreadable: 'no_answer' });
        // The exec could not enter the container (it exited, restarted or is gone): the cell says what the daemon knows of it.
        const exited = r.exitCode !== 0 ? containerExitedCause(r.stderr) : undefined;
        if (exited) return this.storeDiagnostics(ctx, col, { service, top: [], unreadable: 'container_exited', cause: [exited, ...cause].slice(0, CAUSE_MAX_ENTRIES) });
        const diagnostics = parseServiceDiagnostics(service, r.stdout);
        if (diagnostics.top.length === 0 && diagnostics.memoryCurrent === undefined) diagnostics.unreadable = r.exitCode !== 0 ? 'exit_nonzero' : 'empty';
        await store(diagnostics);
    }

    private async storeDiagnostics(ctx: RunCtx, col: Collector, d: ServiceDiagnostics): Promise<void> {
        const diagnostics = { ...d, claimId: col.claimId };
        // The claim's workload rows are in this entry: the shard's end has nothing more to attach for it.
        if (diagnostics.cause?.length) ctx.workloadNoted.add(col.claimId);
        this.d.log?.({ msg: 'suite.service_down', claimId: col.claimId, shard: col.shard, service: d.service, memoryCurrent: diagnostics.memoryCurrent, memoryMax: diagnostics.memoryMax, oom: diagnostics.oom, oomKill: diagnostics.oomKill, top: diagnostics.top, ...(diagnostics.unreadable ? { unreadable: diagnostics.unreadable } : {}), ...(diagnostics.cause ? { cause: diagnostics.cause } : {}) });
        const stored = this.d.runs.recordShardDiagnostics?.(ctx.req.organizationId, ctx.req.suiteRunId, col.shard, diagnostics);
        if (stored) await settled(stored, 'suite_forward_diagnostics', { claimId: col.claimId });
    }

    /**
     * The `environment_down` stop asks the same question the forward gate asks before it believes it: probe the forwarded ports the
     * failing specs reached and read the services found down. A stop that cannot say which service leaves a marker with the reason.
     */
    private async confirmEnvironmentDown(ctx: RunCtx, col: Collector, key: string): Promise<void> {
        const all = ctx.forwards.get(col.claimId) ?? [];
        const hit = new Set([...col.done.values()].filter((r) => isForwardReset(r)).flatMap((r) => loopbackPortsOf(r)));
        const targets = ctx.direct.has(col.claimId) ? all.filter((t) => hit.has(t.port)) : all;
        const mark = async (reason: string) => {
            if (ctx.diagnosed.has(`${col.claimId}|environment_down`)) return;
            ctx.diagnosed.add(`${col.claimId}|environment_down`);
            await this.storeDiagnostics(ctx, col, { service: 'environment_down', top: [], unreadable: reason });
        };
        if (targets.length === 0) return mark('no_target');
        const down = await this.probeForwards(ctx, col, targets, key);
        if (!down) return mark('probe_failed');
        if (down.length === 0) return mark('answering');
        await this.diagnoseDown(ctx, col, targets, down, key);
    }

    /** Settles 'cancelled' once the run is cancelled (its input signal, or halted by a row ended by hand); `stop` drops the listeners. */
    private cancelWait(ctx: RunCtx, also?: AbortSignal): { cancelled: Promise<'cancelled'>; stop: () => void } {
        const signals = [ctx.inputs.signal, ctx.halted.signal, also].filter((x): x is AbortSignal => !!x);
        let stop = () => undefined as void;
        const cancelled = new Promise<'cancelled'>((resolve) => {
            if (signals.some((s) => s.aborted)) return resolve('cancelled');
            const done = () => resolve('cancelled');
            for (const s of signals) s.addEventListener('abort', done, { once: true });
            stop = () => {
                for (const s of signals) s.removeEventListener('abort', done);
            };
        });
        return { cancelled, stop: () => stop() };
    }

    private cancelled(ctx: RunCtx): boolean {
        return !!ctx.inputs.signal?.aborted || ctx.halted.signal.aborted;
    }

    /** What stops a command: the cancel of the whole suite, and, in the first pass of a PR run, fail fast. */
    private signalOf(ctx: RunCtx, col: Pick<Collector, 'phase' | 'shard' | 'abort'>): { signal?: AbortSignal } {
        const signals = [ctx.inputs.signal, ctx.halted.signal, this.failsFast(ctx, col) ? ctx.stop.signal : undefined, col.abort?.signal].filter((x): x is AbortSignal => !!x);
        return signals.length === 0 ? {} : { signal: signals.length === 1 ? signals[0] : AbortSignal.any(signals) };
    }

    /** Fail fast reads the first pass of a PR run's shards only: not the fresh host, the re-runs, or a baseline (which must be complete). */
    private failsFast(ctx: RunCtx, col: Pick<Collector, 'phase' | 'shard'>): boolean {
        return ctx.req.mode !== 'baseline' && col.phase === 'shard' && col.shard !== FRESH_HOST_SHARD;
    }

    /** More than 25% of the first batch red: stop every shard's command; what did not run is `not_run` and the classifier sees a mass failure (6.1). */
    private async checkFailFast(ctx: RunCtx, col: Collector, key: string): Promise<void> {
        if (!this.failsFast(ctx, col) || ctx.stop.signal.aborted) return;
        // The ratio stop counts only evidence against the PR: it needs a main baseline, and a spec red on main is not the PR's.
        const found = ctx.baselineLookup?.baseline;
        const ratio = ctx.inputs.config.failFast !== false && found ? { failingOnMain: new Set(Object.entries(found.specs).filter(([, r]) => r.status === 'failed').map(([spec]) => spec)) } : undefined;
        const decision = failFast({ allSpecs: ctx.inputs.specs.map((s) => s.path), finished: ctx.finished, ...(ratio ? { ratio } : {}) });
        if (!decision.stop) return;
        if (decision.cause === 'environment_down') {
            await this.confirmEnvironmentDown(ctx, col, key);
            if (ctx.stop.signal.aborted) return;
        }
        for (const spec of decision.notRun) {
            ctx.skipped.add(spec);
            if (decision.cause === 'environment_down') ctx.environmentDown.add(spec);
        }
        ctx.stop.abort();
    }

    private async recordMissing(ctx: RunCtx, phase: SuitePhase = 'shard', shards: Iterable<{ shard: number; missing: ReadonlyMap<string, 'not_run' | 'infra'>; cause?: string }> = ctx.shards.values()): Promise<void> {
        for (const shard of shards) {
            if (shard.missing.size === 0) continue;
            // The runner's own words are the customer's code talking: redacted and bounded like a failure message (result-hygiene).
            const cause = shard.cause ? cleanSpecResult({ spec: '', status: 'failed', durationMs: 0, tests: [], errorSignature: shard.cause }, ctx.inputs.canaries ?? []).result.errorSignature : undefined;
            await this.d.runs.recordResults(
                ctx.req.organizationId,
                ctx.req.suiteRunId,
                { phase, shard: shard.shard },
                [...shard.missing].map(([spec, status]) => ({ spec, status, durationMs: 0, tests: [], ...(status === 'infra' && cause ? { errorSignature: cause } : status === 'not_run' && ctx.specTimedOut.has(spec) ? { errorSignature: 'spec_timeout' } : status === 'not_run' && ctx.environmentDown.has(spec) ? { errorSignature: 'environment_down' } : ctx.prImageCause && status === 'not_run' ? { errorSignature: ctx.prImageCause } : status === 'not_run' && cause ? { errorSignature: cause } : {}) })),
            );
        }
    }

    private firstPassOf(ctx: RunCtx): FirstPassSpec[] {
        const out: FirstPassSpec[] = [];
        for (const shard of ctx.shards.values()) {
            for (const spec of shard.planned) {
                const result = shard.done.get(spec);
                if (result) out.push({ spec, shard: shard.shard, status: result.status, result });
                else out.push({ spec, shard: shard.shard, status: shard.missing.get(spec) ?? 'not_run' });
            }
        }
        return out;
    }

    // ---- the re-run phase (section 9)

    /** Only a pre-existing quarantine with unanimous evidence at this exact base can save a PR retry. */
    private async knownQuarantinedFailures(ctx: RunCtx) {
        const { req, inputs, quarantined } = ctx;
        const store = this.d.mainResults;
        if (!store || req.mode !== 'ci' || !inputs.config.ciTests || !quarantined?.size ||
            !req.mergeBase || req.mergeBase !== req.mainSha || ctx.baselineLookup?.baseDrift || ctx.baselineLookup?.baseline) return;
        const specs = inputs.specs
            .map((s) => s.path)
            .filter((s) =>
                quarantined.get(s)?.some((k) => k.reason === 'pre_existing'),
            );
        if (!specs.length) return;
        const found = await settled(store.at(req.organizationId, req.environmentId, this.digestOf(ctx), [req.mergeBase], specs, req.repositoryId), 'suite_baseline');
        const known = new Map<string, { title: string; signature: string }>();
        for (const [spec, { mainSha, observations }] of found ?? []) {
            if (mainSha !== req.mergeBase) continue;
            if (observations.some(o => o.tests.some(t => t.status === 'failed' && t.reusable !== true))) continue;
            const match = consistentFailureAt(observations);
            if (
                match &&
                !HOOK_TITLE.test(match.title) &&
                quarantined
                    .get(spec)
                    ?.some(
                        (k) =>
                            k.reason === 'pre_existing' &&
                            k.title === match.title &&
                            k.signature === match.signature,
                    )
            )
                known.set(spec, match);
        }
        return known;
    }

    /**
     * What main already failed, by spec, for the plan of re-runs: the one test and error every stored run of the merge base or, failing
     * that, of the template's commit agrees on. Main's own re-run would be answered by that same row (`storedMain`), and the PR's would
     * only tell a flake from a pre-existing failure, which block nothing: a PR that fails the same test the same way runs neither
     * (prod 2026-12-21: one spec red on main held every result of the day about 5 min). A suite whose check is the raw result
     * (`ciTests`) still confirms its reds, so it keeps the stricter rule above.
     */
    private async failuresMainHas(ctx: RunCtx) {
        const { req, inputs } = ctx;
        const store = this.d.mainResults;
        if (!store || req.mode !== 'ci') return;
        if (inputs.config.ciTests) return this.knownQuarantinedFailures(ctx);
        const shas = [...new Set([req.mergeBase, req.mainSha].filter((x): x is string => !!x))];
        const found = await settled(store.at(req.organizationId, req.environmentId, this.digestOf(ctx), shas, inputs.specs.map((s) => s.path)), 'suite_baseline');
        const known = new Map<string, { title: string; signature: string }>();
        for (const [spec, { observations }] of found ?? []) {
            if (observations.some((o) => o.tests.some((t) => t.status === 'failed' && t.reusable !== true))) continue;
            const match = consistentFailureAt(observations);
            if (match && !HOOK_TITLE.test(match.title)) known.set(spec, match);
        }
        return known;
    }

    private retryPlan(ctx: RunCtx, firstPass: readonly FirstPassSpec[], baseline?: BaselineEvidence) {
        // The failures of the first pass: tests that failed. The re-runs are planned from these alone.
        const failures: SuiteFailure[] = [];
        for (const entry of firstPass) {
            if (entry.status === 'failed') {
                for (const t of entry.result!.tests.filter((x) => x.status === 'failed')) failures.push({ spec: entry.spec, title: t.title, kind: 'test', timedOut: false, errorSignature: signatureOf(t) });
            }
        }
        const ran = firstPass.filter((s) => s.status === 'passed' || s.status === 'failed' || s.status === 'skipped').length;
        const usableBaseline = !!baseline && baseline.exactMergeBase && baseline.digestMatches && baseline.commitsBehindMain <= BASELINE_MAX_COMMITS_BEHIND;
        // What main fails is read from a baseline of the merge base or of an ancestor of it inside the same freshness bound: a PR
        // based a few commits after main's last full run would otherwise re-run, on both sides, a spec main already fails with the
        // PR's error (prod 2026-12-19: one such spec held every result 6-7 min). Only these two sets read it; the rest of the
        // re-run phase still asks for the exact merge base.
        const redEvidence = usableBaseline || (!!baseline && baseline.digestMatches && baseline.commitsBehindMain <= BASELINE_MAX_COMMITS_BEHIND) ? baseline : undefined;
        // What main already fails is not this PR's mass failure.
        const failingOnMain = redEvidence ? new Set(Object.entries(redEvidence.specs).filter(([, r]) => r.status === 'failed').map(([spec]) => spec)) : undefined;
        // A spec red on main with the error the PR shows is pre_existing without a re-run on either side (classifier `redOnMain`).
        const mainSignatures = redEvidence ? Object.fromEntries(Object.entries(redEvidence.specs).flatMap(([spec, r]) => (r.status === 'failed' && r.errorSignature ? [[spec, r.errorSignature]] : []))) : undefined;
        const confirmedOnMain = new Set<string>();
        for (const entry of firstPass) {
            const known = ctx.knownOnMain?.get(entry.spec);
            if (!known || entry.status !== 'failed' || !entry.result || ctx.specTimedOut.has(entry.spec)) continue;
            const failed = singleFailure(entry.result.tests);
            if (failed?.title === known.title && !failed.quarantineIneligible &&
                quarantineSignature(failed.attempts) === known.signature) {
                confirmedOnMain.add(entry.spec);
            }
        }
        // A spec counts toward mass failure unless every failed assertion matches.
        const fullyQuarantinedSpecs = new Set(firstPass.filter((entry) =>
            entry.status === 'failed' && !this.hasActiveFailure(ctx, [entry]),
        ).map((entry) => entry.spec));
        const plan = planReruns({ specsRun: ran, failures, confirmedOnMain, fullyQuarantinedSpecs, ...(failingOnMain ? { failingOnMain } : {}), ...(mainSignatures ? { mainSignatures } : {}) });
        return { failures, plan, usableBaseline };
    }

    /** Only take a retry guaranteed to be in the final plan even if every outstanding spec fails. */
    private idleRetry(ctx: RunCtx, ownFailure?: string): string | undefined {
        if (ctx.cleaned || ctx.stop.signal.aborted || this.cancelled(ctx) || ctx.leaked) return;
        const shards = [...ctx.shards.values()];
        if (!shards.some((s) => [...s.done.values()].some((r) => r.status === 'failed'))) return;
        const complete = this.firstPassOf(ctx).filter((s) => s.result);
        // A running batch can already have reported green specs. Only retry reds from settled batches.
        const green = new Set(ctx.finished.filter((s) => !s.failed).map((s) => s.spec));
        for (const s of ctx.finished) if (s.failed) green.delete(s.spec);
        const total = ctx.inputs.specs.length;
        if (total - green.size > Math.min(RERUN_BUDGET, total * MASS_FAILURE_RATIO)) return;
        const { plan } = this.retryPlan(ctx, complete, ctx.baselineLookup?.baseline);
        const taken = new Set(shards.map((s) => s.retrySpec));
        if (ownFailure) return !taken.has(ownFailure) && plan.rerunSpecs.includes(ownFailure) ? ownFailure : undefined;
        const durations = new Map(complete.map((s) => [s.spec, s.result!.durationMs]));
        return plan.rerunSpecs.filter((s) => !taken.has(s)).sort((a, b) => durations.get(b)! - durations.get(a)!)[0];
    }

    private async queuedShard(ctx: RunCtx, shard: ShardRun): Promise<void> {
        await this.held(ctx, 'firstPass', async () => {
            await this.driveShard(ctx, shard);
            await this.keepArtifacts(ctx, shard);
        });
        const spec = shard.retrySpec;
        if (!spec || !shard.claimId || ctx.cleaned || ctx.leaked || ctx.stop.signal.aborted || this.cancelled(ctx)) return;
        // Never wait for diagnosis at the first-pass barrier. The normal PR retry phase joins it.
        this.d.log?.({ msg: 'suite.retry_overlapped', suiteRunId: ctx.req.suiteRunId, 'kodus.organization.id': ctx.req.organizationId, shard: shard.shard });
        const job = this.retryOnHost(ctx, shard.shard, shard.claimId, [spec]);
        ctx.earlyRetries.set(spec, job);
        void observed(job);
    }

    private async rerunPhase(ctx: RunCtx, firstPass: FirstPassSpec[]): Promise<Classification> {
        const { req, inputs } = ctx;

        // 9.2: a spec that never reported (a lost shard, a crashed runner, a timeout) runs once more on a fresh host.
        const unreported = firstPass.filter((s) => (s.status === 'infra' || s.status === 'not_run') && !ctx.skipped.has(s.spec));
        const infraWas = new Map(unreported.filter((s) => s.status === 'infra').map((s) => [s.spec, s]));
        // It runs beside the PR and main re-runs, never before them: a cold host boots for tens of minutes (dev 2026-12-08: one infra
        // spec held the re-runs 23 min). A spec it finds failing is a failure without a re-run of its own.
        // Its host gets no more than the re-runs' own cap, from now, to come: a fresh host that must build the PR side itself (no PR image) took
        // 21 minutes for one spec and held the result 12 minutes past both re-runs (dev 2026-12-09). Given up, its specs stay not_run.
        const freshUntil = this.d.clock.now() + RERUN_TIMEOUT_MS;
        const giveUp = new AbortController();
        const freshBound = { until: freshUntil, giveUp: giveUp.signal, claimed: false };
        const freshRun = unreported.length > 0 ? this.freshHostPass(ctx, unreported.map((s) => s.spec), freshBound) : undefined;
        // Awaited after the re-runs; a throw meanwhile is not an unhandled rejection.
        freshRun?.catch((e: unknown) => degrade('suite_fresh_host', e));

        const { baseline, baseDrift } = ctx.baselineLookup ?? (await this.baselineOf(ctx));
        // Read again: another PR's re-run may have told what main says while the first pass ran.
        if (firstPass.some((s) => s.status === 'failed')) ctx.knownOnMain = (await this.failuresMainHas(ctx)) ?? ctx.knownOnMain;
        const { failures, plan, usableBaseline } = this.retryPlan(ctx, firstPass, baseline);
        if (ctx.knownOnMain?.size && plan.redOnMainSpecs?.length) {
            this.d.log?.({ msg: 'suite.quarantined_retries_saved', suiteRunId: req.suiteRunId, 'kodus.organization.id': req.organizationId, count: plan.redOnMainSpecs.length });
        }
        const rerunSpecs = new Set(plan.rerunSpecs);
        ctx.judged = { ...(usableBaseline ? { baselineSha: baseline!.sha } : {}), baseDrift };

        let prRerun: Record<string, Rerun> = {};
        let main: Parameters<typeof classifyFailures>[0]['main'] = { state: 'ran', results: {} };
        if (rerunSpecs.size > 0) {
            const wanted = failures.filter((f) => rerunSpecs.has(f.spec));
            let mainSide: Awaited<ReturnType<SuiteEngine['mainRerun']>>;
            let mainWanted = wanted;
            if (usableBaseline) {
                // A baseline that already says what the PR says saves the main run: the PR goes first, main only for the rest (8.1).
                prRerun = this.rerunsOf(wanted, (await this.prRerun(ctx, firstPass, [...rerunSpecs])).ran);
                mainWanted = wanted.filter((f) => prRerun[testKey(f.spec, f.title)]?.result === 'failed' && needsMainRerun(f, prRerun[testKey(f.spec, f.title)], baseline));
                const specs = [...new Set(mainWanted.map((f) => f.spec))];
                mainSide = specs.length > 0 ? await this.mainRerun(ctx, specs) : { state: 'ran', ran: { done: new Map(), missing: new Map() } };
                if (specs.length === 0) mainWanted = [];
            } else {
                // The PR re-run and the main re-run go at the same time (9.3). Main answers only for what fails again on the PR: with
                // nothing failing there, its host or its command is given up instead of waited for (dev 2026-12-23: 5 min for an answer nobody read).
                const giveUp = new AbortController();
                const [, m] = await Promise.all([
                    this.prRerun(ctx, firstPass, [...rerunSpecs]).then((pr) => {
                        prRerun = this.rerunsOf(wanted, pr.ran);
                        mainWanted = wanted.filter((f) => prRerun[testKey(f.spec, f.title)]?.result === 'failed');
                        if (mainWanted.length === 0) giveUp.abort();
                    }),
                    this.mainRerun(ctx, [...rerunSpecs], giveUp.signal),
                ]);
                mainSide = giveUp.signal.aborted ? { state: 'ran', ran: { done: new Map(), missing: new Map() } } : m;
            }
            main = mainSide.state === 'ran' ? { state: 'ran', results: this.rerunsOf(mainWanted, mainSide.ran, mainSide.ran.done.size === 0 && mainSide.ran.missing.size > 0) } : { state: mainSide.state };
        }

        let fresh: Awaited<NonNullable<typeof freshRun>> = undefined;
        if (freshRun) {
            let settledRun = false;
            void freshRun.finally(() => (settledRun = true)).catch((e: unknown) => degrade('suite_fresh_host', e));
            // Only a host still on its way is held to the cap: a spec that started runs to the shard timeout, as on any shard.
            // With no re-run there is nothing else to report, so its host is simply waited for.
            while (rerunSpecs.size > 0 && !settledRun && !freshBound.claimed && this.d.clock.now() < freshUntil && !this.cancelled(ctx)) await this.d.clock.sleep(HOST_POLL_MS);
            // Past its cap a claim still on its way is released when it comes.
            if (rerunSpecs.size > 0) giveUp.abort();
            fresh = await freshRun;
        }
        if (fresh) {
            for (const entry of firstPass) {
                const r = fresh.ran.done.get(entry.spec);
                if (r && (entry.status === 'infra' || entry.status === 'not_run')) {
                    Object.assign(entry, { shard: FRESH_HOST_SHARD, status: r.status, result: r });
                    if (r.status === 'failed') for (const t of r.tests.filter((x) => x.status === 'failed')) failures.push({ spec: entry.spec, title: t.title, kind: 'test', timedOut: false, errorSignature: signatureOf(t) });
                }
            }
        }
        // The specs that stayed infra (a recovered one is informational).
        const infraRerun: Record<string, Rerun> = {};
        for (const spec of infraWas.keys()) {
            failures.push({ spec, title: '', kind: 'infra', timedOut: false, errorSignature: '' });
            infraRerun[testKey(spec, '')] = fresh?.ran.done.has(spec) ? { result: 'passed' } : { result: 'infra' };
        }
        const notRunSpecs = firstPass.filter((s) => s.status === 'not_run').map((s) => s.spec);

        const mainHistory = await this.mainHistoryOf(ctx, [...new Set(failures.filter((f) => f.kind === 'test').map((f) => f.spec))]);
        const classification = classifyFailures({
            failures,
            plan,
            prRerun,
            infraRerun,
            main,
            baseDrift,
            diffReachedSpecs: inputs.diffReachedSpecs ?? [],
            ...(mainHistory ? { mainHistory } : {}),
            ...(baseline ? { baseline } : {}),
            notRunSpecs,
            ...(ctx.prImageCause ? { notRunCause: notRunCauseOf(ctx.prImageCause) ?? 'unknown' } : {}),
            ...(ctx.specTimedOut.size + ctx.environmentDown.size + ctx.shardCapped.size > 0 ? { notRunCauseBySpec: { ...Object.fromEntries([...ctx.environmentDown].map((s) => [s, 'environment_down' as const])), ...Object.fromEntries([...ctx.shardCapped].map((s) => [s, 'shard_timeout' as const])), ...Object.fromEntries([...ctx.specTimedOut].map((s) => [s, 'spec_timeout' as const])) } } : {}),
        });
        const requested = classification.requestTemplateBuild ? this.d.templates?.requestBuild?.(req.organizationId, req.environmentId) : undefined;
        if (requested) await settled(requested, 'template_build_request');
        return classification;
    }

    private digestOf(ctx: RunCtx): string {
        return ctx.inputs.suiteDigest ?? suiteDigestOf(ctx.inputs.config, ctx.inputs.specs.map((s) => s.path));
    }

    /**
     * The merge base's baseline as the classifier reads it (7.1, 9.5), and how far main is ahead of the merge base. The
     * lookup is the merge base first, then its ancestors; the classifier decides whether what it found is evidence (only the
     * exact merge base, fresh enough). Without a history the drift is what the request says.
     */
    private async baselineOf(ctx: RunCtx): Promise<{ baseline?: BaselineEvidence; baseDrift: number }> {
        const { req, inputs } = ctx;
        const history = inputs.mainHistory;
        const at = history && req.mergeBase ? history.indexOf(req.mergeBase) : -1;
        // A merge base older than the history we hold: main is further ahead than we can count.
        const baseDrift = inputs.baseDrift ?? (history && req.mergeBase ? (at >= 0 ? at : history.length) : 0);
        if (!this.d.baselines || !history || at < 0) return { baseDrift };
        const found = await this.d.baselines.findAmong(req.organizationId, req.environmentId, this.digestOf(ctx), history.slice(at));
        if (!found) return { baseDrift };
        const specs: Record<string, { status: 'passed' | 'failed'; errorSignature?: string }> = {};
        // A skipped spec says nothing about whether it passes.
        for (const [spec, b] of Object.entries(found.specs)) if (b.status !== 'skipped') specs[spec] = { status: b.status, ...(b.errorSignature ? { errorSignature: b.errorSignature } : {}) };
        return {
            baseDrift,
            baseline: { sha: found.mainSha, exactMergeBase: found.mainSha === req.mergeBase, commitsBehindMain: history.indexOf(found.mainSha), digestMatches: found.suiteDigest === this.digestOf(ctx), specs },
        };
    }

    /** The specs that never reported, once more, on a host of their own that holds the PR build. */
    private async freshHostPass(ctx: RunCtx, specs: readonly string[], bound?: { until: number; giveUp: AbortSignal; claimed: boolean }): Promise<{ ran: Ran } | undefined> {
        const at = this.d.clock.now();
        const claimId = await this.extraHost(ctx, FRESH_HOST_SHARD, ctx.side, ctx.sha, 0, bound);
        if (bound && claimId) bound.claimed = true;
        const runnable = specs.filter((s) => SPEC_SAFE.test(s));
        if (!claimId || runnable.length === 0) return undefined;
        const ran = await this.runSpecs(ctx, { claimId, shard: FRESH_HOST_SHARD }, 'shard', runnable, `${ctx.req.suiteRunId}-${FRESH_HOST_SHARD}`, { timeoutMs: ctx.inputs.config.shardTimeoutMs, crashRetries: 0, clear: false });
        ctx.hostMs.rerun += Math.max(0, this.d.clock.now() - at);
        ctx.shards.set(FRESH_HOST_SHARD, { shard: FRESH_HOST_SHARD, planned: runnable, claimId, done: ran.done, missing: ran.missing });
        await this.recordMissing(ctx, 'shard', [{ shard: FRESH_HOST_SHARD, missing: ran.missing, ...(ran.cause ? { cause: ran.cause } : {}) }]);
        return { ran };
    }

    /** The failed specs again on the PR, each on the shard host that ran it first (it holds the PR build), or another shard's host when that one looks broken (`sickShards`): no new host, no build. */
    private async prRerun(ctx: RunCtx, firstPass: readonly FirstPassSpec[], specs: readonly string[]): Promise<{ ran: Ran }> {
        const done = new Map<string, SpecResult>();
        const missing = new Map<string, 'not_run' | 'infra'>();
        const byShard = new Map<number, string[]>();
        // A host that failed everything it ran the same way is not asked again: its specs go to the healthy shard hosts in turn.
        const sick = sickShards(firstPass.filter((s) => s.result && s.shard !== FRESH_HOST_SHARD).map((s) => ({ shard: s.shard, status: s.status, ...(s.result!.errorSignature ? { errorSignature: s.result!.errorSignature } : {}) })));
        const healthy = [...ctx.shards.values()].filter((sh) => sh.claimId && !sh.retrySpec && sh.shard !== FRESH_HOST_SHARD && !sick.has(sh.shard)).map((sh) => sh.shard);
        let turn = 0;
        for (const spec of specs) {
            if (ctx.earlyRetries.has(spec)) continue;
            const first = firstPass.find((s) => s.spec === spec)?.shard;
            if (first === undefined) continue;
            const shard = sick.has(first) && healthy.length > 0 ? healthy[turn++ % healthy.length] : first;
            byShard.set(shard, [...(byShard.get(shard) ?? []), spec]);
        }
        // The first pass's artifacts are read from these hosts: once that is done, a host with nothing to re-run is given back now,
        // and each other one once its re-run ends, instead of all of them idling until main's re-run ends (dev 2026-12-09: 20 hosts
        // held 8 min past their last spec).
        await ctx.artifactChain;
        for (const sh of ctx.shards.values()) if (!sh.retrySpec && sh.shard !== FRESH_HOST_SHARD && !byShard.has(sh.shard)) this.freeShardHost(ctx, sh.shard);
        const jobs = [...ctx.earlyRetries.values()];
        for (const [shard, list] of byShard) {
            const claimId = ctx.shards.get(shard)?.claimId;
            if (claimId) jobs.push(this.retryOnHost(ctx, shard, claimId, list));
            else for (const spec of list) missing.set(spec, 'infra');
        }
        for (const ran of await Promise.all(jobs)) {
            for (const [k, v] of ran.done) done.set(k, v);
            for (const [k, v] of ran.missing) missing.set(k, v);
        }
        return { ran: { done, missing } };
    }

    private async retryOnHost(ctx: RunCtx, shard: number, claimId: string, specs: string[]): Promise<Ran> {
        const ran = await this.held(ctx, 'rerun', () => this.runSpecs(ctx, { claimId, shard }, 'rerun_pr', specs, `${ctx.req.suiteRunId}-${shard}-rerun`, { timeoutMs: RERUN_TIMEOUT_MS, crashRetries: 0, clear: true }));
        this.freeShardHost(ctx, shard);
        await this.recordMissing(ctx, 'rerun_pr', [{ shard, missing: ran.missing, ...(ran.cause ? { cause: ran.cause } : {}) }]);
        return ran;
    }

    /** Gives a first-pass shard's host back before the run ends: its claim is released and its host no longer asked for. */
    private freeShardHost(ctx: RunCtx, shard: number): void {
        const claimId = ctx.shards.get(shard)?.claimId;
        ctx.demandShards.delete(shard);
        if (!claimId || !ctx.claims.includes(claimId)) return;
        ctx.claims = ctx.claims.filter((c) => c !== claimId);
        void settledCleanup(this.d.env.release(claimId), 'suite_cleanup', { claimId });
    }

    /**
     * The failed specs on main: template hosts, no build. They are spread over up to SUITE_MAIN_RERUN_HOSTS hosts side by side
     * (extra shards MAIN_HOST_SHARD and after it), balanced by the stored durations, so a long list never runs one spec after the
     * other into the re-run cap. No template, or no host in two attempts for any of them, and main is not waited for (9.5); a
     * group whose host did not come leaves its specs `infra`. `giveUp` ends the wait for a host or the command under way: nobody needs the answer.
     */
    private async mainRerun(ctx: RunCtx, specs: readonly string[], giveUp?: AbortSignal): Promise<{ state: 'ran'; ran: Ran } | { state: 'template_missing' } | { state: 'no_host' }> {
        const { req } = ctx;
        // A spec main already answered for this suite (the merge base first, then the template's commit) needs no host.
        const stored = await this.storedMain(ctx, specs);
        const toRun = specs.filter((s) => !stored.has(s));
        if (toRun.length === 0) return { state: 'ran', ran: { done: stored, missing: new Map() } };
        if (this.d.templates && !(await this.d.templates.hasReady(req.organizationId, req.environmentId))) return { state: 'template_missing' };
        const groups = mainRerunGroups(toRun, ctx.inputs.specs, ctx.stats);
        const ran = await Promise.all(groups.map((group, i) => this.mainRerunOn(ctx, MAIN_HOST_SHARD + i, group, giveUp)));
        if (ran.every((r) => r === undefined)) return { state: 'no_host' };
        const done = new Map<string, SpecResult>();
        const missing = new Map<string, 'not_run' | 'infra'>();
        groups.forEach((group, i) => {
            const r = ran[i];
            if (!r) return void group.forEach((spec) => missing.set(spec, 'infra'));
            for (const [k, v] of r.done) done.set(k, v);
            for (const [k, v] of r.missing) missing.set(k, v);
        });
        await this.recordMain(ctx, 'rerun', req.mainSha, [...done.values()], groups.filter((_, i) => ran[i]).flat());
        for (const [spec, r] of stored) done.set(spec, r);
        return { state: 'ran', ran: { done, missing } };
    }

    /** One group of main's re-run on its own template host: two attempts to get the host, then the specs in its claim. */
    private async mainRerunOn(ctx: RunCtx, shard: number, specs: readonly string[], giveUp?: AbortSignal): Promise<Ran | undefined> {
        const { req } = ctx;
        for (let attempt = 0; attempt < MAIN_HOST_ATTEMPTS; attempt++) {
            if (giveUp?.aborted) return undefined;
            const at = this.d.clock.now();
            const claimId = await this.extraHost(ctx, shard, 'base', req.mainSha, attempt, giveUp ? { until: Infinity, giveUp } : undefined);
            if (!claimId) continue;
            const ran = await this.runSpecs(ctx, { claimId, shard }, 'rerun_main', specs, `${req.suiteRunId}-${shard}`, { timeoutMs: RERUN_TIMEOUT_MS, crashRetries: 0, clear: false, ...(giveUp ? { signal: giveUp } : {}) });
            ctx.hostMs.rerun += Math.max(0, this.d.clock.now() - at);
            // Cut short: what it left out says nothing about main.
            if (giveUp?.aborted && ran.missing.size > 0) return undefined;
            await this.recordMissing(ctx, 'rerun_main', [{ shard, missing: ran.missing, ...(ran.cause ? { cause: ran.cause } : {}) }]);
            return ran;
        }
        return undefined;
    }

    /** The results main already holds for `specs` at the merge base or, failing that, the template's commit, as the spec results a re-run would have given. Only runs that agree are reused. */
    private async storedMain(ctx: RunCtx, specs: readonly string[]): Promise<Map<string, SpecResult>> {
        const out = new Map<string, SpecResult>();
        const store = this.d.mainResults;
        if (!store || specs.length === 0) return out;
        const shas = [...new Set([ctx.req.mergeBase, ctx.req.mainSha].filter((x): x is string => !!x))];
        const found = await settled(store.at(ctx.req.organizationId, ctx.req.environmentId, this.digestOf(ctx), shas, specs), 'suite_baseline');
        for (const [spec, f] of found ?? []) {
            const outcome = mainOutcomeAt(f.observations);
            if (outcome !== 'passed' && outcome !== 'failed') continue;
            const last = f.observations[f.observations.length - 1];
            // A synthesized attempt would erase native retries or duplicate titles.
            if (last.tests.some(t => t.reusable !== true)) continue;
            out.set(spec, {
                spec,
                status: outcome,
                durationMs: 0,
                tests: last.tests.map((t) => ({ title: t.title, status: t.status, attempts: [{ status: t.status === 'failed' ? 'failed' : t.status === 'passed' ? 'passed' : 'skipped', ms: 0, ...(t.errorSignature ? { error: t.errorSignature } : {}) }] })),
                ...(last.errorSignature ? { errorSignature: last.errorSignature } : {}),
            });
        }
        return out;
    }

    /** What a run saw of each spec on main, kept for reuse and for the history (7.2). Passed and failed only; best effort, never fails the run. */
    private async recordMain(ctx: RunCtx, source: 'baseline' | 'rerun', mainSha: string, results: readonly SpecResult[], planned: readonly string[], retried: ReadonlySet<string> = new Set()): Promise<void> {
        const store = this.d.mainResults;
        // A benchmark keeps what main said, a fact of main's commit any PR may reuse, and writes nothing of the PR it measures.
        if (this.d.quarantine && !ctx.req.benchmark) {
            const bySpec = new Map(results.map((result) => [result.spec, result]));
            const observations = [];
            for (const spec of new Set(planned)) {
                const known = ctx.quarantined?.get(spec);
                if (!known?.length) continue;
                const result = bySpec.get(spec);
                const tests = Map.groupBy(result?.tests ?? [], (test) => test.title);
                for (const { title } of known) {
                    const matches = tests.get(title);
                    const clean = !retried.has(spec) && !!result &&
                        (result.status === 'passed' || result.status === 'failed') &&
                        matches?.length === 1 && !matches[0].quarantineIneligible &&
                        matches[0].status === 'passed' && matches[0].attempts.length > 0 &&
                        matches[0].attempts.every((a) => a.status === 'passed');
                    observations.push({ spec, title, clean });
                }
            }
            await this.d.quarantine.observeMain(ctx.req, {
                runId: ctx.req.suiteRunId, sha: mainSha, observedAt: Date.parse(ctx.req.requestedAt),
            }, observations);
        }
        const rows = results.filter((r) => r.status === 'passed' || r.status === 'failed').map((r) => ({ spec: r.spec, status: r.status as 'passed' | 'failed', ...(r.errorSignature ? { errorSignature: r.errorSignature } : {}), tests: r.tests.map((t) => ({ title: t.title, status: t.status, reusable: reusableMainTest(t), ...(t.status === 'failed' ? { errorSignature: signatureOf(t) } : {}) })) }));
        if (!store || rows.length === 0) return;
        await settled(store.record({ organizationId: ctx.req.organizationId, environmentId: ctx.req.environmentId, suiteRunId: ctx.req.suiteRunId, mainSha, suiteDigest: this.digestOf(ctx), source, observedAt: new Date(this.d.clock.now()), rows }), 'suite_baseline');
    }

    /** Main's history of the failing specs, for the classifier (flaky = different outcomes on one commit). */
    private async mainHistoryOf(ctx: RunCtx, specs: readonly string[]): Promise<Record<string, { flaky: boolean; failureSignatures: string[] }> | undefined> {
        const asked = this.d.mainResults?.history(ctx.req.organizationId, ctx.req.environmentId, specs);
        const found = asked ? await settled(asked, 'suite_main_history') : undefined;
        if (!found) return undefined;
        return Object.fromEntries([...found].map(([spec, obs]) => {
            const h = mainSpecHistory(obs);
            return [spec, { flaky: h.flaky, failureSignatures: h.failureSignatures }];
        }));
    }

    /** What a re-run said of each failed test: its test in the re-run spec result, else why the spec has none. */
    private rerunsOf(failures: readonly SuiteFailure[], ran: Ran, hostLost = false): Record<string, Rerun> {
        const out: Record<string, Rerun> = {};
        const indexes = new Map<string, ReturnType<typeof indexRerun>>();
        for (const f of failures) {
            const spec = ran.done.get(f.spec);
            if (!spec) {
                const why = ran.missing.get(f.spec);
                out[testKey(f.spec, f.title)] = hostLost || why === 'infra' ? { result: 'infra' } : { result: 'not_run' };
                continue;
            }
            let index = indexes.get(f.spec);
            if (!index) {
                index = indexRerun(spec.tests);
                indexes.set(f.spec, index);
            }
            out[testKey(f.spec, f.title)] = testRerun(f.title, index, f.errorSignature);
        }
        return out;
    }

    // ---- the end

    private async conclude(ctx: RunCtx, firstPass: FirstPassSpec[], classification: Classification | undefined): Promise<SuiteOutcome> {
        if (classification) {
            // Keep the classifier's retry evidence, but only exempt an unambiguous first-pass failure.
            const observed = new Map<string, string | undefined>();
            for (const entry of firstPass) {
                for (const test of entry.result?.tests ?? []) {
                    const key = testKey(entry.spec, test.title);
                    observed.set(key, observed.has(key) || test.quarantineIneligible || !eligibleTitle(test.title) || test.status !== 'failed' ? undefined : quarantineSignature(test.attempts));
                }
            }
            classification = {
                ...classification,
                tests: classification.tests.map((test) => {
                    const signature = observed.get(testKey(test.spec, test.title));
                    if (!test.title || !observed.has(testKey(test.spec, test.title))) return test;
                    if (!signature || (test.prSignature !== undefined && test.prSignature !== signature))
                        return { ...test, quarantineMismatch: true };
                    return { ...test, prSignature: signature };
                }),
            };
        }
        if (!ctx.req.benchmark) await this.d.stats.record(
            { organizationId: ctx.req.organizationId, environmentId: ctx.req.environmentId },
            ctx.sha,
            this.wallObservations(ctx, firstPass),
        );
        if (ctx.req.mode === 'baseline') {
            await this.recordBaseline(ctx, firstPass);
            await this.recordCoverageMap(ctx, firstPass);
        }
        let quarantineDecisions: QuarantineDecision[] | undefined;
        if (!ctx.req.benchmark && this.d.quarantine && classification) {
            const classified = Map.groupBy(classification.tests, test => test.spec);
            // A PR must not seed an environment exception for a spec its diff reaches.
            const reached = new Set(ctx.inputs.diffReachedSpecs);
            for (const result of firstPass) {
                if (!ctx.inputs.diffReachComplete || ctx.req.mode === 'shadow' || !ctx.req.changedFiles || !ctx.inputs.diffReachedSpecs || reached.has(result.spec)) continue;
                const triggers = classified
                    .get(result.spec)
                    ?.filter((test) => test.class === 'flaky' && !test.flakyOnMain && !test.quarantineMismatch && !!test.prSignature);
                if (!triggers?.length) continue;
                for (const test of triggers) {
                    await this.d.quarantine.observeTest(
                        ctx.req,
                        result.spec,
                        test.title,
                        `classification:${ctx.req.suiteRunId}`,
                        {
                            kind: 'classification',
                            test,
                            // The journal checks the PR head even when the cell tested a merge.
                            sha: ctx.req.prSha ?? ctx.sha,
                            currentSha: null,
                            runId: ctx.req.suiteRunId,
                            observedAt: Date.parse(ctx.req.requestedAt),
                        },
                    );
                }
            }
            // Tests mode can already have closed the check. Use the same quarantine snapshot for the
            // persisted verdict and decisions. Observations above still apply to subsequent runs.
            if (ctx.req.mode !== 'ci' || !ctx.inputs.config.ciTests)
                ctx.quarantined = await this.d.quarantine.quarantinedTests(
                    ctx.req,
                );
            quarantineDecisions = firstPass.flatMap((result) => {
                const known = ctx.quarantined?.get(result.spec);
                if (!known?.length) return [];
                const indexed = byTestTitle(known);
                const suppressed: Array<{ title: string; signature: string }> = [];
                const newTitles: string[] = [];
                for (const test of classified.get(result.spec) ?? []) {
                    const match = indexed.get(test.title);
                    if (match && suppressibleAssertion(test, result.status, match))
                        suppressed.push({ title: test.title, signature: match.signature });
                    else if (test.title && test.class !== 'infra') newTitles.push(test.title);
                }
                return [
                    {
                        spec: result.spec,
                        version: Math.max(...known.map((t) => t.version)),
                        reason: known[0].reason,
                        executed: ['passed', 'failed', 'skipped'].includes(
                            result.status,
                        ),
                        suppressedTitles: suppressed.map((test) => test.title),
                        newTitles,
                        suppressed,
                    },
                ];
            });
        }
        this.diagnose(ctx, firstPass, classification);
        const state = this.stateOf(ctx, firstPass, classification);
        await this.d.runs.finish(ctx.req.organizationId, ctx.req.suiteRunId, state, new Date(this.d.clock.now()), { ...this.machineOf(ctx), ...(quarantineDecisions ? { quarantineDecisions } : {}), ...(classification ? { classification } : {}), ...(ctx.judged ? { ...(ctx.judged.baselineSha ? { baselineSha: ctx.judged.baselineSha } : {}), baseDrift: ctx.judged.baseDrift } : {}) });
        return { suiteRunId: ctx.req.suiteRunId, state, replayed: false, firstPass, ...(classification ? { classification } : {}) };
    }

    /**
     * Why specs did not run, said once at the end: the counts, the shard cap, the missing host and the wait for hosts. It rides on the
     * classification (the check reads it) and goes out as one `suite.diagnosis` stdout line, whatever the verdict.
     */
    private diagnose(ctx: RunCtx, firstPass: readonly FirstPassSpec[], classification: Classification | undefined): void {
        const specsRan = firstPass.filter((s) => s.status === 'passed' || s.status === 'failed' || s.status === 'skipped').length;
        const ranNone = specsRan === 0 && firstPass.length > 0;
        const noHost = ranNone && ctx.lastHostWait && [...ctx.shards.values()].every((sh) => sh.done.size === 0) ? ctx.lastHostWait : undefined;
        const refused = ranNone && !noHost && ctx.refusedClaim ? { code: `claim_refused:${ctx.refusedClaim}`, detail: `the host's environment could not start (${ctx.refusedClaim})` } : undefined;
        const cause = noHost ?? refused;
        const capped = ctx.shardCapped.size > 0;
        const diagnosis: SuiteDiagnosis = { specsTotal: firstPass.length, specsRan, hostWaitMs: Math.round(ctx.hostWaitMs), ...(capped ? { shardCapMs: ctx.inputs.config.shardTimeoutMs } : {}), ...(cause ? { noHost: cause } : {}) };
        if (classification && (cause || capped || specsRan < firstPass.length)) classification.diagnosis = diagnosis;
        this.d.log?.({
            msg: 'suite.diagnosis',
            suiteRunId: ctx.req.suiteRunId,
            'kodus.organization.id': ctx.req.organizationId,
            mode: ctx.req.mode,
            specsTotal: diagnosis.specsTotal,
            specsRan,
            notRun: firstPass.filter((s) => s.status === 'not_run').length,
            infra: firstPass.filter((s) => s.status === 'infra').length,
            hostWaitMs: diagnosis.hostWaitMs,
            ...(diagnosis.shardCapMs !== undefined ? { shardCapMs: diagnosis.shardCapMs } : {}),
            ...(cause ? { noHostCode: cause.code } : {}),
            selectionMode: ctx.inputs.selection?.mode,
            ...(ctx.inputs.selection?.mode === 'full' && ctx.inputs.selection.reason ? { selectionReason: ctx.inputs.selection.reason } : {}),
        });
    }

    /**
     * What the stats learn: each spec at the wall time it cost its shard, and the shard's start once. The runner's report counts
     * a spec's own run, not the runner's start (Cypress verifies and opens a browser, slowly under gVisor: 1 to 3 minutes before the
     * first spec on dev 2026-12-09), so the time from the claim ready to the first results, less what those reported, is the
     * shard's start (`SHARD_START_KEY`, the median of the shards), planned once per shard. The time from the first results to the
     * last, less the durations reported after the first read, is shared by those specs. A spec that ran on the fresh host, or on a
     * shard with nothing to measure, takes the average overhead of the shards that were measured.
     */
    private wallObservations(ctx: RunCtx, firstPass: readonly FirstPassSpec[]): Array<{ spec: string; status: SpecResult['status']; durationMs: number }> {
        const overheadOf = new Map<number, number>();
        const starts: number[] = [];
        const claims: number[] = [];
        const pullStarts: number[] = [];
        for (const sh of ctx.shards.values()) {
            if (sh.shard !== FRESH_HOST_SHARD && sh.claimMs !== undefined && sh.done.size > 0) claims.push(sh.claimMs);
            if (sh.shard === FRESH_HOST_SHARD || sh.startedAt === undefined || sh.lastResultAt === undefined || sh.firstResultAt === undefined || sh.done.size === 0) continue;
            const start = shardStartMs({ startedAt: sh.startedAt, firstResultAt: sh.firstResultAt, firstDurationsMs: sh.firstDurationsMs ?? [] });
            if (start !== undefined) starts.push(start);
            const later = [...sh.done.values()].map((r) => r.durationMs).slice(sh.firstDurationsMs?.length ?? 0);
            // A later pull's start is not the specs' cost: it is learned on its own and taken out of the wall they share.
            const pulled = sh.pullStartsMs ?? [];
            pullStarts.push(...pulled);
            if (later.length > 0) overheadOf.set(sh.shard, perSpecOverheadMs({ wallMs: sh.lastResultAt - sh.firstResultAt - pulled.reduce((a, b) => a + b, 0), durationsMs: later }));
        }
        const measured = [...overheadOf.values()];
        const average = measured.length > 0 ? Math.round(measured.reduce((a, b) => a + b, 0) / measured.length) : 0;
        const out = firstPass.filter((s) => s.result).map((s) => ({ spec: s.spec, status: s.result!.status, durationMs: s.result!.durationMs + (overheadOf.get(s.shard) ?? average) }));
        if (starts.length > 0) {
            const sorted = starts.sort((a, b) => a - b);
            out.push({ spec: SHARD_START_KEY, status: 'passed', durationMs: sorted[Math.floor(sorted.length / 2)] });
        }
        if (claims.length > 0) {
            const sorted = claims.sort((a, b) => a - b);
            out.push({ spec: SHARD_CLAIM_KEY, status: 'passed', durationMs: sorted[Math.floor(sorted.length / 2)] });
        }
        if (pullStarts.length > 0) {
            const sorted = pullStarts.sort((a, b) => a - b);
            out.push({ spec: PULL_START_KEY, status: 'passed', durationMs: sorted[Math.floor(sorted.length / 2)] });
        }
        return out;
    }

    /** A canary in an artifact ends the suite `failed` (a security event, never green or neutral): no classification, no baseline, no durations. */
    private async concludeLeaked(ctx: RunCtx, firstPass: FirstPassSpec[]): Promise<SuiteOutcome> {
        await this.d.runs.finish(ctx.req.organizationId, ctx.req.suiteRunId, 'failed', new Date(this.d.clock.now()), this.machineOf(ctx));
        return { suiteRunId: ctx.req.suiteRunId, state: 'failed', replayed: false, firstPass, leaked: true };
    }

    /** A cancelled suite ends `cancelled`: no classification, no baseline, no durations (a cut-short spec says nothing of how long it takes). */
    private async concludeCancelled(ctx: RunCtx, firstPass: FirstPassSpec[]): Promise<SuiteOutcome> {
        await this.d.runs.finish(ctx.req.organizationId, ctx.req.suiteRunId, 'cancelled', new Date(this.d.clock.now()), this.machineOf(ctx));
        return { suiteRunId: ctx.req.suiteRunId, state: 'cancelled', replayed: false, firstPass };
    }

    /** The whole suite on main, per spec as it ended. Complete only when every spec reported; an incomplete one is no baseline for a lookup. */
    private async recordBaseline(ctx: RunCtx, firstPass: readonly FirstPassSpec[]): Promise<void> {
        await this.recordMain(ctx, 'baseline', ctx.req.mainSha, firstPass.flatMap((s) => (s.result ? [s.result] : [])), firstPass.map(s => s.spec), new Set(firstPass.filter(s => s.shard === FRESH_HOST_SHARD).map(s => s.spec)));
        if (!this.d.baselines) return;
        const specs: Record<string, BaselineSpec> = {};
        for (const s of firstPass) {
            if (s.result) specs[s.spec] = { status: s.result.status, durationMs: s.result.durationMs, ...(s.result.errorSignature ? { errorSignature: s.result.errorSignature } : {}) };
        }
        await this.d.baselines.record({
            organizationId: ctx.req.organizationId,
            environmentId: ctx.req.environmentId,
            mainSha: ctx.req.mainSha,
            suiteDigest: this.digestOf(ctx),
            status: firstPass.length > 0 && firstPass.every((s) => s.result) ? 'complete' : 'incomplete',
            specs,
            finishedAt: new Date(this.d.clock.now()),
        });
    }

    /** The files each spec exercised on main, complete only when every spec of the suite reported and its dumps were read. */
    private async recordCoverageMap(ctx: RunCtx, firstPass: readonly FirstPassSpec[]): Promise<void> {
        if (!this.d.maps || !this.collectsCoverage(ctx)) return;
        const specs: Record<string, string[]> = {};
        for (const [spec, files] of ctx.coverage) specs[spec] = files;
        await this.d.maps.record({
            organizationId: ctx.req.organizationId,
            environmentId: ctx.req.environmentId,
            mainSha: ctx.req.mainSha,
            suiteDigest: this.digestOf(ctx),
            status: firstPass.length > 0 && firstPass.every((s) => ctx.coverage.has(s.spec)) ? 'complete' : 'incomplete',
            specs,
            finishedAt: new Date(this.d.clock.now()),
        });
    }

    private hasActiveFailure(ctx: RunCtx, firstPass: readonly FirstPassSpec[]): boolean {
        return firstPass.some(
            (s) =>
                s.status === 'failed' &&
                (ctx.specTimedOut.has(s.spec) ||
                    !s.result ||
                    !fullyQuarantined(s.result.tests, ctx.quarantined?.get(s.spec))),
        );
    }

    /**
     * The state a run ends in: `suiteVerdictOf` (libs/runtime/suite/verdict.ts) when it was classified. A baseline has no
     * classification: a red spec is a result of main, and a spec that never ran leaves it neutral (a baseline publishes nothing).
     */
    private stateOf(ctx: RunCtx, firstPass: FirstPassSpec[], classification: Classification | undefined): SuiteRunState {
        if (!classification) return firstPass.some((s) => s.status === 'failed') ? 'failed' : firstPass.some((s) => s.status === 'not_run' || s.status === 'infra') ? 'neutral' : 'passed';
        if (ctx.req.mode === 'ci' && ctx.inputs.config.ciTests && this.hasActiveFailure(ctx, firstPass)) return 'failed';
        return suiteVerdictOf({
            quarantinedTests: ctx.quarantined,
            classification,
            firstPass: firstPass.map((s) => ({ spec: s.spec, status: s.status, ...(s.result?.errorSignature ? { errorSignature: s.result.errorSignature } : {}) })),
            ...(ctx.inputs.config.gate ? { gate: ctx.inputs.config.gate } : {}),
            specsPlanned: ctx.inputs.specs.length,
            ...(ctx.inputs.selection ? { selectionMode: ctx.inputs.selection.mode } : {}),
            ranCount: firstPass.filter((s) => s.status === 'passed' || s.status === 'failed' || s.status === 'skipped').length,
        }).state;
    }

    /**
     * The one path every end goes through (a conclusion, a cancel, a throw): the claims given back, the demand ended so the
     * fleet retires the hosts, the shards closed. The claims are the ones this engine took and the ones the hub still has for
     * the run, so none outlives it for want of an entry here; each release is tried on its own.
     */
    private async cleanup(req: RuntimeSuiteRequested, ctx: RunCtx | undefined): Promise<void> {
        if (ctx) {
            ctx.cleaned = true;
            ctx.halted.abort();
            await Promise.allSettled(ctx.earlyRetries.values());
        }
        const heldRows = this.d.claims?.forRun(req.organizationId, req.suiteRunId);
        const held = heldRows ? (await settledCleanup(heldRows, 'suite_cleanup', undefined, []))?.map((r) => r.claimId) : undefined;
        // The claims no shard's end read yet (a re-run, the fresh or the main host) are read before they are released.
        if (ctx) for (const [claimId, shard] of ctx.claimShards) await settledCleanup(this.recordWorkload(ctx, shard, claimId), 'suite_workload_states', { claimId });
        for (const claimId of new Set([...(ctx?.claims ?? []), ...(held ?? [])])) await settledCleanup(this.d.env.release(claimId), 'suite_cleanup', { claimId });
        await settledCleanup(this.d.demand.end(), 'suite_cleanup');
        const closing = this.d.runs.closeShards?.(req.organizationId, req.suiteRunId, new Date(this.d.clock.now()));
        if (closing) await settledCleanup(closing, 'suite_cleanup');
    }
}

const clockNow = (d: Pick<SuiteEngineDeps, 'clock'>) => d.clock.now();
