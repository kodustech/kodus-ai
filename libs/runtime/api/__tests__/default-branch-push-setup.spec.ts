import { sha256Hex } from '@libs/runtime/contracts/derive-id';
import { RUNTIME_RECIPE_MAX_BYTES } from '@libs/runtime/contracts/runtime-commands';
import { runtimePushOutboxMessage, type RuntimeDefaultBranchPushObserved } from '@libs/runtime/run';

import { RuntimeSetupRequester } from '../application/runtime-setup-requester.service';
import { RuntimeDefaultBranchPushSetup } from '../application/default-branch-push-setup.service';
import { RuntimeEnvironmentMembers, primaryOf } from '../application/environment-members.service';
import { DEFAULT_PUSH_SETUP_DAILY_LIMIT, PUSH_SETUP_IDLE_MS, PUSH_SETUP_STALE_MS, pushSetupSpacingMs } from '../domain/push-setup';
import type { DefaultBranchHead, ProductEnvironment, RuntimeGitPort } from '../domain/ports';
import { InMemoryPushSetupLedger } from '../testing';
import { FakeOutbox, clock, config, NOW, ORG, REPO, runtimeReleaseGate, SHA, TEAM } from './fixtures';

const NEW_SHA = 'c'.repeat(40);
const THIRD_SHA = 'd'.repeat(40);
const KEY = { organizationId: ORG, environmentId: 'env-1', sha: SHA };
const iso = (ms: number) => new Date(ms).toISOString();

const env = (patch: Partial<ProductEnvironment> = {}): ProductEnvironment => ({
    environmentId: 'env-1',
    organizationId: ORG,
    teamId: TEAM,
    repositoryId: REPO,
    repositoryName: 'acme/shop',
    state: 'active',
    createdAt: iso(NOW.getTime() - 86_400_000),
    updatedAt: iso(NOW.getTime() - 86_400_000),
    ...patch,
});

const catalog = { list: async () => ({ teamId: TEAM, repositories: [
    { repositoryId: REPO, repositoryName: 'acme/shop', integrationId: 'connection' },
] }) };

const push = (patch: Partial<RuntimeDefaultBranchPushObserved> = {}): RuntimeDefaultBranchPushObserved => ({
    organizationId: ORG,
    teamId: TEAM,
    integrationId: 'connection',
    repository: { id: REPO, name: 'acme/shop' },
    branch: 'main',
    headSha: SHA,
    observedAt: NOW.toISOString(),
    ...patch,
});

type Record = NonNullable<Awaited<ReturnType<ConstructorParameters<typeof RuntimeDefaultBranchPushSetup>[4]['get']>>>;
const record = (patch: Partial<Record> = {}) =>
    ({ environmentId: 'env-1', organizationId: ORG, repositoryId: REPO, key: 'k', state: 'active', steps: [], blockers: [], sha: 'e'.repeat(40), requestedAt: iso(NOW.getTime() - 3_600_000), updatedAt: iso(NOW.getTime() - 3_000_000), ...patch }) as Record;

function setup(opts: { env?: ProductEnvironment | null; head?: DefaultBranchHead; record?: Record | null; dailyLimit?: number; enabled?: boolean; requestThrows?: boolean; now?: () => Date } = {}) {
    const environment = opts.env === undefined ? env() : opts.env;
    const ledger = new InMemoryPushSetupLedger();
    const requested: Array<{ environmentId: string; user: unknown }> = [];
    let current = environment;
    const environments = {
        listByRecipeRepository: async () => current?.submittedRecipe?.gitSource ? [current] : [],
        get: async (org: string, id: string) => (current && current.organizationId === org && current.environmentId === id ? current : null),
        findByRepository: async (org: string, repositoryId: string) => (current && current.organizationId === org && current.repositoryId === repositoryId ? current : null),
    };
    const requester = {
        request: async (e: ProductEnvironment, user: unknown) => {
            if (opts.requestThrows) throw new Error('boom');
            requested.push({ environmentId: e.environmentId, user });
            // What the real requester does to the product row.
            current = { ...e, state: 'setup_requested', setupRequestedAt: (opts.now?.() ?? NOW).toISOString() };
            return current;
        },
    };
    let headSha = SHA;
    let setupRecord = opts.record === undefined ? null : opts.record;
    const svc = new RuntimeDefaultBranchPushSetup(
        ledger,
        environments,
        RuntimeEnvironmentMembers.primaryOnly(environments),
        { getDefaultBranchHead: async () => opts.head ?? { status: 'ok', branch: 'main', sha: headSha } },
        { get: async () => setupRecord },
        requester,
        runtimeReleaseGate(opts.enabled ?? true),
        { dailyLimit: opts.dailyLimit ?? DEFAULT_PUSH_SETUP_DAILY_LIMIT },
        opts.now ?? (() => NOW), catalog,
    );
    return { svc, ledger, requested, setHead: (sha: string) => (headSha = sha), setRecord: (r: Record | null) => (setupRecord = r), finishSetup: () => (current = current && { ...current, state: 'active' }) };
}

