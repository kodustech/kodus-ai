import type { RuntimeSuiteRequested } from '@libs/runtime/contracts/runtime-commands';
import { RuntimeSuitePublishRequestedSchema, suitePublishKey, type RuntimeSuitePublishRequested } from '@libs/runtime/run';

import { InMemorySuiteRuns } from './testing';
import { SuitePublisher } from './suite-publisher';

// docs/runtime/e2e-suites.md section 10.1: the Runtime asks the product to publish the suite's check, with structured fields
// read from what the run stored: opened when the suite starts, closed with the conclusion and the annotations.

const ORG = 'org-a';
const ID = '0b5c2f6e-6f1d-4c53-9a43-1d1f5f3a9c11';
const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const cmd = (over: Partial<RuntimeSuiteRequested> = {}): RuntimeSuiteRequested => ({ suiteRunId: ID, organizationId: ORG, environmentId: 'env-1', repositoryId: 'repo-1', mode: 'ci', prNumber: 7, prSha: B, mergeBase: A, mainSha: A, requestedAt: '2026-11-23T12:00:00.000Z', key: ID, ...over });

async function world(over: { running?: boolean; classification?: any; results?: any[]; state?: any; selection?: any; mode?: 'run' | 'ci' | 'shadow' } = {}) {
    const runs = new InMemorySuiteRuns();
    const sent: RuntimeSuitePublishRequested[] = [];
    const publisher = new SuitePublisher(runs, { request: async (m) => void sent.push(m) });
    await runs.create({ suiteRunId: ID, organizationId: ORG, environmentId: 'env-1', repositoryId: 'repo-1', mode: over.mode ?? 'ci', prNumber: 7, prSha: B, mergeBase: A, mainSha: A, requestedAt: new Date('2026-11-23T12:00:00.000Z'), ...(over.selection ? { selection: over.selection } : {}) });
    if (over.results) await runs.recordResults(ORG, ID, { phase: 'shard', shard: 0 }, over.results);
    if (over.running) await runs.markRunning(ORG, ID);
    else await runs.finish(ORG, ID, over.state ?? 'failed', new Date('2026-11-23T12:20:00.000Z'), { ...(over.classification ? { classification: over.classification } : {}), baselineSha: A, baseDrift: 2 });
    return { runs, sent, publisher };
}
const failing = { spec: 'a.cy.ts', status: 'failed' as const, durationMs: 5, tests: [{ title: 'works', status: 'failed', attempts: [{ status: 'failed', ms: 5, error: 'boom\n    at Context.eval (a.cy.ts:9:3)' }] }] };
const classification = { tests: [{ spec: 'a.cy.ts', title: 'works', class: 'regression', blocks: true, finding: true, baseDrift: 2 }], massFailure: false, requestTemplateBuild: false };

