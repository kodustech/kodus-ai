import { DEFAULT_SUITE_RESULTS_GLOB, FALLBACK_SUITE_ARTIFACT_DIRS, suiteBatchOf, suiteShardCeiling, type Recipe, type RecipePrSelection } from '@libs/runtime/protocol/recipe';

import type { SetupRecipeOrigin } from '@libs/runtime/contracts/runtime-commands';

import type { SuiteConfig } from './suite-engine';

/** The cap of one shard's command when the recipe sets none (docs/runtime/e2e-suites.md section 12.1). */
export const DEFAULT_SHARD_TIMEOUT_MS = 25 * 60_000;
/** Where a runner writes its result files when the recipe names no `results.junit`. */
export const DEFAULT_RESULTS_GLOB = DEFAULT_SUITE_RESULTS_GLOB;

/** The recipe's suite block as the engine reads it, plus what the rest of the worker reads of it. */
export interface ResolvedSuite {
    config: SuiteConfig;
    /** `suite.specs`: the glob of the spec files, relative to `config.cwd`. */
    specsGlob: string;
    /** `suite.ignore`: files that never select specs. */
    ignore: readonly string[];
    /** `suite.unskippable`: spec globs or @tags that always run. */
    unskippable: readonly string[];
    /** `suite.full_run_files`: more changed files than this is the whole suite; absent: the selection's default. */
    fullRunFiles?: number;
    /** `suite.pr_selection`: the product applies it at the PR head and sends the specs (RuntimeSuiteRequested.prSelection); absent: none declared. */
    prSelection?: RecipePrSelection;
    /** False: no run on main (a repository whose suite only runs in CI mode). */
    baseline: boolean;
}

/**
 * Undefined when the recipe declares no suite: the feature is off for that environment. `origin` is the setup recipe's: committed and
 * submitted recipes set the shard ceiling and the batch. Authored and inferred recipes get the suite limit and the engine's own batches.
 */
export function suiteConfigOf(recipe: Pick<Recipe, 'suite'>, opts: { origin?: SetupRecipeOrigin } = {}): ResolvedSuite | undefined {
    const s = recipe.suite;
    if (!s) return undefined;
    const declaredByCustomer = opts.origin !== 'authored' && opts.origin !== 'inferred';
    const batch = suiteBatchOf(s.batch, declaredByCustomer);
    return {
        config: {
            runner: s.runner,
            command: s.command,
            ...(s.cwd !== undefined ? { cwd: s.cwd } : {}),
            ...(s.service !== undefined ? { service: s.service } : {}),
            env: s.env,
            resultsGlob: s.results?.junit ?? DEFAULT_RESULTS_GLOB,
            shardTimeoutMs: s.timeoutSeconds?.shard !== undefined ? s.timeoutSeconds.shard * 1000 : DEFAULT_SHARD_TIMEOUT_MS,
            ...(s.timeoutSeconds?.spec !== undefined ? { specTimeoutMs: s.timeoutSeconds.spec * 1000 } : {}),
            maxShards: suiteShardCeiling(s.shards, declaredByCustomer),
            // A recipe that names no artifact directory still keeps its runner's screenshots (never videos: e2e-suites.md section 13).
            ...artifactsOf(s),
            gate: s.gate,
            ...(s.ciResult === 'tests' ? { ciTests: true } : {}),
            failFast: s.failFast,
            ...(batch ? { batch: { ...(batch.specs !== undefined ? { maxSpecs: batch.specs } : {}), ...(batch.targetSeconds !== undefined ? { targetMs: batch.targetSeconds * 1000 } : {}) } } : {}),
        },
        specsGlob: s.specs,
        ignore: s.ignore,
        unskippable: s.unskippable,
        ...(s.fullRunFiles !== undefined ? { fullRunFiles: s.fullRunFiles } : {}),
        ...(s.prSelection ? { prSelection: s.prSelection } : {}),
        baseline: s.baseline,
    };
}

/** `suite.results.artifacts`, or the runner's screenshot directory when the recipe names none. */
function artifactsOf(s: NonNullable<Recipe['suite']>): { artifacts?: readonly string[] } {
    const named = s.results?.artifacts ?? [];
    const dirs = named.length ? named : (FALLBACK_SUITE_ARTIFACT_DIRS[s.runner] ?? []);
    return dirs.length ? { artifacts: [...dirs] } : {};
}