const outcomes = async (svc: RuntimeDefaultBranchPushSetup, p = push()) => (await svc.onPush(p)).map((o) => (o.action === 'skipped' ? o.reason : o.action));

describe('a push to an environment default branch sets it up again', () => {
    it('accepts renames on the same connection and diagnoses unverified pushes', async () => {
        const t = setup();
        expect(await outcomes(t.svc, push({ teamId: 'other' }))).toEqual(['team_mismatch']);
        expect(await outcomes(t.svc, push({ integrationId: undefined }))).toEqual(['missing_connection']);
        expect(await outcomes(t.svc, push({ repository: { id: REPO, name: 'renamed', fullName: 'new-owner/renamed' } }))).toEqual(['requested']);
        expect(t.requested).toHaveLength(1);
    });

    it('reads only the trusted main YAML after a merge, keeps the managed files and ignores unrelated branches', async () => {
        const files = [{ path: '.kodus/compose.yml', content: 'services: {}\n' }];
        const tracked = env({ submittedRecipe: { content: 'version: 1\n# old', files, keyId: 'user', submittedAt: NOW.toISOString(), followDefaultBranch: true } });
        const store = { get: async () => tracked, findByRepository: async () => tracked, markSetupRequested: jest.fn() };
        const yaml = 'version: 1\n# merged\n';
        const git = {
            getDefaultBranchHead: async () => ({ status: 'ok' as const, branch: 'main', sha: NEW_SHA }),
            readFileAtCommit: jest.fn(async () => yaml),
        };
        const outbox = new FakeOutbox();
        const requester = new RuntimeSetupRequester(store as any, git as unknown as RuntimeGitPort, { issue: async () => 'fixture' }, outbox as any, clock, config());
        const service = new RuntimeDefaultBranchPushSetup(
            new InMemoryPushSetupLedger(), store, RuntimeEnvironmentMembers.primaryOnly(store), git,
            { get: async () => record({ requestedAt: iso(NOW.getTime() - 86_400_000) }) }, requester, runtimeReleaseGate(true), { dailyLimit: 2 }, clock, catalog,
        );
        expect(await outcomes(service, push({ branch: 'feature' }))).toEqual(['not_default_branch']);
        expect(git.readFileAtCommit).not.toHaveBeenCalled();
        expect(await outcomes(service, push({ headSha: THIRD_SHA }))).toEqual(['requested']);
        // Only the recipe is read from the pushed commit besides the compose files the setup records its services from.
        expect(git.readFileAtCommit.mock.calls.filter(([file]) => file.path === '.kodus/workspace.yaml')).toHaveLength(1);
        expect(git.readFileAtCommit).toHaveBeenCalledWith({
            organizationId: ORG, teamId: TEAM, repositoryId: REPO, repositoryName: 'acme/shop',
            path: '.kodus/workspace.yaml', sha: NEW_SHA, maxBytes: RUNTIME_RECIPE_MAX_BYTES,
        });
        expect(outbox.rows).toHaveLength(1);
        expect(outbox.rows[0].payload.payload).toMatchObject({
            ref: { sha: NEW_SHA },
            recipe: { sha: NEW_SHA, content: yaml, files, origin: 'submitted' },
        });
    });

    it('a push to the default branch of a repository in an environment requests one setup, at the commit the Git API reports', async () => {
        const t = setup();
        expect(await outcomes(t.svc)).toEqual(['requested']);
        expect(t.requested).toHaveLength(1);
        expect(t.requested[0].environmentId).toBe('env-1');
    });

    it('the setup is asked by the Runtime itself, not by a person', async () => {
        const t = setup();
        await t.svc.onPush(push());
        expect(t.requested[0].user).toMatchObject({ uuid: expect.stringContaining('push') });
    });

    it('does nothing when the pushed branch is not the default branch the Git API names', async () => {
        const t = setup({ head: { status: 'ok', branch: 'trunk', sha: SHA } });
        expect(await outcomes(t.svc, push({ branch: 'main' }))).toEqual(['not_default_branch']);
        expect(t.requested).toHaveLength(0);
        expect(t.ledger.rows.size).toBe(0);
    });

    it('does nothing for a repository that is in no environment', async () => {
        const t = setup({ env: null });
        expect(await outcomes(t.svc)).toEqual([]);
        expect(t.requested).toHaveLength(0);
    });

    it('does nothing for a repository of another organization', async () => {
        const t = setup({ env: env({ organizationId: 'org-z' }) });
        expect(await outcomes(t.svc)).toEqual([]);
        expect(t.requested).toHaveLength(0);
    });

    it('does nothing when the organization has no Runtime', async () => {
        const t = setup({ enabled: false });
        expect(await outcomes(t.svc)).toEqual(['not_enabled']);
        expect(t.requested).toHaveLength(0);
    });

    it('does nothing when the Git API cannot name the default branch head', async () => {
        const t = setup({ head: { status: 'unsupported_platform', platform: 'gitlab' } });
        expect(await outcomes(t.svc)).toEqual(['unreadable_head']);
        expect(t.requested).toHaveLength(0);
    });

    it('drops an event that is not a push event', async () => {
        const t = setup();
        expect(await t.svc.onPush({ nope: true })).toEqual([{ action: 'skipped', reason: 'invalid_event' }]);
    });

    it('accepts the outbox envelope the webhook handler writes', async () => {
        const t = setup();
        const message = runtimePushOutboxMessage(push(), 'm-1');
        expect(await outcomes(t.svc, message.payload as never)).toEqual(['requested']);
    });

    it('a push while a setup is queued does not start another one, and the newest commit waits', async () => {
        const t = setup();
        await t.svc.onPush(push());
        const second = await t.svc.onPush(push());
        expect(second).toEqual([{ action: 'skipped', reason: 'coalesced', environmentId: 'env-1' }]);
        expect(t.requested).toHaveLength(1);
        expect((await t.ledger.listPending(10)).length).toBe(1);
    });

    it('the newest commit runs once after the running setup finishes, however many pushes came meanwhile', async () => {
        let now = NOW;
        const t = setup({ now: () => now });
        await t.svc.onPush(push());
        // Two more pushes while the first setup runs.
        t.setRecord(record({ state: 'setting_up', sha: SHA, requestedAt: NOW.toISOString(), updatedAt: NOW.toISOString() }));
        t.setHead(NEW_SHA);
        await t.svc.onPush(push({ headSha: NEW_SHA }));
        t.setHead(THIRD_SHA);
        await t.svc.onPush(push({ headSha: THIRD_SHA }));
        expect(await t.ledger.listPending(10)).toEqual([{ ...KEY, sha: THIRD_SHA }]);
        expect(t.requested).toHaveLength(1);
        // The first setup is done; the drain asks once for what is pending, once the day's spacing has passed.
        t.setRecord(record({ state: 'active', sha: SHA, requestedAt: NOW.toISOString(), updatedAt: NOW.toISOString() }));
        t.finishSetup();
        expect(await t.svc.drain(10)).toEqual({ pending: 1, requested: 0, skipped: 0 });
        now = new Date(NOW.getTime() + pushSetupSpacingMs(DEFAULT_PUSH_SETUP_DAILY_LIMIT)!);
        expect(await t.svc.drain(10)).toEqual({ pending: 1, requested: 1, skipped: 0 });
        expect(t.requested).toHaveLength(2);
        expect(await t.svc.drain(10)).toEqual({ pending: 0, requested: 0, skipped: 0 });
    });

    it('a setup that ends blocked or failed still gets its follow-up for the newest commit', async () => {
        for (const state of ['blocked', 'failed'] as const) {
            let now = NOW;
            const t = setup({ now: () => now, record: record({ state: 'setting_up', sha: SHA, requestedAt: NOW.toISOString(), updatedAt: NOW.toISOString() }), env: env({ state: 'setup_requested', setupRequestedAt: NOW.toISOString() }) });
            t.setHead(NEW_SHA);
            expect(await outcomes(t.svc, push({ headSha: NEW_SHA }))).toEqual(['coalesced']);
            t.setRecord(record({ state: state as never, sha: SHA, requestedAt: NOW.toISOString(), updatedAt: NOW.toISOString() }));
            t.finishSetup();
            // A setup that failed in seconds is not followed at once: the next waits out the spacing.
            expect(await t.svc.drain(10)).toEqual({ pending: 1, requested: 0, skipped: 0 });
            now = new Date(NOW.getTime() + pushSetupSpacingMs(DEFAULT_PUSH_SETUP_DAILY_LIMIT)!);
            expect(await t.svc.drain(10)).toEqual({ pending: 1, requested: 1, skipped: 0 });
            expect(t.requested).toHaveLength(1);
        }
    });

    it('a running setup that already is at the pushed commit is enough', async () => {
        const t = setup({ record: record({ state: 'setting_up', sha: SHA, updatedAt: NOW.toISOString() }), env: env({ state: 'setup_requested', setupRequestedAt: NOW.toISOString() }) });
        expect(await outcomes(t.svc)).toEqual(['already_at_sha']);
        expect(t.requested).toHaveLength(0);
        expect(await t.ledger.listPending(10)).toEqual([]);
    });

    it('an environment already set up at the pushed commit is not rebuilt', async () => {
        const t = setup({ record: record({ state: 'active', sha: SHA }) });
        expect(await outcomes(t.svc)).toEqual(['already_at_sha']);
        expect(t.requested).toHaveLength(0);
    });

    it('a setup nobody has touched for hours does not hold the push back', async () => {
        const stale = iso(NOW.getTime() - PUSH_SETUP_STALE_MS - 60_000);
        const t = setup({ record: record({ state: 'setting_up', sha: 'e'.repeat(40), requestedAt: stale, updatedAt: stale }), env: env({ state: 'setup_requested', setupRequestedAt: stale }) });
        expect(await outcomes(t.svc)).toEqual(['requested']);
    });

    it('pushes all day start one setup per 24h / limit at most, and the newest commit waits for the drain', async () => {
        let now = NOW;
        const t = setup({ dailyLimit: 3, now: () => now });
        const at = (h: number) => (now = new Date(NOW.getTime() + h * 3_600_000));
        expect(await outcomes(t.svc, push({ headSha: '0'.repeat(40) }))).toEqual(['requested']);
        t.finishSetup();
        // A setup that failed in seconds, or one that took minutes: either way the next push waits out 8 hours.
        at(1);
        t.setHead('1'.repeat(40));
        expect(await outcomes(t.svc, push({ headSha: '1'.repeat(40) }))).toEqual(['spaced']);
        expect(await t.svc.drain(10)).toEqual({ pending: 1, requested: 0, skipped: 0 });
        at(2);
        t.setHead('2'.repeat(40));
        expect(await outcomes(t.svc, push({ headSha: '2'.repeat(40) }))).toEqual(['spaced']);
        expect(await t.ledger.listPending(10)).toEqual([{ ...KEY, sha: '2'.repeat(40) }]);
        at(8);
        expect(await t.svc.drain(10)).toEqual({ pending: 1, requested: 1, skipped: 0 });
        expect(t.requested).toHaveLength(2);
        expect(await t.ledger.listPending(10)).toEqual([]);
    });

    it('the daily count still bounds the day, and a new UTC day starts it again', async () => {
        let now = NOW;
        const t = setup({ dailyLimit: 2, now: () => now });
        const key = { organizationId: ORG, environmentId: 'env-1' };
        for (const sha of ['8', '9']) {
            await t.ledger.markPending(key, sha.repeat(40), now);
            await t.ledger.claim(key, now, 2);
        }
        expect(await outcomes(t.svc)).toEqual(['budget_spent']);
        // The skipped commit is dropped, not retried by the drain.
        expect(await t.svc.drain(10)).toMatchObject({ pending: 0 });
        now = new Date(NOW.getTime() + 24 * 3_600_000);
        expect(await outcomes(t.svc)).toEqual(['requested']);
    });

    it('with a limit of zero the push trigger is off', async () => {
        const t = setup({ dailyLimit: 0 });
        expect(await outcomes(t.svc)).toEqual(['budget_spent']);
        expect(t.requested).toHaveLength(0);
    });

    it('a setup request that fails gives the commit and the budget back, for the next drain', async () => {
        const t = setup({ requestThrows: true });
        await expect(t.svc.onPush(push())).rejects.toThrow('boom');
        expect(await t.ledger.listPending(10)).toEqual([KEY]);
        expect(t.ledger.rows.get(`${ORG}\u0000env-1`)?.count).toBe(0);
    });
});

