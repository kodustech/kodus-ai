import { memberTokensOf } from '@libs/runtime/run/run-workspace';
import { DBOS } from '@dbos-inc/dbos-sdk';
import { jsonTupleHex } from '@libs/runtime/contracts/derive-id';
import { Inject, Injectable, Logger, OnApplicationShutdown, OnModuleInit, Optional } from '@nestjs/common';

import type { RuntimeEnvironmentSetupRequested, RuntimeSuiteRequested } from '@libs/runtime/contracts/runtime-commands';

import { isForkApprovalRequired, isTerminal, RunProjectionStore, RuntimeRunProjection, RuntimeRunRequested, type RunQueueWait } from '@libs/runtime/run';
import { ATTR, RuntimeMetrics, withRunSpan } from '@libs/runtime/telemetry';

import { COMMAND_STORE, RUNTIME_CONFIG, RUNTIME_RUN_PROJECTION_STORE, WorkerConfig } from '../../shared/config';
import type { DistributedLocks } from '../../shared/persistence/locks';
import type { CommandStore } from '../../shared/persistence/pg-command-store';
import { admissionWaitMs, hostFailureOfAdmission, type AdmissionReason, type AdmissionRecord, type AdmissionRef } from '../../shared/admission/admission-contract';
import { capacityBlocked } from '../env/hub-environment-runtime';
import { DEFAULT_MACHINE_SIZE_PRESET, MACHINE_SIZES, type MachineSize } from '@libs/runtime/contracts/machine-size';
import type { TimeoutCause } from '@libs/runtime/contracts/enums';
import { awaitForkApproval, finalizeStoppedRun, QUEUE_TIMEOUT_MS, RUN_TIMEOUT_MS, RunOptions, runRuntimeRun } from '../run/run-orchestrator';
import type { ForkApprovalMessage, RunDeps } from '../run/ports';
import { ENVIRONMENT_SETUP_SERVICE, EnvironmentSetupService, strandedSetupBlockerOf, type StrandedSetupCause } from '../setup/environment-setup.service';
import { SUITE_SERVICE, type SuiteService } from '../suite/suite-service';
import { RUN_DEPS_FACTORY, RunDepsFactory } from './run-deps.factory';
import { ADMISSION_COORDINATOR, AdmissionCoordinator, admissionRefOf } from './admission-coordinator';
import type { StuckDetector } from '../maintenance/stuck-detector';
import { queueRegistrations } from './queue-limits';
import { queueWaits, releasableRuns } from './queue-line';
import { earlierRunningSetups, SETUP_TURN_MAX_WAIT_MS, setupTurn, type SetupTurn } from './setup-turn';
import { dbosWorkflowHistory, pruneWorkflowHistory, type WorkflowHistory, type WorkflowRetentionOptions } from '../../shared/persistence/workflow-retention';
import { ExecutorLiveness } from '../../shared/persistence/executor-registry';
import { RUN_ENGINE_EXECUTORS, type DrainTarget, type ExecutorLifecycle } from '../drain/executor-lifecycle';

// The Run as a DBOS Transact workflow (ADR-046): workflowID = runId makes the
// start idempotent, the queue is partitioned by org for fairness, and every
// phase is a checkpointed step. The Runtime database holds the DBOS tables.
//
// A fork PR first runs its approval gate, a workflow off the queue: waiting
// days for a maintainer never holds a queue slot. Once approved, the gate
// enqueues the Run itself (workflowID `${runId}:run`) and waits for it.
//
// DBOS takes the partitions' heads in a random order, so a Run is enqueued held
// (DELAYED for its queue budget) and the queue line releases the oldest first
// (queue-line.ts, releaseQueue): waiting longer means starting sooner.

export const RUN_QUEUE = 'runtime-runs';
export const RUN_WORKFLOW = 'runtimeRun';
export const FORK_GATE_WORKFLOW = 'runtimeForkGate';
export const STOP_WORKFLOW = 'runtimeRunStop';
/** Environment setups: their own queue, RUNTIME_SETUP_PER_ORG setups at a time per org (fair, and a setup never takes a Run's slot). */
export const SETUP_QUEUE = 'runtime-setups';
export const SETUP_WORKFLOW = 'runtimeEnvironmentSetup';
/** E2E suite runs (docs/runtime/e2e-suites.md section 11): their own queue, RUNTIME_SUITE_PER_ORG per org at a time, so a suite that holds several hosts for tens of minutes never takes a Run's or a setup's slot. */
export const SUITE_QUEUE = 'runtime-suites';

/**
 * A PR's suite (CI mode, a Run's) is dequeued before a main baseline or a shadow run: a person waits on the PR's check, while a
 * baseline only refreshes what main does. DBOS dequeues lower values first; the order within one priority stays first in, first out.
 */
export const suitePriorityOf = (mode: RuntimeSuiteRequested['mode']): number => (mode === 'baseline' || mode === 'shadow' ? 10 : 0);
export const SUITE_WORKFLOW = 'runtimeSuite';
/** One workflow per suite run: a request delivered twice, or a retry with the same key, finds it. */
export const suiteWorkflowId = (suiteRunId: string) => `suite:${suiteRunId}`;
export const ADMISSION_QUEUE = 'runtime-admissions';
export const EXECUTION_QUEUE = 'runtime-executions';
export const ADMISSION_WORKFLOW = 'runtimeAdmission';
export const ADMISSION_FINALIZE_QUEUE = 'runtime-admission-finalizers';
export const setupWorkflowId = (key: string) => `setup:${key}`;
/** The workflow ids of one environment's own setups: the product's default key is `<environmentId>:<requestedAt>`. */
const environmentSetupPrefix = (environmentId: string) => `setup:${environmentId}:`;
/** How often a setup that waits for an earlier setup of its environment looks again. */
export const SETUP_TURN_POLL_MS = 2_000;
/** Setup records whose workflow the sweep reads per tick (the oldest updates first). */
export const SETUP_SWEEP_BATCH = 50;
/**
 * How long a setup's record has gone unwritten before the sweep ends it for a workflow that was cancelled or errored:
 * a step that was running when it was cancelled reads the signal and stops first, so it never writes after the end.
 */
export const SETUP_STRANDED_GRACE_MS = 2 * 60_000;
/** The queued Run a fork's gate starts once approved. */
export const approvedRunWorkflowId = (runId: string) => `${runId}:run`;
const runIdOfWorkflow = (workflowId: string) => workflowId.replace(/:run$/, '');
/** Workflow ids per DBOS query of the sweep (two per live Run: its workflow and its approved fork). */
export const SWEEP_BATCH = 200;
export const admissionAttemptWorkflowId = (ref: AdmissionRef, generation: number, ownerEpoch: number, repairBucket?: number) =>
    `admission:${jsonTupleHex([ref.organizationId, ref.kind, ref.key])}:${generation}:${ownerEpoch}${repairBucket === undefined ? '' : `:repair:${repairBucket}`}`;

interface SetupWorkflowOptions {
    admissionRef?: AdmissionRef;
    admissionBlocker?: { kind: 'resources' | 'platform' | 'capacity'; signature: string; message: string };
}
const runRef = (req: Pick<RuntimeRunRequested, 'organizationId' | 'runId'>): AdmissionRef => ({ organizationId: req.organizationId, kind: 'run', key: req.runId });
const terminalAdmission = (reason: AdmissionReason): StopState => reason === 'deadline' || reason === 'attempt_limit' ? 'timed_out' : reason === 'cancelled' ? 'cancelled' : 'errored';
/** A Run the admission ended at its deadline or attempt limit never got room: Kodus's capacity, not a slow Run. */
const admissionTimeoutCause = (state: StopState): TimeoutCause | undefined => (state === 'timed_out' ? 'capacity' : undefined);
const admissionMessage = (reason: string) => `Runtime admission: ${reason}; Run again`;

/**
 * A refusal because the fleet gave the host up (`host:<failure>`): the host_unavailable blocker the placement path
 * gives for the same failure (hub-environment-runtime.ts refusalBlocker), so the Run and the setup say the same words
 * (run/host-failure-words.ts) whichever path placed them. Undefined for any other refusal.
 */
export function hostFailedBlocked(reason: string): ReturnType<typeof capacityBlocked> | undefined {
    const failure = hostFailureOfAdmission(reason);
    return failure ? capacityBlocked({ refused: 'host_unavailable', pool: '', reason: failure }) : undefined;
}

/**
 * A refusal because no host pool of the environment's machine size (or larger) serves the org (placement `sizeUnserved`):
 * the size_unavailable blocker, so the Run and the setup end on the machine-size card. Running again is refused the same
 * way; only another size changes it. Undefined for any other refusal.
 */
export function sizeUnservedBlocked(reason: string, size: MachineSize | undefined): ReturnType<typeof capacityBlocked> | undefined {
    return reason === 'size_unavailable' ? capacityBlocked({ refused: 'size_unavailable', size: size ?? { ...MACHINE_SIZES[DEFAULT_MACHINE_SIZE_PRESET] }, largest: null, unserved: true }) : undefined;
}

/** The setup's blocker for an environment whose machine size no host serves: size_unavailable, kind resources. */
function sizeUnservedBlocker(reason: string, size: MachineSize | undefined): { kind: 'resources'; signature: string; message: string } | undefined {
    const b = sizeUnservedBlocked(reason, size)?.blockers[0];
    return b ? { kind: 'resources', signature: b.signature, message: b.message } : undefined;
}

/** The setup's blocker for a host the fleet gave up: host_unavailable, kind capacity, with the host's words. */
function hostFailedBlocker(reason: string): { kind: 'capacity'; signature: string; message: string } | undefined {
    const b = hostFailedBlocked(reason)?.blockers[0];
    return b ? { kind: 'capacity', signature: b.signature, message: b.message } : undefined;
}

