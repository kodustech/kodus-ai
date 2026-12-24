import { shopRunRequest } from '../../e2e/fixtures';
import { inMemoryRunDeps } from './testing';
import { runRuntimeRun } from './run-orchestrator';

// What the Run's report says about the plan, in the projection's `report`.

describe('the plan in the Run report', () => {
    it('says what the planner planned: its version, each planned probe and the exploration without its output head', async () => {
        const { deps, projection } = inMemoryRunDeps();
        const req = shopRunRequest();
        await projection.upsert(req.runId, { attempt: req.attempt, organizationId: req.organizationId, state: 'queued', requestedAt: req.requestedAt });
        await runRuntimeRun(req, deps);
        const run = (await projection.get(req.runId))!;
        expect(run.plan).toBeDefined();
        expect(run.plan!.probes.length).toBe(run.probes!.length);
        expect(run.plan!.probes.map((p) => p.id).sort()).toEqual(run.probes!.map((p) => p.probeId).sort());
        expect(run.plan!.plannerVersion).toBeTruthy();
        expect(JSON.stringify(run.plan).length).toBeLessThan(8_000);
        // `exploration` stays what ran and how it ended.
        for (const c of run.exploration ?? []) expect(c).not.toHaveProperty('outputHead');
    });
});
