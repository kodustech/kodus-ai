import type { VulnClass } from './surface/surface.types';

/**
 * Where in a lens's run its findings came from, kept on the scan record:
 * what lowering the lens's step limit, or dropping a class from a unit, would
 * cost can only be judged on this, and it costs nothing to keep.
 *
 * `step` is the step count the lens had used when it submitted the finding
 * (a lens submits its findings in its result, so this is where its run ended
 * with them). `touchedAtCall` is the first tool call, counted from 1, whose
 * arguments name the finding's file: how early the lens reached the code it
 * reported. It is a call count, a step holds one or more calls.
 */
export interface ScanLensTrace {
    /** The step limit the lenses ran with. */
    maxSteps: number;
    /**
     * Per class, how many lens runs ended after each number of steps (the
     * index is the step count, the last slot holds those past it).
     */
    stepsByClass: Partial<Record<VulnClass, number[]>>;
    /** Every finding the scan reported, with the step it came at. */
    reported: ScanReportedStep[];
    /** Runs that read an area for several classes at once (investigation.ts). */
    investigations?: ScanInvestigationRun[];
}

/** One investigator's run: a class it did not conclude ran again alone. */
export interface ScanInvestigationRun {
    classes: number;
    concluded: number;
    steps: number;
}

export interface ScanReportedStep {
    vulnerabilityClass: VulnClass;
    step: number;
    touchedAtCall?: number;
    /** The independent check judged it (not kept as a failed-open verdict). */
    verified: boolean;
}

/** The findings of one scan kept in the trace: enough to judge, bounded. */
export const MAX_TRACED_FINDINGS = 200;

export function emptyTrace(maxSteps: number): ScanLensTrace {
    return { maxSteps, stepsByClass: {}, reported: [] };
}

/** One lens run ended after `steps` steps. */
export function recordLensSteps(
    trace: ScanLensTrace,
    vulnClass: VulnClass,
    steps: number,
): void {
    const slots = (trace.stepsByClass[vulnClass] ??= new Array(
        trace.maxSteps + 2,
    ).fill(0));
    const at = Math.max(0, Math.min(Math.floor(steps) || 0, slots.length - 1));
    slots[at]++;
}

export function recordReportedStep(
    trace: ScanLensTrace,
    entry: ScanReportedStep,
): void {
    if (trace.reported.length < MAX_TRACED_FINDINGS) trace.reported.push(entry);
}

export function recordInvestigation(
    trace: ScanLensTrace,
    run: ScanInvestigationRun,
): void {
    const runs = (trace.investigations ??= []);
    if (runs.length < MAX_TRACED_FINDINGS) runs.push(run);
}

/** The call, counted from 1, of the first tool call that names `file`. */
export function firstCallTouching(
    toolCalls: ReadonlyArray<{ args?: Record<string, unknown> }> | undefined,
    file: string,
): number | undefined {
    const index = (toolCalls ?? []).findIndex((call) =>
        Object.values(call.args ?? {}).some(
            (v) => typeof v === 'string' && v.includes(file),
        ),
    );
    return index >= 0 ? index + 1 : undefined;
}

/** A slice's trace added to what the earlier slices of the scan recorded. */
export function mergeTrace(
    earlier: ScanLensTrace | undefined,
    slice: ScanLensTrace | undefined,
): ScanLensTrace | undefined {
    if (!earlier || !slice) return slice ?? earlier;
    const merged = emptyTrace(slice.maxSteps);
    for (const trace of [earlier, slice]) {
        for (const [vulnClass, slots] of Object.entries(trace.stepsByClass)) {
            slots!.forEach((count, step) => {
                for (let i = 0; i < count; i++) {
                    recordLensSteps(merged, vulnClass as VulnClass, step);
                }
            });
        }
        trace.reported.forEach((r) => recordReportedStep(merged, r));
        trace.investigations?.forEach((r) => recordInvestigation(merged, r));
    }
    return merged;
}