/** The Run's env with every acquire answered by `blocked`: nothing is sent to a cell, the Run ends as a blocked boot does. */
export function blockedEnv<E extends RunDeps['env']>(env: E, blocked: ReturnType<typeof capacityBlocked>): E {
    return Object.assign(Object.create(env) as E, { acquire: async () => blocked });
}
const stoppedRequest = (req: RuntimeRunRequested): StoppedRun => ({ runId: req.runId, organizationId: req.organizationId, attempt: req.attempt, correlationId: req.correlationId, headSha: req.pullRequest.headSha });
export class AdmissionInputConflictError extends Error {
    readonly code = 'admission_conflict';
    constructor() { super('admission input conflicts with an existing execution'); this.name = 'AdmissionInputConflictError'; }
}

export const APPROVAL_TOPIC = 'fork_approved';
const APPROVAL_WAIT_SECONDS = 7 * 24 * 3_600;
const MAINTENANCE_LOCK = 'runtime-worker/maintenance';
/** One replica releases the queue line at a time: two at once could release a Run more than the free slots. */
export const QUEUE_LINE_LOCK = 'runtime-worker/queue-line';
/** How often a replica releases the line (and after every enqueue): under the queue's own poll (MACHINE_QUEUE_POLL_MS). */
export const QUEUE_LINE_EVERY_MS = 2_000;
/** What a released Run's delay is set to: DBOS moves it to ENQUEUED on its next pass over delayed workflows (1 s). */
const RELEASE_DELAY_SECONDS = 0.001;
/** A held Run's queue wait is written again after this long even when unchanged: replicas take turns at the line, and one may hold an older copy. */
export const QUEUE_WAIT_REWRITE_MS = 60_000;
export const RUN_ENGINE_LOCKS = Symbol('RUN_ENGINE_LOCKS');
export const RUN_ENGINE_RETENTION = Symbol('RUN_ENGINE_RETENTION');
export const RUN_ENGINE_STUCK = Symbol('RUN_ENGINE_STUCK');
/** DBOS's history as retention reads and deletes it (workflow-retention.ts); absent: DBOS itself. */
export const RUN_ENGINE_WORKFLOW_HISTORY = Symbol('RUN_ENGINE_WORKFLOW_HISTORY');
/** Overrides of WORKFLOW_RETENTION_DEFAULTS (age, batch, cap, budget). */
export const RUN_ENGINE_WORKFLOW_RETENTION = Symbol('RUN_ENGINE_WORKFLOW_RETENTION');
const RETENTION_EVERY_MS = 3_600_000;
/** How long a drained executor's shutdown waits for workflows DBOS still holds (none, once drained). */
const DRAINED_SHUTDOWN_WAIT_MS = 60_000;

export type StoppedRun = { runId: string; attempt: number; organizationId: string; correlationId: string; headSha: string };
export type StopState = 'superseded' | 'cancelled' | 'timed_out' | 'errored';

/**
 * The steps that hand the product a publication (the comment, the check, the
 * progress edits) go through the broker: a broker that restarts must not end
 * the Run without its comment (demo-grafana #7: RabbitMQ down at 09:08, the Run
 * errored and the PR kept "running"). The requester's confirm deadline fails
 * the try; DBOS retries it for ~10 min. Publication keys make a retry
 * idempotent (ADR-052). Other steps keep one try: a retried LLM call costs.
 */
export const PUBLISH_STEP_RETRY = { retriesAllowed: true, maxAttempts: 8, intervalSeconds: 5, backoffRate: 2 } as const;
export const isPublishStep = (name: string) => name === 'publish' || name.startsWith('publish:');
/** The executor's fence (ExecutorLifecycle.assertOwned), checked before every step; set by the one engine of the process. */
let stepFence: (() => void) | undefined;
const dbosStep: RunDeps['step'] = (name, fn) => {
    stepFence?.();
    return DBOS.runStep(fn, isPublishStep(name) ? { name, ...PUBLISH_STEP_RETRY } : { name });
};
const stoppedRun = (run: RuntimeRunProjection): StoppedRun => ({
    runId: run.runId,
    attempt: run.attempt,
    organizationId: run.organizationId,
    correlationId: run.correlationId,
    headSha: run.headSha,
});

@Injectable()
export class RunEngineService implements OnModuleInit, OnApplicationShutdown, DrainTarget {
    private readonly logger = new Logger('RunEngine');
    private runWorkflow!: (req: RuntimeRunRequested, opts: RunOptions) => Promise<unknown>;
    private forkGateWorkflow!: (req: RuntimeRunRequested) => Promise<unknown>;
    private stopWorkflow!: (run: StoppedRun, state: StopState, reason: string, timeoutCause?: TimeoutCause) => Promise<unknown>;
    private setupWorkflow?: (cmd: RuntimeEnvironmentSetupRequested, opts?: SetupWorkflowOptions) => Promise<unknown>;
    private admissionWorkflow?: (ref: AdmissionRef, generation: number) => Promise<void>;
    private suiteWorkflow?: (cmd: RuntimeSuiteRequested) => Promise<unknown>;
    private sweeper?: NodeJS.Timeout;
    private queueLine?: NodeJS.Timeout;
    /** The queue line pass in flight on this replica, and the one queued behind it (releaseQueue). */
    private queueLinePass?: Promise<string[]>;
    private queueLineNext?: Promise<string[]>;
    /** The queue wait this replica last wrote to each held Run's projection, and when (recordQueueWaits). */
    private readonly queueWaitsWritten = new Map<string, { key: string; at: number }>();
    private lastRetentionAt = 0;
    launched = false;

    /** RUNTIME_QUEUE_TIMEOUT_MS; a config built before it existed (a test's) keeps the 30 min. */
    private get queueTimeoutMs(): number {
        return this.config.queueTimeoutMs ?? QUEUE_TIMEOUT_MS;
    }

    /** How the Runs queue takes a Run: in the org's partition, held in the line for its whole queue budget. */
    private runEnqueueOptions(organizationId: string) {
        return { queuePartitionKey: organizationId, delaySeconds: Math.ceil(this.queueTimeoutMs / 1_000) };
    }

    constructor(
        @Inject(RUNTIME_CONFIG) private readonly config: WorkerConfig,
        @Inject(RUN_DEPS_FACTORY) private readonly depsFactory: RunDepsFactory,
        @Inject(RUNTIME_RUN_PROJECTION_STORE) private readonly projection: RunProjectionStore,
        @Inject(RuntimeMetrics) private readonly metrics: RuntimeMetrics,
        @Inject(COMMAND_STORE) private readonly commands: CommandStore,
        @Inject(RUN_ENGINE_LOCKS) private readonly locks: DistributedLocks,
        @Optional() @Inject(ENVIRONMENT_SETUP_SERVICE) private readonly setup?: Pick<EnvironmentSetupService, 'run'> & Partial<Pick<EnvironmentSetupService, 'runningSetups' | 'endStranded'>>,
        @Optional() @Inject(RUN_ENGINE_RETENTION) private readonly retention?: () => Promise<number>,
        @Optional() @Inject(ADMISSION_COORDINATOR) private readonly admission?: AdmissionCoordinator,
        @Optional() @Inject(RUN_ENGINE_STUCK) private readonly stuck?: Pick<StuckDetector, 'pass'>,
        @Optional() @Inject(RUN_ENGINE_WORKFLOW_HISTORY) private readonly workflows: WorkflowHistory = dbosWorkflowHistory,
        @Optional() @Inject(RUN_ENGINE_WORKFLOW_RETENTION) private readonly workflowRetention?: Partial<WorkflowRetentionOptions>,
        @Optional() @Inject(SUITE_SERVICE) private readonly suite?: Pick<SuiteService, 'run'>,
        /** This task's executor row, heartbeat, fence and drain (worker/drain). Absent: the sweep reads no liveness, as before the table. */
        @Optional() @Inject(RUN_ENGINE_EXECUTORS) private readonly executors?: ExecutorLifecycle,
    ) {}

