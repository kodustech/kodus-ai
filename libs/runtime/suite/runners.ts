// What the suite engine may assume about a runner (docs/runtime/e2e-suites.md section 6.2). The engine schedules by these
// capabilities, never by the runner's name, so a runner is added by adding a row and every rule that depends on how a runner
// behaves is written once. `custom` gets the conservative answers: Kodus knows nothing about how the command runs its files.

export type SuiteRunnerName = 'cypress' | 'playwright' | 'custom';

export interface RunnerCapabilities {
    /** How `{specs}` joins the spec files of one command: Cypress takes one `--spec` value, the others positional files. */
    specsSeparator: ',' | ' ';
    /**
     * Runs a command's spec files one after another, in the order given. A pull stopped at its spec cap then names the spec that
     * held it (the first one it never reported) and returns the rest whole; without it every unreported spec spends its attempt.
     */
    runsInOrder: boolean;
    /**
     * Writes a spec's result only when the spec ends and pays a fixed start per command, so a pull that starts too close to the
     * shard's cap ends with nothing written: CI mode bounds such pulls near the cap (one spec, half the time left).
     */
    resultsAtSpecEnd: boolean;
    /**
     * A later command's start was measured cheap enough to hand out short batches (the deployment's `shortCypressBatches`).
     * Only where it was measured: Cypress under runc (dev 2026-12-11).
     */
    shortBatches: boolean;
}

export const RUNNER_CAPABILITIES: Readonly<Record<SuiteRunnerName, RunnerCapabilities>> = {
    cypress: { specsSeparator: ',', runsInOrder: true, resultsAtSpecEnd: true, shortBatches: true },
    playwright: { specsSeparator: ' ', runsInOrder: false, resultsAtSpecEnd: false, shortBatches: false },
    custom: { specsSeparator: ' ', runsInOrder: false, resultsAtSpecEnd: false, shortBatches: false },
};

export const runnerCapabilities = (runner: SuiteRunnerName): RunnerCapabilities => RUNNER_CAPABILITIES[runner];

/** The recipe's `suite.batch` as the engine reads it: the most specs, and the estimated work in ms, one command takes. */
export interface SuiteBatchOverride {
    maxSpecs?: number;
    targetMs?: number;
}

/**
 * One pull's size with the recipe's `suite.batch` over the engine's own (`pullSize`, or the queue's defaults). The recipe replaces
 * what it names and nothing else. The engine's safety rules (one spec per pull for coverage, near the shard's cap, for a late
 * runner) still shrink a pull after this; nothing here ever grows one past what the recipe named.
 */
export function withBatchOverride(pull: { targetMs: number; maxSpecs: number }, batch: SuiteBatchOverride | undefined): { targetMs: number; maxSpecs: number; unknownMs?: number } {
    if (!batch) return pull;
    // A named count holds even before anything is measured: a spec with no estimate then weighs nothing against the target.
    return { targetMs: batch.targetMs ?? pull.targetMs, maxSpecs: batch.maxSpecs ?? pull.maxSpecs, ...(batch.maxSpecs !== undefined ? { unknownMs: 0 } : {}) };
}
