/**
 * The security scan itself, with no database: map the repository, audit each
 * unit with one lens per vulnerability class on the code-review harness (the
 * same finder, tools and verify a review runs), and turn what survives verify
 * into findings. The job processor persists what this returns; the eval runs
 * this same engine and scores its findings, so both see one code path.
 */
import { normalizeScanPath } from '@libs/issues/domain/scan-fingerprint';
import { createHash } from 'crypto';

import {
    detectStacks,
    stackSkillLines,
    type StackId,
} from '../domain/stack-skills';
import {
    buildSummaryUserPrompt,
    readSummary,
    SUMMARY_SCHEMA,
    SUMMARY_SYSTEM_PROMPT,
} from '../domain/finding-summary';
import { cloudRevisits, factsFor } from '../domain/cloud-facts';
import { sameCauseByEvidence } from '../domain/root-cause';
import {
    deducedAreas,
    withDeduced,
    teamFacts,
    teamRevisits,
    withAreaPriority,
    type DeducedArea,
    type ThreatArea,
} from '../domain/threat-model';
import { z } from 'zod';
import { raceWithAbortSignal } from '@libs/core/workflow/infrastructure/abort-signal-race';

import { LLM, type LlmRequest } from '@libs/llm/llm';
import { isUnusableAnswer, thinkingAnswerCap } from './model-answer';
import { redactSecrets } from '@libs/llm/review-error-diagnostics';
import {
    classifyLLMError,
    isTerminalCategory,
} from '@libs/llm/error-classifier';
import type { NormalizedModel } from '@libs/llm/byok-config';
import { runWithUsageMeter, type UsageMeter } from '@libs/llm/usage-meter';
import { cweId } from '@libs/issues/domain/scan-fingerprint';
import { findingClass } from '../domain/cwe-class';
import { isPlaceholderTest } from '@libs/issues/domain/reproduction';
import { stampOf } from '../domain/proof-age';
import { runAgentLoopViaCore } from '@libs/code-review/infrastructure/agents/core/core-agent-loop.adapter';
import { providerErrorFromResult } from '@libs/code-review/infrastructure/agents/collaborators/provider-error';
import type {
    AgentLoopInput,
    AgentLoopOutput,
    AgentLoopSecrets,
} from '@libs/code-review/infrastructure/agents/review-agent.contract';
import type { SandboxInstance } from '@libs/sandbox/domain/contracts/sandbox.provider';
import type { LinkedRepoAccess } from '@libs/ee/linked-repositories/domain/linked-repository.types';
import {
    DataManifestRecorder,
    deepScanRefusal,
    guardRemoteCommands,
    isDeepScanDeniedPath,
} from '../domain/data-manifest';
import { createLogger } from '@libs/core/log/logger';

import type { ScanBudgetMeter } from '../domain/budget-meter';
import {
    buildInvestigationFocus,
    buildInvestigationSystemPrompt,
    concludedKinds,
    openNotes,
    splitLeads,
    type AreaLead,
    investigationSteps,
    splitKind,
} from '../domain/investigation';
import { enclosingSymbol } from '../domain/enclosing-symbol';
import {
    DEFAULT_CWE,
    mappableCweId,
    FINALIZE_SYSTEM_PROMPT,
    MAP_SYSTEM_PROMPT,
    REPRO_SYSTEM_PROMPT,
    buildFinalizeUserPrompt,
    buildInvestigationUserPrompt,
    buildLensFocus,
    buildLensSystemPrompt,
    buildLensUserPrompt,
    type Handoff,
    buildMapUserPrompt,
    buildReproUserPrompt,
    buildVerifyUserPrompt,
    verifySystemPrompt,
} from '../domain/scan-prompts';
import {
    verifyScanFinding,
    type ScanVerdict,
    type ScanVerifier,
} from './scan-verifier';
import { sameRootCause, type RootCauseCall } from './scan-consolidation';
import { runReadingExit } from './sandbox-run';
import { checkReaders } from '../domain/fix-readers';
import {
    READABLE_COOKIE_CWE,
    readableCookieCopy,
    readableCredentialCookies,
} from '../domain/cookie-checks';
import {
    buildForecast,
    LensCostLedger,
    type LensCostHistory,
    refineForecast,
    shouldRefine,
    TYPICAL_LENS_RUN_USAGE,
    type PlanForecast,
} from '../domain/plan-forecast';
import {
    emptyTrace,
    firstCallTouching,
    recordInvestigation,
    recordLensSteps,
    recordReportedStep,
    type ScanLensTrace,
} from '../domain/lens-trace';
import {
    heuristicUnits,
    isNonProductionPath,
    isSourceFile,
    leadUnits,
    mergeMapPlan,
    rankCandidates,
    withRevisits,
} from '../domain/scan-units';
import {
    generatedFilesCommand,
    generatedFromRows,
} from '../domain/surface/generated-files';
import {
    admitFindingPath,
    checkSteps,
    resolveStepPath,
} from '../domain/finding-path';
import {
    boundedEnvInt,
    LENS_PASSES,
    MAP_LISTING_SAMPLE,
    MAP_CANDIDATE_SAMPLE,
} from '../domain/env-limits';
import {
    coverageEntryOf,
    emptyFilesOf,
    parseStagedListing,
    heldClasses,
    unchangedFiles,
    type CoverageEntry,
    type SecurityScanMode,
} from '../domain/coverage-ledger';
import {
    SCAN_CHECKOUT_TAMPERED_MESSAGE,
    SCAN_CHECKOUT_UNVERIFIED_MESSAGE,
    SCAN_MAP_FAILED_MESSAGE,
    ScanFailure,
} from '../domain/scan-failure';
import type {
    ScanExaminedClass,
    ScanFinding,
    ScanReportedFinding,
    ScanUnit,
    ScanUnitProgress,
} from '../domain/security-scan.types';
import type {
    GrepFn,
    SurfaceHit,
    SurfaceMap,
    VulnClass,
} from '../domain/surface/surface.types';
import {
    collectSurface,
    detectLanguages,
} from '../domain/surface/collect-surface';

const logger = createLogger('SecurityScanEngine');

export const SCAN_RUN_NAME = 'security-scan';
const LENS_MAX_STEPS = 30;

/**
 * An investigator takes about twice an agent of one class: it starts only
 * with this much left before the slice is cut, or its run is paid and lost.
 */
const INVESTIGATION_ROOM_MS = 10 * 60 * 1000;

/**
 * Units audited at once. Each holds one lens loop, so this is also how many
 * model requests can be in flight; the budget reserve scales with it.
 */
export const UNIT_CONCURRENCY = boundedEnvInt(
    'API_SECURITY_SCAN_UNIT_CONCURRENCY',
    4,
    1,
    16,
);

/**
 * Units in a row, in plan order, whose every lens failed before the scan
 * stops as the provider's failure. A spent quota (Z.AI's "usage limit reached
 * for 5 hour") or a provider that times out on every call fails each unit in
 * seconds: without the stop, the scan walks the whole plan, charges what the
 * calls cost, and ends "completed" with almost nothing read.
 */
export const PROVIDER_FAILURE_STREAK = boundedEnvInt(
    'API_SECURITY_SCAN_PROVIDER_FAILURE_STREAK',
    8,
    2,
    100,
);

/**
 * Why the model provider stopped the scan, as the customer can act on it.
 * Only allowlisted, structured fields: the provider's own text can echo the
 * request (private code), which no redaction recognizes, so it is never
 * stored, shown or logged.
 */
export interface ScanProviderStop {
    /** The classifier's category (QUOTA_EXCEEDED, RATE_LIMIT, TRANSIENT…). */
    category: string;
    /** The HTTP status the provider answered, when there was one. */
    status?: number;
    /**
     * When the provider said the limit resets, in UTC (ISO, to the second).
     * Kept only when the provider named its zone: a bare time is the
     * provider's clock, which the customer would read as their own.
     */
    resetsAt?: string;
}

const RESET_AT =
    /\breset[^0-9]{0,40}(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2})?)\s*(Z|(?:UTC|GMT)?\s*[+-]\d{2}:?\d{2}|UTC|GMT)?/i;

