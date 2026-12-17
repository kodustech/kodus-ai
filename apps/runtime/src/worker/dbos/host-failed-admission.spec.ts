import { FakeEnvironmentRuntime } from '@libs/runtime/environment';
import { HOST_FAILURE_WORDS } from '@libs/runtime/run/host-failure-words';

import { shopRunRequest } from '../../e2e/fixtures';
import { SCENARIOS } from '../../fake-cell/scenarios';
import { capacityBlocked } from '../env/hub-environment-runtime';
import { runRuntimeRun } from '../run/run-orchestrator';
import { inMemoryRunDeps } from '../run/testing';
import { blockedEnv, hostFailedBlocked } from './run-engine.service';

// Dev stack 2026-12-17: the fleet failed a Run's demand `account_too_small`; on the durable admission path the worker
// read plain `unavailable` and ended the Run "Runtime admission: unavailable; Run again". The user must read what the
// placement path says for the same failure.
describe('an admission refused because the fleet gave the host up', () => {
    it('is the same host_unavailable blocker the placement path gives', () => {
        expect(hostFailedBlocked('host:account_too_small')).toEqual(capacityBlocked({ refused: 'host_unavailable', pool: 'any', reason: 'account_too_small' }));
        expect(hostFailedBlocked('host:account_too_small')?.blockers[0].message).toBe(HOST_FAILURE_WORDS.account_too_small.said);
        expect(hostFailedBlocked('unavailable')).toBeUndefined();
        expect(hostFailedBlocked('no_capacity')).toBeUndefined();
    });

    it('ends the Run could_not_boot with the diagnosis the placement path gives, and boots nothing', async () => {
        const env = new FakeEnvironmentRuntime(SCENARIOS, () => new Date());
        const sent = jest.spyOn(env, 'acquire');
        const { deps, projection, published } = inMemoryRunDeps({ env: blockedEnv(env, hostFailedBlocked('host:account_too_small')!) });
        const req = shopRunRequest();
        await projection.upsert(req.runId, { attempt: req.attempt, organizationId: req.organizationId, state: 'queued', requestedAt: req.requestedAt });
        const result = await runRuntimeRun(req, deps, { noCapacityWait: true });
        expect(result.state).toBe('could_not_boot');
        expect(sent).not.toHaveBeenCalled();
        const run = (await projection.get(req.runId))!;
        expect(run.reason).toContain('capacity:host_unavailable');
        expect(run.reason).not.toContain('admission');
        const report = (published as Array<{ kind?: string; progress?: unknown; report?: { diagnosis?: { cause: string; fix: string } } }>).filter((p) => p.kind === 'comment' && !p.progress).at(-1)?.report;
        expect(report?.diagnosis).toMatchObject({ cause: 'host_account_too_small', fix: HOST_FAILURE_WORDS.account_too_small.fix });
    });
});