it('drains a shared branch when only the recipe revision is stale', async () => {
    const gitSource = { integrationId: 'connection', repositoryId: REPO, repositoryName: 'acme/shop', path: 'ci.yaml' };
    const tracked = env({ submittedRecipe: { content: 'version: 1', keyId: 'user', submittedAt: NOW.toISOString(), gitSource } });
    const recipe = { state: 'found' as const, path: gitSource.path, sha: SHA, configurationSha: NEW_SHA };
    const t = setup({ env: tracked, record: record({ state: 'setting_up', sha: SHA, recipe, updatedAt: NOW.toISOString() }) });
    expect(await outcomes(t.svc, push({ integrationId: 'other' }))).toEqual(['connection_mismatch']);
    expect(await outcomes(t.svc)).toEqual(['coalesced']);
    t.setRecord(record({ state: 'active', sha: SHA, recipe }));
    expect(await t.svc.drain(1)).toEqual({ pending: 1, requested: 1, skipped: 0 });
    t.finishSetup();
    t.setRecord(record({ state: 'active', sha: SHA, recipe: { ...recipe, configurationSha: SHA } }));
    expect(await outcomes(t.svc)).toEqual(['already_at_sha']);
});

it('compares a pending shared secondary tip with its workspace revision even when the primary differs', async () => {
    const gitSource = { integrationId: 'connection', repositoryId: REPO, repositoryName: 'acme/shop', path: 'ci.yaml' };
    const tracked = env({ repositoryId: 'primary', repositoryName: 'acme/main',
        submittedRecipe: { content: 'version: 1', keyId: 'user', submittedAt: NOW.toISOString(), gitSource } });
    const member = { ...primaryOf(env()), role: 'member' as const };
    const rows = { get: async () => tracked, listByRecipeRepository: async () => [tracked] };
    const members = RuntimeEnvironmentMembers.primaryOnly({ findByRepository: async () => tracked });
    jest.spyOn(members, 'list').mockResolvedValue([primaryOf(tracked), member]);
    jest.spyOn(members, 'environmentsOf').mockResolvedValue([{ env: tracked, member }]);
    const ledger = new InMemoryPushSetupLedger();
    const latest = record({ state: 'setting_up', sha: NEW_SHA, updatedAt: NOW.toISOString() });
    const request = jest.fn();
    const service = new RuntimeDefaultBranchPushSetup(
        ledger, rows, members, { getDefaultBranchHead: async () => ({ status: 'ok', branch: 'main', sha: SHA }) },
        { get: async () => latest }, { request }, runtimeReleaseGate(true), { dailyLimit: 2 }, clock, catalog,
    );
    expect(await outcomes(service)).toEqual(['coalesced']);
    expect(await ledger.listPending(1)).toEqual([{ ...KEY, sha: 's:' + sha256Hex(REPO, 20) + ':' + SHA }]);
    latest.state = 'active';
    latest.workspace = [{ repositoryId: REPO, alias: member.alias, role: 'member', sha: SHA, branch: 'main' }];
    latest.recipe = { state: 'found', path: gitSource.path, sha: NEW_SHA, configurationSha: SHA };
    expect(await service.drain(1)).toEqual({ pending: 1, requested: 0, skipped: 1 });
    expect(request).not.toHaveBeenCalled();
});

