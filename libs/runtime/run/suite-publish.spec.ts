import { buildSuiteReport, type SuiteReport } from '@libs/runtime/suite';

import { RUNTIME_PUBLISH_ROUTING_KEY } from './run-messages';
import { RuntimeSuitePublishRequestedSchema, SUITE_PUBLISH_EVENT, suitePublishEnvelope, suitePublishKey } from './suite-publish';

const ID = '0b5c2f6e-6f1d-4c53-9a43-1d1f5f3a9c11';
const report: SuiteReport = {
    state: 'failed',
    mode: 'ci',
    mainSha: 'a'.repeat(40),
    prSha: 'b'.repeat(40),
    selection: { mode: 'full', reason: 'map_missing', total: 12 },
    totals: { passed: 10, failed: 1, skipped: 0, notRun: 1 },
    classes: { regression: 1, preExisting: 0, flaky: 0, unclassified: 0, infra: 0 },
    annotations: [{ path: 'cypress/e2e/a.cy.ts', line: 12, level: 'failure', title: 'works', message: 'expected 3' }],
    annotationsOmitted: 0,
    requestedAt: '2026-11-23T12:00:00.000Z',
};
const msg = (over: Record<string, unknown> = {}) => ({
    suiteRunId: ID,
    targetId: ID,
    attempt: 1,
    key: suitePublishKey(ID, 'final'),
    correlationId: `suite-${ID}`,
    check: { status: 'completed', conclusion: 'failure' },
    report,
    ...over,
});