    async onModuleInit() {
        if (this.config.durableAdmission && !this.admission) throw new Error('durable admission coordinator is required');
        const factory = this.depsFactory;
        const approvals = {
            has: (runId: string, headSha: string) => this.commands.hasForkApproval(runId, headSha),
            wait: (_runId: string) => DBOS.recv<ForkApprovalMessage>(APPROVAL_TOPIC, APPROVAL_WAIT_SECONDS),
        };
        this.runWorkflow = DBOS.registerWorkflow(async (req: RuntimeRunRequested, opts: RunOptions) => this.executeRun(req, opts ?? {}), {
            name: RUN_WORKFLOW,
        });
        this.forkGateWorkflow = DBOS.registerWorkflow(
            async (req: RuntimeRunRequested) => {
                const gate = await awaitForkApproval(req, { ...factory.forRun(req), approvals, step: dbosStep });
                if (!('approved' in gate)) return gate;
                if (this.config.durableAdmission) {
                    const record = await dbosStep('fork:admission-approved', async () => {
                        const transition = await this.admission!.store.approveRun(runRef(req), {
                            repoToken: gate.approved.repoToken,
                            ...(gate.approved.prRepoToken ? { prRepoToken: gate.approved.prRepoToken } : {}),
                            runToken: gate.approved.runToken,
                            // The member tokens the approved Run holds, so the stored payload boots as the Run does.
                            ...(memberTokensOf(gate.approved) ? { workspace: memberTokensOf(gate.approved) } : {}),
                        }, this.admission!.limits);
                        if (!transition.record) return null;
                        const { payload, ...control } = transition.record;
                        return { ...control, options: payload?.kind === 'run' ? payload.options : undefined };
                    });
                    if (!record || record.state === 'awaiting_approval') throw new Error('fork admission approval could not be persisted');
                    const { options, ...control } = record;
                    const input: AdmissionRecord = { ...control, payload: { kind: 'run', request: gate.approved, options } };
                    await this.ensureAdmissionExecution(input, dbosStep);
                    await this.scheduleAdmission(input, dbosStep);
                    return DBOS.retrieveWorkflow(approvedRunWorkflowId(req.runId)).getResult();
                }
                const queuedAt = await dbosStep('fork:queued-at', async () => new Date().toISOString());
                // Held in the line like any Run; a replica's next release pass lets it in by its age.
                const handle = await DBOS.startWorkflow(this.runWorkflow, {
                    workflowID: approvedRunWorkflowId(req.runId),
                    queueName: RUN_QUEUE,
                    enqueueOptions: this.runEnqueueOptions(req.organizationId),
                })(gate.approved, { forkApproved: true, queuedAt });
                return handle.getResult();
            },
            { name: FORK_GATE_WORKFLOW },
        );
        this.stopWorkflow = DBOS.registerWorkflow(
            async (run: StoppedRun, state: StopState, reason: string, timeoutCause?: TimeoutCause) => finalizeStoppedRun({ ...factory.forStop(run), step: dbosStep }, run, state, reason, timeoutCause),
            { name: STOP_WORKFLOW },
        );
        const setup = this.setup;
        if (setup) {
            this.setupWorkflow = DBOS.registerWorkflow(async (cmd: RuntimeEnvironmentSetupRequested, opts?: SetupWorkflowOptions) => this.executeSetup(cmd, opts ?? {}), { name: SETUP_WORKFLOW });
        }
        const suite = this.suite;
        if (suite) {
            // The suite's steps are the service's own (`suite:start`, `suite:run`): a replay takes what it journalled.
            this.suiteWorkflow = DBOS.registerWorkflow(async (cmd: RuntimeSuiteRequested) => suite.run(cmd, dbosStep, { cancellationSignal: () => DBOS.stepStatus?.cancelSignal }), { name: SUITE_WORKFLOW });
        }
        if (this.config.durableAdmission) {
            this.admissionWorkflow = DBOS.registerWorkflow(async (ref: AdmissionRef, generation: number) => this.admission!.attempt(ref, generation, {
                step: dbosStep,
                schedule: async (nextRef, nextGeneration, nextAt) => {
                    const row = await dbosStep('admission:retry-reference', async () => {
                        const current = await this.admission!.store.get(nextRef);
                        return current && current.generation === nextGeneration ? { ...admissionRefOf(current), generation: current.generation, ownerEpoch: current.ownerEpoch, nextAt } : null;
                    });
                    if (row) await this.enqueueAdmissionAttempt(row, dbosStep);
                },
                wake: (id) => DBOS.setWorkflowDelay(id, 0.001),
            }), { name: ADMISSION_WORKFLOW });
        }
        DBOS.setConfig({ name: 'kody-runtime', systemDatabaseUrl: this.config.databaseUrl, logLevel: this.config.dbosLogLevel, applicationVersion: this.config.releaseVersion, ...(this.config.executorId ? { executorID: this.config.executorId } : {}) });
        // Launch order (docs/runtime/run-path.md, "Deploys"): the executor's row and its heartbeat before DBOS launches, so
        // every workflow it recovers or dequeues already has a live row behind it and a slow launch never lapses it; then,
        // with RUNTIME_EXECUTOR_ID=@auto, the step fence and this release made the latest, so a rollback to an older release
        // name dequeues and sets the queues as the release it replaced did; then the queues. A fixed id launches as before
        // the table (the row is only a record).
        await this.executors?.register();
        await DBOS.launch();
        if (this.executors?.identity.auto) {
            stepFence = () => this.executors!.assertOwned();
            await this.makeLatest();
        }
        for (const [name, options] of queueRegistrations(this.config, { execution: EXECUTION_QUEUE, admission: ADMISSION_QUEUE, finalize: ADMISSION_FINALIZE_QUEUE, runs: RUN_QUEUE, setups: SETUP_QUEUE, ...(this.suite ? { suites: SUITE_QUEUE } : {}) })) {
            await DBOS.registerQueue(name, options);
        }
        this.launched = true;
        this.logger.log({ msg: 'dbos.launched', queue: this.config.durableAdmission ? EXECUTION_QUEUE : RUN_QUEUE, partitionConcurrency: this.config.partitionConcurrency, globalConcurrency: this.config.globalConcurrency });
        this.startTimers();
        this.executors?.start(this);
    }

    /** The maintenance tick (sweeper replicas) and the queue line (every replica, sweeper or not: a held Run starts only when a line pass releases it). */
    private startTimers(): void {
        if (this.config.sweeper && !this.sweeper) {
            this.sweeper = setInterval(() => void this.maintenanceTick(), 15_000);
            this.sweeper.unref?.();
        }
        if (!this.config.durableAdmission && !this.queueLine) {
            this.queueLine = setInterval(() => void this.releaseQueue(), QUEUE_LINE_EVERY_MS);
            this.queueLine.unref?.();
        }
    }

    async onApplicationShutdown() {
        this.executors?.stop();
        this.stopTimers();
        // A drained executor has nothing left in flight: its shutdown waits for what DBOS still holds. Otherwise as
        // before, no wait (a Run's next start resumes it from its last step).
        if (this.launched) await (this.executors?.drained ? DBOS.shutdown({ workflowCompletionTimeoutMS: DRAINED_SHUTDOWN_WAIT_MS }) : DBOS.shutdown());
    }

    /**
     * DBOS treats the version with the newest timestamp as the latest: it dequeues unversioned workflows and sets the
     * queues. A new version name is inserted as the latest; a name that already exists (a rollback, a restart) is not
     * retimed by DBOS, so this executor retimes its own. With one executor per deploy that changes nothing but a rollback.
     */
    private async makeLatest(): Promise<void> {
        try {
            await DBOS.setLatestApplicationVersion(this.config.releaseVersion);
        } catch (e) {
            this.logger.warn({ msg: 'dbos.set_latest_failed', release: this.config.releaseVersion, error: (e as Error)?.message });
        }
    }

    // ---- DrainTarget (worker/drain): what a draining executor asks of the engine ----

    async latestRelease(): Promise<string> {
        return (await DBOS.getLatestApplicationVersion()).versionName;
    }

    stopTimers(): void {
        if (this.sweeper) clearInterval(this.sweeper);
        if (this.queueLine) clearInterval(this.queueLine);
        this.sweeper = undefined;
        this.queueLine = undefined;
    }

    /**
     * What keeps a draining executor up: its own PENDING workflows of its release, fork gates apart. A gate waits days on
     * a maintainer: it is the newer release's sweep's once this task is drained (recovered and moved, same id). Queued
     * workflows of this release are not counted: dispatch is off before the row reads draining, so this task never
     * dequeues them, and the newer release's sweep moves or ends them. The drain moves nothing itself: every workflow has
     * one mover, the sweep, so two processes never cancel and rewind the same one.
     */
    async outstandingWork(): Promise<number> {
        const pending = await DBOS.listWorkflows({ applicationVersion: this.config.releaseVersion, executorId: this.ownExecutorId, status: 'PENDING', loadInput: false, loadOutput: false });
        return pending.filter((wf) => wf.workflowName !== FORK_GATE_WORKFLOW).length;
    }

    async stopDispatch(): Promise<void> {
        await DBOS.deactivateEventReceivers();
    }

    /** A drain undone (the task it drained for died): this release the latest again, dispatch and the timers back on. */
    async resume(): Promise<void> {
        await this.makeLatest();
        await DBOS.initEventReceivers();
        this.startTimers();
    }

    /** The DBOS executor id this process runs under ('local' when none is configured, as DBOS does). */
    private get ownExecutorId(): string {
        return this.config.executorId ?? 'local';
    }

    /**
     * Enqueues the Run on the fair queue; a repeated runId returns the existing
     * workflow. A fork starts its approval gate instead (off the queue).
     */
    async start(req: RuntimeRunRequested) {
        if (this.config.durableAdmission) {
            const existing = await this.projection.get(req.runId, { organizationId: req.organizationId });
            if (existing && isTerminal(existing.state)) return req.runId;
            const accepted = await this.admission!.store.accept({ kind: 'run', request: req }, this.admission!.limits);
            if (!('record' in accepted)) {
                const canonical = await this.admission!.store.get(runRef(req));
                if (canonical) return req.runId;
                if (accepted.status === 'conflict') throw new AdmissionInputConflictError();
                if (existing) await this.finalize(stoppedRequest(req), 'errored', admissionMessage(accepted.status), true);
                return req.runId;
            }
            if (accepted.record.state === 'awaiting_approval') {
                const gate = await DBOS.startWorkflow(this.forkGateWorkflow, { workflowID: req.runId })(req);
                return gate.workflowID;
            }
            await this.ensureAdmissionExecution(accepted.record);
            if (accepted.record.state === 'cancelled') await DBOS.cancelWorkflow(accepted.record.executionId ?? req.runId);
            else await this.scheduleAdmission(accepted.record);
            return accepted.record.executionId ?? req.runId;
        }
        // The workflow id made a repeated runId return its workflow; retention deletes old ones, so a Run
        // already final is answered from the projection and never started again.
        const existing = await this.projection.get(req.runId, { organizationId: req.organizationId });
        if (existing && isTerminal(existing.state)) return req.runId;
        if (isForkApprovalRequired(req)) {
            const gate = await DBOS.startWorkflow(this.forkGateWorkflow, { workflowID: req.runId })(req);
            return gate.workflowID;
        }
        const handle = await DBOS.startWorkflow(this.runWorkflow, {
            workflowID: req.runId,
            queueName: RUN_QUEUE,
            enqueueOptions: this.runEnqueueOptions(req.organizationId),
        })(req, {});
        // At once, so a Run with room never waits for the next pass.
        await this.releaseQueue();
        return handle.workflowID;
    }

