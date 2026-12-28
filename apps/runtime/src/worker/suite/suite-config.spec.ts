import { parseRecipe } from '@libs/runtime/protocol/recipe';

import { suiteConfigOf } from './suite-config';

const recipeWith = (suite: string) => {
    const parsed = parseRecipe(`version: 1\nservices:\n  compose:\n    public: app\n${suite}`);
    if (parsed.ok === false) throw new Error(parsed.error);
    return parsed.recipe;
};

describe('the suite block of a recipe as the engine reads it', () => {
    it('is absent when the recipe declares no suite', () => {
        expect(suiteConfigOf(recipeWith(''))).toBeUndefined();
    });

    it('fills the defaults: the results glob of the runner, a 25 minute shard, the ceiling of the limits', () => {
        const c = suiteConfigOf(recipeWith('suite:\n  runner: cypress\n  command: npx cypress run --spec "{specs}"\n  specs: "cypress/e2e/**/*.cy.ts"\n'))!;
        expect(c.config).toMatchObject({ runner: 'cypress', command: 'npx cypress run --spec "{specs}"', env: {}, shardTimeoutMs: 25 * 60_000, maxShards: 24, gate: 'default', failFast: true });
        expect(c.config.resultsGlob).toBe('results/*.xml');
        expect(c.specsGlob).toBe('cypress/e2e/**/*.cy.ts');
        expect(c.baseline).toBe(true);
    });

    // The spec cap is the recipe's alone: without `timeout.spec` the engine bounds a pull by the shard's cap, as before.
    it('carries timeout.spec as the spec cap and leaves it absent without one', () => {
        const base = 'suite:\n  runner: cypress\n  command: npx cypress run --spec "{specs}"\n  specs: "cypress/e2e/**/*.cy.ts"\n';
        expect(suiteConfigOf(recipeWith(`${base}  timeout: { spec: 5m }\n`))!.config.specTimeoutMs).toBe(5 * 60_000);
        expect(suiteConfigOf(recipeWith(base))!.config.specTimeoutMs).toBeUndefined();
    });

    it('takes what the recipe sets: directory, results, shard timeout, shard ceiling, gate, env, no baseline', () => {
        const c = suiteConfigOf(
            recipeWith(
                'suite:\n  runner: playwright\n  command: npx playwright test {specs}\n  cwd: apps/dashboard\n  specs: "e2e/**/*.spec.ts"\n  shards: 3\n  timeout: { shard: 10m }\n  env: { BASE_URL: "http://web:3000" }\n  results: { junit: "out/*.xml" }\n  baseline: false\n  gate: strict\n  fail_fast: false\n  ignore: ["docs/**"]\n',
            ),
        )!;
        expect(c.config).toMatchObject({ runner: 'playwright', cwd: 'apps/dashboard', resultsGlob: 'out/*.xml', shardTimeoutMs: 10 * 60_000, maxShards: 3, gate: 'strict', failFast: false, env: { BASE_URL: 'http://web:3000' } });
        expect(c.baseline).toBe(false);
        expect(c.ignore).toEqual(['docs/**']);
    });

    // A recipe written without `results.artifacts` once kept no screenshot of a failing login: the runner's screenshots are
    // kept; videos only when the recipe names them (a video can show a rendered secret and is never scanned).
    it('keeps the screenshots of failed specs where the runner writes them when the recipe names no artifact directory, never its videos', () => {
        const base = 'suite:\n  runner: cypress\n  command: npx cypress run --spec "{specs}"\n  specs: "cypress/e2e/**/*.cy.ts"\n';
        expect(suiteConfigOf(recipeWith(base))!.config.artifacts).toEqual(['cypress/screenshots']);
        expect(suiteConfigOf(recipeWith(`${base}  results: { junit: "results/*.xml" }\n`))!.config.artifacts).toEqual(['cypress/screenshots']);
        expect(suiteConfigOf(recipeWith(`${base}  results: { artifacts: [cypress/screenshots, cypress/videos] }\n`))!.config.artifacts).toEqual(['cypress/screenshots', 'cypress/videos']);
        expect(suiteConfigOf(recipeWith(`${base}  results: { artifacts: [out/shots] }\n`))!.config.artifacts).toEqual(['out/shots']);
        const pw = 'suite:\n  runner: playwright\n  command: npx playwright test {specs}\n  specs: "e2e/**/*.spec.ts"\n';
        expect(suiteConfigOf(recipeWith(pw))!.config).not.toHaveProperty('artifacts');
    });

    it('takes the compose service the suite runs in, and none when the recipe names none', () => {
        const base = 'suite:\n  runner: cypress\n  command: npx cypress run --spec "{specs}"\n  specs: "cypress/e2e/**/*.cy.ts"\n';
        expect(suiteConfigOf(recipeWith(`${base}  service: e2e\n`))!.config.service).toBe('e2e');
        expect(suiteConfigOf(recipeWith(base))!.config).not.toHaveProperty('service');
    });

    it('takes the shard ceiling only from a recipe the repository holds: an authored or inferred one gets the limit of the suite', () => {
        const recipe = recipeWith('suite:\n  runner: cypress\n  command: npx cypress run --spec "{specs}"\n  specs: "cypress/e2e/**/*.cy.ts"\n  shards: 3\n');
        expect(suiteConfigOf(recipe, { origin: 'repository' })!.config.maxShards).toBe(3);
        expect(suiteConfigOf(recipe, { origin: undefined })!.config.maxShards).toBe(3);
        expect(suiteConfigOf(recipe, { origin: 'authored' })!.config.maxShards).toBe(24);
        expect(suiteConfigOf(recipe, { origin: 'inferred' })!.config.maxShards).toBe(24);
    });

    it('takes suite.batch from a committed or submitted recipe, in ms, and leaves the engine its own batches otherwise', () => {
        const recipe = recipeWith('suite:\n  runner: playwright\n  command: npx playwright test {specs}\n  specs: "e2e/**/*.spec.ts"\n  batch: { specs: 5, target: 2m }\n');
        expect(suiteConfigOf(recipe, { origin: 'repository' })!.config.batch).toEqual({ maxSpecs: 5, targetMs: 120_000 });
        expect(suiteConfigOf(recipe, { origin: 'submitted' })!.config.batch).toEqual({ maxSpecs: 5, targetMs: 120_000 });
        expect(suiteConfigOf(recipe, { origin: 'authored' })!.config.batch).toBeUndefined();
        expect(suiteConfigOf(recipe, { origin: 'inferred' })!.config.batch).toBeUndefined();
    });

    it('has no batch, and so the automatic sizes, for a recipe that names none', () => {
        const c = suiteConfigOf(recipeWith('suite:\n  runner: cypress\n  command: npx cypress run --spec "{specs}"\n  specs: "cypress/e2e/**/*.cy.ts"\n'))!;
        expect('batch' in c.config).toBe(false);
    });
});

it('preserves custom commands and their declared JUnit path', () => {
    const recipe = recipeWith('suite:\n  runner: custom\n  command: rspec {specs}\n  specs: "**/*_spec.rb"\n  results: { junit: out.xml }');
    expect(suiteConfigOf(recipe)?.config).toMatchObject({runner: 'custom', command: 'rspec {specs}', resultsGlob: 'out.xml'});
});