it('rebuilds from the linked configuration repository at its trusted SHA without checking it out', async () => {
    const source = { integrationId: 'connection', repositoryId: 'infra', repositoryName: 'acme/infra', path: 'configs/shop.yaml', branch: 'stable', buildFiles: ['.kodus/Dockerfile'] };
    const tracked = env({ submittedRecipe: { content: 'version: 1\n# old', keyId: 'user', submittedAt: NOW.toISOString(), gitSource: source } });
    const store = { get: async () => tracked, listByRecipeRepository: async () => [tracked], findByRepository: async () => null, markSetupRequested: jest.fn() };
    const git = {
        getDefaultBranchHead: jest.fn(async ({repositoryId}: {repositoryId: string}) => repositoryId === 'infra'
            ? { status: 'ok' as const, branch: 'stable', sha: NEW_SHA }
            : { status: 'ok' as const, branch: 'main', sha: SHA }),
        readFileAtCommit: jest.fn(async ({path}: {path: string}) => path === source.path ? 'version: 1\n# current' : 'FROM node:24'),
    };
    const outbox = new FakeOutbox();
    const issue = jest.fn(async () => 'fixture');
    const connected = [source];
    const repositories = { list: async () => ({ teamId: TEAM, repositories: connected }) };
    const requester = new RuntimeSetupRequester(store as any, git as unknown as RuntimeGitPort, { issue }, outbox as any, clock, config(), undefined, undefined, undefined, repositories);
    let latest = record();
    const ledger = new InMemoryPushSetupLedger();
    const service = new RuntimeDefaultBranchPushSetup(ledger, store, RuntimeEnvironmentMembers.primaryOnly(store), git, { get: async () => latest }, requester, runtimeReleaseGate(true), { dailyLimit: 2 }, clock, repositories);
    const repository = { id: 'infra', name: 'infra', fullName: 'acme/infra' };
    expect(await outcomes(service, push({ repository, branch: 'other' }))).toEqual([]);
    expect(await outcomes(service, push({ repository, branch: 'stable', integrationId: 'another' }))).toEqual(['connection_mismatch']);
    expect(git.getDefaultBranchHead).not.toHaveBeenCalled();
    expect(await outcomes(service, push({ repository, branch: 'stable', headSha: THIRD_SHA }))).toEqual(['requested']);
    expect(outbox.rows[0].payload.payload.recipe).toEqual({
        origin: 'submitted', path: '.kodus/workspace.yaml', sha: SHA, configurationSha: NEW_SHA, content: 'version: 1\n# current',
        files: [{ path: '.kodus/Dockerfile', content: 'FROM node:24' }],
    });
    // The configuration repository is read only at its trusted SHA; the product repository's compose files (the setup's services) are separate reads.
    expect(git.readFileAtCommit.mock.calls.map(([file]) => file).filter((file) => file.repositoryId === 'infra')).toEqual([
        { organizationId: ORG, teamId: TEAM, integrationId: 'connection', repositoryId: 'infra', repositoryName: 'acme/infra', sha: NEW_SHA, path: source.path, maxBytes: RUNTIME_RECIPE_MAX_BYTES },
        { organizationId: ORG, teamId: TEAM, integrationId: 'connection', repositoryId: 'infra', repositoryName: 'acme/infra', sha: NEW_SHA, path: '.kodus/Dockerfile', maxBytes: 16384 },
    ]);
    // The token is for the commit the setup boots, with the submodules the configuration repository's recipe lists (none here).
    expect(issue.mock.calls).toEqual([[{ organizationId: ORG, teamId: TEAM, repositoryId: REPO, repositoryName: 'acme/shop', checkout: { commits: [SHA], setup: { sha: SHA }, submodules: [] } }]]);
    expect(outbox.rows[0].payload.payload.workspace).toBeUndefined();

    const repeat = () => outcomes(service, push({ repository, branch: 'stable' }));
    latest = record({ state: 'setting_up', sha: SHA });
    expect(await repeat()).toEqual(['coalesced']);
    latest.recipe = { state: 'found', path: source.path, sha: SHA, configurationSha: NEW_SHA };
    latest.state = 'active';
    expect(await service.drain(5)).toEqual({ pending: 1, requested: 0, skipped: 1 });
    expect(await repeat()).toEqual(['already_at_sha']);
    latest.state = 'setting_up';
    expect(await repeat()).toEqual(['already_at_sha']);
    expect(outbox.rows).toHaveLength(1);
    expect(await service.drain(5)).toEqual({ pending: 0, requested: 0, skipped: 0 });
    const key = { organizationId: ORG, environmentId: tracked.environmentId };
    await ledger.markPending(key, THIRD_SHA, NOW);
    expect(await repeat()).toEqual(['already_at_sha']);
    expect(await ledger.listPending(5)).toEqual([{ ...key, sha: THIRD_SHA }]);
    await ledger.clearPending(key, THIRD_SHA);
    latest.recipe = undefined;
    expect(await repeat()).toEqual(['coalesced']);
    const legacy = JSON.parse(JSON.stringify(tracked));
    delete legacy.submittedRecipe.gitSource.integrationId;
    const resolved = await requester.resolve(legacy, 'legacy');
    expect(resolved.recipe?.configurationSha).toBe(NEW_SHA);
    connected[0] = { ...source, integrationId: 'another' };
    git.readFileAtCommit.mockClear();
    issue.mockClear();
    const refused = await requester.resolve(tracked, 'disconnected');
    expect(refused.blocker?.kind).toBe('recipe_unreadable');
    expect(refused.recipe).toBeUndefined();
    expect(git.readFileAtCommit).not.toHaveBeenCalled();
    expect(issue).not.toHaveBeenCalled();
    tracked.submittedRecipe = undefined;
    latest.state = 'active';
    expect(await service.drain(5)).toEqual({ pending: 1, requested: 0, skipped: 1 });
    expect(outbox.rows).toHaveLength(1);
});