    /**
     * One pass of the queue line: the held Runs DBOS lists on the Runs queue, released oldest first while
     * the global and per-org limits have room (queue-line.ts). One replica at a time; a pass that finds
     * another one running does nothing (the next comes within QUEUE_LINE_EVERY_MS). Never throws: a
     * failed pass is logged, and a Run left held is released by the next one or swept at its queue limit.
     *
     * One pass at a time per replica: a call while one runs shares a single follow-up pass (the running
     * one may have listed before the caller's Run). The broker handlers call it under their PR lock, so
     * the lock pool counts one queue line connection per replica (WorkerConfig.pg.lockPoolMax), not one
     * per handler.
     */
    releaseQueue(now?: Date): Promise<string[]> {
        if (!this.queueLinePass) return this.startQueueLinePass(now);
        this.queueLineNext ??= this.queueLinePass.then(() => {
            this.queueLineNext = undefined;
            return this.startQueueLinePass();
        });
        return this.queueLineNext;
    }

    private startQueueLinePass(now?: Date): Promise<string[]> {
        const pass: Promise<string[]> = this.queueLineOnce(now ?? new Date()).finally(() => {
            if (this.queueLinePass === pass) this.queueLinePass = undefined;
        });
        this.queueLinePass = pass;
        return pass;
    }

    private async queueLineOnce(now: Date): Promise<string[]> {
        try {
            const released = await this.locks.tryWithLock(QUEUE_LINE_LOCK, async () => {
                const listed = await DBOS.listWorkflows({ queueName: RUN_QUEUE, status: ['PENDING', 'ENQUEUED', 'DELAYED'], loadInput: false, loadOutput: false });
                const global = this.config.globalConcurrency;
                const entries = listed.map((w) => ({ workflowID: w.workflowID, organizationId: w.queuePartitionKey, createdAt: w.createdAt, status: String(w.status), delayUntilEpochMS: w.delayUntilEpochMS }));
                const limits = { global, perOrg: Math.min(this.config.partitionConcurrency, global) };
                const ids = releasableRuns(entries, limits, now.getTime());
                for (const id of ids) await DBOS.setWorkflowDelay(id, RELEASE_DELAY_SECONDS);
                if (ids.length) this.logger.log({ msg: 'queue.released', runs: ids.length, waiting: listed.length - ids.length });
                await this.recordQueueWaits(queueWaits(entries, limits, now.getTime(), ids), ids, now.getTime());
                return ids;
            });
            return released ?? [];
        } catch (e) {
            this.logger.warn({ msg: 'queue.release_failed', error: (e as Error)?.message });
            return [];
        }
    }

    /**
     * Writes why each held Run still waits (queue-line.ts queueWaits) to its projection, for the Run page: only
     * when it changed since this replica last wrote it, or QUEUE_WAIT_REWRITE_MS ago (another replica may have
     * written a newer one since). A Run the pass released gets null, as the reason no longer holds. Best effort:
     * a write that fails is logged and tried again on the next pass; the line never waits on it.
     */
    private async recordQueueWaits(waits: Map<string, RunQueueWait>, released: readonly string[], now: number): Promise<void> {
        const writes: Array<[string, RunQueueWait | null]> = released.map((id) => [id, null]);
        for (const id of [...this.queueWaitsWritten.keys()]) if (!waits.has(id)) this.queueWaitsWritten.delete(id);
        for (const [id, wait] of waits) {
            const key = JSON.stringify(wait);
            const last = this.queueWaitsWritten.get(id);
            if (last?.key === key && now - last.at < QUEUE_WAIT_REWRITE_MS) continue;
            this.queueWaitsWritten.set(id, { key, at: now });
            writes.push([id, wait]);
        }
        for (const [id, queueWait] of writes) {
            // An approved fork Run waits under `<runId>:run`; its projection row is the Run's. A row this pass cannot
            // find is never created here (an upsert would insert one with no organization).
            const runId = id.endsWith(':run') ? id.slice(0, -':run'.length) : id;
            await (async () => {
                if (!(await this.projection.get(runId))) return;
                await this.projection.upsert(runId, { queueWait });
            })().catch((e) => {
                this.queueWaitsWritten.delete(id);
                this.logger.warn({ msg: 'queue.wait_write_failed', runId, error: (e as Error)?.message });
            });
        }
    }

    /**
     * Enqueues an environment setup on the per-org setup queue and returns
     * once DBOS holds it durably; the same command key starts it once.
     * False when this worker has no setup service.
     */
    async startSetup(cmd: RuntimeEnvironmentSetupRequested): Promise<string | false> {
        if (!this.setupWorkflow) return false;
        if (this.config.durableAdmission) {
            const accepted = await this.admission!.store.accept({ kind: 'setup', request: cmd }, this.admission!.limits);
            if (!('record' in accepted)) {
                const canonical = await this.admission!.store.get({ organizationId: cmd.organizationId, kind: 'setup', key: cmd.key });
                if (canonical) return canonical.executionId ?? setupWorkflowId(cmd.key);
                if (accepted.status === 'conflict') throw new AdmissionInputConflictError();
                // Rejection records only public setup identity; no large recipe or credential input is retained.
                const { environmentId, organizationId, teamId, repositoryId, repositoryName, requestedBy, requestedAt, key } = cmd;
                const handle = await DBOS.startWorkflow(this.setupWorkflow, { workflowID: `${setupWorkflowId(key)}:admission-rejected`, queueName: ADMISSION_FINALIZE_QUEUE, enqueueOptions: { queuePartitionKey: organizationId } })(
                    { environmentId, organizationId, teamId, repositoryId, repositoryName, requestedBy, requestedAt, key },
                    { admissionBlocker: { kind: 'resources', signature: accepted.status, message: admissionMessage(accepted.status) } },
                );
                return handle.workflowID;
            }
            await this.ensureAdmissionExecution(accepted.record);
            if (accepted.record.state === 'cancelled') await DBOS.cancelWorkflow(accepted.record.executionId ?? setupWorkflowId(cmd.key));
            else await this.scheduleAdmission(accepted.record);
            return accepted.record.executionId ?? setupWorkflowId(cmd.key);
        }
        const handle = await DBOS.startWorkflow(this.setupWorkflow, {
            workflowID: setupWorkflowId(cmd.key),
            queueName: SETUP_QUEUE,
            enqueueOptions: { queuePartitionKey: cmd.organizationId },
        })(cmd);
        return handle.workflowID;
    }

    /**
     * Enqueues an e2e suite run on the per-org suite queue and returns once DBOS holds it durably; the same suite run starts
     * once. False when this worker has no suite service. A suite does not go through durable admission: its hosts are asked
     * for as fleet demand, and the queue's limits bound how many run at once.
     */
    async startSuite(cmd: RuntimeSuiteRequested): Promise<string | false> {
        if (!this.suiteWorkflow) return false;
        const handle = await DBOS.startWorkflow(this.suiteWorkflow, {
            workflowID: suiteWorkflowId(cmd.suiteRunId),
            queueName: SUITE_QUEUE,
            enqueueOptions: { queuePartitionKey: cmd.organizationId, priority: suitePriorityOf(cmd.mode) },
        })(cmd);
        return handle.workflowID;
    }

    /** Cancels a suite run's workflow: its step's cancel signal aborts, so the engine stops its commands and releases its claims and demand. */
    async cancelSuite(suiteRunId: string): Promise<void> {
        if ((await DBOS.getWorkflowStatus(suiteWorkflowId(suiteRunId))) !== null) await DBOS.cancelWorkflow(suiteWorkflowId(suiteRunId));
    }

    /** Delivers a fork approval to the waiting gate, once per approval key. */
    async approve(runId: string, headSha: string, key: string, tokens?: ForkApprovalMessage['tokens']) {
        const message: ForkApprovalMessage = { headSha, ...(tokens ? { tokens } : {}) };
        await DBOS.send(runId, message, APPROVAL_TOPIC, key);
    }

    /**
     * Cancels the Run (its gate and its queued workflow), then starts the
     * workflow that releases, transitions and publishes, and returns at once:
     * a broker handler that stops many Runs never waits on any of them.
     */
    async stop(run: StoppedRun, state: StopState, reason: string, timeoutCause?: TimeoutCause): Promise<string> {
        if (this.config.durableAdmission) {
            const cancelled = await this.admission!.store.cancel(runRef(run), state === 'timed_out' ? 'deadline' : state === 'errored' ? 'unavailable' : 'cancelled');
            if (cancelled.changed && cancelled.releasedTicket) {
                const cleanup = await this.admission!.cleanupTicket(cancelled.releasedTicket);
                if (cleanup.status === 'failed') this.logger.warn({ msg: 'admission.ticket_cleanup_failed', organizationId: run.organizationId, key: run.runId, reason: cleanup.reason });
            }
        }
        await DBOS.cancelWorkflow(run.runId);
        if ((await DBOS.getWorkflowStatus(approvedRunWorkflowId(run.runId))) !== null) await DBOS.cancelWorkflow(approvedRunWorkflowId(run.runId));
        return this.finalize(run, state, reason, false, timeoutCause);
    }

    private async finalize(run: StoppedRun, state: StopState, reason: string, bounded = false, timeoutCause?: TimeoutCause): Promise<string> {
        const input: StoppedRun = { runId: run.runId, organizationId: run.organizationId, attempt: run.attempt, correlationId: run.correlationId, headSha: run.headSha };
        const handle = await DBOS.startWorkflow(this.stopWorkflow, { workflowID: `${input.runId}:stop`, ...(bounded ? { queueName: ADMISSION_FINALIZE_QUEUE, enqueueOptions: { queuePartitionKey: input.organizationId } } : {}) })(input, state, reason, timeoutCause);
        return handle.workflowID;
    }

