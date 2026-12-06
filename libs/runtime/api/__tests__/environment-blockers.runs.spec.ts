import type { RuntimeRunProjection } from '@libs/runtime/run';

import { setupBlockerView } from '../application/use-cases/environment-blockers';
import { blockerGroups } from '../application/use-cases/environments.use-cases';

const run = (patch: Partial<RuntimeRunProjection>): RuntimeRunProjection =>
    ({ runId: 'r', prNumber: 1, state: 'could_not_boot', updatedAt: '2026-11-17T00:20:00.000Z', ...patch }) as RuntimeRunProjection;

describe("an environment's blockers from its Runs that could not boot", () => {
    it('reads the kind and the signature out of the Run reason, so the catalog names the cause', () => {
        const [g] = blockerGroups(null, [run({ reason: 'platform:repo_fetch', finishedAt: '2026-11-17T00:20:28.000Z' })]);
        expect(g).toMatchObject({ kind: 'platform', signature: 'repo_fetch', title: 'Kodus failed while downloading the repository', count: 1, lastPr: 1 });
    });

    it('reads every blocker a Run reason names', () => {
        const groups = blockerGroups(null, [run({ reason: 'platform:repo_fetch, platform:claim_network', finishedAt: '2026-11-17T00:20:28.000Z' })]);
        expect(groups.map((g) => g.signature).sort()).toEqual(['claim_network', 'repo_fetch']);
    });

    it('keeps a reason that names no blocker kind as it is', () => {
        const [g] = blockerGroups(null, [run({ reason: 'the base machine could not boot', finishedAt: '2026-11-17T00:20:28.000Z' })]);
        expect(g.signature).toBe('the base machine could not boot');
    });

    it('resolves a failure on Kodus\'s side once a later Run booted on the environment', () => {
        const groups = blockerGroups(null, [
            run({ runId: 'a', reason: 'platform:repo_fetch', requestedAt: '2026-11-17T00:20:09.000Z', finishedAt: '2026-11-17T00:20:28.000Z' }),
            run({ runId: 'b', state: 'regression', requestedAt: '2026-11-17T00:40:45.000Z', finishedAt: '2026-11-17T01:01:00.000Z' }),
        ]);
        expect(groups).toHaveLength(1);
        expect(groups[0].state).toBe('fixed');
    });

    it('keeps a failure of the repository or of one PR even after another Run booted', () => {
        const groups = blockerGroups(null, [
            run({ runId: 'a', reason: 'npm ci: ENOTFOUND registry', requestedAt: '2026-11-17T00:20:09.000Z', finishedAt: '2026-11-17T00:20:28.000Z' }),
            run({ runId: 'b', state: 'regression', requestedAt: '2026-11-17T00:40:45.000Z', finishedAt: '2026-11-17T01:01:00.000Z' }),
        ]);
        expect(groups.map((g) => g.signature)).toEqual(['npm ci: ENOTFOUND registry']);
    });

    it('keeps a blocker seen after the last Run that booted', () => {
        const groups = blockerGroups(null, [
            run({ runId: 'b', state: 'no_regressions', requestedAt: '2026-11-17T00:40:45.000Z', finishedAt: '2026-11-17T01:01:00.000Z' }),
            run({ runId: 'a', reason: 'platform:repo_fetch', requestedAt: '2026-11-17T02:20:09.000Z', finishedAt: '2026-11-17T02:20:28.000Z' }),
        ]);
        expect(groups.map((g) => g.signature)).toEqual(['repo_fetch']);
    });
});

describe('the "approve this host" card of a PR boot the egress proxy stopped (D7, 2026-11-18)', () => {
    const denied = (patch: Partial<RuntimeRunProjection> = {}) =>
        run({
            state: 'partly_tested',
            prNumber: 7,
            bootFailure: { side: 'pr', kind: 'external_service', signature: 'external_service:egress:api.vendor.test', title: 'x', logTail: [], at: '2026-11-18T10:00:00.000Z', deniedHosts: ['api.vendor.test'] },
            ...patch,
        });

    it('offers to allow the host the proxy denied the PR, as a one-click fix', () => {
        const [g] = blockerGroups(null, [denied()]);
        expect(g).toMatchObject({ kind: 'external_service', signature: 'external_service:egress:api.vendor.test', lastPr: 7 });
        expect(g.fixes[0]).toMatchObject({ action: 'approve_host', host: 'api.vendor.test', who: 'one_click' });
    });

    it('a boot failure without the proxy\'s record, or a regression, offers no host', () => {
        expect(blockerGroups(null, [denied({ bootFailure: { side: 'pr', kind: 'external_service', signature: 's', title: 'x', logTail: [], at: '2026-11-18T10:00:00.000Z' } })])).toEqual([]);
        expect(blockerGroups(null, [denied({ state: 'regression' })])).toEqual([]);
    });
});

