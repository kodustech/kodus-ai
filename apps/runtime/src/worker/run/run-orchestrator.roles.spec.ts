import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { shopRunRequest } from '../../e2e/fixtures';
import { HmacCanaryVault } from '../canary/canary';
import { runRuntimeRun } from './run-orchestrator';
import { inMemoryRunDeps } from './testing';
import { renderReportComment } from '@libs/runtime-publish/domain/render-runtime-comment';

// A Run lends the recipe's roles to the planner only when someone in the org wrote or reviewed the PR's code: a fork's or a
// bot's diff steers the planner, and what a probe answers reaches the report the PR's author reads.

const rolesRecipe = readFileSync(join(__dirname, '../../../../../libs/runtime/protocol/fixtures/recipes/kody-roles.yaml'), 'utf8');

const withRoles = (pullRequest: Partial<ReturnType<typeof shopRunRequest>['pullRequest']> = {}) => {
    const req = shopRunRequest();
    return {
        ...req,
        pullRequest: { ...req.pullRequest, ...pullRequest },
        environment: { ...req.environment, recipe: { path: '.kodus/workspace.yaml', sha: 'a'.repeat(40), state: 'found' as const, content: rolesRecipe } },
    };
};

async function plannedRoles(req: ReturnType<typeof withRoles>, forkApproved = false) {
    const h = inMemoryRunDeps({ canaries: new HmacCanaryVault() });
    const logged: unknown[] = [];
    h.deps.log = { info: (o: unknown) => logged.push(o), warn: () => undefined, error: () => undefined } as never;
    const plan = jest.spyOn(h.deps.agent, 'plan');
    await runRuntimeRun(req, h.deps, { forkApproved });
    expect(plan).toHaveBeenCalled();
    const roles = plan.mock.calls.map(([input]) => (input as { roles?: { roles: Record<string, unknown> } }).roles);
    return { roles, withheld: logged.filter((o) => (o as { msg?: string }).msg === 'run.roles.withheld') };
}

describe('probe roles on a PR nobody in the org wrote or reviewed', () => {
    it("lends the recipe's roles to the planner on an org member's PR", async () => {
        const { roles, withheld } = await plannedRoles(withRoles());
        expect(roles.every((r) => r && Object.keys(r.roles).sort().join() === 'admin,api-user')).toBe(true);
        expect(withheld).toEqual([]);
    });

    it("lends no role on a fork's PR, even one a maintainer approved to run", async () => {
        const { roles, withheld } = await plannedRoles(withRoles({ fork: true }), true);
        expect(roles.every((r) => r === undefined)).toBe(true);
        expect(withheld).toEqual([expect.objectContaining({ reason: 'fork' })]);
    });

    it("lends no role on a bot's PR (Dependabot, an App)", async () => {
        const { roles, withheld } = await plannedRoles(withRoles({ authorIsBot: true }));
        expect(roles.every((r) => r === undefined)).toBe(true);
        expect(withheld).toEqual([expect.objectContaining({ reason: 'bot_author' })]);
    });
});

describe('base-machine exploration on a PR nobody in the org wrote or reviewed', () => {
    const unreviewedOf = async (req: ReturnType<typeof withRoles>, forkApproved = false) => {
        const h = inMemoryRunDeps({ canaries: new HmacCanaryVault() });
        const plan = jest.spyOn(h.deps.agent, 'plan');
        await runRuntimeRun(req, h.deps, { forkApproved });
        expect(plan).toHaveBeenCalled();
        return plan.mock.calls.map(([input]) => (input as { unreviewed?: boolean }).unreviewed);
    };

    it("an org member's PR lets the planner explore the base machine", async () => {
        expect((await unreviewedOf(withRoles())).every((u) => !u)).toBe(true);
    });

    it("a fork's PR, even one a maintainer approved to run, gets no model-chosen command on the base machine", async () => {
        expect((await unreviewedOf(withRoles({ fork: true }), true)).every((u) => u === true)).toBe(true);
    });

    it("a bot's PR gets no model-chosen command on the base machine", async () => {
        expect((await unreviewedOf(withRoles({ authorIsBot: true }))).every((u) => u === true)).toBe(true);
    });
});

// A probe the worker could not prepare (its role or the recipe's login unreadable, a given request refused) is never sent:
// the developer is told what the worker could not prepare, never only that no request reached the route.
describe('a planned probe the worker could not prepare', () => {
    it('names why it was not sent on the Run, in its report and in the PR comment, instead of "no probe reached it"', async () => {
        const h = inMemoryRunDeps();
        const req = shopRunRequest();
        await h.projection.upsert(req.runId, { attempt: req.attempt, organizationId: req.organizationId, state: 'queued', requestedAt: req.requestedAt });
        const plan = h.deps.agent.plan.bind(h.deps.agent);
        // The plan names a role the recipe does not declare: the replay cannot prepare the probe on main and never sends it.
        jest.spyOn(h.deps.agent, 'plan').mockImplementation(async (input) => {
            const out = await plan(input);
            return { ...out, probes: out.probes.map((p) => (p.probe.spec.kind === 'http' ? { ...p, probe: { ...p.probe, spec: { ...p.probe.spec, role: 'support-agent' } } } : p)) };
        });
        const result = await runRuntimeRun(req, h.deps);
        expect(result.state).toBe('partly_tested');
        const run = (await h.projection.get(req.runId))!;
        const why = 'role "support-agent" is not declared in the recipe';
        expect(run.uncovered?.length).toBeGreaterThan(0);
        expect(run.uncovered).toEqual(run.uncovered!.map((u) => ({ entryPoint: u.entryPoint, reason: 'inconclusive', inconclusiveCause: 'probe_not_sent', probeNotSent: why })));
        const final = h.published.filter((p) => !p.progress).at(-1)!;
        expect(final.report!.uncovered).toEqual(run.uncovered);
        const comment = renderReportComment(final.report!, {});
        expect(comment).toContain(why);
        expect(comment).not.toContain('No request Kody sent reached');
    });
});