    status(runId: string) {
        return DBOS.getWorkflowStatus(runId);
    }

    result(runId: string) {
        return DBOS.retrieveWorkflow(runId).getResult();
    }

    private async executeRun(req: RuntimeRunRequested, opts: RunOptions): Promise<unknown> {
        const ref = opts.admissionRef;
        if (!ref) return runRuntimeRun(req, { ...this.depsFactory.forRun(req), step: dbosStep, cancellationSignal: () => DBOS.stepStatus?.cancelSignal }, opts);
        if (!this.admission) throw new Error('admission coordinator unavailable');
        const executionId = opts.forkApproved ? approvedRunWorkflowId(req.runId) : req.runId;
        const decision = await dbosStep('admission:execute', () => this.admission!.begin(ref, executionId));
        let completed = false;
        // Once, by whichever comes first: the Run's end (its e2e suite may go on past it) or the workflow's return.
        let admissionFinished = false;
        const finishOnce = async () => {
            if (admissionFinished) return;
            admissionFinished = true;
            await dbosStep('admission:finish', () => this.finishAdmission(ref, executionId));
        };
        try {
            if (decision.status === 'refused') {
                // The Run's host could not be made (account_too_small, provider_refused, ...) or no host of its size serves the org: it ends could_not_boot with the
                // host's own words, as on the placement path, not errored "Runtime admission: unavailable".
                const hostFailed = hostFailedBlocked(decision.reason) ?? sizeUnservedBlocked(decision.reason, req.environment.size);
                if (hostFailed) {
                    const deps = this.depsFactory.forRun(req);
                    const result = await runRuntimeRun(req, { ...deps, env: blockedEnv(deps.env, hostFailed), step: dbosStep, cancellationSignal: () => DBOS.stepStatus?.cancelSignal }, { ...opts, noCapacityWait: true, onRunEnded: finishOnce });
                    completed = true;
                    return result;
                }
                const state = terminalAdmission(decision.reason);
                await finalizeStoppedRun({ ...this.depsFactory.forStop(req), step: dbosStep }, stoppedRequest(req), state, admissionMessage(decision.reason), admissionTimeoutCause(state), state === 'errored' ? 'no_capacity' : undefined);
                completed = true;
                return { state };
            }
            const result = await runRuntimeRun(req, {
                ...this.depsFactory.forRun(req, decision.ticket), step: dbosStep, cancellationSignal: () => DBOS.stepStatus?.cancelSignal,
            }, { ...opts, noCapacityWait: true, onRunEnded: finishOnce });
            completed = true;
            return result;
        } finally {
            // A thrown SDK ownership conflict may belong to a stale execution, not a terminal workflow.
            if (completed) await finishOnce();
        }
    }

    /** The setup workflow inside one span, under the trace its command came in (the hub calls inherit it). */
    private executeSetup(cmd: RuntimeEnvironmentSetupRequested, opts: SetupWorkflowOptions): Promise<unknown> {
        return withRunSpan(
            'runtime.setup',
            `setup:${cmd.key}`,
            { [ATTR.setupKey]: cmd.key, [ATTR.organizationId]: cmd.organizationId, [ATTR.teamId]: cmd.teamId, [ATTR.repositoryId]: cmd.repositoryId, [ATTR.environmentId]: cmd.environmentId },
            () => this.executeSetupWorkflow(cmd, opts),
            cmd.traceparent,
        );
    }

    /**
     * One live setup per environment: a setup that starts while an earlier one of the same environment is running
     * waits for it to end, so the two never build at once (the later one builds on the first's cache) and the older
     * record never lands last. Only a running earlier setup holds it back: one still queued does not, or it could
     * hold the queue slot the running one needs. Setups with another kind of key (a template build) are not the
     * environment's own. It waits SETUP_TURN_MAX_WAIT_MS at most from its own creation (`expired`): then it ends
     * blocked on `setup:turn_timeout` (its workflow result) without replacing the record of the earlier setups it
     * waited for (`waitedFor`, their keys), whatever its state, so what they still save lands; that record keeps this request's time (`yieldedRequestedAt`). The earlier setup is not ended here: the sweep ends it only once
     * its workflow is cancelled, errored, gone or of a release no live worker runs (sweepSetups); one PENDING on a live
     * worker is bounded by its own limits only.
     */
    private async waitForEarlierSetups(cmd: RuntimeEnvironmentSetupRequested): Promise<{ turn: SetupTurn; waitedFor?: string[] }> {
        const me = setupWorkflowId(cmd.key);
        const prefix = environmentSetupPrefix(cmd.environmentId);
        if (!me.startsWith(prefix)) return { turn: 'go' };
        // A step that answered nothing before (undefined) reads as `go`: a workflow that began before this existed resumes as it did.
        const answer =
            (await dbosStep('setup:turn', async (): Promise<SetupTurn | { waitedFor: string[] }> => {
                for (;;) {
                    const mine = await DBOS.getWorkflowStatus(me);
                    const startTime = mine ? new Date(mine.createdAt).toISOString() : undefined;
                    const peers = await DBOS.listWorkflows({ workflow_id_prefix: prefix, status: ['PENDING', 'SUCCESS'], ...(startTime ? { startTime } : {}), loadInput: false, loadOutput: false });
                    const earlierRunning = await DBOS.listWorkflows({ workflow_id_prefix: prefix, status: ['PENDING'], loadInput: false, loadOutput: false });
                    const all = new Map([...earlierRunning, ...peers].map((w) => [w.workflowID, { workflowID: w.workflowID, createdAt: w.createdAt, status: String(w.status) }]));
                    const self = { workflowID: me, createdAt: mine?.createdAt ?? Infinity, status: 'PENDING' };
                    const turn = setupTurn(self, [...all.values()], Date.now(), this.config.setupTurnMaxWaitMs ?? SETUP_TURN_MAX_WAIT_MS);
                    if (turn === 'expired') return { waitedFor: earlierRunningSetups(self, [...all.values()]).map((w) => w.workflowID.slice(setupWorkflowId('').length)) };
                    if (turn !== 'wait') return turn;
                    const signal = DBOS.stepStatus?.cancelSignal;
                    if (signal?.aborted) throw signal.reason ?? Object.assign(new Error('workflow cancelled'), { name: 'DBOSWorkflowCancelledError' });
                    await new Promise((r) => setTimeout(r, SETUP_TURN_POLL_MS));
                }
            })) ?? 'go';
        return typeof answer === 'string' ? { turn: answer } : { turn: 'expired', waitedFor: answer.waitedFor };
    }

    private async executeSetupWorkflow(cmd: RuntimeEnvironmentSetupRequested, opts: SetupWorkflowOptions): Promise<unknown> {
        if (!this.setup) throw new Error('setup service unavailable');
        const { turn, waitedFor } = await this.waitForEarlierSetups(cmd);
        if (turn === 'superseded') this.logger.warn({ msg: 'setup.superseded', environmentId: cmd.environmentId, key: cmd.key });
        // Waited past its limit for an earlier setup: it ends blocked and boots nothing. Its saves yield to that setup's
        // record (yieldTo), so its own end, an active one included, and what it learns after it still land.
        const turnBlocker = turn === 'expired' ? strandedSetupBlockerOf('turn_timeout') : undefined;
        if (turnBlocker) this.logger.warn({ msg: 'setup.turn_expired', environmentId: cmd.environmentId, key: cmd.key });
        if (!opts.admissionRef) {
            if (turn === 'superseded') return { superseded: true };
            return this.setup.run(cmd, dbosStep, () => DBOS.stepStatus?.cancelSignal, turnBlocker ? { admissionBlocker: turnBlocker, yieldTo: waitedFor } : { admissionBlocker: opts.admissionBlocker });
        }
        if (!this.admission) throw new Error('admission coordinator unavailable');
        const ref = opts.admissionRef;
        const executionId = setupWorkflowId(cmd.key);
        const decision = await dbosStep('admission:execute', () => this.admission!.begin(ref, executionId));
        let completed = false;
        try {
            if (turn === 'superseded') {
                // The newer setup answers the request; this execution only gives its admission back.
                completed = true;
                return { superseded: true };
            }
            const options = turnBlocker
                ? { admissionBlocker: turnBlocker, yieldTo: waitedFor }
                : decision.status === 'ready'
                ? { admissionTicket: decision.ticket, noCapacityWait: true }
                : { admissionBlocker: hostFailedBlocker(decision.reason) ?? sizeUnservedBlocker(decision.reason, cmd.machineSize) ?? { kind: 'resources' as const, signature: decision.reason, message: admissionMessage(decision.reason) } };
            const result = await this.setup.run(cmd, dbosStep, () => DBOS.stepStatus?.cancelSignal, options);
            completed = true;
            return result;
        } finally {
            if (completed) await dbosStep('admission:finish', () => this.finishAdmission(ref, executionId));
        }
    }

    private async finishAdmission(ref: AdmissionRef, executionId: string): Promise<void> {
        const result = await this.admission!.finish(ref, executionId);
        if (result.cleanupFailed) this.logger.warn({ msg: 'admission.ticket_cleanup_failed', organizationId: ref.organizationId, kind: ref.kind, key: ref.key, reason: result.reason });
    }

