import { recipeOutsideRepository, RUNTIME_RECIPE_MAX_BYTES, RUNTIME_RECIPE_PATHS } from '@libs/runtime/contracts/runtime-commands';
import { parseRecipe, suiteShardCeiling, type RecipePrSelection, type RecipeSuite } from '@libs/runtime/protocol/recipe';
import type { EnvironmentSetupRecord } from '@libs/runtime/run';

import type { RuntimeGitPort } from '../domain/ports';

/** The environment's setup, for the recipe it booted: the source for an environment-declared suite. */
export type SuiteSetup = Pick<EnvironmentSetupRecord, 'sha' | 'recipe'> | null | undefined;

/** Where the suite block came from: the recipe committed in the repository, or the one the environment booted (Kody's or Kodus's). */
export type SuiteSource = 'repository' | 'environment';

/**
 * Whether the block's tuning keys (`shards`, `batch`) are the customer's and so applied: a recipe committed in the repository, or one
 * a person saved in Kodus (Cloud or Git configuration, `submitted`). A recipe Kodus inferred or Kody wrote leaves them to the engine.
 * The worker applies the same rule from the setup's origin (suite-config.ts suiteConfigOf).
 */
export const suiteTuningHonored = (source: SuiteSource, setup?: SuiteSetup): boolean => source === 'repository' || setup?.recipe?.origin === 'submitted';

/**
 * The recipe the environment booted at `sha` when it is not the repository's: one Kody wrote or Kodus inferred, recorded on
 * the setup. The Runs already boot it before anyone commits it; the suite runs from it too, so a customer has e2e from the
 * first pull request instead of after a commit of .kodus/ (a design partner's monorepo would have had none until then).
 */
export function environmentRecipeAt(setup: SuiteSetup, sha: string): string | undefined {
    const r = setup?.recipe;
    if (!r || r.state !== 'found' || !r.content || r.sha !== sha || setup?.sha !== sha) return undefined;
    return recipeOutsideRepository(r.origin) ? r.content : undefined;
}

/**
 * The e2e suite the environment's recipe declares at `sha`, as far as the product needs it to mint the right number of download
 * tokens: the shard ceiling (the recipe's `shards` for committed and submitted recipes, the suite limit for generated ones), and whether a baseline is asked for. Undefined when the recipe at that commit declares no suite (or
 * none can be read), so nothing is minted for a suite that cannot run. See suiteSourceAt for source precedence.
 */
export async function suiteOfRecipeAt(
    git: Pick<RuntimeGitPort, 'readFileAtCommit'>,
    repo: { organizationId: string; teamId: string; repositoryId: string; repositoryName: string },
    sha: string,
    setup?: SuiteSetup,
): Promise<{ shards: number; baseline: boolean; specs: string; cwd?: string; prSelection?: RecipePrSelection; source: SuiteSource } | undefined> {
    const found = await suiteSourceAt(git, repo, sha, setup);
    const suite = found?.suite;
    return suite && found
        ? {
              shards: suiteShardCeiling(suite.shards, suiteTuningHonored(found.source, setup)),
              baseline: suite.baseline,
              specs: suite.specs,
              ...(suite.cwd !== undefined ? { cwd: suite.cwd } : {}),
              ...(suite.prSelection ? { prSelection: suite.prSelection } : {}),
              source: found.source,
          }
        : undefined;
}

/** The whole suite block the recipe declares at `sha` (what Settings shows read-only), by the same rules as suiteSourceAt. */
export async function suiteDeclarationAt(
    git: Pick<RuntimeGitPort, 'readFileAtCommit'>,
    repo: { organizationId: string; teamId: string; repositoryId: string; repositoryName: string },
    sha: string,
    setup?: SuiteSetup,
): Promise<RecipeSuite | undefined> {
    return (await suiteSourceAt(git, repo, sha, setup))?.suite;
}

/**
 * The suite block at `sha` and where it came from. An explicitly submitted suite booted at this commit overrides the repository.
 * Otherwise the first committed recipe decides, and only a missing committed recipe allows an inferred or authored suite.
 */
export async function suiteSourceAt(
    git: Pick<RuntimeGitPort, 'readFileAtCommit'>,
    repo: { organizationId: string; teamId: string; repositoryId: string; repositoryName: string },
    sha: string,
    setup?: SuiteSetup,
): Promise<{ suite: RecipeSuite; source: SuiteSource } | undefined> {
    const active = environmentRecipeAt(setup, sha);
    const parsedActive = active ? parseRecipe(active) : undefined;
    const environmentSuite = parsedActive?.ok && parsedActive.recipe.suite
        ? { suite: parsedActive.recipe.suite, source: 'environment' as const }
        : undefined;
    if (setup?.recipe?.origin === 'submitted' && environmentSuite) return environmentSuite;

    for (const path of RUNTIME_RECIPE_PATHS) {
        const content = await git.readFileAtCommit({ ...repo, path, sha, maxBytes: RUNTIME_RECIPE_MAX_BYTES });
        if (content === null || content === 'unsupported_platform') continue;
        const parsed = parseRecipe(content);
        if (!parsed.ok || !parsed.recipe.suite) return undefined;
        return { suite: parsed.recipe.suite, source: 'repository' };
    }
    return environmentSuite;
}
