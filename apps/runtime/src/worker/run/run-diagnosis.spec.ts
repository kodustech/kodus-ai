import { shopRunRequest } from '../../e2e/fixtures';
import { LlmUnavailableError } from '../agent/llm-gateway';
import { HmacCanaryVault } from '../canary/canary';
import { deniedHostsBootFailureOf } from '@libs/runtime/run/boot-failure';

import { uncoveredByBoot } from './report';
import { diagnosisOf } from './run-diagnosis';
import { runRuntimeRun } from './run-orchestrator';
import { inMemoryRunDeps } from './testing';

describe('diagnosisOf', () => {
    it('reads the projection: a capacity timeout and its wait', () => {
        const d = diagnosisOf({ timeoutCause: 'capacity', capacityWaitMs: 600_000 } as never, 'timed_out', undefined, '2026-01-01T00:00:00.000Z', '2026-01-01T00:10:00.000Z', undefined);
        expect(d.cause).toBe('capacity_timeout');
        expect(d.phases.queueMs).toBe(600_000);
    });

    it('reads the check the publish step stored: one asking for a code review reads Review as code, as its chip does', () => {
        const check = { conclusion: 'neutral', title: 'No request reaches these changes · review them as code' };
        const d = diagnosisOf({ check, probes: [] } as never, 'partly_tested', 'partly_tested', '2026-01-01T00:00:00.000Z', '2026-01-01T00:10:00.000Z', undefined);
        expect(d.verdict).toBe('Review as code');
    });

    it("counts the projection's compared entry points as the check does: a partly tested Run that compared none reads Nothing tested", () => {
        const at = ['2026-01-01T00:00:00.000Z', '2026-01-01T00:10:00.000Z'] as const;
        const outside = { probes: [{ probeId: 'p1', entryPoint: 'unmapped', verdict: 'not_reproduced', exercised: 'GET /x', reason: 'same' }] };
        expect(diagnosisOf(outside as never, 'partly_tested', 'partly_tested', ...at, undefined).verdict).toBe('Nothing tested');
        const compared = { probes: [{ probeId: 'p1', entryPoint: 'GET /a', verdict: 'not_reproduced', exercised: 'GET /a', reason: 'same' }] };
        expect(diagnosisOf(compared as never, 'partly_tested', 'partly_tested', ...at, undefined).verdict).toBe('Partly tested');
        // A finding compares its entry point too.
        const found = { findings: [{ probeId: 'p2', entryPoint: 'GET /b', verdict: 'finding', exercised: 'GET /b', reason: 'differs' }] };
        expect(diagnosisOf(found as never, 'partly_tested', 'partly_tested', ...at, undefined).verdict).toBe('Partly tested');
    });

    it('names the egress proxy on the projection prBootDenied writes, as the check does: approve the hosts', () => {
        // What run-orchestrator.ts prBootDenied upserts: every behavior entry point uncovered by the boot blocker, and
        // the "approve this host" boot failure with its deniedHosts.
        const hosts = ['registry.npmjs.org', 'api.stripe.com'];
        const bootFailure = deniedHostsBootFailureOf({
            blocker: { kind: 'external_service', signature: 'external_service:egress', message: 'outbound request blocked' },
            hosts,
            at: '2026-01-01T00:05:00.000Z',
            clean: (t) => t,
        });
        const ids = ['GET /orders', 'POST /orders'];
        const projection = { uncoveredEntryPoints: ids, uncovered: uncoveredByBoot(ids, { kind: bootFailure.kind }), bootFailure, probes: [] };
        const at = ['2026-01-01T00:00:00.000Z', '2026-01-01T00:10:00.000Z'] as const;
        const d = diagnosisOf(projection as never, 'partly_tested', 'partly_tested', ...at, undefined);
        expect(d.cause).toBe('pr_egress_denied');
        expect(d.causeText).toContain('registry.npmjs.org, api.stripe.com');
        expect(d.fix).toContain('Approve those hosts');
        // Never on a regression, as the report's prEgressDenied.
        expect(diagnosisOf(projection as never, 'regression', 'regression', ...at, undefined).cause).not.toBe('pr_egress_denied');
    });

    it('reads a host failure from the projection boot failure', () => {
        const d = diagnosisOf({ bootFailure: { signature: 'host_unavailable', title: 't', errorLine: 'could not be started (cell_crashloop); run it again' } } as never, 'could_not_boot', undefined, '2026-01-01T00:00:00.000Z', '2026-01-01T00:01:00.000Z', undefined);
        expect(d.cause).toBe('host_cell_crashloop');
    });
});

describe('a published Run', () => {
    it('logs one run.diagnosis line and carries the same diagnosis on its report', async () => {
        const h = inMemoryRunDeps({ canaries: new HmacCanaryVault() });
        const logged: Array<{ msg?: string; cause?: string }> = [];
        h.deps.log = { info: (o: { msg?: string }) => logged.push(o), warn: () => undefined, error: () => undefined } as never;
        await runRuntimeRun(shopRunRequest(), h.deps);
        const lines = logged.filter((o) => o.msg === 'run.diagnosis');
        const report = (h.published as Array<{ kind?: string; progress?: unknown; report?: { diagnosis?: { cause: string } } }>).filter((p) => p.kind === 'comment' && !p.progress).at(-1)?.report;
        expect(lines).toHaveLength(1);
        expect(report?.diagnosis?.cause).toBe(lines[0].cause);
    });

    // QA, 2026-12: two Runs ended "llm unavailable" and nothing outside the database said which call failed or how.
    it('an errored Run logs the reason it ended with on its run.diagnosis line; causeText keeps only the closed cause', async () => {
        const h = inMemoryRunDeps({ canaries: new HmacCanaryVault() });
        const logged: Array<{ msg?: string; causeText?: string; reason?: string }> = [];
        h.deps.log = { info: (o: { msg?: string }) => logged.push(o), warn: () => undefined, error: () => undefined } as never;
        jest.spyOn(h.llm, 'complete').mockRejectedValue(new LlmUnavailableError('the test planner was refused before it reached the product (HTTP 403)'));
        expect((await runRuntimeRun(shopRunRequest(), h.deps)).state).toBe('errored');
        const line = logged.find((o) => o.msg === 'run.diagnosis')!;
        expect(line.reason).toBe('LLM unavailable: the test planner was refused before it reached the product (HTTP 403)');
        expect(line.causeText).toBe('the Run stopped on an internal error (llm unavailable)');
    });

    it('a Run that did not error logs no reason', async () => {
        const h = inMemoryRunDeps({ canaries: new HmacCanaryVault() });
        const logged: Array<{ msg?: string; reason?: string }> = [];
        h.deps.log = { info: (o: { msg?: string }) => logged.push(o), warn: () => undefined, error: () => undefined } as never;
        await runRuntimeRun(shopRunRequest(), h.deps);
        expect(logged.find((o) => o.msg === 'run.diagnosis')).not.toHaveProperty('reason');
    });
});
