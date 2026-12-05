import { DIAGNOSIS_HOST_FAILURES } from '@libs/runtime/run/run-diagnosis';

import { HOST_FAILURES } from '../../fleet/fleet-store';
import { diagnosisOf } from './run-diagnosis';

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
