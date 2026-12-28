import { FakeEnvironmentRuntime } from '@libs/runtime/environment';

import { shopRunRequest } from '../../e2e/fixtures';
import { SCENARIOS } from '../../fake-cell/scenarios';
import { configureDegrade } from '../../shared/observability/degrade';
import { inMemoryRunDeps } from './testing';
import { runRuntimeRun } from './run-orchestrator';

// Best-effort reads of the Run's critical path (the acquire's progress, a restored claim's hard expiry) used to
// swallow their failure. They are still best effort: the Run goes on as before, but each failure is counted.

const counted: string[] = [];
beforeEach(() => {
    counted.length = 0;
    configureDegrade({ log: { write: () => undefined }, metrics: { recordDegraded: (f) => void counted.push(f), recordDegradeSinkFailed: () => undefined } });
});
afterEach(() => configureDegrade(undefined));

describe('Run orchestration degrade', () => {
    it('a progress read and a hard-expiry read that fail are counted and the Run still finishes', async () => {
        const env = new FakeEnvironmentRuntime(SCENARIOS, () => new Date());
        Object.assign(env, {
            progress: async () => {
                throw new Error('hub progress unreachable');
            },
        });
        const h = inMemoryRunDeps({ env });
        h.deps.claims.hardExpiryOf = async () => {
            throw new Error('claims store down');
        };
        const req = shopRunRequest();
        await h.projection.upsert(req.runId, { state: 'queued', organizationId: req.organizationId, requestedAt: req.requestedAt });
        const out = await runRuntimeRun(req, h.deps);
        expect(out).toBeDefined();
        expect(counted).toContain('acquire_progress');
        expect(counted).toContain('claim_hard_expiry_read');
        expect(new Set(counted)).toEqual(new Set(['acquire_progress', 'claim_hard_expiry_read']));
    });
});
