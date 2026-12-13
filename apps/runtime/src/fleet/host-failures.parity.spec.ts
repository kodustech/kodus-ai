import { DIAGNOSIS_HOST_FAILURES } from '@libs/runtime/run/run-diagnosis';

import { HOST_FAILURES } from './fleet-store';

// Lives under src/fleet: the worker's diagnosis may not import the fleet (module-resolution.spec.ts), but the fleet may import libs/.
describe('host failures', () => {
    it('the diagnosis names every reason the fleet gives up on a host', () => {
        expect([...DIAGNOSIS_HOST_FAILURES].sort()).toEqual([...HOST_FAILURES].sort());
    });
});