    private async ensureAdmissionExecution(record: AdmissionRecord, step?: RunDeps['step']): Promise<void> {
        if (!record.payload || !record.executionId || record.state === 'awaiting_approval') return;
        const clock = async () => Math.max(0.001, (Date.parse(record.deadlineAt ?? record.updatedAt) - Date.now()) / 1_000);
        const delaySeconds = step ? await step('admission:execution-delay', clock) : await clock();
        const parameters = { workflowID: record.executionId, queueName: EXECUTION_QUEUE, enqueueOptions: { queuePartitionKey: record.organizationId, delaySeconds } };
        const admissionRef = admissionRefOf(record);
        if (record.payload.kind === 'run') {
            await DBOS.startWorkflow(this.runWorkflow, parameters)(record.payload.request, { ...record.payload.options, admissionRef });
        } else if (this.setupWorkflow) {
            await DBOS.startWorkflow(this.setupWorkflow, parameters)(record.payload.request, { admissionRef });
        }
    }

    private async enqueueAdmissionAttempt(
        record: AdmissionRef & { generation: number; ownerEpoch: number; nextAt: string | null; deadlineAt?: string | null; maxAttempts?: number },
        step?: RunDeps['step'], repair = false,
    ): Promise<void> {
        if (!this.admissionWorkflow) throw new Error('admission workflow unavailable');
        const clock = async () => {
            const now = Date.now();
            return { now, delaySeconds: Math.max(0.001, (Date.parse(record.nextAt ?? new Date(now).toISOString()) - now) / 1_000) };
        };
        const timing = step ? await step('admission:attempt-delay', clock) : await clock();
        let workflowID = admissionAttemptWorkflowId(record, record.generation, record.ownerEpoch);
        const existing = await DBOS.getWorkflowStatus(workflowID);
        if (existing) {
            if (!repair || !['SUCCESS', 'ERROR', 'CANCELLED', 'MAX_RECOVERY_ATTEMPTS_EXCEEDED'].includes(existing.status)) return;
            const origin = Date.parse(record.deadlineAt ?? new Date(timing.now).toISOString()) - admissionWaitMs(this.admission!.limits);
            const bucket = Math.max(0, Math.min(record.maxAttempts ?? this.admission!.limits.maxAttempts, Math.floor((timing.now - origin) / this.admission!.limits.retryMs)));
            workflowID = admissionAttemptWorkflowId(record, record.generation, record.ownerEpoch, bucket);
            if (await DBOS.getWorkflowStatus(workflowID)) return;
        }
        await DBOS.startWorkflow(this.admissionWorkflow, {
            workflowID, queueName: ADMISSION_QUEUE,
            enqueueOptions: { queuePartitionKey: record.organizationId, delaySeconds: timing.delaySeconds },
        })(admissionRefOf(record), record.generation);
    }

    private async scheduleAdmission(record: AdmissionRecord, step?: RunDeps['step'], repair = false): Promise<void> {
        if (record.state === 'dispatched' || ['expired', 'rejected'].includes(record.state)) {
            if (record.executionId) await DBOS.setWorkflowDelay(record.executionId, 0.001);
        } else if (['waiting', 'owned', 'reserved'].includes(record.state)) {
            await this.enqueueAdmissionAttempt(record, step, repair);
        }
    }

    /** Public SDK statuses plus scoped claim cleanup reconcile permits; lease expiry alone never does. */
    async repairAdmission(now = new Date()): Promise<void> {
        if (!this.config.durableAdmission || !this.admission) return;
        const began = Date.now();
        for (const ref of await this.admission.store.due(100)) {
            // Complete the current bounded RPC; do not leave detached cleanup mutations behind.
            if (Date.now() - began >= 5_000) break;
            try {
                const record = await this.admission.store.get(ref);
                if (!record?.payload) continue;
                if (record.state === 'awaiting_approval') {
                    if (record.payload.kind !== 'run') continue;
                    if (record.approvalDeadlineAt && Date.parse(record.approvalDeadlineAt) <= now.getTime()) {
                        const req = record.payload.request;
                        await this.stop(stoppedRequest(req), 'timed_out', 'fork approval expired', 'approval_expired');
                    } else {
                        await DBOS.startWorkflow(this.forkGateWorkflow, { workflowID: record.payload.request.runId })(record.payload.request);
                    }
                    continue;
                }
                if (!record.executionId) continue;
                const workflow = await DBOS.getWorkflowStatus(record.executionId);
                if (record.state === 'completed' || workflow && ['SUCCESS', 'ERROR', 'CANCELLED', 'MAX_RECOVERY_ATTEMPTS_EXCEEDED'].includes(workflow.status)) {
                    if (record.payload.kind === 'run' && workflow && workflow.status !== 'SUCCESS') {
                        const req = record.payload.request;
                        const projection = await this.projection.get(req.runId, { organizationId: req.organizationId });
                        if (projection && !isTerminal(projection.state)) await this.finalize(stoppedRequest(req), workflow.status === 'CANCELLED' ? terminalAdmission(record.lastReason ?? 'cancelled') : 'errored', admissionMessage(record.lastReason ?? 'unavailable'), false, workflow.status === 'CANCELLED' ? admissionTimeoutCause(terminalAdmission(record.lastReason ?? 'cancelled')) : undefined);
                    }
                    await this.finishAdmission(record, record.executionId);
                    continue;
                }
                if (record.state === 'cancelled') {
                    if (workflow) await DBOS.cancelWorkflow(record.executionId);
                    if (record.payload.kind === 'run') {
                        const req = record.payload.request;
                        await this.finalize(stoppedRequest(req), terminalAdmission(record.lastReason ?? 'cancelled'), admissionMessage(record.lastReason ?? 'cancelled'), false, admissionTimeoutCause(terminalAdmission(record.lastReason ?? 'cancelled')));
                    }
                    await this.finishAdmission(record, record.executionId);
                    continue;
                }
                // A fork that never received approval has no approved execution row to create.
                if (!record.deadlineAt && record.payload.kind === 'run') {
                    const req = record.payload.request;
                    await this.stop(stoppedRequest(req), 'timed_out', 'fork approval expired', 'approval_expired');
                    await this.finishAdmission(record, record.executionId);
                    continue;
                }
                if (!workflow) await this.ensureAdmissionExecution(record);
                if (record.state !== 'running') await this.scheduleAdmission(record, undefined, true);
            } catch {
                this.logger.warn({ msg: 'admission.repair_failed', organizationId: ref.organizationId, kind: ref.kind, key: ref.key });
            }
        }
    }

    /** One maintenance tick per cluster: the replica that takes the lock sweeps, reaps and applies retention. */
    async maintenanceTick(now = new Date()): Promise<boolean> {
        try {
            // With RUNTIME_EXECUTOR_ID=@auto, only the latest release's live, non-draining executors maintain
            // (ExecutorLifecycle.maySweep, which logs the refusal): an old task left running beside a new one must not sweep
            // the new one's work. Checked before the lock, so it never holds it idle. Counted apart from a lost lock.
            if (this.executors && !(await this.executors.maySweep())) {
                this.metrics.recordMaintenancePass('refused');
                return false;
            }
            const ran = await this.locks.tryWithLock(MAINTENANCE_LOCK, async () => {
                await this.repairAdmission(now);
                await this.sweep(now);
                await this.depsFactory.reap(now, this.metrics);
                if (this.retention && now.getTime() - this.lastRetentionAt >= RETENTION_EVERY_MS) {
                    this.lastRetentionAt = now.getTime();
                    const removed = await this.retention();
                    if (removed) this.logger.log({ msg: 'retention.applied', rows: removed });
                    await this.pruneWorkflows(now);
                }
                // Last: what the sweep and the reap above left past its bound (reported, never acted on).
                await this.stuck?.pass(now).catch(() => this.logger.warn({ msg: 'stuck.pass_failed' }));
                return true;
            });
            this.metrics.recordMaintenancePass(ran === true ? 'ran' : 'skipped');
            return ran === true;
        } catch (e) {
            this.metrics.recordMaintenancePass('failed');
            this.logger.warn({ msg: 'maintenance.failed', error: (e as Error)?.message });
            return false;
        }
    }

    /**
     * DBOS's own history past its age (P7): terminal workflows, a bounded
     * number of batches per hourly pass, never one of a Run still live (the
     * sweep reads it). A failure is logged; the next pass tries again.
     */
    private async pruneWorkflows(now: Date): Promise<void> {
        try {
            const live = new Set((await this.projection.listLive()).filter((r) => !isTerminal(r.state)).map((r) => r.runId));
            const r = await pruneWorkflowHistory(this.workflows, { now, isLive: (runId) => live.has(runId), ...(this.workflowRetention ? { options: this.workflowRetention } : {}) });
            if (r.deleted || r.more) this.logger.log({ msg: 'retention.workflows', deleted: r.deleted, kept: r.kept, batches: r.batches, more: r.more });
        } catch (e) {
            this.logger.warn({ msg: 'retention.workflows_failed', error: (e as Error)?.message });
        }
    }

