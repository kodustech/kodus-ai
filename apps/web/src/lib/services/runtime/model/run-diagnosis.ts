import {
    diagnoseRun,
    prEgressDeniedOf,
    type RunDiagnosis,
} from "@libs/runtime/run/run-diagnosis";
import type { RuntimeRun } from "../contracts";
import { bootFailureDetailOf, bootFailureOf } from "./boot-failure";

// The Run page's top card: the same diagnosis the report and the `run.diagnosis`
// log line carry (libs/runtime/run/run-diagnosis.ts owns the words), derived here
// from the Run the page already holds. A Run still under way has none.

const LIVE = new Set(["queued", "booting", "testing"]);

/**
 * `testedCount` is the paths the page counts as tested (run-paths testedCount),
 * the number its verdict chip reads: at 0 a partly tested Run reads "Nothing
 * tested" in both. Absent: unknown, so "Partly tested".
 */
export const runDiagnosisOf = (
    run: RuntimeRun,
    testedCount?: number,
): RunDiagnosis | undefined => {
    if (LIVE.has(run.state)) return undefined;
    const failure = bootFailureOf(run);
    return diagnoseRun({
        state: run.state,
        verdictState: run.verdictState,
        requestedAt: run.requestedAt,
        bootingAt: run.bootingAt,
        endedAt: run.finishedAt,
        capacityWaitMs: run.capacityWaitMs,
        bootMs: run.bootMs,
        phaseMs: run.phaseMs,
        bootTiming: run.bootTiming,
        buildCache: run.buildCache,
        coldBuild: run.coldBuild,
        undeliveredAccounts: run.undeliveredAccounts,
        uncovered: run.uncovered,
        bootFailure: failure
            ? {
                  side: failure.side,
                  signature: failure.signature,
                  title: failure.title,
                  errorLine: failure.errorLine,
              }
            : undefined,
        timeoutCause: run.timeoutCause,
        errorCause: run.errorCause,
        budgetCause: run.budgetCause,
        providerQuota: run.providerQuota,
        // The PR boot the egress proxy stopped (the raw boot failure's deniedHosts), as the report and the check read it.
        prEgressDenied: prEgressDeniedOf(run.state, bootFailureDetailOf(run)),
        testedEntryPoints: testedCount,
        // The Run's check: "Review as code" where it says no request reaches what is left, as the chip reads it.
        check: run.check,
    });
};
