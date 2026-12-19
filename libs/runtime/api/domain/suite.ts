import type { Classification, QuarantineDecision, SuiteSelectionReport } from '@libs/runtime/suite';

// What the product reads of the e2e suite's tables (docs/runtime/e2e-suites.md section 7): plain records as the Runtime stored them,
// and the port the use cases read them through. The Runtime owns the tables; the product only reads, with the read-only role.

export type StoredSuiteState = 'requested' | 'running' | 'passed' | 'failed' | 'neutral' | 'timed_out' | 'cancelled' | 'errored';
export type StoredSuiteMode = 'run' | 'ci' | 'baseline' | 'shadow';
export type StoredSuitePhase = 'shard' | 'rerun_pr' | 'rerun_main';

export interface StoredSuiteRunRecord {
    suiteRunId: string;
    organizationId: string;
    environmentId: string;
    repositoryId: string;
    mode: StoredSuiteMode;
    benchmark?: { maxShards: number; reuseRunner: boolean };
    state: StoredSuiteState;
    prNumber?: number;
    prSha?: string;
    mergeBase?: string;
    mainSha: string;
    selection?: SuiteSelectionReport;
    classification?: Classification;
    baselineSha?: string;
    quarantineDecisions?: QuarantineDecision[];
    baseDrift?: number;
    firstPassMs?: number;
    rerunMs?: number;
    requestedAt: string;
    finishedAt?: string;
}

export interface StoredSuiteShardRecord {
    shard: number;
    specs: string[];
    /** When the shard's claim was ready and when its specs ended (absent on runs from before they were recorded). */
    startedAt?: string;
    finishedAt?: string;
    /** What each service this shard found down said about itself (or why it could not be read). Absent: none was recorded. */
    diagnostics?: StoredServiceDiagnostics[];
    /** Why the shard's claim was refused (stored by the Runtime, already redacted). Absent: it was not. */
    blocker?: { kind: string; signature: string; message: string };
}

/** The bounded read of a service found down: numbers and process names only, or `unreadable` with a reason word. */
export interface StoredServiceDiagnostics {
    service: string;
    claimId?: string;
    memoryCurrent?: number;
    memoryMax?: number | null;
    oom?: number;
    oomKill?: number;
    top?: Array<{ pid: number; rssKb: number; elapsedSec: number; name: string }>;
    unreadable?: string;
    cause?: string[];
    reported?: true;
}

/** A host the fleet started for one shard of the run (`runtime_hosts`, bound `suite:<org>/<run>/<shard>`): when it was asked for, ready and gone. */
export interface StoredSuiteHost {
    shard: number;
    requestedAt: string;
    readyAt?: string;
    endedAt?: string;
}

export interface StoredSuiteTest {
    title: string;
    status: 'passed' | 'failed' | 'skipped' | 'pending';
    attempts: Array<{ status: 'passed' | 'failed' | 'skipped'; ms: number; error?: string }>;
}

export interface StoredSuiteResultRecord {
    phase: StoredSuitePhase;
    shard: number;
    spec: string;
    status: string;
    durationMs: number;
    errorSignature?: string;
    tests: StoredSuiteTest[];
    artifacts: Array<{ name: string; key: string; contentType: string; bytes: number }>;
    /** Files of the failed spec that were not kept, by reason; absent when none were left out. */
    artifactsDropped?: Record<string, number>;
}

export interface StoredSuiteRun {
    run: StoredSuiteRunRecord;
    shards: StoredSuiteShardRecord[];
    results: StoredSuiteResultRecord[];
    /** Absent where no fleet started the hosts (a static cell) or the hosts cannot be read. */
    hosts?: StoredSuiteHost[];
}

/** An environment's selection state (`runtime_suite_selection_state`): who turned it off and the whole-suite window a miss left. */
export interface StoredSelectionState {
    off: boolean;
    offBy?: 'brake' | 'person';
    fullPrsLeft: number;
    reenabledAt?: string;
}

/** The newest baseline request of an environment: what became of the baseline its latest main commit asked for. */
export interface StoredBaselineRequest {
    sha: string;
    state: 'queued' | 'started' | 'skipped' | 'superseded';
    /** Why it ended without a run (`no_suite`, `superseded`); absent while queued or started. */
    reason?: string;
}

export interface StoredBaselineSummary {
    sha: string;
    specs: number;
    passed: number;
    failed: number;
    finishedAt: string;
}

/** What the shadow check found: the newest done shadow whose full run failed a spec the selection had skipped. */
export interface StoredSelectionMiss {
    prNumber: number;
    specs: string[];
}

export interface StoredSuiteUsageRow {
    mode: StoredSuiteMode;
    runs: number;
    firstPassMs: number;
    rerunMs: number;
    /** Runs that ran a re-run (rerun_ms over zero). */
    withRerun: number;
    /** Runs that never measured machine time (stored before it was). */
    unmeasured: number;
}

export interface StoredSuiteSavings {
    shadowedRuns: number;
    /** Sum over the pairs of the shadow's first-pass ms less the selected run's. */
    savedMs: number;
}

/** Reads the suite tables of the Runtime Postgres; every read names the organization. */
export interface RuntimeSuiteReader {
    hasCiForHead(organizationId: string, environmentId: string, prNumber: number, headSha: string): Promise<boolean>;
    /** Any state counts, including a cancelled run. Never load test reports during reconciliation. */
    exists(organizationId: string, suiteRunId: string): Promise<boolean>;
    /** A suite run with its plan and its stored results; null for an id the organization does not hold. */
    get(organizationId: string, suiteRunId: string): Promise<StoredSuiteRun | null>;
    /**
     * A suite run of the same environment and PR asked for after `after` that has not ended (a re-run of it, or a newer run),
     * within the last `withinMs`: a row a crashed worker never finished does not block forever.
     */
    liveRunAfter(organizationId: string, environmentId: string, prNumber: number, after: string, withinMs: number): Promise<boolean>;
    selectionState(organizationId: string, environmentId: string): Promise<StoredSelectionState>;
    lastBaseline(organizationId: string, environmentId: string): Promise<StoredBaselineSummary | null>;
    /** The environment's newest baseline request, or null when no template of it ever asked for one. */
    lastBaselineRequest(organizationId: string, environmentId: string): Promise<StoredBaselineRequest | null>;
    /** The newest miss since selection was last turned on (`since`, when given). */
    lastMiss(organizationId: string, environmentId: string, since?: string): Promise<StoredSelectionMiss | null>;
    usageOfMonth(organizationId: string, window: { start: Date; end: Date }): Promise<{ rows: StoredSuiteUsageRow[]; savings: StoredSuiteSavings | null }>;
    /**
     * What the environment's stored spec durations add up to (runtime_suite_spec_stats, rows updated in the last
     * `SPEC_STATS_WINDOW_DAYS`): the input of the measured tuning hints. Null with nothing stored. Optional: a reader without it
     * gives no hints.
     */
    specStatsSummary?(organizationId: string, environmentId: string): Promise<StoredSpecStatsSummary | null>;
}

/** Spec rows only an active suite keeps fresh; a spec deleted from the suite stops counting after this. */
export const SPEC_STATS_WINDOW_DAYS = 30;

export interface StoredSpecStatsSummary {
    specs: number;
    totalMs: number;
    longestMs: number;
    shardStartMs?: number;
    claimMs?: number;
    pullStartMs?: number;
}

export const RUNTIME_SUITE_READER = Symbol.for('RuntimeApi.SuiteReader');