    /**
     * Runs the engine stopped by itself (45 min timeout, error) and the 30 min queue limit. It asks
     * DBOS about the workflows of the Runs still live in the projection, in batches of
     * SWEEP_BATCH ids, not about a window of DBOS's history: a window of the last 200 stopped
     * workflows filled with Runs already final, and a live Run past it was never swept.
     */
    async sweep(now = new Date()) {
        const live = (await this.projection.listLive()).filter((r) => !isTerminal(r.state));
        const ids = live.flatMap((r) => [r.runId, approvedRunWorkflowId(r.runId)]);
        const auto = this.executors?.identity.auto === true;
        // A Run held in the queue line is queued like an enqueued one. Durable admission holds its executions
        // DELAYED until its own deadline, which ends them: the sweep leaves those to it.
        // PENDING only for an orphan (orphanOf), never on its own.
        const sweptStatuses: Array<'CANCELLED' | 'ERROR' | 'ENQUEUED' | 'DELAYED' | 'PENDING'> = ['CANCELLED', 'ERROR', 'ENQUEUED', 'DELAYED', 'PENDING'];
        const ownSwept = new Set<string>(['CANCELLED', 'ERROR', 'ENQUEUED', ...(this.config.durableAdmission ? [] : ['DELAYED'])]);
        const listed: Awaited<ReturnType<typeof DBOS.listWorkflows>> = [];
        for (let i = 0; i < ids.length; i += SWEEP_BATCH) {
            listed.push(...(await DBOS.listWorkflows({ workflowIDs: ids.slice(i, i + SWEEP_BATCH), status: sweptStatuses, loadInput: false, loadOutput: false })));
        }
        // With RUNTIME_EXECUTOR_ID=@auto, every PENDING workflow, whatever it is (a setup, a suite or an admission attempt
        // holds its queue's concurrency while PENDING, whoever runs it): a dead executor's are recovered below.
        const pending = auto ? await DBOS.listWorkflows({ status: 'PENDING', loadInput: false, loadOutput: false }) : [];
        // The setups whose record still says setting_up, and their workflows: read before the live rows, as the Runs'.
        const setups = await this.runningSetupWorkflows();
        // Who runs what: with auto, the live executors' rows, read once per pass and only now, after the listings. A task
        // writes its row before DBOS launches, so the executor of any workflow listed above already had a live row when
        // it claimed it: read before the listing, a task that registered and claimed in between would read as dead, and
        // recovering it would run its workflow twice. With a fixed id (or no lifecycle), only this release is served: the
        // rule from before the table, another release's workflow has no executor.
        const liveness = auto
            ? ExecutorLiveness.of(await this.executors!.liveRows(), { executorId: this.ownExecutorId, release: this.config.releaseVersion })
            : ExecutorLiveness.releaseOnly(this.config.releaseVersion);
        const stuck = listed.filter((wf) => ownSwept.has(wf.status) || orphanOf(wf, liveness) !== undefined);
        const recovered = auto ? await this.recoverDeadExecutors(pending, liveness) : new Set<string>();
        await this.sweepSetups(setups, liveness, now, auto);
        // The Run's own workflow before its fork gate, as when they were listed by name.
        stuck.sort((a, b) => Number(b.workflowName === RUN_WORKFLOW) - Number(a.workflowName === RUN_WORKFLOW));
        const seen = new Set<string>();
        for (const wf of stuck) {
            if (wf.workflowName !== RUN_WORKFLOW && wf.workflowName !== FORK_GATE_WORKFLOW) continue;
            const runId = runIdOfWorkflow(wf.workflowID);
            if (seen.has(runId)) continue;
            seen.add(runId);
            const run = await this.projection.get(runId);
            if (!run || isTerminal(run.state)) continue;
            const orphan = orphanOf(wf, liveness);
            if (orphan === 'recoverable') {
                // Case 1: its executor is gone but its release is still served. recoverDeadExecutors above recovered that
                // id (or will, next pass, if DBOS refused or the id read as live again): the workflow goes back on its
                // queue under its own release and a live executor of that release resumes it from its last step.
                const executorId = wf.executorId!;
                if (!liveness.holdsId(executorId)) {
                    if (!recovered.has(executorId)) this.logger.warn({ msg: 'sweep.recover_pending', runId, executorId, release: wf.applicationVersion });
                    continue;
                }
                // The id lives on under another release (a fixed id shared by releases): recovering it would re-enqueue
                // that live executor's own workflows. Handled as one whose release has no executor (cases 2 and 3).
                this.logger.warn({ msg: 'sweep.recover_skipped', runId, executorId, release: wf.applicationVersion });
            }
            if (orphan && auto && isQueuedStatus(wf.status) && !(await this.stillQueued(wf))) {
                // Listed queued, then its release read unserved: a task of that release may have dequeued it in between
                // (a draining row is written only once its dispatch stopped, so no dequeue follows that). Judged next pass.
                continue;
            }
            if (orphan && wf.workflowName === FORK_GATE_WORKFLOW) {
                // The gate waits on a maintainer, not on a worker: it goes on under this release, same id (see moveToRelease).
                // Refused before the cancel, it is left waiting for the next pass. Cancelled but not rewound, it would read as a
                // user's cancellation next pass: the Run is ended now as the deploy's.
                if ((await this.moveToRelease(wf, runId)) === 'not_rewound') {
                    this.logger.warn({ msg: 'sweep.other_release', runId, status: wf.status, release: wf.applicationVersion });
                    await this.stop(stoppedRun(run), 'errored', OTHER_RELEASE_REASON);
                }
                continue;
            }
            if (orphan && wf.workflowName === RUN_WORKFLOW) {
                // Still in the queue and never booted: nothing of it is held, so it goes on under this release. Durable
                // admission schedules its own executions, so there the Run is ended as one that was running.
                if (isQueuedStatus(wf.status) && run.state === 'queued' && !this.config.durableAdmission && (await this.moveToRelease(wf, runId, run.organizationId)) === 'moved') continue;
                this.logger.warn({ msg: 'sweep.other_release', runId, status: wf.status, release: wf.applicationVersion });
                await this.stop(stoppedRun(run), 'errored', OTHER_RELEASE_REASON);
                continue;
            }
            if (isQueuedStatus(wf.status) && now.getTime() - wf.createdAt <= this.queueTimeoutMs) continue;
            const { state, reason, timeoutCause } = stopOfStuckWorkflow(wf.status, this.queueTimeoutMs);
            this.logger.warn({ msg: 'sweep.finalize', runId, status: wf.status, state });
            await this.stop(stoppedRun(run), state, reason, timeoutCause);
        }
        // 45 min from booting (§3), not counting a wait for room; the DBOS timeout is not used so a fork can wait for approval.
        for (const run of await this.projection.listLive()) {
            // A projection written before a workflow that never started (DBOS down, retries spent):
            // nothing above sees it, and it holds its SHA (one live Run per SHA) for ever.
            if (queuedPastLimit(run, now, this.queueTimeoutMs) && (await DBOS.getWorkflowStatus(run.runId)) === null && !(this.config.durableAdmission && await this.admission!.store.get(runRef(run)))) {
                this.logger.warn({ msg: 'sweep.never_started', runId: run.runId });
                await this.finalize(stoppedRun(run), 'errored', 'never started');
                continue;
            }
            if (runPastLimit(run, now)) {
                await this.stop(stoppedRun(run), 'timed_out', '45 min', sweptTimeoutCause(run));
            }
        }
    }

    /**
     * Case 1 for every workflow, not only a Run's (RUNTIME_EXECUTOR_ID=@auto): each executor id with PENDING workflows
     * that no live executor holds is recovered, once per pass (DBOS.recoverWorkflows re-enqueues every PENDING workflow
     * of that id, of every release, on its own queue; a live executor of its release resumes it from its last step).
     * Never this executor, and never an id a live executor holds under any release (it would re-enqueue that executor's
     * running workflows). The id is read again right before it is recovered. A workflow of a release no live executor
     * serves goes back to ENQUEUED and stops holding its queue's concurrency, but nobody dequeues it: said at warn (a Run
     * among them is then moved or ended by the sweep below). Returns the ids recovered.
     */
    private async recoverDeadExecutors(pending: Array<{ workflowName: string; applicationVersion?: string; executorId?: string }>, liveness: ExecutorLiveness): Promise<Set<string>> {
        const byId = new Map<string, typeof pending>();
        for (const wf of pending) {
            if (!wf.executorId || wf.executorId === this.ownExecutorId || liveness.holdsId(wf.executorId)) continue;
            byId.set(wf.executorId, [...(byId.get(wf.executorId) ?? []), wf]);
        }
        const recovered = new Set<string>();
        for (const [executorId, workflows] of byId) {
            try {
                if (await this.executors!.isLive(executorId)) {
                    this.logger.warn({ msg: 'sweep.recover_skipped_live', executorId });
                    continue;
                }
                const handles = await DBOS.recoverWorkflows([executorId]);
                recovered.add(executorId);
                const names = [...new Set(workflows.map((w) => w.workflowName))].sort();
                this.logger.log({ msg: 'sweep.recovered', executorId, workflows: handles.length, names });
                const unserved = workflows.filter((w) => !w.applicationVersion || !liveness.serves(w.applicationVersion));
                if (unserved.length) {
                    const releases = [...new Set(unserved.map((w) => w.applicationVersion ?? 'none'))].sort();
                    this.logger.warn({ msg: 'sweep.recovered_unserved', executorId, workflows: unserved.length, releases });
                }
            } catch (e) {
                this.logger.warn({ msg: 'sweep.recover_failed', executorId, error: (e as Error)?.message });
            }
        }
        return recovered;
    }

    /**
     * The environments' setups still `setting_up` (SETUP_SWEEP_BATCH, oldest update first) and the workflow of each,
     * read one at a time. A record whose workflow could not be read is left for the next sweep, never read as gone.
     */
    private async runningSetupWorkflows(): Promise<RunningSetup[]> {
        if (!this.setup?.runningSetups || !this.setup.endStranded) return [];
        let records: RunningSetup['record'][];
        try {
            records = await this.setup.runningSetups(SETUP_SWEEP_BATCH);
        } catch (e) {
            this.logger.warn({ msg: 'sweep.setups_read_failed', error: (e as Error)?.message });
            return [];
        }
        const setups: RunningSetup[] = [];
        for (const record of records) {
            try {
                setups.push({ record, workflow: await DBOS.getWorkflowStatus(setupWorkflowId(record.key)) });
            } catch (e) {
                this.logger.warn({ msg: 'sweep.setup_status_read_failed', environmentId: record.environmentId, key: record.key, error: (e as Error)?.message });
            }
        }
        return setups;
    }

