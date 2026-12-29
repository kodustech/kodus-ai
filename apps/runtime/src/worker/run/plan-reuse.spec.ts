import type { RuntimeRunProjection } from '@libs/runtime/run';

import { planReuseKey, StepPastPlans } from './plan-reuse';

// The same head run again gets the plan its earlier Run accepted (planner-eval.md fix 1, P1).

const key = planReuseKey({ headSha: 'h', baseSha: 'b', environmentId: 'e', entryPoints: ['GET /a'], targets: [{ service: 'app', port: 3000 }], plannerVersion: 'v1' });
const run = (runId: string, over: Partial<RuntimeRunProjection> = {}) =>
    ({ runId, headSha: 'h', baseSha: 'b', environmentId: 'e', verdictState: 'no_regressions', requestedAt: '2026-11-13T01:00:00Z', ...over }) as RuntimeRunProjection;
const accepted = (over: Record<string, unknown> = {}) => ({ probes: [{ entryPoint: 'GET /a' }], tests: [], claims: [], rejected: [], cannotProve: [], explored: 0, reuseKey: key, ...over });
const q = { organizationId: 'o', repositoryId: 'r', prNumber: 1, runId: 'now', headSha: 'h', baseSha: 'b', environmentId: 'e', key };

describe('planReuseKey', () => {
    it('changes with anything the plan was made from: the planner version, the head, the entry points', () => {
        expect(planReuseKey({ headSha: 'h', baseSha: 'b', environmentId: 'e', entryPoints: ['GET /a'], targets: [{ service: 'app', port: 3000 }], plannerVersion: 'v2' })).not.toBe(key);
        expect(planReuseKey({ headSha: 'h2', baseSha: 'b', environmentId: 'e', entryPoints: ['GET /a'], targets: [{ service: 'app', port: 3000 }], plannerVersion: 'v1' })).not.toBe(key);
        expect(planReuseKey({ headSha: 'h', baseSha: 'b', environmentId: 'e', entryPoints: ['GET /b'], targets: [{ service: 'app', port: 3000 }], plannerVersion: 'v1' })).not.toBe(key);
    });

    it('changes when the app holds a secret: a plan made without a browser does not outlive the secret, nor the other way round', () => {
        const q = { headSha: 'h', baseSha: 'b', environmentId: 'e', entryPoints: ['GET /a'], targets: [{ service: 'app', port: 3000 }], plannerVersion: 'v1' };
        expect(planReuseKey({ ...q, holdsAppSecret: true })).not.toBe(key);
        expect(planReuseKey({ ...q, holdsAppSecret: false })).toBe(key);
    });

    it('changes with the environment\'s test accounts the planner is told, and keeps its stored value with none', () => {
        const base = { headSha: 'h', baseSha: 'b', environmentId: 'e', entryPoints: ['GET /a'], targets: [{ service: 'app', port: 3000 }], plannerVersion: 'v1' };
        expect(planReuseKey({ ...base, accounts: { roles: [], logins: [] } })).toBe(key);
        const admin = planReuseKey({ ...base, accounts: { roles: [], logins: ['admin'] } });
        expect(admin).not.toBe(key);
        expect(planReuseKey({ ...base, accounts: { roles: [], logins: ['admin', 'editor'] } })).not.toBe(admin);
        expect(planReuseKey({ ...base, accounts: { roles: [['api', 'app', 'Authorization', 'Bearer']], logins: ['admin'] } })).not.toBe(admin);
    });
    it('changes with the recipe: a role or a note added to it reaches the planner', () => {
        const withRecipe = (recipe: string) => planReuseKey({ headSha: 'h', baseSha: 'b', environmentId: 'e', entryPoints: ['GET /a'], targets: [{ service: 'app', port: 3000 }], plannerVersion: 'v1', recipe });
        expect(withRecipe('version: 1\n')).not.toBe(key);
        expect(withRecipe('version: 1\nroles:\n  admin: { header: X-Admin, service: app, env: ADMIN }\n')).not.toBe(withRecipe('version: 1\n'));
        expect(withRecipe('version: 1\n')).toBe(withRecipe('version: 1\n'));
    });
    it("changes with the author's words: an edited description on the same head is another question", () => {
        const said = (description: string) => planReuseKey({ headSha: 'h', baseSha: 'b', environmentId: 'e', entryPoints: ['GET /a'], targets: [{ service: 'app', port: 3000 }], plannerVersion: 'v1', pullRequest: { title: 't', description } });
        expect(said('one')).not.toBe(key);
        expect(said('two')).not.toBe(said('one'));
        expect(said('one')).toBe(said('one'));
    });
});

