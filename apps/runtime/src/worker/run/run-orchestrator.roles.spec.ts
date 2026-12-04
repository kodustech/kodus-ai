import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { shopRunRequest } from '../../e2e/fixtures';
import { HmacCanaryVault } from '../canary/canary';
import { runRuntimeRun } from './run-orchestrator';
import { inMemoryRunDeps } from './testing';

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