    /**
     * Ends the setups no workflow will end (strandedSetupCause): cancelled, errored, gone, or of a release no live worker
     * runs (a deploy replaced the worker mid-setup). An orphan is cancelled first, so it never resumes, and so a newer
     * setup of its environment stops waiting for it. The record is written only while it still says that setup runs.
     */
    private async sweepSetups(setups: readonly RunningSetup[], liveness: ExecutorLiveness, now: Date, auto: boolean): Promise<void> {
        for (const { record, workflow } of setups) {
            try {
                const cause = strandedSetupCause(workflow, record, liveness, now);
                if (!cause) continue;
                if (cause === 'orphaned' && workflow) {
                    // Listed queued, then its release read unserved: a task of that release may have dequeued it in between.
                    if (auto && isQueuedStatus(workflow.status) && !(await this.stillQueued(workflow))) continue;
                    await DBOS.cancelWorkflow(workflow.workflowID);
                }
                const ended = await this.setup!.endStranded!(record, cause, now);
                this.logger.warn({ msg: 'sweep.setup_ended', environmentId: record.environmentId, key: record.key, cause, status: workflow?.status ?? 'none', release: workflow?.applicationVersion, written: ended });
            } catch (e) {
                this.logger.warn({ msg: 'sweep.setup_end_failed', environmentId: record.environmentId, key: record.key, error: (e as Error)?.message });
            }
        }
    }

    /** The workflow is still queued under the release it was listed with (DBOS read now, after the live rows). */
    private async stillQueued(wf: { workflowID: string; applicationVersion?: string }): Promise<boolean> {
        const now = await DBOS.getWorkflowStatus(wf.workflowID);
        return now !== null && isQueuedStatus(now.status) && now.applicationVersion === wf.applicationVersion;
    }

    /**
     * Moves a workflow of a release no worker runs to this one, in place: cancelled (DBOS rewinds only a workflow
     * that ended), then rewound from its first step under this release's version, same id. A fork's gate keeps
     * receiving its approval on that id, and its first step (`fork:approved?`) finds one already given; a queued
     * Run goes back on the Runs queue under its org. When DBOS refused, says which step (the workflow is untouched before
     * the cancel, ended after it): the caller decides what then.
     */
    private async moveToRelease(
        wf: { workflowID: string; status: string; applicationVersion?: string },
        runId: string,
        organizationId?: string,
    ): Promise<'moved' | 'not_cancelled' | 'not_rewound'> {
        let step: 'not_cancelled' | 'not_rewound' = 'not_cancelled';
        try {
            await DBOS.cancelWorkflow(wf.workflowID);
            step = 'not_rewound';
            await DBOS.rewindWorkflow(wf.workflowID, {
                startStep: 0,
                applicationVersion: this.config.releaseVersion,
                ...(organizationId ? { queueName: RUN_QUEUE, queuePartitionKey: organizationId } : {}),
            });
            this.logger.log({ msg: 'sweep.moved_to_release', runId, workflowId: wf.workflowID, status: wf.status, from: wf.applicationVersion, to: this.config.releaseVersion });
            return 'moved';
        } catch (e) {
            this.logger.warn({ msg: 'sweep.move_failed', runId, workflowId: wf.workflowID, step, error: (e as Error)?.message });
            return step;
        }
    }
}

/**
 * What the sweep stops a Run for when only its workflow's status is known.
 * Only the queue limit is a timeout: a workflow that errored is an error,
 * and one that was cancelled (stop() cancels it before it finalizes the
 * Run, for a user stop, a newer push or a deadline alike) is a cancellation:
 * the intent is not recorded here, so the sweep claims only what it knows,
 * never that the Run ran past a limit.
 */
/** Why the sweep ends a Run whose workflow belongs to a release no worker runs any more. */
export const OTHER_RELEASE_REASON = 'Kodus was updated while this Run was in flight; run it again';

/**
 * Whether a Run, fork-gate or setup workflow the sweep listed is an orphan, and of which kind:
 * - a PENDING one is run by its executor while a live row has its executor id and its release; once that executor is
 *   gone (heartbeat past the TTL, drained, or no row: a release before the table), it is an orphan;
 * - a queued one (ENQUEUED, DELAYED) is dequeued by any executor of its release: it is an orphan only when none is live.
 * `recoverable`: a live executor of its release exists (sweep case 1, DBOS.recoverWorkflows). `unserved`: none does,
 * so it moves to this release when it never booted (case 2, moveToRelease) or is ended as the deploy's (case 3).
 * With one worker, a fixed id and a deploy that stops the old release first, every workflow of the old release is
 * `unserved` and this release's are never orphans: the rule that held before the table.
 */
export function orphanOf(
    wf: { workflowName: string; status: string; applicationVersion?: string; executorId?: string },
    liveness: Pick<ExecutorLiveness, 'runs' | 'serves'>,
): 'recoverable' | 'unserved' | undefined {
    const release = wf.applicationVersion;
    if (!release) return undefined;
    const gate = wf.workflowName === FORK_GATE_WORKFLOW && wf.status === 'PENDING';
    const run = (wf.workflowName === RUN_WORKFLOW || wf.workflowName === SETUP_WORKFLOW) && (wf.status === 'PENDING' || isQueuedStatus(wf.status));
    if (!gate && !run) return undefined;
    // Queued, or (never from DBOS) no executor named: judged by its release alone.
    if (isQueuedStatus(wf.status) || !wf.executorId) return liveness.serves(release) ? undefined : 'unserved';
    if (liveness.runs(wf.executorId, release)) return undefined;
    return liveness.serves(release) ? 'recoverable' : 'unserved';
}

type RunningSetup = { record: Awaited<ReturnType<EnvironmentSetupService['runningSetups']>>[number]; workflow: Awaited<ReturnType<typeof DBOS.getWorkflowStatus>> };

/**
 * Why a setup whose record says `setting_up` will never be ended by its workflow, or undefined while one may still
 * end it: `cancelled` (a cancelled workflow runs no step), `failed` (it errored, or returned, with the record still
 * open), `lost` (DBOS no longer knows it), each once the record went SETUP_STRANDED_GRACE_MS unwritten; `orphaned`
 * at once when it is PENDING or queued under a release no live worker runs (orphanOf `unserved`). A PENDING one whose
 * executor died but whose release is served is recovered by recoverDeadExecutors, not ended.
 */
export function strandedSetupCause(
    wf: { workflowName: string; status: string; applicationVersion?: string; executorId?: string } | null,
    record: { updatedAt: string },
    liveness: Pick<ExecutorLiveness, 'runs' | 'serves'>,
    now: Date,
): StrandedSetupCause | undefined {
    const quiet = now.getTime() - Date.parse(record.updatedAt) > SETUP_STRANDED_GRACE_MS;
    if (!wf) return quiet ? 'lost' : undefined;
    if (wf.status === 'CANCELLED') return quiet ? 'cancelled' : undefined;
    if (wf.status === 'ERROR' || wf.status === 'MAX_RECOVERY_ATTEMPTS_EXCEEDED' || wf.status === 'SUCCESS') return quiet ? 'failed' : undefined;
    return orphanOf({ ...wf, workflowName: SETUP_WORKFLOW }, liveness) === 'unserved' ? 'orphaned' : undefined;
}

/** A workflow still waiting in the Runs queue: enqueued, or held in its line (DELAYED). */
const isQueuedStatus = (status: string) => status === 'ENQUEUED' || status === 'DELAYED';

export function stopOfStuckWorkflow(status: string, queueTimeoutMs: number): { state: StopState; reason: string; timeoutCause?: TimeoutCause } {
    if (isQueuedStatus(status)) return { state: 'timed_out', reason: `${Math.round(queueTimeoutMs / 60_000)} min in the queue`, timeoutCause: 'capacity' };
    if (status === 'ERROR') return { state: 'errored', reason: 'workflow failed' };
    return { state: 'cancelled', reason: 'workflow cancelled' };
}

/**
 * Why a Run past the 45 min of booting and testing timed out: one whose last
 * word is still a wait for room (phase `capacity`, a capacityWait kept, so
 * its worker died mid-wait) never ran, and Kodus's capacity is the cause.
 */
export function sweptTimeoutCause(run: Pick<RuntimeRunProjection, 'phase' | 'capacityWait'>): TimeoutCause {
    return run.phase === 'capacity' && run.capacityWait ? 'capacity' : 'ran_too_long';
}

/**
 * Booting or testing for longer than the Run's 45 min (§3). They count from
 * when both sides had room (ADR-070): the Run moves bootingAt there once
 * both booted, and until then, while a side waits for room or boots on the
 * room it just got, from the last refusal (capacityWait.at), which the wait
 * records every round. A worker that died mid-wait stops recording it, so
 * its Run is still swept 45 min after.
 */
export function runPastLimit(run: Pick<RuntimeRunProjection, 'state' | 'bootingAt' | 'capacityWait'>, now: Date): boolean {
    if (!(run.state === 'booting' || run.state === 'testing') || !run.bootingAt) return false;
    const refusedAt = run.capacityWait?.at ? Date.parse(run.capacityWait.at) : NaN;
    const from = Math.max(Date.parse(run.bootingAt), Number.isFinite(refusedAt) ? refusedAt : -Infinity);
    return now.getTime() - from > RUN_TIMEOUT_MS;
}

/**
 * Queued past the queue limit, plus a margin for the consumer's retries: if
 * no workflow stands behind it, it never started and never will.
 */
export function queuedPastLimit(run: Pick<RuntimeRunProjection, 'state' | 'requestedAt'>, now: Date, queueTimeoutMs = QUEUE_TIMEOUT_MS): boolean {
    return run.state === 'queued' && now.getTime() - Date.parse(run.requestedAt) > queueTimeoutMs + 5 * 60_000;
}