/** The reset time in UTC, or nothing when the provider named no zone. */
function resetAtOf(raw: string): string | undefined {
    const m = RESET_AT.exec(raw);
    if (!m?.[3]) return undefined;
    // `UTC+08:00` is the offset after the name, never UTC itself.
    const offset = m[3].replace(/^(?:UTC|GMT)\s*/i, '');
    const zone = /^(?:Z|UTC|GMT|)$/i.test(offset)
        ? 'Z'
        : offset.replace(/^([+-]\d{2})(\d{2})$/, '$1:$2');
    const time = m[2].length === 5 ? `${m[2]}:00` : m[2];
    const at = new Date(`${m[1]}T${time}${zone}`);
    return Number.isNaN(at.getTime())
        ? undefined
        : at.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function statusOf(error: unknown, depth = 0): number | undefined {
    if (!error || typeof error !== 'object' || depth > 3) return undefined;
    const e = error as Record<string, any>;
    const own = e.statusCode ?? e.status;
    if (typeof own === 'number') return own;
    return statusOf(e.lastError ?? e.cause, depth + 1);
}

/** The provider error a lens ended in, reduced to what the scan may keep. */
export function providerStopOf(error: unknown): ScanProviderStop {
    const { category } = classifyLLMError(error);
    const raw = error instanceof Error ? error.message : String(error);
    const status = statusOf(error);
    const resetsAt = resetAtOf(raw);
    return {
        category,
        ...(status !== undefined ? { status } : {}),
        ...(resetsAt ? { resetsAt } : {}),
    };
}

export interface SecurityScanModel {
    slot?: NormalizedModel;
    modelName: string;
    contextWindowTokens?: number;
    reasoningEffort?: AgentLoopInput['reasoningEffort'];
    reasoningConfigOverride?: string;
    byokProvider?: string;
    openrouterProviderOrder?: string[];
    openrouterAllowFallbacks?: boolean;
}

export interface SecurityScanEngineDeps {
    runLens?: (
        input: AgentLoopInput,
        secrets: AgentLoopSecrets,
    ) => Promise<AgentLoopOutput>;
    llm?: typeof LLM.run;
    collectSurface?: typeof collectSurface;
    /** The independent check each finding takes before it is reported. */
    verify?: ScanVerifier;
    now?: () => number;
}

export interface SecurityScanEngineParams {
    /** Frameworks the tracked files point to: picks the stack skills. */
    stacks?: StackId[];
    organizationId: string;
    teamId?: string;
    repositoryId: string;
    repositoryFullName: string;
    sandbox: SandboxInstance;
    /**
     * What this scan sent to the model: every read that feeds a prompt is
     * recorded here, and a credential file is refused (data-manifest.ts).
     */
    dataManifest?: DataManifestRecorder;
    /**
     * The repositories linked to this one, readable by the lenses and the
     * verifier (cloned into the sandbox on first use). Unset: this one only.
     */
    linkedRepoAccess?: LinkedRepoAccess;
    model: SecurityScanModel;
    meter: ScanBudgetMeter;
    /** The job's signal; aborting it stops the scan at once. */
    signal?: AbortSignal;
    /** Abort in-flight lenses at this time (epoch ms); unfinished work resumes later. */
    deadlineAt?: number;
    /**
     * Start no lens from this time on (epoch ms), before `deadlineAt`: one cut
     * midway is paid for and kept nowhere, so the ones running get to end.
     */
    startUntil?: number;
    /** One investigator per area for all its classes (investigation.ts). */
    investigator?: boolean;
    /** Let the planner ask for the rule-abuse lens (env-limits.ts). */
    ruleAbuse?: boolean;
    /**
     * Start no more units than this in one run: the rest wait for the next
     * job, so one scan holds a worker for a bounded piece of work and other
     * repositories' scans get their turn in between.
     */
    maxUnitsPerRun?: number;
    maxUnits: number;
    /** A plan from an earlier run of the same scan: skip mapping. */
    units?: ScanUnit[];
    progress?: ScanUnitProgress[];
    /** What earlier runs of the same scan reported: not reported again. */
    reported?: ScanReportedFinding[];
    /**
     * The repository's open findings of earlier scans. A fresh finding of
     * the same bug is sighted as the one stored, never stored beside it:
     * which of two places the dedup keeps follows the order units run in,
     * and a new identity would open a second issue and resolve the first.
     */
    known?: ScanReportedFinding[];
    /**
     * Where the repository's open findings of earlier scans sit: read again
     * whatever the pattern scan draws, so a fix can resolve them.
     */
    revisit?: Array<{ filePath: string; vulnerabilityClass: string }>;
    /**
     * What the account read found about the resources each file names
     * (`cloudFactsByFile`): told to the lenses and the verifier that read
     * the file, and those files are read again even when unchanged.
     */
    cloud?: ReadonlyMap<string, string[]>;
    /**
     * What is known of the repository's areas (threat-models.ts): each one
     * rises in the plan, and the team's own marks reach the lenses and the
     * verifier in Kodus's words (`teamFacts`); never a severity or a finding.
     */
    threatModel?: ThreatArea[];
    /** What the planner deduced, and whether it read the whole repository. */
    onUnderstood?: (areas: DeducedArea[], whole: boolean) => Promise<void>;
    /**
     * A finding's own issue identity (ownFingerprintOf): names the issue a
     * finding folded into another is one more place of. Without it no
     * finding is folded into another.
     */
    identify?: (finding: ScanFinding) => string;
    /**
     * `incremental`: a candidate file whose every recorded conclusion still
     * holds (`coverage`: its blob and its evidence files' blobs unchanged)
     * is left out of the plan, so the scan spends only on what changed or
     * was never read. `full` reads everything again. Default `full`.
     */
    mode?: SecurityScanMode;
    /** What earlier scans concluded per file and class, tied to blobs. */
    coverage?: CoverageEntry[];
    /** Write and run a reproduction test for each finding (needs E2B). */
    reproduce: boolean;
    /**
     * What the repository's last scan spent per lens run, all in (its spend
     * over the lens runs it made): the basis of the forecast. Without it the
     * forecast prices a typical scan at the model's rates.
     */
    lensCostBasis?: { usdPerLensRun: number };
    /**
     * What the last scans of this model spent per lens run, all in: the
     * forecast is made again every few lens runs from the higher of this
     * scan's mean and this median, with the dearest of them as its high end.
     */
    lensCostHistory?: LensCostHistory;
    /** The forecast of a plan carried on from an earlier run of this scan. */
    forecast?: PlanForecast;
    /** The forecast was refined from this scan's own first lenses. */
    onForecast?: (forecast: PlanForecast) => Promise<void>;
    onPlanned?: (
        units: ScanUnit[],
        languages: string[],
        forecast?: PlanForecast,
    ) => Promise<void>;
    /**
     * Areas an investigator's leads added to the plan while it runs: stored
     * before they start, so a scan carried on holds them.
     */
    onPlanGrown?: (units: ScanUnit[]) => Promise<void>;
    onUnitDone?: (
        progress: ScanUnitProgress,
        findings: ScanFinding[],
        /**
         * Stored findings a fresh one was dropped as a duplicate of: found
         * again, so seen by this scan (once each, by fingerprint).
         */
        sighted?: ScanReportedFinding[],
        /**
         * The conclusions this unit reached, one per class read to the end,
         * tied to the blobs they read: what a later incremental scan skips.
         */
        covered?: CoverageEntry[],
    ) => Promise<void>;
}

export interface SecurityScanEngineResult {
    units: ScanUnit[];
    progress: ScanUnitProgress[];
    findings: ScanFinding[];
    /** Findings the independent check refuted, and why: never reported. */
    refuted: RefutedFinding[];
    languages: string[];
    /** Every unit is done or failed; nothing is left for a later run. */
    finished: boolean;
    stoppedByBudget: boolean;
    /**
     * The model provider failed every lens of unit after unit, or refused
     * with an error no retry fixes (quota, key, model): the scan stopped
     * there instead of walking the rest of the plan.
     */
    stoppedByProvider?: ScanProviderStop;
    examinedFiles: string[];
    /** Per class, the files a lens of that class read to the end. */
    examinedByClass: ScanExaminedClass[];
    /**
     * Every file the scanned commit tracks, when the whole list was read; a
     * finding in a file outside it is gone with the file.
     */
    trackedFiles?: string[];
    /**
     * Set by the run that made the plan. Languages a pattern search failed
     * for: their files may be missing from the plan.
     */
    mapFailedLanguages?: string[];
    /** Candidate files the plan's limit left out: this scan never reads them. */
    filesBeyondPlan?: number;
    /**
     * Set by the run that made the plan in incremental mode: candidate files
     * left out because what an earlier scan concluded about them still holds.
     */
    unchangedFiles?: number;
    /** Tracked files that mark themselves generated: left out of the plan. */
    notAppCode?: string[];
    surfaceErrors?: SurfaceMap['errors'];
    /** What the plan and the limit buy; refined after the first lenses. */
    forecast?: PlanForecast;
    /** At which step this run's lenses ended and its findings appeared. */
    lensTrace: ScanLensTrace;
}

const MAP_AREA_SCHEMA = z.object({
    path: z.string(),
    exposure: z.string(),
    assets: z.array(z.string()),
    reason: z.string(),
});
const MAP_SCHEMA = z.object({
    units: z.array(
        z.object({
            file: z.string(),
            relatedFiles: z.array(z.string()),
            classes: z.array(z.string()),
            priority: z.number(),
            reason: z.string(),
        }),
    ),
    // For people and for the reading order: an answer that lacks them or
    // gets one wrong loses those, never the plan.
    areas: z.preprocess(
        (v) =>
            Array.isArray(v)
                ? v.filter((a) => MAP_AREA_SCHEMA.safeParse(a).success)
                : [],
        z.array(MAP_AREA_SCHEMA),
    ),
});

const FINALIZE_SCHEMA = z.object({
    title: z.string(),
    severity: z.enum(['critical', 'high', 'medium', 'low']),
    cwe: z.string(),
    attackPath: z.array(
        z.object({ file: z.string(), line: z.number(), note: z.string() }),
    ),
    fix: z.string(),
    appWide: z.boolean(),
});

const REPRO_SCHEMA = z.object({
    path: z.string(),
    content: z.string(),
    command: z.string(),
});

/** The team's marks on these files, in Kodus's words: see threat-model.ts. */
function teamFactsFor(areas: ThreatArea[] | undefined, files: string[]) {
    if (!areas?.length) return [];
    return [...new Set([...teamFacts(areas, files).values()].flat())].slice(
        0,
        6,
    );
}

interface ScanGuard {
    recorder: DataManifestRecorder;
    roots: Map<string, string>;
    commands: SandboxInstance['remoteCommands'];
}

/**
 * What the units running at once share, so one flaw in the code they all read
 * takes one check: the findings a unit kept, before its turn to be folded in,
 * and the checks running now.
 */
interface SharedChecks {
    kept: ScanFinding[];
    running: { finding: ScanFinding; ended: Promise<void> }[];
}

/** Marks `finding` as being checked; the returned call ends it. */
function beginCheck(shared: SharedChecks, finding: ScanFinding): () => void {
    let end!: () => void;
    const check = {
        finding,
        ended: new Promise<void>((resolve) => (end = resolve)),
    };
    shared.running.push(check);
    return () => {
        shared.running.splice(shared.running.indexOf(check), 1);
        end();
    };
}

/** A finding whose identity (its CWE, its function) could not be read. */
const UNIDENTIFIED = Symbol('unidentified finding');

export class SecurityScanEngine {
    private readonly runLens: NonNullable<SecurityScanEngineDeps['runLens']>;
    private readonly llm: typeof LLM.run;
    private readonly collect: typeof collectSurface;
    private readonly verifier: ScanVerifier;
    private readonly now: () => number;
    private readonly guards = new WeakMap<object, ScanGuard>();

    constructor(deps: SecurityScanEngineDeps = {}) {
        this.runLens = deps.runLens ?? runAgentLoopViaCore;
        this.llm = deps.llm ?? LLM.run.bind(LLM);
        this.collect = deps.collectSurface ?? collectSurface;
        this.verifier = deps.verify ?? verifyScanFinding;
        this.now = deps.now ?? Date.now;
    }

    async run(
        params: SecurityScanEngineParams,
    ): Promise<SecurityScanEngineResult> {
        // Every model request below is metered; reaching the cap aborts the
        // lens that is running and no new one starts.
        const budgetAbort = new AbortController();
        params.meter.onExhausted(() => budgetAbort.abort(new Error('budget')));
        // A unit that could not be stored fails the scan: the lenses still
        // running stop too, instead of spending on work nothing will keep.
        const failureAbort = new AbortController();
        const sliceAbort = new AbortController();
        const left =
            params.deadlineAt === undefined
                ? undefined
                : Math.max(0, params.deadlineAt - this.now());
        const timer =
            left === undefined
                ? undefined
                : setTimeout(
                      () => sliceAbort.abort(new Error('slice deadline')),
                      left,
                  );
        if (left === 0) sliceAbort.abort(new Error('slice deadline'));
        const signal = anySignal([
            params.signal,
            budgetAbort.signal,
            failureAbort.signal,
            sliceAbort.signal,
        ]);
        const bounded = { ...params, signal };
        const mayCall = () => {
            signal.throwIfAborted();
            if (
                params.deadlineAt !== undefined &&
                this.now() >= params.deadlineAt
            )
                throw new Error('slice deadline');
        };
        // Dedup/SDK work can settle after the outer await gave up. Its next
        // request must still be refused, even while the job persists results.
        const guardedMeter: UsageMeter = {
            record: (observation) => params.meter.record(observation),
            admit: async (request) => {
                mayCall();
                const admission = await params.meter.admit(request);
                try {
                    mayCall();
                    return admission;
                } catch (error) {
                    admission.settle(undefined);
                    throw error;
                }
            },
        };

        try {
            return await runWithUsageMeter(
                guardedMeter,
                () =>
                    this.runMetered(bounded, signal, budgetAbort.signal, () =>
                        failureAbort.abort(
                            new Error('a unit could not be stored'),
                        ),
                    ),
                {
                    organizationId: params.organizationId,
                    teamId: params.teamId,
                    repositoryId: params.repositoryId,
                },
            );
        } finally {
            clearTimeout(timer);
        }
    }

    /** Whether the slice starts no more work: what runs may still end. */
    private pastStart(params: SecurityScanEngineParams, roomMs = 0): boolean {
        const until = Math.min(
            params.startUntil ?? Infinity,
            (params.deadlineAt || Infinity) - roomMs,
        );
        return this.now() >= until;
    }

    /**
     * A one-shot answer from a model that may think first. Thinking counts
     * against the answer cap, so it gets room beside the answer; a model that
     * still spends all of it is asked once more without thinking.
     */
    private async thoughtCall<S extends z.ZodType>(
        params: SecurityScanEngineParams,
        request: LlmRequest & { schema: S },
    ): Promise<z.infer<S>> {
        const slot = params.model.slot;
        const maxOutputTokens = thinkingAnswerCap(slot?.maxOutputTokens);
        const ask = (byokConfig: typeof slot) =>
            this.modelCall(params, { ...request, byokConfig, maxOutputTokens });
        try {
            return await ask(slot && { ...slot, maxOutputTokens });
        } catch (error) {
            if (!slot || !isUnusableAnswer(error)) throw error;
            return ask({
                ...slot,
                maxOutputTokens,
                reasoningEffort: 'none',
                reasoningConfigOverride: undefined,
            });
        }
    }

    /** One-shot calls do not cancel their socket; carry their reservation on. */
    private async modelCall<S extends z.ZodType>(
        params: SecurityScanEngineParams,
        request: LlmRequest & { schema: S },
    ): Promise<z.infer<S>> {
        params.signal?.throwIfAborted();
        if (params.deadlineAt !== undefined && this.now() >= params.deadlineAt)
            throw new Error('slice deadline');
        return scanAwait(this.llm(request), params.signal) as Promise<
            z.infer<S>
        >;
    }

    private async runMetered(
        params: SecurityScanEngineParams,
        signal: AbortSignal,
        budgetSignal: AbortSignal,
        abortAll: () => void,
    ): Promise<SecurityScanEngineResult> {
        const { files: fullListing, complete } = await this.listFiles(
            params.sandbox,
        );
        // Files that say they are generated are not the app's code: left out
        // of the plan and the map, named in the coverage.
        const generated = await this.generatedFiles(
            params.sandbox,
            fullListing,
            params,
        );
        const listing = generated.length
            ? fullListing.filter((f) => !generated.includes(f))
            : fullListing;
        const existingFiles = new Set(listing);
        const typical = params.meter.priceOf(TYPICAL_LENS_RUN_USAGE);
        this.gate = {
            ledger: new LensCostLedger(
                params.meter.headroom()?.unit === 'usd'
                    ? (params.lensCostBasis?.usdPerLensRun ?? typical.usd)
                    : typical.tokens,
            ),
            inFlight: 0,
            ended: 0,
        };
        this.trace = emptyTrace(LENS_MAX_STEPS);
        let forecast: PlanForecast | undefined = params.forecast;
        // Our own checklists for the frameworks this repository uses.
        params.stacks = detectStacks(listing);
        // Each tracked file's blob: what a conclusion is tied to.
        const blobs = await this.blobsOf(params.sandbox);
        const incremental =
            params.mode === 'incremental' &&
            !!params.coverage?.length &&
            blobs.size > 0;
        // Per file, the classes an earlier scan concluded and still hold:
        // those are not read again, the rest of the file's classes are.
        const held = incremental
            ? heldClasses(params.coverage!, blobs)
            : new Map<string, Set<VulnClass>>();
        const languages = detectLanguages(listing);

        // Collected on every run, a continuation too: the lenses read its
        // hits as leads, and a resumed plan would audit without them.
        const rawSurface = await this.collect(
            this.guardOf(params).commands.grep as GrepFn,
            { languages, signal },
        );
        // rg may see untracked files; only the checkout's listing can admit
        // a candidate or a finding into this scan.
        const surface: SurfaceMap = {
            ...rawSurface,
            hits: rawSurface.hits.filter((hit) => existingFiles.has(hit.file)),
            files: Object.fromEntries(
                Object.entries(rawSurface.files).filter(([file]) =>
                    existingFiles.has(file),
                ),
            ),
        };
        // Every search that ran failed: an empty map is a broken sandbox, not
        // a clean repository, and a scan of nothing must not end "completed".
        const searchFailures = surface.errors.filter(
            (e) => !e.message.startsWith('truncated'),
        );
        if (searchFailures.length && !surface.hits.length && !signal.aborted) {
            logger.error({
                message: 'Security scan could not map the repository',
                context: SecurityScanEngine.name,
                metadata: {
                    organizationId: params.organizationId,
                    teamId: params.teamId,
                    repositoryId: params.repositoryId,
                    failures: searchFailures.length,
                    languages: searchFailures.map((e) => e.language),
                },
            });
            throw new ScanFailure(SCAN_MAP_FAILED_MESSAGE);
        }
        // A file leaves the plan only when every class the map ties it to
        // still holds: a class whose lens failed last time, or one the lenses
        // gained since, brings it back.
        const unchanged = incremental
            ? unchangedFiles(
                  params.coverage!,
                  blobs,
                  (file) => surface.files[file]?.classes,
              )
            : new Set<string>();
        const cloudRevisit = params.cloud ? cloudRevisits(params.cloud) : [];
        for (const r of cloudRevisit) unchanged.delete(r.filePath);
        const hitsByFile = new Map<string, SurfaceHit[]>();
        for (const hit of surface.hits) {
            const list = hitsByFile.get(hit.file);
            if (list) list.push(hit);
            else hitsByFile.set(hit.file, [hit]);
        }

        let units = params.units;
        let planGaps:
            | {
                  mapFailedLanguages: string[];
                  filesBeyondPlan: number;
                  unchangedFiles?: number;
              }
            | undefined;
        if (!units?.length) {
            // A search that failed beside others that worked leaves a map
            // with holes: the scan runs on what it has and says which.
            planGaps = {
                mapFailedLanguages: [
                    ...new Set(searchFailures.map((e) => e.language)),
                ],
                // Counted once the plan is made, below.
                filesBeyondPlan: 0,
            };
            if (planGaps.mapFailedLanguages.length) {
                logger.warn({
                    message:
                        'Security scan mapped the repository with failed searches',
                    context: SecurityScanEngine.name,
                    metadata: {
                        organizationId: params.organizationId,
                        teamId: params.teamId,
                        repositoryId: params.repositoryId,
                        languages: planGaps.mapFailedLanguages,
                    },
                });
            }
            // What an earlier scan concluded and still holds is not read
            // again: the plan, the planner's additions and the revisits of
            // open findings hold only files that changed or were never read.
            const toRead = unchanged.size
                ? withoutFiles(surface, unchanged)
                : surface;
            const readable = unchanged.size
                ? new Set(listing.filter((f) => !unchanged.has(f)))
                : existingFiles;
            // An empty file (a bare `__init__.py`) holds nothing to audit:
            // every lens on it was requests spent reading nothing.
            const empty = emptyFilesOf(blobs);
            const { units: mapped, areas } = await this.plan(
                params,
                toRead,
                listing.filter((f) => readable.has(f) && !empty.has(f)),
                readable,
                languages,
            );
            // What the planner understood of the repository, kept for people
            // to correct. Never fails the scan.
            const known = params.threatModel ?? [];
            const deduced = deducedAreas(areas, readable, known);
            await params
                .onUnderstood?.(deduced, !unchanged.size)
                .catch((error) =>
                    logger.warn({
                        message:
                            'Security scan could not record what it understood of the repository',
                        context: SecurityScanEngine.name,
                        error,
                        metadata: {
                            organizationId: params.organizationId,
                            repositoryId: params.repositoryId,
                        },
                    }),
                );
            // The exposed and sensitive areas first, the team's word over
            // ours; the team's high areas join the plan. Nothing leaves it.
            const threatModel = withDeduced(
                known,
                deduced,
                !unchanged.size,
                new Date(this.now()).toISOString(),
            );
            units = withAreaPriority(
                withoutHeldClasses(
                    withRevisits(
                        mapped,
                        [
                            ...(params.revisit ?? []),
                            ...cloudRevisit,
                            ...teamRevisits(threatModel, mapped, toRead),
                        ].filter((r) => !unchanged.has(r.filePath)),
                        readable,
                    ),
                    held,
                ),
                threatModel,
            );
            // Candidates the plan does not hold: past its limit, or crowded
            // out by files the planner added. Only files a lens would read
            // count; an auth check alone is no candidate.
            const planned = new Set(units.map((u) => u.file));
            const candidates = rankCandidates(
                surface,
                Infinity,
                listing.filter(isSourceFile),
            );
            planGaps.filesBeyondPlan = candidates.filter(
                (c) => !planned.has(c.file) && !unchanged.has(c.file),
            ).length;
            if (params.mode === 'incremental') {
                planGaps.unchangedFiles = candidates.filter((c) =>
                    unchanged.has(c.file),
                ).length;
            }
            forecast = this.forecastOf(params, units, surface);
            await params.onPlanned?.(units, languages, forecast);
        }

        const progress = new Map<string, ScanUnitProgress>(
            (params.progress ?? []).map((p) => [p.unitId, p]),
        );
        if (params.units?.length && params.revisit?.length) {
            // A plan carried on from an earlier scan: findings opened since
            // it was made are read again too. An area it finished stays
            // finished; the classes it lacks run in an area of their own.
            const finished = new Set(
                [...progress.values()]
                    .filter((p) => p.state === 'done')
                    .map((p) => p.unitId),
            );
            const before = units;
            units = withRevisits(
                units,
                params.revisit,
                existingFiles,
                finished,
            );
            const changed =
                units.length !== before.length ||
                units.some(
                    (u, i) => u.classes.length !== before[i].classes.length,
                );
            if (changed) {
                await params.onPlanned?.(units, languages);
            }
        }
        // The open findings of earlier scans not already this scan's.
        const ours = new Set(
            (params.reported ?? []).map((r) => r.fingerprint).filter(Boolean),
        );
        const known = (params.known ?? []).filter(
            (k) => k.fingerprint && !ours.has(k.fingerprint),
        );
        this.known = new Set(known);
        this.identify = params.identify;
        const findings: ScanFinding[] = [];
        const shared: SharedChecks = { kept: [], running: [] };
        const refuted: RefutedFinding[] = [];
        const examined = new Set<string>();
        const examinedByClass = new Map<VulnClass, Set<string>>();
        let stoppedByBudget = false;
        let stopped = false;
        let stoppedByProvider: ScanProviderStop | undefined;
        // Units in a row, in fold order, that read nothing: every lens failed.
        let deadStreak = 0;

        const queue = units.filter((unit) => {
            const state = progress.get(unit.id)?.state;
            return state !== 'done' && state !== 'failed';
        });
        let startedUnits = 0;
        const mayStart = (): boolean => {
            if (stopped) return false;
            if (
                params.maxUnitsPerRun !== undefined &&
                startedUnits >= params.maxUnitsPerRun
            ) {
                return false;
            }
            if (signal.aborted && !budgetSignal.aborted) {
                stopped = true;
            } else if (budgetSignal.aborted || params.meter.isExhausted()) {
                stoppedByBudget = true;
                stopped = true;
            } else if (this.pastStart(params)) {
                stopped = true;
            }
            return !stopped;
        };
        // The lenses' own cost replaces the forecast's basis after the first
        // few: once, and never to fail the scan.
        this.onLensCost = async (before) => {
            if (
                !forecast ||
                !shouldRefine(this.gate.ledger.count, before) ||
                params.meter.headroom()?.unit === 'tokens'
            ) {
                return;
            }
            const refined = refineForecast(
                forecast,
                this.gate.ledger.mean,
                this.gate.ledger.count,
                params.lensCostHistory,
                this.gate.ledger.max,
            );
            if (refined === forecast) return;
            forecast = refined;
            try {
                await params.onForecast?.(refined);
            } catch (error) {
                logger.warn({
                    message: 'Security scan could not record its forecast',
                    context: SecurityScanEngine.name,
                    error,
                    metadata: {
                        organizationId: params.organizationId,
                        repositoryId: params.repositoryId,
                    },
                });
            }
        };
        const reproduceOneAtATime = serially();
        // Units are audited at once but folded in one at a time, in the order
        // they started (the plan's priority): the dedup compares a unit with
        // everything folded before it, so two units cannot both report one
        // bug, and of two reports of one bug the higher-priority unit's stays.
        let folded: Promise<void> = Promise.resolve();

        /** The classes this run read to the end, tied to what each read. */
        const conclusionsOf = (
            unit: ScanUnit,
            classes: readonly VulnClass[],
            readByClass: AuditResult['readByClass'] = {},
        ): CoverageEntry[] =>
            classes.flatMap((vulnerabilityClass) => {
                const read = readByClass[vulnerabilityClass];
                const entry =
                    read &&
                    coverageEntryOf({
                        file: unit.file,
                        vulnerabilityClass,
                        evidence: [...unit.relatedFiles, ...read],
                        blobs,
                    });
                return entry ? [entry] : [];
            });

        /**
         * What an investigator saw outside its area opens an area of its own,
         * read next: evidence from the code, ahead of what a pattern ranked.
         * Bounded by leadUnits, the limit and the time, as any area is. An
         * extra, never worth the scan: not stored, it is not read.
         */
        const follow = async (from: ScanUnit, leads: AreaLead[] = []) => {
            const added = leadUnits({
                units,
                from,
                leads,
                files: existingFiles,
                held,
                ruleAbuse: params.ruleAbuse,
            });
            if (!added.length) return;
            const at = units.findIndex((u) => u.id === from.id) + 1;
            const grown = [...units.slice(0, at), ...added, ...units.slice(at)];
            try {
                await params.onPlanGrown?.(grown);
            } catch (error) {
                logger.warn({
                    message:
                        'Security scan could not store the areas its leads opened; they are not read',
                    context: SecurityScanEngine.name,
                    error,
                    metadata: {
                        organizationId: params.organizationId,
                        teamId: params.teamId,
                        repositoryId: params.repositoryId,
                    },
                });
                return;
            }
            units = grown;
            queue.unshift(...added);
        };

        const fold = async (unit: ScanUnit, result: AuditResult) => {
            await follow(unit, result.leads);
            refuted.push(...(result.refuted ?? []));
            const refutedHere = result.refuted?.length
                ? { refuted: result.refuted.length }
                : {};
            if (result.aborted) {
                // What the unit found before it stopped is kept, but
                // the unit is not counted as examined: its files were
                // only partly read, so nothing there may be resolved
                // as gone.
                stopped = true;
                // Compared with what was folded before it, as a finished
                // unit is (the model's dedup needs a request the stop may no
                // longer allow): a bug another unit reported is sighted, not
                // stored twice.
                const reportedSoFar = [
                    ...known,
                    ...(params.reported ?? []),
                    ...findings,
                ];
                result.sighted = [...(result.sighted ?? [])];
                // Only what the independent check judged survives a stop: a
                // finding it never reached (the limit came first) would ship
                // unjudged, which a finished unit never does.
                // A slice that ended on its deadline runs the unit again and
                // keeps what it has; only a stop at the limit is final.
                // A unit that did not start its next lens for want of budget
                // judged every finding it holds: it stopped between lenses.
                const stoppedAtLimit =
                    budgetSignal.aborted ||
                    params.meter.isExhausted() ||
                    !!result.deferredByBudget;
                // A class whose finding is dropped here is not over: carried
                // on or recorded as read, the bug would never be looked for
                // again.
                const dropped = new Set<VulnClass>();
                result.findings = result.findings.filter((f) => {
                    if (
                        !stoppedAtLimit ||
                        result.deferredByBudget ||
                        f.verified === true
                    ) {
                        return true;
                    }
                    logger.log({
                        message:
                            'Security finding dropped: its unit stopped before the independent check judged it',
                        context: SecurityScanEngine.name,
                        metadata: {
                            organizationId: params.organizationId,
                            teamId: params.teamId,
                            repositoryId: params.repositoryId,
                            unit: unit.id,
                            vulnerabilityClass: f.vulnerabilityClass,
                            filePath: f.filePath,
                        },
                    });
                    dropped.add(f.vulnerabilityClass);
                    return false;
                });
                result.lensesRun = result.lensesRun?.filter(
                    (c) => !dropped.has(c),
                );
                result.lensesExamined = result.lensesExamined?.filter(
                    (c) => !dropped.has(c),
                );
                result.findings = result.findings.filter((f) => {
                    const repeats = duplicatesOf(reportedSoFar, f);
                    if (repeats.length) {
                        this.sightOwnPlace(f, result.sighted!);
                    }
                    if (this.refreshes(f, repeats, result.sighted!)) {
                        return true;
                    }
                    result.sighted!.push(...repeats);
                    return !repeats.length;
                });
                // The classes read to the end before the stop hold as those of
                // a finished unit do: a new commit drops the plan, not them.
                // One with an open finding this run did not see again is left
                // out: only a read that ends can say the finding is gone.
                const seen = new Set(result.sighted.map((s) => s.fingerprint));
                const open = new Set(
                    known
                        .filter(
                            (k) =>
                                normalizeScanPath(k.filePath) ===
                                    normalizeScanPath(unit.file) &&
                                !seen.has(k.fingerprint) &&
                                !result.findings.some(
                                    (f) => f.storedAs === k.fingerprint,
                                ),
                        )
                        .map((k) => k.vulnerabilityClass),
                );
                const ended = conclusionsOf(
                    unit,
                    (result.lensesExamined ?? []).filter((c) => !open.has(c)),
                    result.readByClass,
                );
                this.mergeByEvidence(params, result.findings, reportedSoFar);
                findings.push(...result.findings);
                if (stoppedAtLimit) {
                    stoppedByBudget = true;
                    // The lenses that ended stay ended: a scan that carries
                    // the plan on runs only the rest of the unit.
                    progress.set(unit.id, {
                        unitId: unit.id,
                        state: 'skipped_budget',
                        findings: result.findings.length,
                        ...(result.lensesRun?.length
                            ? {
                                  lensesRun: result.lensesRun,
                                  lensesExamined: result.lensesExamined,
                                  ...(result.lensesInherited?.length
                                      ? {
                                            lensesInherited:
                                                result.lensesInherited,
                                        }
                                      : {}),
                              }
                            : {}),
                        ...refutedHere,
                    });
                    await params.onUnitDone?.(
                        progress.get(unit.id),
                        result.findings,
                        withFingerprint(result.sighted),
                        ended,
                    );
                } else {
                    // The slice ended mid-unit: the unit runs again in the
                    // next one, from the lenses it has not run yet. Its
                    // findings so far are stored now so none is lost.
                    const pending: ScanUnitProgress = {
                        unitId: unit.id,
                        state: 'pending',
                        findings: 0,
                        lensesRun: result.lensesRun,
                        lensesExamined: result.lensesExamined,
                        ...(result.lensesInherited?.length
                            ? { lensesInherited: result.lensesInherited }
                            : {}),
                        ...refutedHere,
                    };
                    progress.set(unit.id, pending);
                    if (
                        result.findings.length ||
                        result.sighted?.length ||
                        result.lensesRun?.length ||
                        result.refuted?.length
                    ) {
                        await params.onUnitDone?.(
                            pending,
                            result.findings,
                            withFingerprint(result.sighted),
                            ended,
                        );
                    }
                }
                return;
            }

            // The unit ran beside units folded in after it started: what they
            // reported was not in its view yet. Past the cap the meter refuses
            // the root-cause comparison, and every finding is kept.
            const reported = [
                ...known,
                ...(params.reported ?? []),
                ...findings,
            ];
            // Earlier findings a fresh one turns out to repeat: found again.
            const sighted = [...(result.sighted ?? [])];
            const fresh = result.findings.filter((f) => {
                const repeats = duplicatesOf(reported, f);
                if (repeats.length) this.sightOwnPlace(f, sighted);
                if (this.refreshes(f, repeats, sighted)) return true;
                sighted.push(...repeats);
                return !repeats.length;
            });
            result.findings = await this.consolidate(params, fresh, reported);

            const before = progress.get(unit.id);
            const unitProgress: ScanUnitProgress = {
                unitId: unit.id,
                state: result.error ? 'failed' : 'done',
                findings: result.findings.length,
                ...refutedHere,
                examinedByClass: (result.examinedClasses ?? []).map(
                    (vulnerabilityClass) => ({
                        vulnerabilityClass,
                        filePaths: [unit.file],
                    }),
                ),
                ...(result.error ? { error: result.error } : {}),
            };
            progress.set(unit.id, unitProgress);
            // A class counts as examined only where its lens ran to the end,
            // and only in the unit's own file: a related file was followed
            // for this unit's flow, never audited whole, and its findings are
            // resolved only by its own unit.
            for (const vulnClass of result.examinedClasses ?? []) {
                const files = examinedByClass.get(vulnClass) ?? new Set();
                files.add(unit.file);
                examinedByClass.set(vulnClass, files);
                // Shown as read; never used to resolve a finding.
                [unit.file, ...unit.relatedFiles].forEach((f) =>
                    examined.add(f),
                );
            }
            findings.push(...result.findings);
            // Only a class read to the end is a conclusion that holds; a class
            // of the unit that was not is recorded as incomplete, so an
            // earlier conclusion of it no longer keeps the file out.
            // One read to the end before the unit stopped halfway was recorded
            // then, with the files it read: neither incomplete nor recorded
            // again without them.
            const examinedHere = new Set([
                ...(result.examinedClasses ?? []),
                ...(before?.lensesInherited ?? []),
            ]);
            const covered = [
                ...conclusionsOf(
                    unit,
                    result.examinedClasses ?? [],
                    result.readByClass,
                ),
                ...unit.classes
                    .filter((c) => !examinedHere.has(c))
                    .flatMap((vulnerabilityClass) => {
                        const entry = coverageEntryOf({
                            file: unit.file,
                            vulnerabilityClass,
                            evidence: [],
                            blobs,
                        });
                        return entry ? [{ ...entry, incomplete: true }] : [];
                    }),
            ];
            await params.onUnitDone?.(
                unitProgress,
                result.findings,
                withFingerprint(sighted),
                covered,
            );
        };

        // The provider, not the code: a refusal no retry fixes stops the scan
        // at once; a run of units that read nothing stops it too. Judged as
        // each audit ends, before the worker takes another unit: a unit that
        // fails in seconds would otherwise let the workers race far past it.
        const noteProvider = (unit: ScanUnit, result: AuditResult) => {
            if (result.aborted || stoppedByProvider) return;
            const nothingRead =
                !!result.error && !(result.examinedClasses ?? []).length;
            deadStreak =
                nothingRead && result.providerError ? deadStreak + 1 : 0;
            if (
                !result.providerError ||
                // A refusal that let other lenses of the unit read was not
                // the provider shutting the scan out.
                !nothingRead ||
                (!isTerminalCategory(
                    result.providerError.category as Parameters<
                        typeof isTerminalCategory
                    >[0],
                ) &&
                    deadStreak < PROVIDER_FAILURE_STREAK)
            ) {
                return;
            }
            stoppedByProvider = result.providerError;
            stopped = true;
            logger.warn({
                message:
                    'Security scan stopped: the model provider failed unit after unit',
                context: SecurityScanEngine.name,
                metadata: {
                    organizationId: params.organizationId,
                    teamId: params.teamId,
                    repositoryId: params.repositoryId,
                    unit: unit.id,
                    deadStreak,
                    ...result.providerError,
                },
            });
        };

        const worker = async () => {
            while (queue.length && mayStart()) {
                const unit = queue.shift()!;
                startedUnits++;
                const unitHits = [unit.file, ...unit.relatedFiles].flatMap(
                    (file) => hitsByFile.get(file) ?? [],
                );
                const audit = this.auditUnit(
                    params,
                    unit,
                    unitHits,
                    existingFiles,
                    signal,
                    () => [
                        ...known,
                        ...(params.reported ?? []),
                        ...findings,
                        ...shared.kept,
                    ],
                    reproduceOneAtATime,
                    progress.get(unit.id),
                    shared,
                ).catch((error) => {
                    // A unit that throws (a checkout a reproduction changed
                    // and could not be put back) stops every unit: none may
                    // go on reading what it would read.
                    stopped = true;
                    abortAll();
                    throw error;
                });
                const turn = folded;
                folded = audit.then(async (result) => {
                    await turn;
                    try {
                        await fold(unit, result);
                    } catch (error) {
                        // A unit that could not be stored fails the scan: no
                        // new unit starts, the ones running stop, and nothing
                        // is resolved.
                        stopped = true;
                        abortAll();
                        throw error;
                    }
                });
                // The next unit's fold awaits this one only once its own
                // audit ends; until then a failure here has no handler. The
                // error still reaches the run through the last fold.
                folded.catch(() => undefined);
                // The worker takes its next unit once this one's audit ends,
                // without waiting for earlier units to be folded in.
                noteProvider(unit, await audit);
            }
        };
        // An area folded last may open another after every worker is gone.
        do {
            await Promise.all(Array.from({ length: UNIT_CONCURRENCY }, worker));
            await folded;
        } while (queue.length && mayStart());

        if (stoppedByBudget) {
            for (const unit of units) {
                if (!progress.has(unit.id)) {
                    progress.set(unit.id, {
                        unitId: unit.id,
                        state: 'skipped_budget',
                        findings: 0,
                    });
                }
            }
        }

        const progressList = units.map(
            (u) =>
                progress.get(u.id) ?? {
                    unitId: u.id,
                    state: 'pending' as const,
                    findings: 0,
                },
        );
        const finished = progressList.every(
            (p) => p.state === 'done' || p.state === 'failed',
        );

        return {
            units,
            progress: progressList,
            findings,
            refuted,
            languages,
            finished: finished && !stoppedByProvider,
            surfaceErrors: surface.errors,
            stoppedByBudget,
            ...(stoppedByProvider ? { stoppedByProvider } : {}),
            ...planGaps,
            ...(forecast ? { forecast } : {}),
            lensTrace: this.trace,
            examinedFiles: [...examined],
            examinedByClass: [...examinedByClass].map(
                ([vulnerabilityClass, files]) => ({
                    vulnerabilityClass,
                    filePaths: [...files],
                }),
            ),
            ...(complete ? { trackedFiles: fullListing } : {}),
            ...(generated.length ? { notAppCode: generated } : {}),
        };
    }

    /** Called after each lens cost is recorded (refines the forecast). */
    private onLensCost?: (before: number) => Promise<void>;

    /**
     * What the plan and the limit buy. The cost of a lens run is the last
     * scan's when the caller has it, else a typical scan at the model's own
     * rates, else none (a model with no price): then only counts.
     */
    private forecastOf(
        params: SecurityScanEngineParams,
        units: ScanUnit[],
        surface: SurfaceMap,
    ): PlanForecast {
        const hitBearingFiles = new Set(
            Object.entries(surface.files)
                .filter(
                    ([file, f]) =>
                        f.entryPoints + f.authChecks + f.sinks > 0 &&
                        !isNonProductionPath(file),
                )
                .map(([file]) => file),
        );
        const basis = params.lensCostBasis
            ? ('last_scan' as const)
            : params.meter.priced
              ? ('default' as const)
              : ('none' as const);
        return buildForecast({
            units,
            hitBearingFiles,
            passes: LENS_PASSES,
            usdPerLensRun:
                params.lensCostBasis?.usdPerLensRun ??
                (params.meter.priced
                    ? params.meter.priceOf(TYPICAL_LENS_RUN_USAGE).usd
                    : undefined),
            basis,
        });
    }

    /** The lenses of this run: what they cost, and how many are running. */
    private gate = {
        ledger: new LensCostLedger(),
        inFlight: 0,
        ended: 0,
    };

    /** At which step this run's lenses ended and its findings appeared. */
    private trace: ScanLensTrace = emptyTrace(LENS_MAX_STEPS);

    /** This run's open issues of earlier scans (SecurityScanEngineParams.known). */
    private known: ReadonlySet<ScanReportedFinding> = new Set();

    /** This run's finding identity (SecurityScanEngineParams.identify). */
    private identify?: (finding: ScanFinding) => string;

    /**
     * A fresh finding kept off as a repeat (dropped, or stored as the issue
     * it repeats) is found again under its own identity too: an issue that
     * lists it as one of its places marks that place seen, or the place
     * would be pruned by the scan that just found it.
     */
    private sightOwnPlace(
        finding: ScanFinding,
        sighted: ScanReportedFinding[],
    ): void {
        const fingerprint = this.identify?.(finding);
        if (!fingerprint) return;
        sighted.push({
            vulnerabilityClass: finding.vulnerabilityClass,
            cwe: finding.cwe,
            title: finding.title,
            description: finding.description,
            severity: finding.severity,
            filePath: finding.filePath,
            startLine: finding.startLine,
            endLine: finding.endLine,
            fingerprint,
        });
    }

    /**
     * A fresh finding that repeats only open issues of earlier scans is
     * stored as the first of them (`storedAs`): the issue keeps its identity
     * and takes this scan's commit, lines, evidence and owner, and the
     * sighting is on record as this scan's finding. One that repeats
     * anything of this scan's own is a duplicate as before.
     */
    private refreshes(
        finding: ScanFinding,
        repeats: ScanReportedFinding[],
        /** Receives the other issues it repeats: found again too. */
        sighted: ScanReportedFinding[],
    ): boolean {
        // Anything of this scan's own among them (another unit already
        // stored the bug): a duplicate, whatever it was stored as.
        if (!repeats.length || !repeats.every((r) => this.known.has(r))) {
            return false;
        }
        // Stored as one already (absorbed through more than one path, or
        // compared again after its unit): it stays that one, and every other
        // issue it repeats is found again.
        if (finding.storedAs) {
            sighted.push(
                ...repeats.filter((r) => r.fingerprint !== finding.storedAs),
            );
            return true;
        }
        const [first, ...others] = repeats;
        if (!first.fingerprint) {
            return false;
        }
        finding.storedAs = first.fingerprint;
        sighted.push(...others);
        return true;
    }

    /** Whether `refreshes` would store the finding as an open issue, without recording it. */
    private mayRefresh(
        finding: ScanFinding,
        repeats: ScanReportedFinding[],
    ): boolean {
        return (
            repeats.every((r) => this.known.has(r)) &&
            (!!finding.storedAs || !!repeats[0]?.fingerprint)
        );
    }

    /**
     * The independent check of an attack chain the review proposed: a fresh
     * agent with the lens's tools reads each link in the files it runs
     * through. Same model, sandbox and meter as the scan.
     */
    async verifyChain(
        params: SecurityScanEngineParams,
        files: string[],
        systemPrompt: string,
        userPrompt: string,
    ): Promise<ScanVerdict> {
        const unit: ScanUnit = {
            id: `chain:${files[0] ?? ''}`,
            file: files[0] ?? '.',
            relatedFiles: files.slice(1, 6),
            language: '',
            classes: ['data_exposure'],
            priority: 0,
            reasons: [],
        };
        const signal = params.signal ?? new AbortController().signal;
        return runWithUsageMeter(
            params.meter,
            () =>
                scanAwait(
                    this.verifier({
                        lensInput: this.lensInput(
                            params,
                            unit,
                            ['data_exposure'],
                            [],
                            signal,
                        ),
                        secrets: this.secretsOf(params),
                        systemPrompt,
                        userPrompt,
                        signal,
                    }),
                    signal,
                ),
            {
                organizationId: params.organizationId,
                teamId: params.teamId,
                repositoryId: params.repositoryId,
            },
        );
    }

    /**
     * The independent check alone, on a finding already reported: what a
     * scan runs for it, in a unit of its own file and class. The verifier's
     * eval calls it (evals/security-scan/own-scan.js).
     */
    async verifyReported(
        params: SecurityScanEngineParams,
        finding: ScanFinding,
    ) {
        const unit: ScanUnit = {
            id: `verify:${finding.filePath}`,
            file: finding.filePath,
            relatedFiles: [],
            language: finding.language,
            classes: [finding.vulnerabilityClass],
            priority: 0,
            reasons: [],
        };
        const signal = params.signal ?? new AbortController().signal;
        return runWithUsageMeter(
            params.meter,
            () =>
                this.verifyFinding(
                    params,
                    unit,
                    finding.vulnerabilityClass,
                    [],
                    finding,
                    signal,
                ),
            {
                organizationId: params.organizationId,
                teamId: params.teamId,
                repositoryId: params.repositoryId,
            },
        );
    }

    private async verifyFinding(
        params: SecurityScanEngineParams,
        unit: ScanUnit,
        vulnClass: VulnClass,
        hits: SurfaceHit[],
        finding: ScanFinding,
        signal: AbortSignal,
    ) {
        const { snippet } = await this.readAround(
            params,
            finding.filePath,
            finding.startLine,
            finding.endLine,
            40,
        );
        try {
            return await scanAwait(
                this.verifier({
                    lensInput: this.lensInput(
                        params,
                        unit,
                        [vulnClass],
                        hits,
                        signal,
                    ),
                    secrets: this.secretsOf(params),
                    systemPrompt: verifySystemPrompt(vulnClass),
                    userPrompt: buildVerifyUserPrompt({
                        vulnClass,
                        title: finding.title,
                        cwe: finding.cwe,
                        severity: finding.severity,
                        filePath: finding.filePath,
                        startLine: finding.startLine,
                        endLine: finding.endLine,
                        description: finding.description,
                        attackPath: finding.attackPath,
                        code: snippet,
                        cloud: factsFor(params.cloud, [
                            finding.filePath,
                            unit.file,
                            ...unit.relatedFiles,
                        ]),
                        team: teamFactsFor(params.threatModel, [
                            finding.filePath,
                            unit.file,
                            ...unit.relatedFiles,
                        ]),
                        linked: linkedLines(params.linkedRepoAccess),
                    }),
                    signal,
                }),
                signal,
            );
        } catch (error) {
            // Stopped by the cap or the slice: the caller sees the signal.
            if (signal.aborted) {
                return { keep: true, rationale: 'stopped', judged: false };
            }
            logger.warn({
                message:
                    'Security finding verification failed; kept as reported',
                context: SecurityScanEngine.name,
                error,
                metadata: {
                    organizationId: params.organizationId,
                    teamId: params.teamId,
                    repositoryId: params.repositoryId,
                    unit: unit.id,
                    vulnClass,
                },
            });
            return {
                keep: true,
                rationale: 'verification failed',
                judged: false,
            };
        }
    }

    /**
     * One issue per root cause: each fresh finding is compared with what the
     * scan and the repository's open issues already hold that it could share
     * a cause with, and one the model ties to another becomes one more place
     * of that issue (`occurrenceOf`). A place an issue already folded in is
     * that issue again without asking, unless it was another weakness of the
     * same function. A failed comparison, or one the cap
     * refuses, keeps the finding as its own issue: a duplicate costs less
     * than a miss.
     */
    private async consolidate(
        params: SecurityScanEngineParams,
        fresh: ScanFinding[],
        earlier: ScanReportedFinding[],
    ): Promise<ScanFinding[]> {
        const identify = params.identify;
        if (!identify || !fresh.length) {
            return fresh;
        }
        const identityOf = (f: ScanReportedFinding): string =>
            f.fingerprint ??
            (f as ScanFinding).occurrenceOf ??
            (f as ScanFinding).storedAs ??
            identify(f as ScanFinding);
        const pool: ScanReportedFinding[] = earlier.map((f) => ({
            ...f,
            fingerprint: identityOf(f),
        }));
        const call: RootCauseCall = (request) =>
            this.modelCall(params, {
                byokConfig: params.model.slot,
                schema: request.schema,
                system: request.system,
                user: request.user,
                runName: request.runName,
                organizationId: params.organizationId,
            });
        for (const finding of fresh) {
            // Stored as the open issue it repeats in place: that issue already.
            if (finding.storedAs) {
                pool.push({ ...finding, fingerprint: finding.storedAs });
                continue;
            }
            const own = identify(finding);
            const clash = heldByAnotherWeakness(pool, finding, own);
            const holder = pool.find((p) =>
                p.fingerprintAliases?.includes(own),
            );
            if (!clash && holder?.fingerprint && holder.fingerprint !== own) {
                finding.occurrenceOf = holder.fingerprint;
                continue;
            }
            try {
                params.signal?.throwIfAborted();
                const same = await sameRootCause(call, finding, pool);
                if (same?.match.fingerprint && same.match.fingerprint !== own) {
                    finding.occurrenceOf = same.match.fingerprint;
                    continue;
                }
                if (same) {
                    // The issue already stored under its own identity.
                    pool.push({ ...finding, fingerprint: own });
                    continue;
                }
            } catch (error) {
                if (!params.signal?.aborted) {
                    logger.warn({
                        message:
                            'Security scan could not compare a finding for a shared root cause; kept as its own issue',
                        context: SecurityScanEngine.name,
                        error,
                        metadata: {
                            organizationId: params.organizationId,
                            teamId: params.teamId,
                            repositoryId: params.repositoryId,
                        },
                    });
                }
            }
            if (clash) finding.storedAs = separateIdentity(finding, own);
            pool.push({ ...finding, fingerprint: finding.storedAs ?? own });
        }
        return fresh;
    }

    /**
     * The same-cause merge that needs no model, for a unit a stop cut short
     * (the model's comparison may no longer be allowed): a finding whose file,
     * CWE, entry and path steps match an earlier one becomes one more place
     * of it.
     */
    private mergeByEvidence(
        params: SecurityScanEngineParams,
        fresh: ScanFinding[],
        earlier: ScanReportedFinding[],
    ): void {
        const identify = params.identify;
        if (!identify || !fresh.length) return;
        const pool: ScanReportedFinding[] = earlier.map((f) => ({
            ...f,
            fingerprint:
                f.fingerprint ??
                (f as ScanFinding).occurrenceOf ??
                (f as ScanFinding).storedAs ??
                identify(f as ScanFinding),
        }));
        for (const finding of fresh) {
            if (finding.storedAs) {
                pool.push({ ...finding, fingerprint: finding.storedAs });
                continue;
            }
            const own = identify(finding);
            const match = pool.find((p) => sameCauseByEvidence(finding, p));
            if (match?.fingerprint && match.fingerprint !== own) {
                finding.occurrenceOf = match.fingerprint;
                continue;
            }
            if (!match && heldByAnotherWeakness(pool, finding, own)) {
                finding.storedAs = separateIdentity(finding, own);
            }
            pool.push({ ...finding, fingerprint: finding.storedAs ?? own });
        }
    }

    /**
     * Every file, never cut: a finding is kept only when its file is listed,
     * so a cut would drop real findings in the files past it, mark them
     * examined, and let the scan resolve their issues. `complete`: git listed
     * the tracked files.
     */
    private async listFiles(
        sandbox: SandboxInstance,
    ): Promise<{ files: string[]; complete: boolean }> {
        // NUL-separated: a plain listing quotes and escapes any path with
        // a non-ASCII byte (core.quotePath), and `src/ação.ts` would then
        // match no file a finding names.
        const fromGit = await sandbox
            .run(`git -C ${sandbox.repoDir} ls-files -z`, { timeoutMs: 60_000 })
            .catch(() => undefined);
        const tracked = fromGit?.exitCode === 0 && !!fromGit.stdout;
        const files = (
            tracked
                ? fromGit.stdout.split('\0')
                : (await sandbox.remoteCommands.listDir('.', 25))
                      .split('\n')
                      .map((l) => l.trim())
        )
            .map((l) => l.replace(/^\.\//, ''))
            .filter((l) => l && !l.startsWith('Error:'));
        return { files, complete: tracked };
    }

    /**
     * Tracked files whose first lines carry a generated-code mark. A failed
     * search finds none: nothing is hidden on error.
     */
    private async generatedFiles(
        sandbox: SandboxInstance,
        listing: string[],
        params: SecurityScanEngineParams,
    ): Promise<string[]> {
        const result = await sandbox
            .run(generatedFilesCommand(sandbox.repoDir), { timeoutMs: 30_000 })
            .catch(() => undefined);
        if (!result?.stdout) return [];
        const marked = generatedFromRows(result.stdout, sandbox.repoDir);
        const files = listing.filter((f) => marked.has(f));
        if (files.length) {
            logger.log({
                message: 'Security scan left generated files out of the plan',
                context: SecurityScanEngine.name,
                metadata: {
                    organizationId: params.organizationId,
                    teamId: params.teamId,
                    repositoryId: params.repositoryId,
                    reason: 'not_app_code',
                    files: files.length,
                    sample: files.slice(0, 20),
                },
            });
        }
        return files;
    }

    /**
     * Each tracked file's blob at the checkout, empty when git cannot list
     * them: then no conclusion is tied to content, and none is skipped.
     */
    private async blobsOf(
        sandbox: SandboxInstance,
    ): Promise<Map<string, string>> {
        const staged = await sandbox
            .run(`git -C ${sandbox.repoDir} ls-files -s -z`, {
                timeoutMs: 60_000,
            })
            .catch(() => undefined);
        return staged?.exitCode === 0 && staged.stdout
            ? parseStagedListing(staged.stdout)
            : new Map();
    }

    private async plan(
        params: SecurityScanEngineParams,
        surface: SurfaceMap,
        listing: string[],
        existingFiles: Set<string>,
        languages: string[],
    ): Promise<{
        units: ScanUnit[];
        areas: z.infer<typeof MAP_SCHEMA>['areas'];
    }> {
        // As many candidates as the plan may hold: a cut below it would drop
        // files from the plan, and from every scan run after it.
        const candidates = rankCandidates(
            surface,
            params.maxUnits,
            listing.filter(isSourceFile),
        );
        if (Object.keys(surface.files).length > params.maxUnits) {
            logger.warn({
                message: `Security scan plan holds ${params.maxUnits} of the repository's candidate files`,
                context: SecurityScanEngine.name,
                metadata: {
                    organizationId: params.organizationId,
                    teamId: params.teamId,
                    repositoryId: params.repositoryId,
                    candidates: Object.keys(surface.files).length,
                },
            });
        }
        try {
            const plan = await this.thoughtCall(params, {
                schema: MAP_SCHEMA,
                system: MAP_SYSTEM_PROMPT,
                user: buildMapUserPrompt({
                    repositoryFullName: params.repositoryFullName,
                    languages,
                    candidates: candidates.slice(0, MAP_CANDIDATE_SAMPLE),
                    listing: sampleListing(listing, MAP_LISTING_SAMPLE),
                    maxUnits: params.maxUnits,
                    ruleAbuse: params.ruleAbuse,
                }),
                runName: `${SCAN_RUN_NAME}-map`,
                organizationId: params.organizationId,
            });
            return {
                units: mergeMapPlan({
                    plan: plan?.units ?? [],
                    candidates,
                    existingFiles,
                    maxUnits: params.maxUnits,
                    ruleAbuse: params.ruleAbuse,
                }),
                areas: plan?.areas ?? [],
            };
        } catch (error) {
            // The map is a ranking aid; without it the scan still runs on the
            // pattern scan's own order.
            logger.warn({
                message:
                    'Security scan planner failed; using the pattern ranking',
                context: SecurityScanEngine.name,
                error,
                metadata: {
                    organizationId: params.organizationId,
                    teamId: params.teamId,
                    repositoryId: params.repositoryId,
                },
            });
            return {
                units: heuristicUnits(candidates, params.maxUnits),
                areas: [],
            };
        }
    }

    /** Units waiting for a running lens to end. */
    private readonly waiting: (() => void)[] = [];

    /** Resolves when any running lens ends, whatever its end. */
    private lensEnded(): Promise<void> {
        return new Promise((wake) => this.waiting.push(wake));
    }

    /** Whether what the limit leaves covers one more lens, at the dear end of the lenses so far. */
    private mayStartLens(
        params: SecurityScanEngineParams,
        checks: number,
    ): boolean {
        const headroom = params.meter.headroom();
        return this.gate.ledger.admits(
            headroom?.left,
            this.gate.inFlight,
            checks,
            !this.gate.ended,
        );
    }

    /** One lens answered: what it cost joins the running costs. */
    private noteLensCost(
        params: SecurityScanEngineParams,
        output: AgentLoopOutput,
        /** Classes the run concluded: its cost is theirs. */
        checks: number,
    ): void {
        const unit = params.meter.headroom()?.unit;
        const usage = output.usage;
        if (!unit || !usage) return;
        const price = params.meter.priceOf({
            inputTokens: usage.inputTokens,
            outputTokens: usage.outputTokens,
            cacheReadTokens: usage.cacheReadTokens,
            cacheWriteTokens: usage.cacheWriteTokens,
        });
        const before = this.gate.ledger.count;
        this.gate.ledger.record(
            unit === 'usd' ? price.usd : price.tokens,
            checks,
        );
        void this.onLensCost?.(before);
    }

    private async auditUnit(
        params: SecurityScanEngineParams,
        unit: ScanUnit,
        hits: SurfaceHit[],
        files: ReadonlySet<string>,
        signal: AbortSignal,
        /**
         * The open issues of earlier scans and what this scan reported so
         * far. Read when it is used: units run at once, and one that ends
         * while this one runs spares it a second check of the same flaw.
         */
        earlier: () => ScanReportedFinding[] = () => [],
        /** Units share one sandbox: reproduction tests run one at a time. */
        oneAtATime: Serial = serially(),
        /** Where an earlier slice left this unit, if it did. */
        resume?: ScanUnitProgress,
        /** What the units running now checked or are checking. */
        shared: SharedChecks = { kept: [], running: [] },
    ): Promise<AuditResult> {
        const findings: ScanFinding[] = [];
        // Findings the independent check refuted: never reported.
        const refuted: RefutedFinding[] = [];
        let failures = 0;
        let lastError: unknown;
        // A refusal no retry fixes: no further lens of the unit runs.
        let terminal = false;
        // Classes a lens did not read to the end: failed, or stopped short.
        const unfinished = new Set<VulnClass>();
        // Classes whose lens ended, in this slice or an earlier one.
        const ran = new Set<VulnClass>(resume?.lensesRun ?? []);
        const examinedBefore = resume?.lensesExamined ?? [];
        // Read to the end by an earlier scan of this commit: complete, not ours.
        const inherited = new Set<VulnClass>(resume?.lensesInherited ?? []);
        // Earlier findings one of this unit's repeated.
        const sighted: ScanReportedFinding[] = [];
        // The files each class's lens read: the evidence its conclusion holds on.
        const readByClass: Partial<Record<VulnClass, string[]>> = {};
        // What an investigator left: per class it did not conclude, where to
        // start; and what it saw outside this area.
        const notes = new Map<VulnClass, string>();
        const opened: string[] = [];
        const leads: AreaLead[] = [];
        const progressSoFar = () => ({
            leads,
            sighted,
            refuted,
            readByClass,
            lensesRun: [...ran],
            lensesExamined: [
                ...new Set([
                    ...examinedBefore,
                    ...[...ran].filter(
                        (c) =>
                            !unfinished.has(c) &&
                            !resume?.lensesRun?.includes(c),
                    ),
                ]),
            ],
            ...(inherited.size ? { lensesInherited: [...inherited] } : {}),
        });

        const pending = unit.classes.filter((c) => !ran.has(c));
        const alone = (classes: VulnClass[]) =>
            classes.flatMap((vulnClass) =>
                Array.from({ length: LENS_PASSES }, (_, pass) => ({
                    classes: [vulnClass],
                    pass,
                })),
            );
        // One investigator for the area; a class it does not conclude joins
        // the end of this list, for an agent of its own.
        const runs =
            params.investigator && pending.length > 1
                ? [{ classes: pending, pass: LENS_PASSES - 1 }]
                : alone(pending);
        // Code facts first, with no model call: a lens that reports the same
        // place after them is a duplicate and takes no verify request.
        for (const { finding, unsearchedFix } of await this.readableCookies(
            params,
            unit,
        )) {
            const repeats = duplicatesOf(earlier(), finding);
            if (
                isDuplicate(findings, finding) ||
                (repeats.length && !this.mayRefresh(finding, repeats))
            ) {
                sighted.push(...repeats);
                if (repeats.length) this.sightOwnPlace(finding, sighted);
                continue;
            }
            if (repeats.length) this.sightOwnPlace(finding, sighted);
            if (!repeats.length || this.refreshes(finding, repeats, sighted)) {
                await this.stampProof(params, finding);
                await this.attachReaderCheck(params, finding);
                // The fix says Kodus searched for readers only when it did.
                if (!finding.readerCheck?.searchedLiterals.length) {
                    finding.suggestedFix = unsearchedFix;
                }
                findings.push(finding);
            } else {
                sighted.push(...repeats);
            }
        }

        for (const { classes, pass } of runs) {
            const investigating = classes.length > 1;
            const lens = investigating ? 'investigator' : classes[0];
            const room = investigating ? INVESTIGATION_ROOM_MS : 0;
            // What this run read to the end: its class, or, for an
            // investigator, only those it concluded on code it opened.
            let concluded: VulnClass[] = [];
            // Past the slice's deadline a lens could run into the job's hard
            // cut, which fails the scan: stop here, and the unit resumes in
            // the next slice from the lenses it has not run.
            if (signal.aborted || this.pastStart(params, room)) {
                return { findings, aborted: true, ...progressSoFar() };
            }
            // A lens the limit cannot see through would be cut midway, paid
            // for and read in part: it is not started. The unit's lenses that
            // ran stay ran, and the carried-on scan runs the rest. While others
            // run, what they end up costing decides, not what was expected.
            while (
                !this.mayStartLens(params, classes.length) &&
                this.gate.inFlight > 0 &&
                !signal.aborted
            ) {
                await this.lensEnded();
            }
            // The wait may have taken the time this lens needed.
            if (signal.aborted || this.pastStart(params, room)) {
                return { findings, aborted: true, ...progressSoFar() };
            }
            if (!this.mayStartLens(params, classes.length)) {
                return {
                    findings,
                    aborted: true,
                    deferredByBudget: true,
                    ...progressSoFar(),
                };
            }
            try {
                const input = this.lensInput(
                    params,
                    unit,
                    classes,
                    hits,
                    signal,
                    this.reportedIn(unit, [...earlier(), ...findings]),
                    notes.has(classes[0]) && !investigating
                        ? { note: notes.get(classes[0])!, filesRead: opened }
                        : undefined,
                );
                const run = async () => {
                    this.gate.inFlight += classes.length;
                    try {
                        const out = await scanAwait(
                            this.runLens(input, this.secretsOf(params)),
                            signal,
                        );
                        concluded = investigating
                            ? concludedKinds({
                                  reasoning: splitLeads(
                                      out.findings?.reasoning ?? '',
                                  ).reasoning,
                                  classes,
                                  file: unit.file,
                                  filesRead: filesRead(out),
                              })
                            : classes;
                        this.noteLensCost(
                            params,
                            out,
                            Math.max(1, concluded.length),
                        );
                        return out;
                    } finally {
                        this.gate.inFlight -= classes.length;
                        this.gate.ended++;
                        this.waiting.splice(0).forEach((wake) => wake());
                    }
                };
                let output = await run();
                // A completed empty turn can still omit its formal result.
                // Investigate once more through the same native harness;
                // never turn the first turn's prose into examined coverage.
                // Partial findings and real interruptions keep their normal
                // incomplete state. Both attempts share the scan's meter.
                if (
                    output.finishReason === 'completed' &&
                    output.submittedResult === false &&
                    !output.incompleteReason &&
                    !output.findings?.suggestions?.length &&
                    !output.unverifiedByVerify?.length &&
                    !signal.aborted &&
                    !params.meter.isExhausted() &&
                    // The first run spent some of the time that let it
                    // start; the meter refuses what the money cannot pay.
                    !this.pastStart(params, room)
                ) {
                    logger.warn({
                        message:
                            'Security lens completed without a formal result; retrying once',
                        context: SecurityScanEngine.name,
                        metadata: {
                            organizationId: params.organizationId,
                            teamId: params.teamId,
                            repositoryId: params.repositoryId,
                            unit: unit.id,
                            vulnClass: lens,
                        },
                    });
                    output = await run();
                }
                if (investigating) {
                    const said = splitLeads(output.findings?.reasoning ?? '');
                    leads.push(...said.leads);
                    openNotes(said.reasoning).forEach((note, c) =>
                        notes.set(c, note),
                    );
                    opened.push(...filesRead(output));
                    recordInvestigation(this.trace, {
                        classes: classes.length,
                        concluded: concluded.length,
                        steps: output.steps ?? 0,
                    });
                } else {
                    recordLensSteps(this.trace, classes[0], output.steps ?? 0);
                }
                for (const vulnClass of concluded) {
                    readByClass[vulnClass] = [
                        ...new Set([
                            ...(readByClass[vulnClass] ?? []),
                            ...filesRead(output),
                        ]),
                    ];
                }
                if (
                    signal.aborted ||
                    (params.deadlineAt !== undefined &&
                        this.now() >= params.deadlineAt)
                ) {
                    return { findings, aborted: true, ...progressSoFar() };
                }
                // The harness reports a provider error or a run out of steps
                // in the result, not by throwing. What such a lens found is
                // kept; its class was not looked at to the end.
                if (output.finishReason === 'error') {
                    failures++;
                    concluded = classes;
                    classes.forEach((c) => unfinished.add(c));
                    // Rebuilt with its status and body, so the classifier
                    // reads a spent quota or a refused key as what it is.
                    const error =
                        providerErrorFromResult(output) ??
                        new Error('the lens ended in an error');
                    lastError = error;
                    const stop = providerStopOf(error);
                    logger.warn({
                        message: `Security lens ${lens} ended in an error on ${unit.file}`,
                        context: SecurityScanEngine.name,
                        metadata: {
                            organizationId: params.organizationId,
                            teamId: params.teamId,
                            repositoryId: params.repositoryId,
                            unit: unit.id,
                            errorName: output.errorName,
                            // The name alone was all production logged: the
                            // provider's reason was nowhere in the scan's logs.
                            errorCategory: stop.category,
                            errorStatus: stop.status,
                        },
                    });
                    // A refusal no retry fixes fails every lens after it: the
                    // unit stops once what this lens returned is kept.
                    if (isTerminalCategory(classifyLLMError(error).category)) {
                        terminal = true;
                    }
                } else if (
                    (output.finishReason !== 'completed' &&
                        !(
                            output.finishReason === 'stopped' &&
                            output.submittedResult === true
                        )) ||
                    output.incompleteReason ||
                    output.submittedResult === false ||
                    // The verifier failed on some of them: neither confirmed
                    // nor refuted, so the class was not looked at to the end.
                    output.unverifiedByVerify?.length
                ) {
                    // Out of room with several classes open: each still gets
                    // its own agent. Alone, the class ends unfinished.
                    if (investigating) concluded = [];
                    else unfinished.add(classes[0]);
                }
                const kept = (
                    (output.findings?.suggestions ?? []) as any[]
                ).map((suggestion) => {
                    if (!investigating) {
                        return {
                            suggestion,
                            vulnClass: classes[0],
                            named: true,
                        };
                    }
                    const { kind, text } = splitKind(
                        suggestion.suggestionContent ?? '',
                    );
                    return {
                        suggestion: { ...suggestion, suggestionContent: text },
                        // Filed under no kind: the one class with no default
                        // weakness, so its CWE alone says what it is.
                        vulnClass: kind ?? ('misconfiguration' as const),
                        named: !!kind,
                    };
                });
                // Stopped while its findings are checked, an investigator keeps
                // the classes with none left to check: they are not paid again.
                const cutAt = (index: number): AuditResult => {
                    const left = kept.slice(index);
                    if (
                        investigating &&
                        left.every((k) => k.named) &&
                        findings.every((f) => f.verified !== false)
                    ) {
                        concluded
                            .filter(
                                (c) =>
                                    !unfinished.has(c) &&
                                    !left.some((k) => k.vulnClass === c),
                            )
                            .forEach((c) => ran.add(c));
                    }
                    return { findings, aborted: true, ...progressSoFar() };
                };
                for (const [
                    index,
                    { suggestion, vulnClass },
                ] of kept.entries()) {
                    // The cap aborts the lens, not the finalize calls after
                    // it: each one is a request.
                    if (signal.aborted) {
                        return cutAt(index);
                    }
                    const path = admitFindingPath(
                        suggestion.relevantFile,
                        files,
                    );
                    if ('rejected' in path) {
                        logger.log({
                            message: `Security finding dropped: ${path.rejected === 'missing' ? 'names no file in the repository' : 'is in a test, fixture or vendored file'}`,
                            context: SecurityScanEngine.name,
                            metadata: {
                                organizationId: params.organizationId,
                                teamId: params.teamId,
                                repositoryId: params.repositoryId,
                                unit: unit.id,
                                vulnClass,
                                relevantFile: suggestion.relevantFile,
                            },
                        });
                        continue;
                    }
                    const finding = await this.finalize(
                        params,
                        unit,
                        vulnClass,
                        { ...suggestion, relevantFile: path.file },
                        files,
                    );
                    if (
                        signal.aborted ||
                        (params.deadlineAt && this.now() >= params.deadlineAt)
                    ) {
                        return cutAt(index);
                    }
                    // Its CWE or its function could not be read, and both
                    // are its identity: stored now, it would open a second
                    // issue beside the one it is, and the class counted as
                    // read would resolve that one as gone. The class was
                    // not read to the end; it runs again.
                    if (finding === UNIDENTIFIED) {
                        (classes.includes(vulnClass)
                            ? [vulnClass]
                            : classes
                        ).forEach((c) => unfinished.add(c));
                        continue;
                    }
                    if (!finding) {
                        continue;
                    }
                    // The units running now read the same shared code: while
                    // one of them checks this same flaw, wait for its answer
                    // instead of paying for another. Refuted there, it still
                    // takes a check of its own here. A unit waits only
                    // before it starts a check, so no two wait on each other.
                    for (;;) {
                        const twin = shared.running.find((c) =>
                            isDuplicate([c.finding], finding),
                        );
                        if (!twin) break;
                        // An aborted scan does not wait for the other's answer.
                        await scanAwait(twin.ended, signal).catch(
                            () => undefined,
                        );
                        if (signal.aborted) break;
                    }
                    if (
                        signal.aborted ||
                        (params.deadlineAt && this.now() >= params.deadlineAt)
                    ) {
                        return cutAt(index);
                    }
                    const repeats = duplicatesOf(earlier(), finding);
                    // Kept only when it is no duplicate of this unit's own:
                    // then new, or stored as the open issue it repeats.
                    // Dropped, what it repeats is still found again.
                    if (
                        isDuplicate(findings, finding) ||
                        (repeats.length && !this.mayRefresh(finding, repeats))
                    ) {
                        sighted.push(...repeats);
                        if (repeats.length)
                            this.sightOwnPlace(finding, sighted);
                        continue;
                    }
                    const endCheck = beginCheck(shared, finding);
                    try {
                        // Only what would be reported takes the independent
                        // check: a refuted finding is dropped, and an open issue
                        // it repeated is not found again by it.
                        // Judged against its own class's brief, not the lens's.
                        const verdict = await this.verifyFinding(
                            params,
                            unit,
                            finding.vulnerabilityClass,
                            hits,
                            finding,
                            signal,
                        );
                        if (
                            signal.aborted ||
                            (params.deadlineAt &&
                                this.now() >= params.deadlineAt)
                        ) {
                            return cutAt(index);
                        }
                        if (!verdict.keep) {
                            refuted.push({
                                finding,
                                rationale: verdict.rationale,
                            });
                            logger.log({
                                message:
                                    'Security finding refuted by the independent check',
                                context: SecurityScanEngine.name,
                                metadata: {
                                    organizationId: params.organizationId,
                                    teamId: params.teamId,
                                    repositoryId: params.repositoryId,
                                    unit: unit.id,
                                    vulnClass,
                                    cwe: finding.cwe,
                                    filePath: finding.filePath,
                                    startLine: finding.startLine,
                                    rationale: verdict.rationale.slice(0, 300),
                                },
                            });
                            continue;
                        }
                        if (verdict.severity)
                            finding.severity = verdict.severity;
                        // New and never judged: not critical on the lens's word
                        // alone. An issue already open keeps its rating, so a
                        // check that fails cannot lower a confirmed one.
                        else if (
                            !verdict.judged &&
                            !repeats.length &&
                            finding.severity === 'critical'
                        ) {
                            finding.severity = 'high';
                        }
                        // Kept either way (fail-open), but a finding the check
                        // never judged must not read as one it confirmed.
                        finding.verified = verdict.judged;
                        if (verdict.assumption) {
                            finding.assumption = verdict.assumption;
                        }
                        if (verdict.foothold)
                            finding.foothold = verdict.foothold;
                        if (repeats.length)
                            this.sightOwnPlace(finding, sighted);
                        if (
                            !repeats.length ||
                            this.refreshes(finding, repeats, sighted)
                        ) {
                            await this.stampProof(params, finding);
                            await this.attachReaderCheck(params, finding);
                            await this.attachSummary(
                                params,
                                finding,
                                verdict.rationale,
                            );
                            findings.push(finding);
                            shared.kept.push(finding);
                            recordReportedStep(this.trace, {
                                vulnerabilityClass: vulnClass,
                                step: output.steps ?? 0,
                                touchedAtCall: firstCallTouching(
                                    output.toolCalls,
                                    finding.filePath,
                                ),
                                verified: verdict.judged,
                            });
                        } else {
                            sighted.push(...repeats);
                        }
                    } finally {
                        endCheck();
                    }
                }
            } catch (error) {
                if (
                    signal.aborted ||
                    (params.deadlineAt !== undefined &&
                        this.now() >= params.deadlineAt)
                ) {
                    return { findings, aborted: true, ...progressSoFar() };
                }
                failures++;
                lastError = error;
                concluded = classes;
                classes.forEach((c) => unfinished.add(c));
                const stop = providerStopOf(error);
                logger.warn({
                    message: `Security lens ${lens} failed on ${unit.file}`,
                    context: SecurityScanEngine.name,
                    error,
                    metadata: {
                        organizationId: params.organizationId,
                        teamId: params.teamId,
                        repositoryId: params.repositoryId,
                        unit: unit.id,
                        // The error object alone logged only its name: the
                        // provider's reason was nowhere in the scan's logs.
                        errorCategory: stop.category,
                        errorStatus: stop.status,
                    },
                });
                // A refusal no retry fixes fails every lens after it: the
                // unit stops here, and the scan with it.
                if (isTerminalCategory(classifyLLMError(error).category)) {
                    terminal = true;
                }
            }
            if (pass === LENS_PASSES - 1) {
                concluded.forEach((c) => ran.add(c));
                const open = classes.filter((c) => !ran.has(c));
                open.forEach((c) => unfinished.delete(c));
                runs.push(...alone(open));
            }
            if (terminal) break;
        }

        if (params.reproduce) {
            // Past the slice's deadline a test install could outlive the
            // sandbox: the finding ships with its attack path, no test.
            // Checked again once its turn comes: other units' tests may have
            // held the sandbox until past the deadline.
            const pastDeadline = () =>
                signal.aborted ||
                (!!params.deadlineAt && this.now() >= params.deadlineAt);
            for (const finding of findings) {
                if (pastDeadline()) {
                    break;
                }
                await oneAtATime(async () => {
                    if (!pastDeadline()) {
                        await this.reproduce(params, finding);
                    }
                });
            }
        }

        // Not one class read to the end (lenses failed, ran out of steps or
        // could not verify): the unit failed, so it runs again rather than
        // passing for a clean area.
        // A class no lens read to the end (failed, cut short, unverified)
        // fails the unit: it is shown and runs again, while the classes that
        // were read still count as examined.
        const { lensesExamined: examinedClasses } = progressSoFar();
        const examinedSet = new Set(examinedClasses);
        const missing = unit.classes.filter(
            (c) => !examinedSet.has(c) && !inherited.has(c),
        );
        if (missing.length) {
            return {
                findings,
                error: examinedClasses.length
                    ? `not read to the end: ${missing.join(', ')}`
                    : runs.length > 0 && failures === runs.length
                      ? 'every lens failed'
                      : 'no lens read the area to the end',
                ...(lastError !== undefined
                    ? { providerError: providerStopOf(lastError) }
                    : {}),
                examinedClasses,
                sighted,
                refuted,
                readByClass,
                leads,
            };
        }
        return {
            findings,
            examinedClasses,
            sighted,
            refuted,
            readByClass,
            leads,
        };
    }

    /** What every lens and verifier runs with: the scan's sandbox and model,
     * and the linked repositories when the scan includes them. */
    private secretsOf(params: SecurityScanEngineParams) {
        const guard = this.guardOf(params);
        const access = params.linkedRepoAccess;
        return {
            remoteCommands: guard.commands,
            byokConfig: params.model.slot,
            ...(access && {
                // The tools hop into a linked clone by name: the record
                // learns which repository each clone root belongs to.
                linkedRepoAccess: {
                    list: () => access.list(),
                    getMetadata: () => access.getMetadata(),
                    ensureCloned: async (key: string) => {
                        const cloned = await access.ensureCloned(key);
                        if (cloned.ok)
                            guard.roots.set(cloned.rootPath, cloned.repository);
                        return cloned;
                    },
                } satisfies LinkedRepoAccess,
            }),
        };
    }

    /**
     * The scan's reads with the Deep Scan deny-list in front and the data
     * record behind (data-manifest.ts): one per sandbox, whoever asks.
     */
    private guardOf(params: SecurityScanEngineParams): ScanGuard {
        const known = this.guards.get(params.sandbox);
        const recorder =
            params.dataManifest ??
            known?.recorder ??
            new DataManifestRecorder();
        if (known && known.recorder === recorder) return known;
        const roots = new Map<string, string>();
        const guard: ScanGuard = {
            recorder,
            roots,
            commands: guardRemoteCommands(
                params.sandbox.remoteCommands,
                recorder,
                (root) => roots.get(root),
            ),
        };
        this.guards.set(params.sandbox, guard);
        return guard;
    }

    /**
     * What this scan already reported on the unit's files, told to its lenses
     * so they do not report it, and pay for its checks, again. An open issue
     * of an earlier scan is never told: finding it again is what keeps it
     * open. Nor is a finding of the same kind as an open issue in the unit's
     * own file, which only this unit's lenses can find again.
     */
    private reportedIn(
        unit: ScanUnit,
        reported: ScanReportedFinding[],
    ): ScanReportedFinding[] {
        const files = new Set([unit.file, ...unit.relatedFiles]);
        const openHere = [...this.known].filter(
            (k) =>
                k.filePath === unit.file ||
                // Where its other places are is not stored: any file may hold one.
                !!k.places?.length,
        );
        return [...new Set(reported)].filter(
            (f) =>
                !this.known.has(f) &&
                (files.has(f.filePath) ||
                    f.attackPath?.some((step) => files.has(step.file))) &&
                !openHere.some(
                    (k) =>
                        sameKind(k, f) ||
                        k.vulnerabilityClass === f.vulnerabilityClass,
                ),
        );
    }

    private lensInput(
        params: SecurityScanEngineParams,
        unit: ScanUnit,
        /** One class for its own agent, several for an investigator. */
        classes: readonly VulnClass[],
        hits: SurfaceHit[],
        signal: AbortSignal,
        reported: ScanReportedFinding[] = [],
        handoff?: Handoff,
    ): AgentLoopInput {
        const m = params.model;
        const [vulnClass] = classes;
        const investigating = classes.length > 1;
        const lens = investigating ? 'investigator' : vulnClass;
        const skillsOf = (c: VulnClass) =>
            stackSkillLines(params.stacks ?? [], c);
        const area = {
            repositoryFullName: params.repositoryFullName,
            unit,
            hits,
            cloud: factsFor(params.cloud, [unit.file, ...unit.relatedFiles]),
            team: teamFactsFor(params.threatModel, [
                unit.file,
                ...unit.relatedFiles,
            ]),
            skills: investigating
                ? classes.flatMap((c) =>
                      skillsOf(c).map((line) => `${c}: ${line}`),
                  )
                : skillsOf(vulnClass),
            linked: linkedLines(params.linkedRepoAccess),
            reported,
            handoff,
        };
        return {
            systemPrompt: investigating
                ? buildInvestigationSystemPrompt(classes)
                : buildLensSystemPrompt(vulnClass),
            userPrompt: investigating
                ? buildInvestigationUserPrompt({ ...area, classes })
                : buildLensUserPrompt({ ...area, vulnClass }),
            agentName: `security-scan-${lens}`,
            usageRunName: `${SCAN_RUN_NAME}-${lens}`,
            telemetryMetadata: {
                organizationId: params.organizationId,
                teamId: params.teamId,
                repositoryId: params.repositoryId,
                provider: m.modelName,
            } as any,
            repositoryFullName: params.repositoryFullName,
            maxSteps: investigating
                ? investigationSteps(classes.length)
                : LENS_MAX_STEPS,
            // No diff: the lens follows the data with the tools, and the
            // recovery passes that chase uncovered diff hunks have nothing
            // to chase.
            skipHeavyPasses: true,
            skipSynthesisRescue: true,
            // Each finding takes the scan's own check (scan-verifier.ts), which
            // also reads what stops it elsewhere: one check, not two.
            skipVerify: true,
            allowedLabels: ['security'],
            laneFocus: investigating
                ? buildInvestigationFocus(classes)
                : buildLensFocus(vulnClass),
            contextWindowTokens: m.contextWindowTokens,
            // A whole-repository audit needs investigation, as do the map
            // and finalize calls. Preserve an explicit BYOK effort/override;
            // an unset effort must not silently disable thinking here.
            reasoningEffort: m.reasoningEffort ?? 'high',
            reasoningConfigOverride: m.reasoningConfigOverride,
            byokProvider: m.byokProvider,
            modelName: m.modelName,
            openrouterProviderOrder: m.openrouterProviderOrder,
            openrouterAllowFallbacks: m.openrouterAllowFallbacks,
            parentSignal: signal,
        };
    }

    private readonly checkoutFacts = new WeakMap<
        SandboxInstance,
        Promise<{ commitSha?: string; blobs: Map<string, string> }>
    >();

    /** The checkout's commit and blobs, read once per sandbox. */
    private factsOf(sandbox: SandboxInstance) {
        let facts = this.checkoutFacts.get(sandbox);
        if (!facts) {
            facts = Promise.all([
                this.headOf(sandbox),
                this.blobsOf(sandbox),
            ]).then(([commitSha, blobs]) => ({ commitSha, blobs }));
            this.checkoutFacts.set(sandbox, facts);
        }
        return facts;
    }

    /**
     * The code a kept finding was checked against: the commit and the blobs
     * of its file and the files on its attack path. A later scan that sees
     * one of them at another blob shows the proof as from an older version.
     * Fail-open: without it the finding reads as before.
     */
    private async stampProof(
        params: SecurityScanEngineParams,
        finding: ScanFinding,
    ): Promise<void> {
        try {
            const { commitSha, blobs } = await this.factsOf(params.sandbox);
            const stamp = stampOf(commitSha, blobs, [
                finding.filePath,
                ...(finding.attackPath ?? []).map((step) => step.file),
            ]);
            if (stamp) finding.provenAt = stamp;
        } catch {
            // Read as an older finding: never outdated, never upgraded.
        }
    }

    /**
     * Cookies in the unit's own file that carry a credential and that page
     * scripts can read (see cookie-checks.ts): a code fact, read with no
     * model call, so the finding is verified by the rule that read it.
     * Fail-open: a file that cannot be read yields nothing, and the lenses
     * still read it.
     */
    private async readableCookies(
        params: SecurityScanEngineParams,
        unit: ScanUnit,
    ): Promise<{ finding: ScanFinding; unsearchedFix: string }[]> {
        if (isDeepScanDeniedPath(unit.file)) return [];
        let whole: string;
        try {
            whole = await params.sandbox.remoteCommands.read(unit.file, 0, 0);
        } catch {
            return [];
        }
        if (typeof whole !== 'string' || whole.startsWith('Error:')) return [];
        return readableCredentialCookies(unit.file, whole).map((cookie) => {
            const copy = readableCookieCopy(cookie);
            const finding: ScanFinding = {
                unitId: unit.id,
                vulnerabilityClass: findingClass(
                    'misconfiguration',
                    READABLE_COOKIE_CWE,
                ),
                cwe: READABLE_COOKIE_CWE,
                title: copy.title,
                description: copy.description,
                severity: 'medium' as const,
                filePath: unit.file,
                startLine: cookie.startLine,
                endLine: cookie.endLine,
                language: unit.language,
                symbol: enclosingSymbol(whole, cookie.startLine),
                attackPath: [
                    {
                        file: unit.file,
                        line: cookie.startLine,
                        note: 'The cookie is set here, readable by page scripts.',
                        located: 'exact' as const,
                    },
                ],
                suggestedFix: copy.suggestedFix,
                appWide: false,
                verified: true,
            };
            return { finding, unsearchedFix: copy.suggestedFixUnsearched };
        });
    }

    /**
     * The short text of a finding the check judged; one it could not judge
     * shows only its open question. Fail-open: refused by the limit, or on
     * any error, the finding is reported with its full text alone.
     */
    private async attachSummary(
        params: SecurityScanEngineParams,
        finding: ScanFinding,
        rationale: string,
    ): Promise<void> {
        if (!finding.verified) return;
        try {
            const raw = await this.modelCall(params, {
                byokConfig: params.model.slot,
                schema: SUMMARY_SCHEMA,
                system: SUMMARY_SYSTEM_PROMPT,
                user: buildSummaryUserPrompt({ finding, rationale }),
                runName: `${SCAN_RUN_NAME}-summary`,
                organizationId: params.organizationId,
            });
            const summary = readSummary(raw, finding);
            if (summary) finding.summary = summary;
        } catch (error) {
            logger.warn({
                message:
                    'Security finding reported without its short text: the model call failed',
                context: SecurityScanEngine.name,
                error,
                metadata: {
                    organizationId: params.organizationId,
                    teamId: params.teamId,
                    repositoryId: params.repositoryId,
                    filePath: finding.filePath,
                    startLine: finding.startLine,
                },
            });
        }
    }

    /**
     * Who else reads what a medium or higher finding's fix would change,
     * found by a literal search of the checkout: no model call, nothing run.
     * Fail-open: on any error the finding keeps its prose fix as it is.
     */
    private async attachReaderCheck(
        params: SecurityScanEngineParams,
        finding: ScanFinding,
    ): Promise<void> {
        if (finding.severity === 'low') return;
        try {
            const sandbox = params.sandbox;
            const { commitSha, blobs } = await this.factsOf(sandbox);
            if (!commitSha) return;
            const check = await checkReaders(
                {
                    filePath: finding.filePath,
                    startLine: finding.startLine,
                    endLine: finding.endLine,
                    fix: finding.suggestedFix,
                },
                commitSha,
                {
                    grep: (pattern, path, glob, options) =>
                        sandbox.remoteCommands.grep(
                            pattern,
                            path,
                            glob,
                            options,
                        ),
                    // Compared against the fix's own text, never sent on.
                    read: (path, start, end) =>
                        sandbox.remoteCommands.read(path, start, end),
                    blobs,
                },
            );
            if (check) finding.readerCheck = check;
        } catch {
            // The prose fix stands without it.
        }
    }

    private async readAround(
        params: SecurityScanEngineParams,
        file: string,
        start: number,
        end: number,
        pad = 25,
    ): Promise<{ snippet: string; whole?: string; error?: unknown }> {
        const { recorder } = this.guardOf(params);
        // A credential file is never read for a prompt.
        if (isDeepScanDeniedPath(file)) {
            recorder.refuse(file);
            return { snippet: '', error: new Error(deepScanRefusal(file)) };
        }
        try {
            const whole = await params.sandbox.remoteCommands.read(file, 0, 0);
            const lines = whole.split('\n');
            const from = Math.max(1, start - pad);
            const to = Math.min(lines.length, end + pad);
            const snippet = lines
                .slice(from - 1, to)
                .map((l, i) => `${from + i}: ${l}`)
                .join('\n');
            // Only the snippet goes into the prompt, not the whole file.
            recorder.recordText(file, snippet, 'snippet');
            return { snippet, whole };
        } catch (error) {
            return { snippet: '', error };
        }
    }

    private async finalize(
        params: SecurityScanEngineParams,
        unit: ScanUnit,
        vulnClass: VulnClass,
        suggestion: {
            relevantFile?: string;
            relevantLinesStart?: number;
            relevantLinesEnd?: number;
            suggestionContent?: string;
            language?: string;
        },
        /** The tracked files, to spell the attack path's steps as they are. */
        files: ReadonlySet<string> = new Set(),
    ): Promise<ScanFinding | typeof UNIDENTIFIED | null> {
        const filePath = (suggestion.relevantFile ?? '').replace(/^\.?\//, '');
        if (!filePath || !suggestion.suggestionContent) {
            return null;
        }
        const startLine = Math.max(1, suggestion.relevantLinesStart ?? 1);
        const endLine = Math.max(
            startLine,
            suggestion.relevantLinesEnd ?? startLine,
        );
        const {
            snippet,
            whole,
            error: unread,
        } = await this.readAround(params, filePath, startLine, endLine);
        // Without the file there is no function to name, and the function
        // is half the finding's identity.
        if (whole === undefined) {
            logger.warn({
                message:
                    'Security finding dropped: its file could not be read; its class runs again',
                context: SecurityScanEngine.name,
                error:
                    unread instanceof Error
                        ? unread
                        : new Error(String(unread)),
                metadata: {
                    organizationId: params.organizationId,
                    teamId: params.teamId,
                    repositoryId: params.repositoryId,
                    filePath,
                    unit: unit.id,
                    vulnClass,
                },
            });
            return UNIDENTIFIED;
        }

        let structured: z.infer<typeof FINALIZE_SCHEMA> | undefined;
        try {
            structured = await this.modelCall(params, {
                byokConfig: params.model.slot,
                schema: FINALIZE_SCHEMA,
                system: FINALIZE_SYSTEM_PROMPT,
                user: buildFinalizeUserPrompt({
                    vulnClass,
                    filePath,
                    startLine,
                    endLine,
                    finding: suggestion.suggestionContent,
                    code: snippet,
                }),
                runName: `${SCAN_RUN_NAME}-finalize`,
                organizationId: params.organizationId,
            });
        } catch (error) {
            logger.warn({
                message:
                    'Security finding could not be structured; its class runs again',
                context: SecurityScanEngine.name,
                error,
                metadata: {
                    organizationId: params.organizationId,
                    teamId: params.teamId,
                    repositoryId: params.repositoryId,
                    filePath,
                    unit: unit.id,
                    vulnClass,
                },
            });
        }
        // Without the structured answer there is no CWE: the finding's
        // identity is unknown.
        if (!structured) {
            return UNIDENTIFIED;
        }

        const firstLine = suggestion.suggestionContent
            .split('\n')
            .map((l) => l.trim())
            .find((l) => l && !/^entry:/i.test(l));

        // Spelled as the listing spells them: the dedup matches a finding
        // against another's steps by file. Then each step is checked against
        // the text it cites: a label, never a reason to drop a step.
        const spelled = (structured?.attackPath ?? [])
            .filter((s) => s?.file && Number.isFinite(s.line))
            .slice(0, 12)
            .map((step) => ({
                ...step,
                file:
                    resolveStepPath(step.file, files) ??
                    step.file
                        .trim()
                        .replace(/\\/g, '/')
                        .replace(/^(?:\.\/)+/, ''),
            }));
        const texts = new Map<string, string | undefined>([[filePath, whole]]);
        for (const file of new Set(spelled.map((st) => st.file))) {
            if (texts.has(file)) continue;
            texts.set(
                file,
                files.has(file)
                    ? await params.sandbox.remoteCommands
                          .read(file, 0, 0)
                          .catch(() => undefined)
                    : undefined,
            );
        }
        const located = checkSteps(spelled, (file) => texts.get(file));
        const attackPath = spelled.map((step, i) => ({
            ...step,
            located: located[i],
        }));

        const cwe = normalizeCwe(structured.cwe) ?? DEFAULT_CWE[vulnClass];
        return {
            unitId: unit.id,
            // Filed under the weakness it names, not the lens that saw it: an
            // SQL injection the access-control lens reports is an injection.
            vulnerabilityClass: findingClass(vulnClass, cwe),
            cwe,
            title:
                structured?.title?.trim() ||
                (firstLine ?? 'Security vulnerability').slice(0, 120),
            description: suggestion.suggestionContent.trim(),
            severity: structured?.severity ?? 'high',
            filePath,
            startLine,
            endLine,
            language: unit.language,
            symbol: enclosingSymbol(whole, startLine),
            // Spelled as the listing spells them: the dedup matches a finding
            // against another's steps by file.
            attackPath,
            suggestedFix: structured?.fix,
            appWide: structured?.appWide === true,
        };
    }

    private async reproduce(
        params: SecurityScanEngineParams,
        finding: ScanFinding,
    ): Promise<void> {
        const sandbox = params.sandbox;
        try {
            const { snippet } = await this.readAround(
                params,
                finding.filePath,
                finding.startLine,
                finding.endLine,
                60,
            );
            const repro = await this.thoughtCall(params, {
                schema: REPRO_SCHEMA,
                system: REPRO_SYSTEM_PROMPT,
                user: buildReproUserPrompt({
                    language: finding.language,
                    finding: finding.description,
                    filePath: finding.filePath,
                    code: snippet,
                    testHints: await this.testHints(params, finding.language),
                }),
                runName: `${SCAN_RUN_NAME}-repro`,
                organizationId: params.organizationId,
            });
            const path = repro.path.replace(/^\.?\//, '');
            if (
                !path ||
                path.includes('..') ||
                !repro.command.trim() ||
                isPlaceholderTest(repro.content, repro.command)
            ) {
                return;
            }
            const record: NonNullable<ScanFinding['reproduction']> = {
                path,
                content: repro.content,
                command: repro.command.trim(),
                executed: false,
            };
            finding.reproduction = record;

            if (sandbox.type !== 'e2b') {
                return;
            }
            await this.runReproduction(params, record);
        } catch (error) {
            // A checkout that could not be put back stops the scan.
            if (error instanceof ScanFailure) {
                throw error;
            }
            logger.warn({
                message: 'Reproduction test could not be produced',
                context: SecurityScanEngine.name,
                error,
                metadata: {
                    organizationId: params.organizationId,
                    teamId: params.teamId,
                    repositoryId: params.repositoryId,
                    filePath: finding.filePath,
                },
            });
        }
    }

    /**
     * Runs a reproduction test where it cannot touch what the lenses read.
     * The test and its command are model output or repository code:
     * all of it runs as a user of its own (REPRO_USER), in
     * a clone of the scanned commit in that user's home, kept for the job
     * and reset to that commit before each test. That user cannot write
     * the review user's home, whose git config
     * and shell profile every lens command reads (a global gitignore hides
     * files from rg), nor the checkout the lenses read, which only ever has
     * its state checked: anything changed there anyway is put back, and if
     * it cannot be, the scan stops rather than read changed code.
     */
    private async runReproduction(
        params: SecurityScanEngineParams,
        record: NonNullable<ScanFinding['reproduction']>,
    ): Promise<void> {
        const sandbox = params.sandbox;
        const repo = shellQuote(sandbox.repoDir);
        const workdir = REPRO_WORKDIR;
        const work = shellQuote(workdir);
        const target = `${workdir}/${record.path}`;
        const quoted = shellQuote(target);
        // What a command may take: its own timeout, or what is left of the
        // slice when that is less.
        const allowed = (timeoutMs: number) =>
            params.deadlineAt === undefined
                ? timeoutMs
                : Math.min(timeoutMs, params.deadlineAt - this.now());
        const run = (command: string, timeoutMs: number) => {
            params.signal?.throwIfAborted();
            const left = allowed(timeoutMs);
            if (left <= 0) throw new Error('slice deadline');
            return asReproUser(sandbox, command, Math.max(1, left));
        };

        // Without the scanned commit and the checkout's state, nothing could
        // be checked afterwards: no test runs.
        const scanned = await this.headOf(sandbox);
        const before = scanned ? await this.checkoutState(sandbox) : null;
        if (!scanned || !before) {
            return;
        }
        // The checkout the lenses read, and its git metadata, are made
        // read-only to the user the test runs as; without that no test runs.
        if (
            !(await this.lockAuditCheckout(sandbox)) ||
            !(await this.prepareReproUser(sandbox))
        ) {
            return;
        }

        // A clone of its own, sharing the checkout's objects read-only: the
        // command can write its index, files and branches, never the audit's.
        const ready = this.reproClone
            ? await run(
                  `git -C ${work} reset -q --hard ${shellQuote(scanned)} && git -C ${work} clean -fdq -e node_modules -e .venv -e vendor`,
                  60_000,
              )
            : await run(
                  `rm -rf ${work} && git clone -q --shared --no-checkout ${repo} ${work} && git -C ${work} checkout -q --detach ${shellQuote(scanned)}`,
                  120_000,
              );
        if (ready.exitCode !== 0) {
            return;
        }
        this.reproClone = true;

        try {
            // Execution has no network. Use only what is already available:
            // an automatic dependency download cannot succeed here and may
            // consume the slice's remaining time before the test even starts.
            // A file (or link) already there is the repository's own: never
            // written over. The test stays on the issue, not run.
            // Free only on test's own "no" (exit 1): a probe that failed or
            // timed out says nothing, and nothing is written over.
            const free = await run(
                `test -e ${quoted} || test -L ${quoted}`,
                10_000,
            ).then((r) => r.exitCode === 1);
            if (!free) {
                return;
            }
            // Written by that user, never over a file already there.
            const dir = target.slice(0, target.lastIndexOf('/'));
            const written = await run(
                `mkdir -p ${shellQuote(dir)} && (set -C; printf '%s' ${shellQuote(Buffer.from(record.content).toString('base64'))} | base64 -d > ${quoted})`,
                30_000,
            );
            if (written.exitCode !== 0) {
                return;
            }
            const testTimeoutMs = 180_000;
            const limit = allowed(testTimeoutMs);
            const startedAt = this.now();
            const result = await run(
                `cd ${work} && ${record.command}`,
                testTimeoutMs,
            );
            // Cut short by the slice, not by its own timeout: a test that had
            // not finished did not fail. Only a pass is an outcome then.
            if (
                result.exitCode !== 0 &&
                limit < testTimeoutMs &&
                this.now() - startedAt >= limit
            ) {
                return;
            }
            const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
            const inconclusive =
                result.exitCode !== 0 &&
                couldNotExercise(result.exitCode, output);
            Object.assign(record, {
                executed: true,
                exitCode: result.exitCode,
                // A test that could not even start says nothing about the
                // finding: neither reproduced nor refuted.
                ...(inconclusive
                    ? { inconclusive: true }
                    : { reproduced: result.exitCode === 0 }),
                // Shown to whoever reads the issue. The sandbox holds no
                // credential the command can read (the clone token lives only
                // in the fetch's environment, the proxy's config is root-only),
                // so this is a floor under what a repository could plant.
                output: redactSecrets(output.trim()).slice(-4000),
            });
        } finally {
            // Nothing it started outlives the test: a process left behind
            // could still be writing while the lenses read.
            await runCommand(
                sandbox,
                `pkill -KILL -u ${REPRO_USER}; true`,
                10_000,
                { asRoot: true },
            );
            await this.restoreCheckout(params, scanned, before, record);
        }
    }

    /** Whether REPRO_USER exists and is ready to clone the checkout. */
    private reproUserReady = false;

    /**
     * Creates the user reproduction tests run as, through the root channel,
     * and checks as that user that it is not root, cannot write the review
     * user's home nor the checkout, and that git reads the checkout.
     */
    private async prepareReproUser(sandbox: SandboxInstance): Promise<boolean> {
        if (this.reproUserReady) {
            return true;
        }
        const repo = shellQuote(sandbox.repoDir);
        // The review user's home: crossed to reach the checkout, never
        // listed or written.
        const home = shellQuote(
            sandbox.repoDir.slice(0, sandbox.repoDir.lastIndexOf('/')) || '/',
        );
        const created = await runCommand(
            sandbox,
            `(id -u ${REPRO_USER} >/dev/null 2>&1 || useradd -m -s /bin/bash ${REPRO_USER}) && chmod o+x ${home}`,
            30_000,
            { asRoot: true },
        );
        this.reproUserReady =
            created.exitCode === 0 &&
            (
                await asReproUser(
                    sandbox,
                    `[ "$(id -u)" != 0 ] && ! sudo -n true 2>/dev/null && [ ! -w ${home} ] && [ ! -w ${repo} ] && git config --global --add safe.directory ${repo} && git config --global --add safe.directory ${repo}/.git && git -C ${repo} rev-parse -q HEAD >/dev/null`,
                    30_000,
                )
            ).exitCode === 0;
        return this.reproUserReady;
    }

    /** Created once per job: the clone reproduction tests run in. */
    private reproClone = false;

    /** Whether the audit checkout is read-only to the review user. */
    private auditCheckoutLocked = false;

    /**
     * Makes the checkout the lenses read, and its .git, read-only to the
     * review user: owned by root, writable by nobody else. And pinned to its
     * path: its parent is the review user's home, so a command could move
     * the checkout aside, put another tree at its path while other units
     * read, and move it back before any check. A bind mount of the checkout
     * onto itself makes it a mount point, which nobody but root can rename
     * or remove (EBUSY). Only possible in a sandbox whose review user cannot
     * become root (privileges dropped) and through the provider's root
     * channel; anywhere else, false. The sandbox is the slice's own (its
     * lease key is unique), so it stays locked.
     */
    private async lockAuditCheckout(
        sandbox: SandboxInstance,
    ): Promise<boolean> {
        if (this.auditCheckoutLocked) {
            return true;
        }
        if (sandbox.type !== 'e2b' || sandbox.privilegesDropped !== true) {
            return false;
        }
        const repo = shellQuote(sandbox.repoDir);
        // git refuses a repository another user owns unless told it is safe.
        const trusted = await runCommand(
            sandbox,
            `git config --global --add safe.directory ${repo}`,
            10_000,
        );
        const locked =
            trusted.exitCode === 0 &&
            (
                await runCommand(
                    sandbox,
                    `chown -R root:root ${repo} && chmod -R a+rX,go-w ${repo}`,
                    120_000,
                    { asRoot: true },
                )
            ).exitCode === 0;
        const pinned =
            locked &&
            (
                await runCommand(
                    sandbox,
                    `mountpoint -q ${repo} || mount --bind ${repo} ${repo}`,
                    30_000,
                    { asRoot: true },
                )
            ).exitCode === 0;
        // Checked as the review user: neither the files nor .git writable,
        // the checkout a mount point, and git still reads it.
        const verified =
            pinned &&
            (
                await runCommand(
                    sandbox,
                    `[ ! -w ${repo} ] && [ ! -w ${repo}/.git ] && [ ! -w ${repo}/.git/index ] && mountpoint -q ${repo} && git -C ${repo} rev-parse -q HEAD >/dev/null`,
                    30_000,
                )
            ).exitCode === 0;
        // Which directory was locked, checked again after each test.
        this.auditIdentity = verified
            ? await this.identityOf(sandbox)
            : undefined;
        this.auditCheckoutLocked = verified && !!this.auditIdentity;
        return this.auditCheckoutLocked;
    }

    /** Device and inode of the checkout and of its .git. */
    private auditIdentity: string | undefined;

    private async identityOf(
        sandbox: SandboxInstance,
    ): Promise<string | undefined> {
        const repo = shellQuote(sandbox.repoDir);
        const r = await runCommand(
            sandbox,
            `stat -c '%d:%i' ${repo} ${repo}/.git`,
            10_000,
            { asRoot: true },
        );
        const id = r.stdout.trim();
        return r.exitCode === 0 && id ? id : undefined;
    }

    private async headOf(
        sandbox: SandboxInstance,
    ): Promise<string | undefined> {
        return sandbox
            .run(`git -C ${shellQuote(sandbox.repoDir)} rev-parse HEAD`, {
                timeoutMs: 10_000,
            })
            .then((r) =>
                r.exitCode === 0 ? r.stdout?.trim() || undefined : undefined,
            )
            .catch(() => undefined);
    }

    /**
     * What git sees in the checkout: changed tracked files, and files it does
     * not track (an untracked directory as one entry). Null when unread.
     */
    private async checkoutState(
        sandbox: SandboxInstance,
    ): Promise<Set<string> | null> {
        return sandbox
            .run(
                `git -C ${shellQuote(sandbox.repoDir)} status --porcelain -z --untracked-files=normal`,
                { timeoutMs: 30_000 },
            )
            .then((r) =>
                r.exitCode === 0
                    ? new Set((r.stdout ?? '').split('\0').filter(Boolean))
                    : null,
            )
            .catch(() => null);
    }

    /**
     * The checkout as it was before the test: index, files and branch back
     * to the scanned commit, files it planted removed. A checkout that cannot
     * be read, or put back, stops the scan: the lenses would read changed code.
     */
    private async restoreCheckout(
        params: SecurityScanEngineParams,
        scanned: string,
        before: Set<string>,
        record: NonNullable<ScanFinding['reproduction']>,
    ): Promise<void> {
        const sandbox = params.sandbox;
        const repo = shellQuote(sandbox.repoDir);
        const unchanged = async () => {
            const [state, head] = await Promise.all([
                this.checkoutState(sandbox),
                this.headOf(sandbox),
            ]);
            if (!state || !head) {
                return null;
            }
            const appeared = [...state].filter((e) => !before.has(e));
            return { appeared, moved: head !== scanned };
        };

        // The path still leads to the locked checkout, not to a tree put in
        // its place; nothing at it can be trusted, or put back, otherwise.
        // Unread, it could not be verified; read and different, it was
        // swapped. Either way nothing there is read on.
        const identity = this.auditIdentity
            ? await this.identityOf(sandbox)
            : undefined;
        if (identity === undefined) {
            throw new ScanFailure(SCAN_CHECKOUT_UNVERIFIED_MESSAGE);
        }
        if (identity !== this.auditIdentity) {
            throw new ScanFailure(SCAN_CHECKOUT_TAMPERED_MESSAGE);
        }
        const found = await unchanged();
        if (found && !found.appeared.length && !found.moved) {
            return;
        }
        logger.warn({
            message:
                'A reproduction command changed the checkout; putting it back',
            context: SecurityScanEngine.name,
            metadata: {
                organizationId: params.organizationId,
                teamId: params.teamId,
                repositoryId: params.repositoryId,
                command: record.command.slice(0, 200),
            },
        });
        const planted = (found?.appeared ?? [])
            .filter((e) => e.startsWith('?? '))
            .map((e) => shellQuote(`${sandbox.repoDir}/${e.slice(3)}`));
        const commands = [
            `rm -f ${repo}/.git/index.lock`,
            `git -C ${repo} reset -q --hard ${shellQuote(scanned)}`,
            ...(planted.length ? [`rm -rf -- ${planted.join(' ')}`] : []),
        ];
        for (const command of commands) {
            // Through the root channel: the checkout is root's now.
            const result = await runCommand(sandbox, command, 30_000, {
                asRoot: true,
            });
            if (result.exitCode !== 0) {
                throw new ScanFailure(SCAN_CHECKOUT_TAMPERED_MESSAGE);
            }
        }
        const after = await unchanged();
        if (!after || after.appeared.length || after.moved) {
            throw new ScanFailure(SCAN_CHECKOUT_TAMPERED_MESSAGE);
        }
    }

    private async testHints(
        params: SecurityScanEngineParams,
        language: string,
    ): Promise<string> {
        const sandbox = params.sandbox;
        const { recorder } = this.guardOf(params);
        const manifests: Record<string, string[]> = {
            typescript: ['package.json'],
            python: ['pyproject.toml', 'pytest.ini', 'setup.cfg'],
            go: ['go.mod'],
            java: ['pom.xml', 'build.gradle', 'build.gradle.kts'],
            kotlin: ['build.gradle.kts', 'build.gradle'],
            ruby: ['Gemfile'],
            php: ['composer.json', 'phpunit.xml'],
            rust: ['Cargo.toml'],
            csharp: [],
        };
        const parts: string[] = [];
        for (const file of manifests[language] ?? []) {
            if (isDeepScanDeniedPath(file)) {
                recorder.refuse(file);
                continue;
            }
            const content = await sandbox.remoteCommands
                .read(file, 1, 80)
                .catch(() => '');
            if (content) {
                parts.push(`${file}:\n${content}`);
                recorder.recordText(file, content, 'test-hints');
            }
        }
        const tests = await sandbox.remoteCommands
            .exec?.(
                `git ls-files | grep -E '(\\.spec\\.|\\.test\\.|_test\\.|test_|Test\\.)' | head -5`,
            )
            .catch(() => undefined);
        if (tests?.stdout) {
            // File names only, minus any a credential list would hide.
            const names = tests.stdout
                .split('\n')
                .filter((n) => !isDeepScanDeniedPath(n.trim()))
                .join('\n');
            parts.push(`Existing test files:\n${names}`);
            recorder.addUnattributed(Buffer.byteLength(names, 'utf8'));
        }
        return parts.join('\n\n').slice(0, 6000);
    }
}

/**
 * A run that failed before it reached the code: the runner or a dependency
 * is missing (the sandbox has no network to install one), or the command
 * was cut by its timeout.
 */
export function couldNotExercise(exitCode: number, output: string): boolean {
    if ([124, 126, 127].includes(exitCode)) return true;
    return /EAI_AGAIN|ENOTFOUND|getaddrinfo|ECONNREFUSED registry|Cannot find module|ERR_MODULE_NOT_FOUND|ModuleNotFoundError|No module named|command not found|: not found|npm ERR! code E|ERR_PNPM_|Could not resolve dependencies|cannot find package|go: downloading|no required module provides package|Could not find artifact|ClassNotFoundException/i.test(
        output,
    );
}

/** "OWASP A03:2021 / CWE-89" is CWE-89: the number after "CWE", not the first. */
function normalizeCwe(value?: string): string | undefined {
    const id = mappableCweId(cweId(value));
    return id ? `CWE-${id}` : undefined;
}

/** `runReadingExit` with the engine's timeout argument. */
function runCommand(
    sandbox: SandboxInstance,
    command: string,
    timeoutMs: number,
    opts: { asRoot?: boolean } = {},
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    return runReadingExit(sandbox, command, { timeoutMs, ...opts });
}

/**
 * The user reproduction tests and their installs run as. Not the review
 * user: every lens command reads that user's home (git config, shell
 * profile), which a build hook or a test could otherwise rewrite.
 */
const REPRO_USER = 'kodus-repro';
const REPRO_WORKDIR = `/home/${REPRO_USER}/repo`;

/** Each command runs as REPRO_USER in a fresh network namespace: no egress,
 *  no host loopback proxy, for dependency hooks as well as the test.
 *  Failure to create it refuses the command before any repository code. */
function asReproUser(
    sandbox: SandboxInstance,
    command: string,
    timeoutMs: number,
) {
    return runCommand(
        sandbox,
        `unshare --net -- runuser -l ${REPRO_USER} -c ${shellQuote(command)}`,
        timeoutMs,
        { asRoot: true },
    );
}

function shellQuote(value: string): string {
    return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * Two lenses, two passes or two units reporting the same CWE on the same
 * lines are one finding, and so are the route, the handler and the query of
 * one missing check (one sits on the other's attack path). Anything less is
 * two findings here: a role header and a tenant header read on neighbouring
 * lines of one auth helper are both access bugs, and every route's path runs
 * through them. The root-cause comparison that runs next judges those.
 */
function isDuplicate(
    existing: ScanReportedFinding[],
    candidate: ScanReportedFinding,
): boolean {
    return duplicatesOf(existing, candidate).length > 0;
}

/** The existing findings `candidate` repeats. */
function duplicatesOf(
    existing: ScanReportedFinding[],
    candidate: ScanReportedFinding,
): ScanReportedFinding[] {
    return existing.filter(
        (f) =>
            sameKind(f, candidate) &&
            ((f.filePath === candidate.filePath &&
                candidate.startLine <= f.endLine &&
                f.startLine <= candidate.endLine) ||
                onAttackPath(f, candidate) ||
                onAttackPath(candidate, f)),
    );
}

/** Same kind of weakness: the CWE when both have one, else the lens. */
function sameKind(a: ScanReportedFinding, b: ScanReportedFinding): boolean {
    const ca = cweId(a.cwe);
    const cb = cweId(b.cwe);
    return ca !== null && cb !== null
        ? ca === cb
        : a.vulnerabilityClass === b.vulnerabilityClass;
}

/**
 * Whether the identity `own` is already held only by findings of another CWE.
 * An identity is a function and a family of weakness, so two different bugs
 * of one function share it: stored under it, the second would overwrite the
 * first.
 */
function heldByAnotherWeakness(
    pool: readonly ScanReportedFinding[],
    finding: ScanFinding,
    own: string,
): boolean {
    const cwe = cweId(finding.cwe);
    if (cwe === null) return false;
    const held = pool.flatMap((p) => [
        ...(p.fingerprint === own ? [p.cwe] : []),
        ...(p.places ?? [])
            .filter((place) => place.fingerprint === own)
            .map((place) => place.cwe),
    ]);
    return (
        held.length > 0 &&
        held.every((h) => cweId(h) !== null && cweId(h) !== cwe)
    );
}

/** An identity of its own for a finding whose usual one another bug holds. */
function separateIdentity(finding: ScanFinding, own: string): string {
    return createHash('sha256')
        .update(`${own}\u0000cwe-${cweId(finding.cwe)}`)
        .digest('hex');
}

/** Whether `finding`'s location is a step of `path`'s attack path. */
function onAttackPath(
    path: ScanReportedFinding,
    finding: ScanReportedFinding,
): boolean {
    return (path.attackPath ?? []).some(
        (step) =>
            step.file === finding.filePath &&
            step.line >= finding.startLine &&
            step.line <= finding.endLine,
    );
}

/** The stored identities of the findings, where they have one. */
/** The stored findings among these, once each by fingerprint. */
function withFingerprint(
    findings: ScanReportedFinding[] = [],
): ScanReportedFinding[] {
    const byFingerprint = new Map<string, ScanReportedFinding>();
    for (const f of findings) {
        if (f.fingerprint && !byFingerprint.has(f.fingerprint)) {
            byFingerprint.set(f.fingerprint, f);
        }
    }
    return [...byFingerprint.values()];
}

/**
 * The plan without the classes an earlier scan concluded for each unit's
 * file and that still hold; a unit left with none is dropped.
 */
function withoutHeldClasses(
    units: ScanUnit[],
    held: ReadonlyMap<string, ReadonlySet<VulnClass>>,
): ScanUnit[] {
    if (!held.size) return units;
    return units.flatMap((unit) => {
        const done = held.get(unit.file);
        if (!done?.size) return [unit];
        const classes = unit.classes.filter((c) => !done.has(c));
        return classes.length ? [{ ...unit, classes }] : [];
    });
}

/** The surface without these files: what an incremental plan may hold. */
function withoutFiles(
    surface: SurfaceMap,
    files: ReadonlySet<string>,
): SurfaceMap {
    return {
        ...surface,
        hits: surface.hits.filter((h) => !files.has(h.file)),
        files: Object.fromEntries(
            Object.entries(surface.files).filter(([file]) => !files.has(file)),
        ),
    };
}

/** The repository files a lens run read with its readFile tool. */
function filesRead(output: AgentLoopOutput): string[] {
    const read: string[] = [];
    for (const call of output?.toolCalls ?? []) {
        if ((call.toolName ?? call.tool) !== 'readFile') continue;
        const args = (call.args ?? {}) as Record<string, unknown>;
        const file = args.path ?? args.filePath ?? args.file;
        if (typeof file === 'string' && file.trim()) {
            read.push(file.trim().replace(/^\.?\//, ''));
        }
    }
    return read;
}

function sampleListing(listing: string[], limit: number): string[] {
    if (listing.length <= limit) {
        return listing;
    }
    const step = listing.length / limit;
    return Array.from(
        { length: limit },
        (_, i) => listing[Math.floor(i * step)],
    );
}

/** A finding the independent check refuted, and why. */
export interface RefutedFinding {
    finding: ScanFinding;
    rationale: string;
}

interface AuditResult {
    findings: ScanFinding[];
    /** What its investigator saw outside the area and did not follow. */
    leads?: AreaLead[];
    /** The files each class's lens read. */
    readByClass?: Partial<Record<VulnClass, string[]>>;
    /** Findings the independent check refuted: not reported. */
    refuted?: RefutedFinding[];
    /** Earlier findings one of the unit's repeated, so dropped. */
    sighted?: ScanReportedFinding[];
    /** The classes whose every lens ran to the end. */
    examinedClasses?: VulnClass[];
    /** On a unit that stopped halfway, where to pick it up. */
    lensesRun?: VulnClass[];
    lensesExamined?: VulnClass[];
    lensesInherited?: VulnClass[];
    error?: string;
    /** The provider error the unit's last failed lens ended in. */
    providerError?: ScanProviderStop;
    /** The unit stopped halfway: the cap, or the job ended. */
    aborted?: boolean;
    /**
     * It stopped between lenses because what the limit left could not cover
     * the next one: the unit is left for the carried-on scan.
     */
    deferredByBudget?: boolean;
}

type Serial = <T>(task: () => Promise<T>) => Promise<T>;

/** Runs the tasks handed to it one at a time, in the order handed. */
function serially(): Serial {
    let tail: Promise<unknown> = Promise.resolve();
    return (task) => {
        const run = tail.then(task, task);
        tail = run.catch(() => undefined);
        return run;
    };
}

function anySignal(signals: Array<AbortSignal | undefined>): AbortSignal {
    const present = signals.filter(Boolean) as AbortSignal[];
    if (typeof (AbortSignal as any).any === 'function') {
        return (AbortSignal as any).any(present);
    }
    const controller = new AbortController();
    for (const s of present) {
        if (s.aborted) {
            controller.abort(s.reason);
            break;
        }
        s.addEventListener('abort', () => controller.abort(s.reason), {
            once: true,
        });
    }
    return controller.signal;
}

/** The meter can abort synchronously while a request promise is being made. */
function scanAwait<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
    // Even when already aborted, the metered promise must have a rejection handler.
    void work.catch(() => undefined);
    return raceWithAbortSignal(work, signal);
}

/** The linked repositories a prompt names: those the tools may still read. */
function linkedLines(access?: LinkedRepoAccess) {
    return access
        ?.list()
        .filter((l) => l.status !== 'failed' && l.status !== 'skipped')
        .map((l) => ({
            repository: l.repository,
            ref: l.preferredRef,
            instructions: l.instructions,
        }));
}