describe('the "expose this service" card of a finished Run whose planner needed a port the recipe does not expose', () => {
    const RECIPE = 'version: 1\nservices:\n  compose:\n    public: app # ready check\n  expose:\n    - { service: app, port: 4400, kind: http }\n';
    const needs = (service = 'dashboard', port = 8080) => ({ entryPoint: 'unmapped:src/views/Card.vue', reason: 'no_probe' as const, noProbeCause: 'target_not_exposed' as const, unreachableTarget: { service, port } });
    const partly = (patch: Partial<RuntimeRunProjection> = {}) => run({ state: 'partly_tested', prNumber: 7, requestedAt: '2026-12-05T10:00:00.000Z', finishedAt: '2026-12-05T10:10:00.000Z', uncovered: [needs()], ...patch });
    const setup = (content: string | null = RECIPE) =>
        ({ state: 'active', blockers: [], finishedAt: '2026-12-05T09:00:00.000Z', recipe: content === null ? { path: '.kodus/workspace.yaml', sha: 's', state: 'absent' } : { path: '.kodus/workspace.yaml', sha: 's', state: 'found', content } }) as unknown as Parameters<typeof blockerGroups>[0];

    it('raises a blocker that names the exact recipe line, with the add_expose fix and its diff', () => {
        const [g] = blockerGroups(setup(), [partly()]);
        expect(g).toMatchObject({ kind: 'recipe_outdated', signature: 'expose:dashboard:8080', state: 'open', count: 1, lastPr: 7 });
        expect(g.title).toBe('Kody needs service `dashboard` port 8080 exposed; add `- { service: dashboard, port: 8080, kind: http }`');
        expect(g.fixes[0]).toMatchObject({ id: 'add_expose:dashboard:8080', action: 'add_expose', who: 'dev', recipeDiff: expect.stringContaining('+    - { service: dashboard, port: 8080, kind: http }') });
        expect(g.recipeChanges.get('add_expose:dashboard:8080')).toEqual({ path: ['expose'], value: { service: 'dashboard', port: 8080, kind: 'http' } });
    });

    it('counts the Runs that needed it, once per service and port, and stays open when a later Run booted', () => {
        const groups = blockerGroups(setup(), [partly({ runId: 'a' }), partly({ runId: 'b', requestedAt: '2026-12-05T11:00:00.000Z', finishedAt: '2026-12-05T11:10:00.000Z', uncovered: [needs(), needs('dashboard', 8080)] }), partly({ runId: 'c', requestedAt: '2026-12-05T12:00:00.000Z', uncovered: [needs('admin', 9000)] })]);
        expect(groups.map((g) => [g.signature, g.count, g.state]).sort()).toEqual([['expose:admin:9000', 1, 'open'], ['expose:dashboard:8080', 2, 'open']]);
    });

    it('is not raised once the recipe exposes that port, and offers guidance only when there is no recipe to edit', () => {
        expect(blockerGroups(setup(RECIPE.replace('port: 4400', 'port: 8080').replace('service: app,', 'service: dashboard,')), [partly()])).toEqual([]);
        const [noRecipe] = blockerGroups(setup(null), [partly()]);
        expect(noRecipe.fixes[0].recipeDiff).toBeUndefined();
        expect(noRecipe.fixes[0].detail).toContain('not offered as a PR');
    });

    it('is never raised from another reason, or a service name that is not a plain identifier', () => {
        expect(blockerGroups(setup(), [partly({ uncovered: [{ entryPoint: 'GET /a', reason: 'no_probe', noProbeCause: 'planner_declined' }] })])).toEqual([]);
        expect(blockerGroups(setup(), [partly({ uncovered: [needs('bad name', 8080)] })])).toEqual([]);
    });
});

