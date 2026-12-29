import { FakeEnvironmentRuntime } from '@libs/runtime/environment';

import { SCENARIOS } from '../../fake-cell/scenarios';
import { shopRunRequest } from '../../e2e/fixtures';
import { runRuntimeRun } from './run-orchestrator';
import { exitedNoteOf } from './unreachable';
import { inMemoryRunDeps } from './testing';

// A side whose app never answers after its resets (a heavy app that dies and stays down): the Run stops after two
// unanswered rounds of that side, partly tested, no finding, the side and the service's exit named. Never a PR regression.

const exited = { name: 'web', state: 'exited', exitCode: 137, logTail: ['Killed'] };

async function runWithDeadSide(dead: 'base' | 'pr' | 'both' | undefined) {
    const fake = new FakeEnvironmentRuntime(SCENARIOS, () => new Date());
    const h = inMemoryRunDeps({ env: fake });
    // The warm-up waits between tries are not the behavior under test.
    h.deps.sleep = async () => undefined;
    const req = shopRunRequest();
    const sideOf = new Map<string, string>();
    const acquire = h.deps.env.acquire.bind(h.deps.env);
    jest.spyOn(h.deps.env, 'acquire').mockImplementation(async (request) => {
        const result = await acquire(request);
        if ('claimId' in result) sideOf.set(result.claimId, request.ref.side);
        return result;
    });
    const probe = h.deps.env.probe.bind(h.deps.env);
    const probes = jest.spyOn(h.deps.env, 'probe').mockImplementation(async (claimId, p, stepId, ...rest) =>
        dead && (dead === 'both' || sideOf.get(claimId) === dead) ? { code: 'vm_unhealthy' as const, stepId: stepId ?? 'x', vmHealth: 'unreachable' as const, services: [exited] } : probe(claimId, p, stepId, ...rest),
    );
    await h.projection.upsert(req.runId, { attempt: req.attempt, organizationId: req.organizationId, state: 'queued', requestedAt: req.requestedAt } as any);
    const result = await runRuntimeRun(req, h.deps);
    return { result, run: (await h.projection.get(req.runId))!, probes, sideOf };
}

describe('a side that never answers after its reset ends the Run early', () => {
    it.each([
        ['base', "main's app did not answer again after its reset"],
        ['both', "neither the PR's app nor main's app answered again after its reset"],
    ] as const)('%s unreachable: partly tested, no finding, the side and the service exit named', async (dead, text) => {
        const { result, run } = await runWithDeadSide(dead);
        expect(result.state).toBe('partly_tested');
        expect(run.findings ?? []).toEqual([]);
        expect(run.reason).toContain(text);
        expect(run.reason).toContain('not attributed to the PR');
        expect(run.reason).toContain('web exited with code 137');
        expect(run.uncovered?.length ?? 0).toBeGreaterThan(0);
        expect(run.uncovered!.every((u) => u.reason === 'not_reached')).toBe(true);
    });

    // run-path.md: a PR lost in every round while the base is healthy goes to the gate (pr_destabilizes_machine), with no cutoff.
    // The verdict is the one the Run had before the cutoff existed: the gate's finding is held as unproven (a service's exit is on record
    // in this fake, but an exit never makes a lost machine decisive), the same two probe verdicts and the same uncovered.
    it('a PR unreachable while the base answers is not cut off: every probe is played and the gate decides', async () => {
        const { run } = await runWithDeadSide('pr');
        expect(run.reason ?? '').not.toContain('did not answer again');
        expect((run as any).probes.map((p: any) => p.reason)).toEqual(['unproven: pr app_exited', 'unproven: pr app_exited']);
        expect(run.uncovered!.every((u) => u.reason === 'no_probe')).toBe(true);
    });

    it('a side that answers keeps the normal path', async () => {
        const { result, run } = await runWithDeadSide(undefined);
        expect(result.state).toBe('regression');
        expect(run.reason ?? '').not.toContain('did not answer again');
    });
});

describe('exitedNoteOf', () => {
    const lost = (side: 'base' | 'pr', over: Record<string, unknown>) => ({ side, afterReset: true, exited: { name: 'web', exitCode: 137, logTail: ['Killed'] }, ...over }) as any;

    it("names each side's service with its exit code, the PR first, from the last round that recorded one", () => {
        const steps = [lost('pr', { exited: { name: 'web', exitCode: 1, logTail: [] } }), lost('pr', {}), lost('base', { exited: { name: 'api', exitCode: 2, logTail: [] } })];
        expect(exitedNoteOf(steps)).toBe("the PR's web exited with code 137 after its reset; main's api exited with code 2 after its reset");
    });

    it('is undefined when no round recorded an exit, or the exit was not after a reset', () => {
        expect(exitedNoteOf([lost('pr', { exited: undefined })])).toBeUndefined();
        expect(exitedNoteOf([lost('pr', { afterReset: false })])).toBeUndefined();
    });
});
