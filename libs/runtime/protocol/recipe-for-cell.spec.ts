import * as yaml from 'js-yaml';

import { recipeContentForCell } from './recipe-for-cell';

const base = `version: 1
services:
  compose:
    files: [.kodus/compose.yml]
    public: web
suite:
  runner: cypress
  specs: "cypress/e2e/**/*.cy.ts"
  command: 'cypress run --spec "{specs}"'
`;

describe('the recipe as a cell gets it', () => {
    it('is the same text when it holds no worker-only key', () => {
        expect(recipeContentForCell(base)).toBe(base);
    });

    it('keeps the CI result policy on the worker', () => {
        expect(yaml.load(recipeContentForCell(`${base}  ci_result: tests\n`))).toEqual(yaml.load(base));
    });

    it('leaves out suite.pr_selection and keeps everything else', () => {
        const withSelection = `${base}  pr_selection:\n    always: { tag: tier, value: critical }\n`;
        const out = yaml.load(recipeContentForCell(withSelection)) as { suite: Record<string, unknown>; services: unknown };
        expect(out.suite).not.toHaveProperty('pr_selection');
        expect(out.suite).toEqual((yaml.load(base) as { suite: unknown }).suite);
        expect(out.services).toEqual((yaml.load(base) as { services: unknown }).services);
    });

    it.each([
        ['fail_fast', '  fail_fast: false\n'],
        ['batch', '  batch: { specs: 4, target: 3m }\n'],
    ])('leaves out the worker-only tuning key %s, which a cell base built before it refuses', (_k, extra) => {
        expect(yaml.load(recipeContentForCell(`${base}${extra}`))).toEqual(yaml.load(base));
    });

    it('keeps a shard ceiling every cell base accepts, byte for byte', () => {
        const withShards = `${base}  shards: 16\n`;
        expect(recipeContentForCell(withShards)).toBe(withShards);
    });

    it('leaves out a shard ceiling above what an older cell base accepts (the cell never acts on it)', () => {
        expect(yaml.load(recipeContentForCell(`${base}  shards: 24\n`))).toEqual(yaml.load(base));
    });

    it('returns text it cannot parse unchanged, for the cell to refuse', () => {
        const broken = 'suite: [pr_selection\n';
        expect(recipeContentForCell(broken)).toBe(broken);
    });
});
