import { DIAGNOSIS_HOST_FAILURES } from '@libs/runtime/run/run-diagnosis';

import { HOST_FAILURES } from '../../fleet/fleet-store';
import { shopRunRequest } from '../../e2e/fixtures';
import { HmacCanaryVault } from '../canary/canary';
import { diagnosisOf } from './run-diagnosis';
import { runRuntimeRun } from './run-orchestrator';
import { inMemoryRunDeps } from './testing';

describe('diagnosisOf', () => {
    it('names every reason the fleet gives up on a host', () => {
        expect([...DIAGNOSIS_HOST_FAILURES].sort()).toEqual([...HOST_FAILURES].sort());
    });

    it('reads the projection: a capacity timeout and its wait', () => {
        const d = diagnosisOf({ timeoutCause: 'capacity', capacityWaitMs: 600_000 } as never, 'timed_out', undefined, '2026-01-01T00:00:00.000Z', '2026-01-01T00:10:00.000Z', undefined);
        expect(d.cause).toBe('capacity_timeout');
        expect(d.phases.queueMs).toBe(600_000);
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
});
