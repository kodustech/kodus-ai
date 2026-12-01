import { FakeEnvironmentRuntime } from '@libs/runtime/environment';

import { SCENARIOS } from '../../fake-cell/scenarios';
import { shopRunRequest } from '../../e2e/fixtures';
import { runRuntimeRun } from './run-orchestrator';
import { inMemoryRunDeps } from './testing';

// A side whose app never answers after its resets (a heavy app that dies and stays down): the Run stops after two
// unanswered rounds of that side, partly tested, no finding, the side and the service's exit named. Never a PR regression.

const exited = { name: 'web', state: 'exited', exitCode: 137, logTail: ['Killed'] };

async function runWithDeadSide(dead: 'base' | 'pr' | undefined) {
    const fake = new FakeEnvironmentRuntime(SCENARIOS, () => new Date());
    const h = inMemoryRunDeps({ env: fake });
    const req = shopRunRequest();
    const sideOf = new Map<string, 'base' | 'pr'>();
    const acquire = h.deps.env.acquire.bind(h.deps.env);
    jest.spyOn(h.deps.env, 'acquire').mockImplementation(async (request) => {
        const result = await acquire(request);
        if (!('status' in result)) sideOf.set(result.claimId, request.ref.side);
        return result;
    });
    const probe = h.deps.env.probe.bind(h.deps.env);
    const probes = jest.spyOn(h.deps.env, 'probe').mockImplementation(async (claimId, p, stepId, ...rest) =>
        dead && sideOf.get(claimId) === dead ? { code: 'vm_unhealthy' as const, stepId: stepId ?? 'x', vmHealth: 'unreachable' as const, services: [exited] } : probe(claimId, p, stepId, ...rest),
    );
    await h.projection.upsert(req.runId, { attempt: req.attempt, organizationId: req.organizationId, state: 'queued', requestedAt: req.requestedAt } as any);
    const result = await runRuntimeRun(req, h.deps);
    return { result, run: (await h.projection.get(req.runId))!, probes, sideOf };
}

describe('a side that never answers after its reset ends the Run early', () => {
    it.each(['pr', 'base'] as const)('the %s side: partly tested, no finding, the side and the service exit named', async (dead) => {
        const { result, run, probes, sideOf } = await runWithDeadSide(dead);
        expect(result.state).toBe('partly_tested');
        expect(run.findings ?? []).toEqual([]);
        expect(run.reason).toContain(dead === 'pr' ? "the PR's app did not answer again after its reset" : "main's app did not answer again after its reset");
        expect(run.reason).toContain('not attributed to the PR');
        expect(run.reason).toContain('web exited with code 137');
        expect(run.uncovered?.length ?? 0).toBeGreaterThan(0);
        expect(run.uncovered!.every((u) => u.reason === 'not_reached')).toBe(true);
        // Two rounds of the dead side, and no more.
        const deadCalls = probes.mock.calls.filter(([claimId]) => sideOf.get(claimId) === dead);
        expect(deadCalls.length).toBeLessThanOrEqual(2 * 4);
    });

    it('a side that answers keeps the normal path', async () => {
        const { result, run } = await runWithDeadSide(undefined);
        expect(result.state).toBe('regression');
        expect(run.reason ?? '').not.toContain('did not answer again');
    });
});
