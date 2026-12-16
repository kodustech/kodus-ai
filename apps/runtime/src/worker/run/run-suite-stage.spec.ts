import { FakeEnvironmentRuntime, type FakeEnvironment } from '@libs/runtime/environment';
import { sealSecret, type RuntimeRunRequested, type SuiteStageResult } from '@libs/runtime/run';
import type { Classification, ClassifiedTest } from '@libs/runtime/suite';

import { shopRunRequest } from '../../e2e/fixtures';
import { SCENARIOS } from '../../fake-cell/scenarios';
import { devSealKey } from '../../testing/dev-seal-key';
import type { SuiteStage } from './ports';
import { runRuntimeRun } from './run-orchestrator';
import { inMemoryRunDeps } from './testing';

// docs/runtime/e2e-suites.md: a Proof Run runs only the agent. Proof Flows (the e2e suite) has its own lifecycle (CI mode, or
// `@kody proof --all`) and is never started or stopped by a Run, even when an older request still carries a suite section.

type Answers = NonNullable<FakeEnvironment['probes']>[string];
const json = (status: number, body: string) => () => ({ http: { status, headers: {}, body } });
const same: Answers = { base: json(200, '{"ok":true}'), pr: json(200, '{"ok":true}') };

/** The shop where every probe agrees on both sides: without the suite the Run is no_regressions. */
const shop = () =>
    new FakeEnvironmentRuntime({ ...SCENARIOS, shop: { ...SCENARIOS.shop, probes: { 'orders-empty-cart': same, 'orders-list': SCENARIOS.shop.probes!['orders-list'] } } }, () => new Date());

const test = (spec: string, cls: ClassifiedTest['class']): ClassifiedTest => ({ spec, title: `${spec} works`, class: cls, blocks: cls === 'regression', finding: cls === 'regression', baseDrift: 0, prSignature: 'expected <n> got <n>' });
const classification = (...tests: ClassifiedTest[]): Classification => ({ tests, massFailure: false, requestTemplateBuild: false });

const withSuite = (req: RuntimeRunRequested): RuntimeRunRequested => ({ ...req, suite: { mainSha: 'c'.repeat(40), repoToken: sealSecret('ghs_s0', devSealKey(), req.runId), moreRepoTokens: [sealSecret('ghs_s1', devSealKey(), req.runId)], changedFiles: ['src/a.ts'] } });

async function run(stage: SuiteStage | undefined, opts: { suite?: boolean; cancellationSignal?: () => AbortSignal | undefined; sleep?: (ms: number) => Promise<void> } = {}) {
    const h = inMemoryRunDeps({ env: shop() });
    if (stage) h.deps.suite = stage;
    if (opts.sleep) h.deps.sleep = opts.sleep;
    if (opts.cancellationSignal) h.deps.cancellationSignal = opts.cancellationSignal;
    const base = shopRunRequest();
    const req = opts.suite === false ? base : withSuite(base);
    await h.projection.upsert(req.runId, { attempt: req.attempt, correlationId: req.correlationId, organizationId: req.organizationId, teamId: req.teamId, repositoryId: req.repository.id, repositoryName: req.repository.name, prNumber: req.pullRequest.number, headSha: req.pullRequest.headSha, baseSha: req.pullRequest.baseSha, environmentId: req.environment.environmentId, imageId: req.environment.imageId, state: 'queued', requestedAt: req.requestedAt });
    const result = await runRuntimeRun(req, h.deps);
    const projection = (await h.projection.get(req.runId))!;
    const check = h.published.find((p) => p.kind === 'check' && p.check?.status === 'completed');
    return { result, projection, check, req, h };
}
const stageOf = (outcome: SuiteStageResult | (() => never)): SuiteStage & { calls: unknown[] } => {
    const calls: unknown[] = [];
    return { calls, run: async (req, step, opts) => (calls.push({ runId: req.runId, step, ...(opts ? { opts } : {}) }), typeof outcome === 'function' ? outcome() : outcome) };
};

describe('a Proof Run never starts a suite', () => {
    it('a request that carries a suite section runs no suite stage, and the Run is what its probes say', async () => {
        const stage = stageOf({ status: 'ran', state: 'failed', classification: classification(test('a.cy.ts', 'regression')) });
        const { result, check } = await run(stage);
        expect(stage.calls).toEqual([]);
        expect(result.state).toBe('no_regressions');
        expect(check).toBeDefined();
    });

    it('without a suite section the Run is the same', async () => {
        const stage = stageOf({ status: 'ran', state: 'passed' });
        const { result } = await run(stage, { suite: false });
        expect(stage.calls).toEqual([]);
        expect(result.state).toBe('no_regressions');
    });
});
