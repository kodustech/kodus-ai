import { diagnoseRun, prEgressDeniedOf, type RunDiagnosis } from '@libs/runtime/run/run-diagnosis';
import type { RunState } from '@libs/runtime/run/run-state';
import type { RuntimeRunProjection } from '@libs/runtime/run/run-projection';
import { testedEntryPointCount } from '@libs/runtime/run/tested-entry-points';

/**
 * The diagnosis of the Run being published, from its projection (libs/runtime/run/run-diagnosis.ts owns the words).
 * `at` is when the report is built: the end of the proof phase. Nothing here measures anything new. The tested count is
 * the one the check counts from the same projection (run-orchestrator.ts checkOptionsOf), so both name the Run alike.
 */
export function diagnosisOf(current: RuntimeRunProjection | null | undefined, state: RunState, verdictState: string | undefined, requestedAt: string, at: string, bootMs: number | undefined): RunDiagnosis {
    const boot = bootMs ?? current?.bootMs;
    // The PR boot the egress proxy stopped, read as the report reads it: its cause wins over a login (diagnoseRun).
    const prEgressDenied = prEgressDeniedOf(state, current?.bootFailure);
    return diagnoseRun({
        state,
        ...(verdictState ? { verdictState } : {}),
        requestedAt,
        endedAt: at,
        ...(current?.bootingAt ? { bootingAt: current.bootingAt } : {}),
        ...(current?.capacityWaitMs !== undefined ? { capacityWaitMs: current.capacityWaitMs } : {}),
        ...(boot !== undefined ? { bootMs: boot } : {}),
        ...(current?.phaseMs ? { phaseMs: current.phaseMs } : {}),
        ...(current?.bootTiming ? { bootTiming: current.bootTiming } : {}),
        ...(current?.buildCache ? { buildCache: current.buildCache } : {}),
        ...(current?.coldBuild ? { coldBuild: current.coldBuild } : {}),
        ...(current?.undeliveredAccounts ? { undeliveredAccounts: current.undeliveredAccounts } : {}),
        ...(current?.uncovered ? { uncovered: current.uncovered } : {}),
        ...(current?.bootFailure ? { bootFailure: current.bootFailure } : {}),
        ...(current?.timeoutCause ? { timeoutCause: current.timeoutCause } : {}),
        ...(current?.errorCause ? { errorCause: current.errorCause } : {}),
        ...(current?.budgetCause ? { budgetCause: current.budgetCause } : {}),
        ...(current?.providerQuota ? { providerQuota: current.providerQuota } : {}),
        ...(prEgressDenied ? { prEgressDenied } : {}),
        testedEntryPoints: testedEntryPointCount([...(current?.findings ?? []), ...(current?.probes ?? [])]),
        // Read after the publish step stored the check, so the report's card says what the check says.
        ...(current?.check ? { check: current.check } : {}),
    });
}