describe('the suite publication the Runtime asks of the product', () => {
    it('has one key per phase of the suite run, the final one without a suffix', () => {
        expect(suitePublishKey(ID, 'final')).toBe(`${ID}:suite:check`);
        expect(suitePublishKey(ID, 'running')).toBe(`${ID}:suite:check:running`);
    });

    it('is structured fields only: a report, a check state, and nothing that names a target', () => {
        expect(RuntimeSuitePublishRequestedSchema.safeParse(msg()).success).toBe(true);
        expect(RuntimeSuitePublishRequestedSchema.safeParse(msg({ report: { ...report, neutralReason: 'lenient_gate', infraFailures: { count: 2, specs: ['a.cy.ts'], errorSignature: 'x' } } })).success).toBe(true);
        expect(RuntimeSuitePublishRequestedSchema.safeParse(msg({ report: { ...report, baseDrift: 3, selection: { ...report.selection, reachUnknown: 'map_missing' } } })).success).toBe(true);
        for (const bad of [{ comment: { body: 'hi' } }, { check: { status: 'completed' } }, { report: { ...report, selection: { mode: 'full', reason: 'free text', total: 1 } } }, { report: { ...report, selection: { ...report.selection, reachUnknown: 'free text' } } }, { report: { ...report, annotations: [{ ...report.annotations[0], level: 'info' }] } }, { report: { ...report, annotations: [{ ...report.annotations[0], line: 0 }] } }]) {
            expect(RuntimeSuitePublishRequestedSchema.safeParse(msg(bad)).success).toBe(false);
        }
    });

    it('carries the specs no shard ran, with the cause when the engine knew it, and refuses a cause that is not one', () => {
        expect(RuntimeSuitePublishRequestedSchema.safeParse(msg({ report: { ...report, notRun: { count: 74 } } })).success).toBe(true);
        expect(RuntimeSuitePublishRequestedSchema.safeParse(msg({ report: { ...report, notRun: { count: 3, cause: 'builder_ended' } } })).success).toBe(true);
        expect(RuntimeSuitePublishRequestedSchema.safeParse(msg({ report: { ...report, notRun: { count: 3, cause: 'free text' } } })).success).toBe(false);
    });

    // Behavior: a PR-selected run's report says what chose the specs; a coverage-selected one's per-file reach stays on the page, off the check.
    it('accepts the report of a run the PR selection or the coverage map selected', () => {
        const built = (selection: SuiteReport['selection']) =>
            buildSuiteReport({ run: { state: 'passed', mode: 'ci', mainSha: 'a'.repeat(40), prSha: 'b'.repeat(40), requestedAt: '2026-11-30T21:53:38.000Z' }, results: [], selection });
        const pr = built({ mode: 'selected', selected: 2, total: 9, by: 'pr_selection', always: '@tier critical', areas: ['billing'] });
        expect(pr.selection).toEqual({ mode: 'selected', selected: 2, total: 9, by: 'pr_selection', always: '@tier critical', areas: ['billing'] });
        expect(RuntimeSuitePublishRequestedSchema.safeParse(msg({ check: { status: 'completed', conclusion: 'success' }, report: pr })).success).toBe(true);
        const map = built({ mode: 'selected', selected: 1, total: 9, reachedBy: { 'src/a.ts': ['a.cy.ts'] } });
        expect(map.selection).not.toHaveProperty('reachedBy');
        expect(RuntimeSuitePublishRequestedSchema.safeParse(msg({ check: { status: 'completed', conclusion: 'success' }, report: map })).success).toBe(true);
    });

    it('accepts the report the builder makes of a run whose specs never ran', () => {
        const built = buildSuiteReport({
            run: { state: 'neutral', mode: 'run', mainSha: 'a'.repeat(40), prSha: 'b'.repeat(40), requestedAt: '2026-11-30T21:53:38.000Z', finishedAt: '2026-11-30T22:33:48.000Z' },
            results: [],
            classification: { tests: [{ spec: 'cypress/e2e/a.cy.ts', title: '', class: 'unclassified', blocks: false, finding: false, reason: 'not_run', baseDrift: 0 }], massFailure: false, requestTemplateBuild: false },
            selection: { mode: 'full', reason: 'map_missing', total: 1 },
        });
        expect(built.notRun?.count).toBe(1);
        expect(RuntimeSuitePublishRequestedSchema.safeParse(msg({ check: { status: 'completed', conclusion: 'neutral' }, report: built })).success).toBe(true);
    });

    it('accepts the report of a run whose specs did not all run, with the diagnosis that says why', () => {
        const diagnosis = { specsTotal: 2, specsRan: 1, hostWaitMs: 1200, shardCapMs: 600000, noHost: { code: 'host_wait_timeout', detail: 'no host in 10 minutes' } };
        const built = buildSuiteReport({
            run: { state: 'neutral', mode: 'run', mainSha: 'a'.repeat(40), prSha: 'b'.repeat(40), requestedAt: '2026-11-30T21:53:38.000Z', finishedAt: '2026-11-30T22:33:48.000Z' },
            results: [],
            classification: { tests: [{ spec: 'cypress/e2e/a.cy.ts', title: '', class: 'unclassified', blocks: false, finding: false, reason: 'not_run', baseDrift: 0 }], massFailure: false, requestTemplateBuild: false, diagnosis },
            selection: { mode: 'full', reason: 'map_missing', total: 2 },
        });
        expect(built.diagnosis).toEqual(diagnosis);
        expect(RuntimeSuitePublishRequestedSchema.safeParse(msg({ check: { status: 'completed', conclusion: 'neutral' }, report: built })).success).toBe(true);
        expect(RuntimeSuitePublishRequestedSchema.safeParse(msg({ report: { ...report, diagnosis: { ...diagnosis, extra: 1 } } })).success).toBe(false);

        // A refused claim's signature names a service and can be long: the builder clips it, so the publish still parses.
        const long = buildSuiteReport({
            run: { state: 'neutral', mode: 'run', mainSha: 'a'.repeat(40), prSha: 'b'.repeat(40), requestedAt: '2026-11-30T21:53:38.000Z' },
            results: [],
            classification: { tests: [], massFailure: false, requestTemplateBuild: false, diagnosis: { specsTotal: 1, specsRan: 0, hostWaitMs: 3_600_000, noHost: { code: `claim_refused:${'x'.repeat(2000)}`, detail: 'y'.repeat(2000) } } },
            selection: { mode: 'full', reason: 'map_missing', total: 1 },
        });
        expect(RuntimeSuitePublishRequestedSchema.safeParse(msg({ report: long })).success).toBe(true);
    });

    it('an open check carries no conclusion, and a completed one carries one', () => {
        expect(RuntimeSuitePublishRequestedSchema.safeParse(msg({ check: { status: 'in_progress' } })).success).toBe(true);
        expect(RuntimeSuitePublishRequestedSchema.safeParse(msg({ check: { status: 'in_progress', conclusion: 'success' } })).success).toBe(false);
    });

    it('travels in the publish envelope, under its own event name and the publish routing key', () => {
        const e = suitePublishEnvelope(RuntimeSuitePublishRequestedSchema.parse(msg()));
        expect(e.routingKey).toBe(RUNTIME_PUBLISH_ROUTING_KEY);
        expect(e.envelope).toMatchObject({ event_name: SUITE_PUBLISH_EVENT, messageId: suitePublishKey(ID, 'final') });
        expect((e.envelope.payload as Record<string, unknown>).workflowType).toBe('RUNTIME_PUBLISH');
    });
});
