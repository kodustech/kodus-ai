import { CANNOT_PROVE_CAUSES } from '@libs/runtime/contracts/run-plan';
import type { RunBuildSteps, RuntimeRunRequested } from '@libs/runtime/run';

import { slowestForLog } from './build-steps';
import type { RunLogEvent } from './ports';

// The worker's lines about one Run: run.phase as each comment phase ends,
// and run.finished, the one line that says what the Run was and did. Ids,
// states and numbers only: never a token, repository content or model text.

/** The comment's phases (product screen 6) and what each one measures. */
/** capacity: the Run waited for room on a cell before its machines booted (ADR-070). */
export type RunPhase = 'capacity' | 'booting' | 'applying' | 'testing' | 'reporting';

/**
 * What the Run did, filled from step outputs as it goes, so a resumed
 * workflow fills it the same way.
 */
export interface RunTally {
    bootMs?: number;
    applyMs?: number;
    testMs?: number;
    reportMs?: number;
    /** Probes the Run set out to play, every kind: planner + intent + kept checks (`tallyProbeCounts`). */
    probesPlanned?: number;
    /** Intent probes (written from the PR's text) that were replayed to a verdict. */
    probesIntent?: number;
    /** The repository's kept checks that were replayed to a verdict. */
    probesKept?: number;
    /** Probes of every kind that reached a verdict other than inconclusive. */
    probesDecided?: number;
    /** The same two counts per kind, so planned is never below decided within a kind. */
    plannerProbesPlanned?: number;
    plannerProbesDecided?: number;
    intentProbesPlanned?: number;
    intentProbesDecided?: number;
    keptChecksPlanned?: number;
    keptChecksDecided?: number;
    findings?: number;
    /** How many entry points the planner declined, per closed cause (`declinedCountsOf`); absent when none was declined with one. */
    declined?: Record<string, number>;
    explored?: number;
    exploreFailed?: number;
    inputTokens: number;
    outputTokens: number;
    tokenMeasurement?: 'partial' | 'unknown';
    /** What the Run asked the product to publish at its end (check, comment). */
    published?: string[];
    /** Each side's boot builds, step by step, when its cell sent them. */
    buildSteps?: RunBuildSteps[];
}

export const newTally = (): RunTally => ({ inputTokens: 0, outputTokens: 0 });

export function addTokens(t: RunTally, usage: { inputTokens: number; outputTokens: number; measurement?: 'partial' | 'unknown' } | undefined): void {
    if (!usage) return;
    t.inputTokens += Math.max(0, usage.inputTokens || 0);
    t.outputTokens += Math.max(0, usage.outputTokens || 0);
    if (t.tokenMeasurement || usage.measurement) t.tokenMeasurement = t.inputTokens + t.outputTokens > 0 ? 'partial' : 'unknown';
}

/**
 * Planned and decided probes per kind, from the verdicts' `source`: the planner's
 * (no source), the intent author's ('intent') and the kept checks ('kept_check').
 * Planned is what each kind set out to play; decided is its verdicts other than inconclusive.
 */
export function tallyProbeCounts(
    t: RunTally,
    planned: { planner: number; intent: number; kept: number },
    verdicts: ReadonlyArray<{ verdict: string; source?: string }>,
): void {
    const decided = (source: string | undefined) => verdicts.filter((v) => v.source === source && v.verdict !== 'inconclusive').length;
    t.plannerProbesPlanned = planned.planner;
    t.plannerProbesDecided = decided(undefined);
    t.intentProbesPlanned = planned.intent;
    t.intentProbesDecided = decided('intent');
    t.keptChecksPlanned = planned.kept;
    t.keptChecksDecided = decided('kept_check');
    t.probesPlanned = planned.planner + planned.intent + planned.kept;
    t.probesDecided = verdicts.filter((v) => v.verdict !== 'inconclusive').length;
}

const DECLINED_CAUSES: ReadonlySet<string> = new Set(CANNOT_PROVE_CAUSES);

/** The planner's declined entry points of a Run's report, counted per closed cause: numbers and fixed words only (a cause outside the closed list is not counted, so no free text reaches the log). */
export function declinedCountsOf(uncovered: ReadonlyArray<{ declinedCause?: string }>): Record<string, number> | undefined {
    const counts: Record<string, number> = {};
    for (const u of uncovered) if (u.declinedCause && DECLINED_CAUSES.has(u.declinedCause)) counts[u.declinedCause] = (counts[u.declinedCause] ?? 0) + 1;
    return Object.keys(counts).length ? counts : undefined;
}

type RunIds = Pick<RuntimeRunRequested, 'runId' | 'attempt' | 'organizationId' | 'correlationId'>;

const ids = (run: RunIds) => ({ runId: run.runId, attempt: run.attempt, organizationId: run.organizationId, correlationId: run.correlationId });

/** run.phase: one comment phase ended, after ms. */
export function phaseLine(run: RunIds, phase: RunPhase, ms: number, extra: Record<string, string | number | boolean> = {}): RunLogEvent {
    return { msg: 'run.phase', ...ids(run), phase, ms: Math.max(0, Math.round(ms)), ...extra };
}

/** run.finished: the canonical line of a Run that reached its end state. */
export function finishedLine(
    req: RunIds & Partial<Pick<RuntimeRunRequested, 'trigger' | 'environment'>>,
    end: { state: string; verdictState?: string; totalMs?: number },
    t: RunTally,
): RunLogEvent {
    const defined = (o: Record<string, unknown>) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
    return {
        msg: 'run.finished',
        ...ids(req),
        ...defined({
            environmentId: req.environment?.environmentId,
            trigger: req.trigger,
            state: end.state,
            verdictState: end.verdictState,
            totalMs: end.totalMs,
            bootMs: t.bootMs,
            applyMs: t.applyMs,
            testMs: t.testMs,
            reportMs: t.reportMs,
            probesPlanned: t.probesPlanned,
            probesIntent: t.probesIntent,
            probesKept: t.probesKept,
            probesDecided: t.probesDecided,
            plannerProbesPlanned: t.plannerProbesPlanned,
            plannerProbesDecided: t.plannerProbesDecided,
            intentProbesPlanned: t.intentProbesPlanned,
            intentProbesDecided: t.intentProbesDecided,
            keptChecksPlanned: t.keptChecksPlanned,
            keptChecksDecided: t.keptChecksDecided,
            findings: t.findings,
            declined: t.declined,
            explored: t.explored,
            exploreFailed: t.exploreFailed,
            tokenMeasurement: t.tokenMeasurement,
        }),
        ...(t.buildSteps?.length
            ? {
                  buildSteps: t.buildSteps.reduce((n, b) => n + b.steps, 0),
                  buildCached: t.buildSteps.reduce((n, b) => n + b.cached, 0),
                  // Which side and service, how long: the step names stay on the Run page.
                  slowestBuildSteps: slowestForLog(t.buildSteps),
              }
            : {}),
        inputTokens: t.inputTokens,
        outputTokens: t.outputTokens,
        published: t.published ?? [],
    };
}