describe('an environment nothing used lately', () => {
    function idle(used: boolean, patch: Partial<Record> = {}, product?: ProductEnvironment) {
        const ledger = new InMemoryPushSetupLedger();
        const asked: Date[] = [];
        const state = { used };
        const request = jest.fn();
        const e = product ?? env();
        const waits = new Set<string>();
        const rows = { get: async (_o: string, id: string) => ({ ...e, environmentId: id }), findByRepository: async () => e, listByRecipeRepository: async () => [] };
        const latest = record(patch);
        const svc = new RuntimeDefaultBranchPushSetup(
            ledger, rows, RuntimeEnvironmentMembers.primaryOnly(rows), { getDefaultBranchHead: async () => ({ status: 'ok', branch: 'main', sha: SHA }) },
            { get: async () => latest, usedSince: async (_o, id, since) => (asked.push(since), state.used && !waits.has(id)) },
            { request }, runtimeReleaseGate(true), { dailyLimit: DEFAULT_PUSH_SETUP_DAILY_LIMIT }, clock, catalog,
        );
        return { svc, ledger, request, asked, state, latest, waits };
    }

    it('waits after a recent setup, and the drain takes the commit as soon as something uses it', async () => {
        const t = idle(false);
        expect(await outcomes(t.svc)).toEqual(['idle']);
        expect(await t.svc.drain(5)).toEqual({ pending: 1, requested: 0, skipped: 0 });
        expect(t.request).not.toHaveBeenCalled();
        expect(t.asked[0]).toEqual(new Date(NOW.getTime() - PUSH_SETUP_IDLE_MS));
        t.state.used = true;
        expect(await t.svc.drain(5)).toEqual({ pending: 1, requested: 1, skipped: 0 });
        expect(t.request).toHaveBeenCalledTimes(1);
    });

    it('never keeps the drain from an environment behind it', async () => {
        const t = idle(true);
        const other = { organizationId: ORG, environmentId: 'env-waiting' };
        await t.ledger.markPending(other, NEW_SHA, new Date(NOW.getTime() - 60_000));
        await t.ledger.markPending(KEY, SHA, NOW);
        t.waits.add('env-waiting');
        expect(await t.svc.drain(1)).toEqual({ pending: 2, requested: 1, skipped: 0 });
        expect((await t.ledger.listPending(5)).map((p) => p.environmentId)).toEqual(['env-waiting']);
    });

    it.each([
        ['it is in use', true, {}],
        ['its latest setup is older than the idle time', false, { requestedAt: iso(NOW.getTime() - PUSH_SETUP_IDLE_MS) }],
        ['its latest setup did not work', false, { state: 'blocked' as const }],
    ])('is set up again at once when %s', async (_why, used, patch) => {
        expect(await outcomes(idle(used, patch).svc)).toEqual(['requested']);
    });
});