describe('StepPastPlans', () => {
    it("takes the newest earlier Run's accepted plan of the same head and base, from the step it planned in", async () => {
        const steps: Record<string, Array<{ name: string; output: unknown }>> = {
            older: [{ name: 'agent:plan', output: accepted({ cannotProve: ['x: y'] }) }],
            newer: [{ name: 'agent:plan:early', output: { json: { kind: 'planned', plan: accepted() } } }],
        };
        const past = new StepPastPlans({ list: async () => [run('older'), run('newer', { requestedAt: '2026-11-13T02:00:00Z' }), run('now')] }, async (id) => steps[id]);
        expect(await past.find(q)).toEqual({ runId: 'newer', plan: accepted() });
    });

    it('never a plan the checks refused, one made for another key, a Run of another head or one that ended without a verdict', async () => {
        const steps: Record<string, Array<{ name: string; output: unknown }>> = {
            refused: [{ name: 'agent:plan', output: accepted({ rejected: [{ reason: 'probe x: duplicate id' }] }) }],
            otherKey: [{ name: 'agent:plan', output: accepted({ reuseKey: 'old' }) }],
            otherHead: [{ name: 'agent:plan', output: accepted() }],
            errored: [{ name: 'agent:plan', output: accepted() }],
        };
        const past = new StepPastPlans(
            { list: async () => [run('refused'), run('otherKey'), run('otherHead', { headSha: 'h2' }), run('errored', { verdictState: undefined, state: 'errored' })] },
            async (id) => steps[id],
        );
        expect(await past.find(q)).toBeUndefined();
    });

    // dev, 2026-11-29: a Run whose PR timed out reached a verdict from the boot with its early plan unused (one probe of
    // an invalid request); the next Run took that plan and reported the changed route untested, and the Run after it
    // would have taken it again from that one.
    it('never a plan its Run did not replay, nor one that left a changed entry point without a probe', async () => {
        const steps: Record<string, Array<{ name: string; output: unknown }>> = {
            unused: [{ name: 'agent:plan:early', output: { json: { kind: 'planned', plan: accepted() } } }],
            gap: [{ name: 'agent:plan', output: accepted() }],
            covered: [{ name: 'agent:plan', output: accepted({ cannotProve: ['x: y'] }) }],
        };
        const list = async () => [
            run('unused', { verdictState: 'regression', unusedPlan: { inputTokens: 1, outputTokens: 1, probes: 1 }, requestedAt: '2026-11-13T03:00:00Z' }),
            run('gap', { verdictState: 'partly_tested', uncovered: [{ entryPoint: 'POST /a', reason: 'no_probe' }], requestedAt: '2026-11-13T02:00:00Z' }),
            run('covered', { verdictState: 'partly_tested', uncovered: [{ entryPoint: 'POST /a', reason: 'inconclusive' }] }),
        ];
        expect(await new StepPastPlans({ list }, async (id) => steps[id]).find(q)).toEqual({ runId: 'covered', plan: accepted({ cannotProve: ['x: y'] }) });
    });

    it.each(['not_authenticated', 'route_not_served', 'probe_not_sent'] as const)('never a plan with a probe that is inconclusive as %s: it would end the same way', async (inconclusiveCause) => {
        const list = async () => [
            run('refused', { verdictState: 'partly_tested', uncovered: [{ entryPoint: 'GET /a', reason: 'inconclusive', inconclusiveCause }], requestedAt: '2026-11-13T02:00:00Z' }),
            run('answered', { verdictState: 'partly_tested', uncovered: [{ entryPoint: 'GET /a', reason: 'inconclusive' }] }),
        ];
        expect(await new StepPastPlans({ list }, async () => [{ name: 'agent:plan', output: accepted() }]).find(q)).toEqual({ runId: 'answered', plan: accepted() });
    });

    it('takes a plan that declared the uncovered entry point in cannotProve, but not one that declared only another', async () => {
        const steps: Record<string, Array<{ name: string; output: unknown }>> = {
            declared: [{ name: 'agent:plan', output: accepted({ cannotProve: ['POST /a: no route reaches it from the shop app'] }) }],
            other: [{ name: 'agent:plan', output: accepted({ cannotProve: ['POST /b: needs a queue'] }) }],
        };
        const list = async () => [
            run('other', { verdictState: 'partly_tested', uncovered: [{ entryPoint: 'POST /a', reason: 'no_probe' }], requestedAt: '2026-11-13T03:00:00Z' }),
            run('declared', { verdictState: 'partly_tested', uncovered: [{ entryPoint: 'POST /a', reason: 'no_probe' }], requestedAt: '2026-11-13T02:00:00Z' }),
        ];
        expect(await new StepPastPlans({ list }, async (id) => steps[id]).find(q)).toEqual({ runId: 'declared', plan: steps.declared[0].output });
        expect(await new StepPastPlans({ list: async () => [run('other', { verdictState: 'partly_tested', uncovered: [{ entryPoint: 'POST /a', reason: 'no_probe' }] })] }, async (id) => steps[id]).find(q)).toBeUndefined();
    });

    it('takes a plan that declared the uncovered file by a folder above it', async () => {
        const plan = accepted({ cannotProve: ['apps/mobile/owner/: this environment does not serve the owner app'] });
        const find = (entryPoint: string) =>
            new StepPastPlans({ list: async () => [run('r', { verdictState: 'partly_tested', uncovered: [{ entryPoint, reason: 'no_probe' }] })] }, async () => [{ name: 'agent:plan', output: plan }]).find(q);
        expect(await find('unmapped:apps/mobile/owner/src/Home.tsx')).toEqual({ runId: 'r', plan });
        expect(await find('unmapped:apps/mobile/waiter/src/Home.tsx')).toBeUndefined();
    });

    it('never a plan that declined an entry point for want of a login: a test account added since reaches the next plan', async () => {
        const uncovered = [{ entryPoint: 'POST /a', reason: 'no_probe' as const, noProbeCause: 'planner_declined' as const, declinedCause: 'needs_login' as const }];
        const steps: Record<string, Array<{ name: string; output: unknown }>> = {
            login: [{ name: 'agent:plan', output: accepted({ probes: [], cannotProve: ['POST /a: needs a logged-in user'], declinedCauses: [{ entryPoint: 'POST /a', cause: 'needs_login' }] }) }],
            traced: [{ name: 'agent:plan', output: accepted({ probes: [], cannotProve: ['POST /a: no route found'], declinedCauses: [{ entryPoint: 'POST /a', cause: 'could_not_trace' }] }) }],
        };
        const find = (id: string) => new StepPastPlans({ list: async () => [run(id, { verdictState: 'partly_tested', uncovered })] }, async (r) => steps[r]).find(q);
        expect(await find('login')).toBeUndefined();
        expect(await find('traced')).toEqual({ runId: 'traced', plan: steps.traced[0].output });
    });
});
