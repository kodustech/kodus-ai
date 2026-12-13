import { RuntimeRunRequestedSchema } from '@libs/runtime/run/run-messages';

import { RuntimeRunRequestBuilder } from '../application/run-request-builder.service';
import { RuntimeSuiteInputs } from '../application/suite-inputs.service';
import type { PullRequestHead, RuntimeGitPort } from '../domain/ports';
import { BASE_SHA, ORG, REPO, SHA, TEAM, clock, config } from './fixtures';

jest.mock('@libs/core/log/logger', () => ({ createLogger: () => ({ log: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }) }));

// docs/runtime/e2e-suites.md: a Proof Run runs only the agent. Proof Flows (the suite) has its own lifecycle, so a Run request
// never carries a suite section, and mints no token for one, whatever the recipe declares and whoever asked.

const RUN = '11111111-1111-4111-8111-111111111111';
const MAIN = 'd'.repeat(40);
const SUITE = 'suite:\n  runner: cypress\n  command: npx cypress run --spec "{specs}"\n  specs: "cypress/e2e/**/*.cy.ts"\n  shards: 2\n';
const recipe = `version: 1\nservices:\n  compose:\n    public: app\n${SUITE}`;
const env = { environmentId: 'env-1', organizationId: ORG, teamId: TEAM, repositoryId: REPO, repositoryName: 'acme/shop' };
const head: PullRequestHead = { headSha: SHA, baseSha: BASE_SHA, fork: false };

function world(o: { recipe?: string | null; setupSha?: string | null; removed?: string[]; truncated?: boolean; compare?: unknown; tree?: unknown } = {}) {
    const issued: string[] = [];
    const git = { getPullRequestDiff: async () => ({ files: [{ path: 'src/a.ts', patch: '' }, { path: 'src/new.ts', previousPath: 'src/old.ts', patch: '' }], truncated: !!o.truncated, ...(o.removed ? { removedFiles: o.removed } : {}) }), readFileAtCommit: async () => (o.recipe === undefined ? recipe : o.recipe), ...(o.compare === undefined ? {} : { compareWithMain: async () => (o.compare === 'throws' ? Promise.reject(new Error('git api down')) : o.compare) }), ...(o.tree === undefined ? {} : { listFileSizesAtCommit: async () => (o.tree === 'throws' ? Promise.reject(new Error('git api down')) : o.tree) }) } as unknown as RuntimeGitPort;
    const tokens = { issue: async () => (issued.push('t'), `ghs_${issued.length}`) };
    const setups = { get: async () => (o.setupSha === null ? null : { sha: o.setupSha ?? MAIN }) };
    const inputs = new RuntimeSuiteInputs(git, tokens, config(), setups as any);
    const builder = new RuntimeRunRequestBuilder(git, tokens, { get: async () => ({ ...env, imageId: 'image-1', expose: [] }) }, config(), clock, undefined, undefined, undefined, undefined, inputs);
    return { builder, issued };
}
const build = (w: ReturnType<typeof world>, over: Record<string, unknown> = {}) => w.builder.build({ env, prNumber: 7, head, trigger: 'pull_request', runId: RUN, ...over } as never);

describe('the Run request never carries a suite', () => {
    it.each(['pull_request', 'comment', 'run_again'])('leaves the section out, and mints only the Run\'s tokens, on %s even when the recipe declares a suite', async (trigger) => {
        for (const suiteCi of [true, false, null, undefined]) {
            const w = world();
            const req = await build(w, { trigger, env: { ...env, suiteCi } });
            expect(RuntimeRunRequestedSchema.safeParse(req).success).toBe(true);
            expect(req).not.toHaveProperty('suite');
            expect(w.issued).toHaveLength(2);
        }
    });
});