describe('publishing the suite check', () => {
    it('uses one stable final key for a complete red CI pass and its replay while diagnosis runs', async () => {
        const w = await world({ running: true, results: [failing] });
        for (let i = 0; i < 2; i++)
            expect(
                await w.publisher.testsFailed(cmd(), ['a.cy.ts'], new Map()),
            ).toBe(true);
        for (const m of w.sent) {
            expect(RuntimeSuitePublishRequestedSchema.parse(m)).toMatchObject({
                key: suitePublishKey(ID, 'final'),
                check: { status: 'completed', conclusion: 'failure' },
                report: { state: 'failed', totals: { failed: 1, notRun: 0 } },
            });
        }
        expect(w.sent).toHaveLength(2);
        expect((await w.runs.get(ORG, ID))?.state).toBe('running');
    });

    it('requires a stored failure outside quarantine and still checks the complete plan', async () => {
        const held = new Map([
            ['a.cy.ts', [{ title: 'works', signature: 'boom' }]],
        ]);
        const w = await world({ running: true, results: [failing] });
        expect(await w.publisher.testsFailed(cmd(), ['a.cy.ts'], held)).toBe(false);
        expect(w.sent).toEqual([]);
        const mixed = await world({ running: true, results: [failing, { ...failing, spec: 'active.cy.ts' }] });
        expect(await mixed.publisher.testsFailed(cmd(), ['active.cy.ts'], held)).toBe(false);
        expect(mixed.sent).toEqual([]);
        expect(
            await mixed.publisher.testsFailed(
                cmd(),
                ['a.cy.ts', 'active.cy.ts'],
                held,
            ),
        ).toBe(true);
        expect(mixed.sent.map((m) => m.check)).toEqual([
            { status: 'completed', conclusion: 'failure' },
        ]);
    });
    it('closes the tests-mode check for a new title or error in a quarantined spec', async () => {
        const held = new Map([
            ['a.cy.ts', [{ title: 'works', signature: 'boom' }]],
        ]);
        for (const changed of [
            { ...failing, tests: [...failing.tests, ...failing.tests] },
            { ...failing, tests: [{ ...failing.tests[0], attempts: [
                { status: 'failed', ms: 5, error: 'different assertion' }, ...failing.tests[0].attempts,
            ] }] },
            { ...failing, tests: [{ ...failing.tests[0], title: 'payment' }] },
            {
                ...failing,
                tests: [
                    {
                        ...failing.tests[0],
                        attempts: [
                            {
                                status: 'failed',
                                ms: 5,
                                error: 'payment declined',
                            },
                        ],
                    },
                ],
            },
        ]) {
            const w = await world({ running: true, results: [changed] });
            expect(
                await w.publisher.testsFailed(cmd(), ['a.cy.ts'], held),
            ).toBe(true);
            expect(w.sent[0].check).toEqual({
                status: 'completed',
                conclusion: 'failure',
            });
        }
    });

    it('never closes early with missing, duplicate, invalid or unrelated evidence', async () => {
        const w = await world({ running: true, results: [failing] });
        for (const paths of [
            [],
            ['a.cy.ts', 'b.cy.ts'],
            ['a.cy.ts', 'a.cy.ts'],
            ['b.cy.ts'],
        ]) {
            expect(await w.publisher.testsFailed(cmd(), paths, new Map())).toBe(
                false,
            );
        }
        expect(
            await w.publisher.testsFailed(
                cmd({ mode: 'shadow' }),
                ['a.cy.ts'],
                new Map(),
            ),
        ).toBe(false);
        expect(w.sent).toEqual([]);
        for (const status of ['passed', 'failed', 'infra', 'not_run']) {
            const invalid = await world({
                running: true,
                results: [{ ...failing, status, tests: [] }],
            });
            expect(
                await invalid.publisher.testsFailed(
                    cmd(),
                    ['a.cy.ts'],
                    new Map(),
                ),
            ).toBe(false);
            expect(invalid.sent).toEqual([]);
        }
    });

    it('a shadow run (the whole suite in the background, D14) never publishes: not when it starts, ends or is cancelled', async () => {
        const w = await world({ mode: 'shadow', results: [failing], classification });
        await w.publisher.started(cmd({ mode: 'shadow' }));
        await w.publisher.finished(cmd({ mode: 'shadow' }), { status: 'ran', suiteRunId: ID, state: 'failed', replayed: false }, {});
        await w.publisher.cancelled(cmd({ mode: 'shadow' }));
        expect(w.sent).toEqual([]);
    });

    it('a benchmark (a private CI measurement) never publishes: not when it starts, fails early, ends or is cancelled', async () => {
        const w = await world({ running: true, results: [failing], classification });
        const bench = cmd({ manualCi: true, benchmark: { maxShards: 2, reuseRunner: true } });
        await w.publisher.started(bench);
        expect(await w.publisher.testsFailed(bench, ['a.cy.ts'], new Map())).toBe(false);
        await w.publisher.finished(bench, { status: 'ran', suiteRunId: ID, state: 'failed', replayed: false }, {});
        await w.publisher.cancelled(bench);
        expect(w.sent).toEqual([]);
    });

    it('opens the check when the suite starts: in progress, no conclusion, the key of the running phase', async () => {
        const runs = new InMemorySuiteRuns();
        const sent: RuntimeSuitePublishRequested[] = [];
        await new SuitePublisher(runs, { request: async (m) => void sent.push(m) }).started(cmd());
        expect(sent).toEqual([expect.objectContaining({ suiteRunId: ID, targetId: ID, attempt: 1, key: `${ID}:suite:check:running`, check: { status: 'in_progress' }, report: expect.objectContaining({ state: 'running', mode: 'ci', mainSha: A, prSha: B }) })]);
    });

    it('closes it with what the run stored: the conclusion of its state, the classes, the annotation with the failing line, the baseline and the drift', async () => {
        const w = await world({ results: [failing], classification, selection: { mode: 'full', reason: 'map_missing', total: 1 } });
        await w.publisher.finished(cmd(), { status: 'ran', suiteRunId: ID, state: 'failed', replayed: false }, { cwd: 'apps/dashboard' });
        const [m] = w.sent;
        expect(m).toMatchObject({ key: `${ID}:suite:check`, check: { status: 'completed', conclusion: 'failure' } });
        expect(m.report).toMatchObject({
            state: 'failed', baseline: { sha: A }, baseDrift: 2, selection: { mode: 'full', reason: 'map_missing', total: 1 },
            totals: { failed: 1 }, classes: { regression: 1 }, annotations: [{ path: 'apps/dashboard/a.cy.ts', line: 9, level: 'failure', title: 'works' }],
        });
    });

    it("says, when it opens and when it closes, that the suite ran from the recipe the environment booted", async () => {
        const w = await world({ results: [failing], classification });
        await w.publisher.started(cmd({ suiteSource: 'environment' }));
        await w.publisher.finished(cmd({ suiteSource: 'environment' }), { status: 'ran', suiteRunId: ID, state: 'failed', replayed: false }, {});
        expect(w.sent.map((m) => m.report.source)).toEqual(['environment', 'environment']);
        const plain = await world({ results: [failing], classification });
        await plain.publisher.finished(cmd({ suiteSource: 'repository' }), { status: 'ran', suiteRunId: ID, state: 'failed', replayed: false }, {});
        expect(plain.sent[0].report).not.toHaveProperty('source');
    });

    it('a run that never said how it chose reports the whole suite, with no reason it cannot prove', async () => {
        const w = await world({ results: [{ ...failing, status: 'passed' }], state: 'passed' });
        await w.publisher.finished(cmd(), { status: 'ran', suiteRunId: ID, state: 'passed', replayed: false }, {});
        expect(w.sent[0].report.selection).toEqual({ mode: 'full', total: 1 });
        expect(w.sent[0].check).toEqual({ status: 'completed', conclusion: 'success' });
    });

    it.each(['template_missing', 'no_repository', 'no_specs'] as const)('a run that could not start for the configuration state %s closes neutral, so a required check is not blocked', async (reason) => {
        const w = await world({ state: 'neutral' });
        await w.publisher.finished(cmd(), { status: 'unavailable', suiteRunId: ID, state: 'neutral', reason }, {});
        expect(w.sent[0]).toMatchObject({ check: { status: 'completed', conclusion: 'neutral' }, report: { state: 'neutral', unavailable: reason, neutralReason: 'not_ready' } });
    });

    it.each(['no_host', 'list_failed'] as const)('a run that could not start for the infra fault %s closes as a failure and says why', async (reason) => {
        const w = await world({ state: 'neutral' });
        await w.publisher.finished(cmd(), { status: 'unavailable', suiteRunId: ID, state: 'neutral', reason }, {});
        expect(w.sent[0]).toMatchObject({ check: { status: 'completed', conclusion: 'failure' }, report: { state: 'neutral', unavailable: reason } });
    });

    const unprovenRun = { tests: [{ spec: 'a.cy.ts', title: 'works', class: 'failed_unconfirmed', blocks: false, finding: false, baseDrift: 0 }], massFailure: false, requestTemplateBuild: false };
    const infraRun = { tests: [{ spec: 'a.cy.ts', title: 'works', class: 'unclassified', reason: 'infra', blocks: false, finding: false, baseDrift: 0 }], massFailure: false, requestTemplateBuild: false };

    it('a lenient-gate neutral closes neutral with its reason; an errored run closes as a failure', async () => {
        const lenient = await world({ results: [failing], classification: unprovenRun, state: 'neutral' });
        await lenient.publisher.finished(cmd(), { status: 'ran', suiteRunId: ID, state: 'neutral', replayed: false }, {});
        expect(lenient.sent[0]).toMatchObject({ check: { status: 'completed', conclusion: 'neutral' }, report: { neutralReason: 'lenient_gate' } });
        const errored = await world({ state: 'errored' });
        await errored.publisher.finished(cmd(), { status: 'ran', suiteRunId: ID, state: 'errored', replayed: false }, {});
        expect(errored.sent[0].check).toEqual({ status: 'completed', conclusion: 'failure' });
    });

    it('an empty selection closes neutral as no_specs_reached; a neutral state with no allowed reason closes as a failure', async () => {
        const none = await world({ state: 'neutral', selection: { mode: 'none', total: 4 } });
        await none.publisher.finished(cmd(), { status: 'ran', suiteRunId: ID, state: 'neutral', replayed: false }, {});
        expect(none.sent[0]).toMatchObject({ check: { conclusion: 'neutral' }, report: { neutralReason: 'no_specs_reached' } });
        const bare = await world({ state: 'neutral' });
        await bare.publisher.finished(cmd(), { status: 'ran', suiteRunId: ID, state: 'neutral', replayed: false }, {});
        expect(bare.sent[0].check).toEqual({ status: 'completed', conclusion: 'failure' });
        expect(bare.sent[0].report).not.toHaveProperty('neutralReason');
    });

    it('an infra red that failed the run carries the count, the specs and the error signature in the report', async () => {
        const w = await world({ results: [failing], classification: infraRun, state: 'failed' });
        await w.publisher.finished(cmd(), { status: 'ran', suiteRunId: ID, state: 'failed', replayed: false }, { gate: 'default' });
        expect(w.sent[0]).toMatchObject({ check: { conclusion: 'failure' }, report: { infraFailures: { count: 1, specs: ['a.cy.ts'], errorSignature: 'boom' } } });
    });

    it('publishes nothing for a baseline, which has no PR, and nothing for an environment with no suite', async () => {
        const w = await world();
        await w.publisher.started(cmd({ mode: 'baseline', prNumber: undefined, prSha: undefined, mergeBase: undefined }));
        await w.publisher.finished(cmd({ mode: 'baseline', prNumber: undefined, prSha: undefined, mergeBase: undefined }), { status: 'ran', suiteRunId: ID, state: 'passed', replayed: false }, {});
        await w.publisher.started(cmd());
        w.sent.length = 0;
        await w.publisher.finished(cmd(), { status: 'off', reason: 'no_suite' }, {});
        expect(w.sent).toEqual([]);
    });

    it('names the target the product stored: the Run in Run mode, the suite run otherwise', async () => {
        const w = await world({ results: [failing], classification, mode: 'run' });
        const request = cmd({ mode: 'run', targetId: 'run-77', parentRunAttempt: 5 });
        await w.publisher.started(request);
        await w.publisher.finished(request, { status: 'ran', suiteRunId: ID, state: 'failed', replayed: false }, {});
        expect(w.sent.map(({ targetId, attempt }) => ({ targetId, attempt }))).toEqual([
            { targetId: 'run-77', attempt: 5 },
            { targetId: 'run-77', attempt: 5 },
        ]);
    });
});
