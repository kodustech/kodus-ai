import { diagnoseRun, type RunDiagnosis } from "@libs/runtime/run/run-diagnosis";
import type { RuntimeRun } from "../contracts";
import { bootFailureOf } from "./boot-failure";

// The Run page's top card: the same diagnosis the report and the `run.diagnosis`
// log line carry (libs/runtime/run/run-diagnosis.ts owns the words), derived here
// from the Run the page already holds. A Run still under way has none.

const LIVE = new Set(["queued", "booting", "testing"]);

export const runDiagnosisOf = (run: RuntimeRun): RunDiagnosis | undefined => {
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
    });
};