describe('a blocker that a later success cleared', () => {
    const setup = (patch: Record<string, unknown>) => ({ state: 'active', blockers: [], finishedAt: '2026-11-17T06:00:00.000Z', ...patch }) as unknown as Parameters<typeof blockerGroups>[0];
    const timedOut = run({ runId: 'a', prNumber: 6, reason: 'resources:boot_timeout', requestedAt: '2026-11-17T00:00:00.000Z', finishedAt: '2026-11-17T00:10:00.000Z' });

    // Behavior: the environment's latest setup finished active after the blocker was last seen, so the blocker is reported fixed, with the moment.
    it('is fixed when the latest setup finished active after its last sighting', () => {
        const [g] = blockerGroups(setup({ blockers: [{ kind: 'resources', signature: 'boot_timeout', message: 'm', at: '2026-11-17T00:10:00.000Z' }] }), []);
        expect(g).toMatchObject({ signature: 'boot_timeout', state: 'fixed', resolvedAt: '2026-11-17T06:00:00.000Z' });
    });

    // Behavior: a setup that did not succeed clears nothing.
    it('stays open when the latest setup did not finish active', () => {
        const [g] = blockerGroups(setup({ state: 'blocked', blockers: [{ kind: 'resources', signature: 'boot_timeout', message: 'm', at: '2026-11-17T00:10:00.000Z' }] }), []);
        expect(g.state).toBe('open');
    });

    // Behavior: a blocker seen after the successful setup is the current problem.
    it('stays open when it was seen after the successful setup', () => {
        const [g] = blockerGroups(setup({ finishedAt: '2026-11-16T23:00:00.000Z' }), [timedOut]);
        expect(g.state).toBe('open');
    });

    // Behavior: a later Run of the same pull request that booted clears that pull request's blocker; another pull request's Run does not.
    it('is fixed by a later booted Run of the same pull request only', () => {
        const same = run({ runId: 'b', prNumber: 6, state: 'no_regressions', requestedAt: '2026-11-17T01:00:00.000Z', finishedAt: '2026-11-17T01:10:00.000Z' });
        const other = run({ runId: 'c', prNumber: 7, state: 'no_regressions', requestedAt: '2026-11-17T01:00:00.000Z', finishedAt: '2026-11-17T01:10:00.000Z' });
        expect(blockerGroups(null, [timedOut, same])[0]).toMatchObject({ state: 'fixed', resolvedAt: '2026-11-17T01:10:00.000Z' });
        expect(blockerGroups(null, [timedOut, other])[0].state).toBe('open');
    });

    // Behavior: a failure seen on a pull request's Run stays open after main's setup succeeds.
    it('keeps a pull request failure open when only main\'s setup succeeded', () => {
        const npm = run({ runId: 'p', prNumber: 9, reason: 'npm ci: ENOTFOUND registry', requestedAt: '2026-11-17T00:00:00.000Z', finishedAt: '2026-11-17T00:10:00.000Z' });
        const [g] = blockerGroups(setup({}), [npm]);
        expect(g).toMatchObject({ signature: 'npm ci: ENOTFOUND registry', state: 'open' });
        expect(g.resolvedAt).toBeUndefined();
    });

    // Behavior: the open blockers come before the fixed ones, whatever their counts.
    it('lists the open blockers before the fixed ones', () => {
        const newer = run({ runId: 'n', prNumber: 8, reason: 'missing_env:API_KEY', requestedAt: '2026-11-17T07:00:00.000Z', finishedAt: '2026-11-17T07:10:00.000Z' });
        const groups = blockerGroups(setup({ blockers: [{ kind: 'resources', signature: 'boot_timeout', message: 'm', at: '2026-11-17T00:10:00.000Z' }, { kind: 'resources', signature: 'boot_timeout', message: 'm', at: '2026-11-17T00:20:00.000Z' }] }), [newer]);
        expect(groups.map((g) => [g.signature, g.state])).toEqual([['API_KEY', 'open'], ['boot_timeout', 'fixed']]);
    });
});

describe('customer-facing blocker details', () => {
    const raw = 'hub /internal/cells/cell-a12be567/acquire answered 400: {"code":"invalid_body", "message":"payload"}';

    it('recognizes legacy hub errors and keeps only the HTTP status as evidence', () => {
        const [g] = blockerGroups(null, [run({ reason: raw })], undefined, { fullEvidence: true });
        expect(g).toMatchObject({ kind: 'platform', signature: 'runtime_start_failed', evidence: { lines: ['Runtime service returned HTTP 400.'] } });
        expect(g.title).toMatch(/temporary platform error/);
        expect(g.agentPrompt).toBeUndefined();
        expect(JSON.stringify(g)).not.toMatch(/cell-a12be567|invalid_body|payload|\/internal/);
    });

    it('also sanitizes the last setup shown by the environment detail route', () => {
        const blocker = { kind: 'platform', signature: 'setup:boot', message: raw, at: '2026-11-17T00:10:00Z' };
        expect(setupBlockerView(blocker)).toMatchObject({ signature: 'runtime_start_failed', message: expect.stringContaining('temporary platform error') });
        expect(blocker.message).toBe(raw);
    });

    it('retains the blocker in history after another PR boots and reopens it on recurrence', () => {
        const clean = run({ state: 'no_regressions', prNumber: 2, finishedAt: '2026-11-17T05:00:00Z' });
        const first = run({ reason: raw });
        expect(blockerGroups(null, [first, clean])[0].state).toBe('fixed');
        const again = run({ reason: raw, finishedAt: '2026-11-17T08:00:00Z' });
        expect(blockerGroups(null, [again, clean, first])[0]).toMatchObject({ state: 'open', count: 2, lastAt: again.finishedAt });
    });

    it('resolves a previous platform failure after a successful setup', () => {
        const setup = { state: 'active', finishedAt: '2026-11-18T00:00:00Z' } as Parameters<typeof blockerGroups>[0];
        expect(blockerGroups(setup, [run({ reason: raw })])[0].state).toBe('fixed');
    });

    it('preserves an open failure when a later run itself failed to boot one side', () => {
        const partial = run({ state: 'partly_tested', finishedAt: '2026-11-18T00:00:00Z', bootFailure: { side: 'pr', kind: 'platform', signature: 'cell_lost', title: 'Disconnected', at: '2026-11-17T03:00:00Z', logTail: [] } });
        expect(blockerGroups(null, [run({ reason: raw }), partial])[0].state).toBe('open');
    });

    it('includes the failing file and recipe in the agent prompt for repository errors', () => {
        const [g] = blockerGroups(null, [run({ reason: 'recipe_outdated:openat .kodus/compose.yaml: no such file or directory' })]);
        expect(g.agentPrompt).toContain('.kodus/compose.yaml');
        expect(g.agentPrompt).toContain('.kodus/workspace.yaml');
    });
});
