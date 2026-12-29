import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';
import { RuntimeRunRequestedSchema, type RuntimePullRequestObserved } from '@libs/runtime/run';
import { checkNameOf, commentMarkerOf, publishEnvironmentOf } from '@libs/runtime-publish/domain/publish-environment';
import { suiteCheckNameOf } from '@libs/runtime-publish/domain/render-suite-check';
import { InMemoryRunTargetStore } from '@libs/runtime-publish/testing';

import { RuntimeEnvironmentMembers } from '../application/environment-members.service';
import { RuntimeOtherEnvironmentsFiles } from '../application/other-environments-files.service';
import { BaseEnvironmentChangedException, RuntimeRunRequestBuilder } from '../application/run-request-builder.service';
import { RuntimeRunEnqueuer } from '../application/runtime-run-enqueuer.service';
import { RuntimePullRequestTriggerUseCase } from '../application/use-cases/pull-request-trigger.use-case';
import { deterministicUuid } from '../domain/deterministic-id';
import type { EnvironmentScope } from '../domain/environment-scope';
import type { ProductEnvironment, ProductEnvironmentStore, RuntimeGitPort, RuntimeRepositorySettingsRecord } from '../domain/ports';
import { Role } from '@libs/identity/domain/permissions/enums/permissions.enum';
import { CreateRuntimeEnvironmentUseCase } from '../application/use-cases/create-environment.use-case';
import { BASE_SHA, clock, config, FakeOutbox, InMemoryEnvironmentRepositories, NOW, ORG, REPO, realAuthorization, runtimeReleaseGate, SECRET, SHA, storeWith, TEAM, user } from './fixtures';

// One repository, several environments (docs/runtime/monorepo-speed-and-targeting.md section 2): a monorepo's apps, or
// one product in two shapes. The repository's mode says WHEN the Runtime runs; each environment's scope says WHICH
// environments a PR needs; `@kody proof <name>` runs the named ones whatever their scope.

const env = (environmentId: string, name: string, scope: EnvironmentScope | null, createdAt = NOW.toISOString()): ProductEnvironment => ({
    environmentId,
    name,
    organizationId: ORG,
    teamId: TEAM,
    repositoryId: REPO,
    repositoryName: 'acme/shop',
    state: 'active',
    scope,
    createdAt,
    updatedAt: createdAt,
});

class Environments implements ProductEnvironmentStore {
    constructor(readonly rows: ProductEnvironment[]) {}
    async listByOrganization(org: string) {
        return this.rows.filter((e) => e.organizationId === org);
    }
    async get(org: string, id: string) {
        return this.rows.find((e) => e.organizationId === org && e.environmentId === id) ?? null;
    }
    async findByRepository(org: string, repo: string) {
        return this.rows.find((e) => e.organizationId === org && e.repositoryId === repo) ?? null;
    }
    async listByRepository(org: string, repo: string) {
        return this.rows.filter((e) => e.organizationId === org && e.repositoryId === repo);
    }
    async create(input: Parameters<ProductEnvironmentStore['create']>[0]): Promise<ProductEnvironment> {
        const e = { ...env(`env-${this.rows.length + 1}`, input.name ?? 'shop', input.scope ?? null), ...input, environmentId: `env-${this.rows.length + 1}`, state: 'setup_requested' as const };
        this.rows.push(e);
        return e;
    }
    async markSetupRequested() {}
    async setSubmittedRecipe() {}
    async updateSettings() {}
    async markPoolActivity() {}
    async setPoolApplied() {}
    async listPoolManagedAcrossOrganizations() {
        return [];
    }
}

const primary = (environmentId: string) => ({
    environmentId,
    organizationId: ORG,
    repositoryId: REPO,
    repositoryName: 'acme/shop',
    fullName: 'acme/shop',
    role: 'primary' as const,
    alias: 'shop',
    triggers: true,
    pairBranches: false,
});

const automatic: RuntimeRepositorySettingsRecord = { repositoryId: REPO, pilot: true, whoCanAsk: 'writers', mode: 'rules', rules: [{ conditions: [{ field: 'changed_paths', matches: '**' }] }] };

async function world(files: Array<{ path: string; patch?: string }>, envs?: ProductEnvironment[], settingUp: string[] = []) {
    const environments = new Environments(
        envs ?? [
            env('env-legacy', 'legacy', { paths: ['legacy/app/**'], ignore: ['**/*.md'] }),
            env('env-mobile', 'Mobile apps', { paths: ['apps/mobile/**'] }),
            env('env-self', 'self-hosted', { paths: ['**/*selfhosted*'], diffMentions: ['isSelfHosted', 'API_CLOUD_MODE'] }),
        ],
    );
    const rows = new InMemoryEnvironmentRepositories(environments.rows);
    for (const e of environments.rows) await rows.add(primary(e.environmentId));
    const members = new RuntimeEnvironmentMembers(environments, rows);
    const git = {
        getPullRequestHead: jest.fn(async () => ({ headSha: SHA, baseSha: BASE_SHA, fork: false, state: 'open' as const, headBranch: 'feat/x' })),
        getPullRequestDiff: jest.fn(async () => ({ files: files.map((f) => ({ patch: '', ...f })), truncated: false })),
        getDefaultBranchHead: jest.fn(async () => ({ status: 'ok' as const, branch: 'main', sha: BASE_SHA })),
        findOpenPullRequestByBranch: jest.fn(async () => null),
        readFileAtCommit: jest.fn(async () => null),
        userCanWrite: async () => true,
        isOrganizationMember: async () => true,
        isCommandByIdentity: async () => true,
        resolveGitIdentity: async () => null,
    };
    const outbox = new FakeOutbox();
    const targets = new InMemoryRunTargetStore();
    const enqueuer = new RuntimeRunEnqueuer(targets, outbox as any, { findTypeIntegration: async () => PlatformType.GITHUB }, environments);
    const tokens = { issue: jest.fn(async () => 'ghs_token') };
    const images = { get: async (_org: string, id: string) => ({ environmentId: id, organizationId: ORG, teamId: TEAM, repositoryId: REPO, imageId: `img-${id}`, expose: [] }) };
    const setups = {
        get: jest.fn(async (_org: string, id: string) => ({ state: settingUp.includes(id) ? 'setting_up' : 'active', organizationId: ORG }) as any),
        statuses: jest.fn(async (_org: string, ids: readonly string[]) => ids.map((environmentId) => ({ environmentId, state: settingUp.includes(environmentId) ? 'setting_up' : 'active' }) as any)),
    };
    const others = new RuntimeOtherEnvironmentsFiles(environments, setups);
    const builder = new RuntimeRunRequestBuilder(git as unknown as RuntimeGitPort, tokens, images, config({ runTokenSecret: SECRET }), clock, members, undefined, undefined, undefined, undefined, undefined, undefined, others);
    const pool = { onPullRequest: jest.fn(async () => undefined) };
    const replies = { answer: jest.fn(async (_r: { reason: string }) => ({ outcome: 'silent' as const })) };
    const useCase = new RuntimePullRequestTriggerUseCase(
        { listRepositories: async () => [automatic] },
        environments,
        await storeWith(),
        git as unknown as RuntimeGitPort,
        builder,
        enqueuer,
        setups,
        pool,
        members,
        replies,
        runtimeReleaseGate(),
    );
    const strip = ({ workflowType: _t, ...rest }: any) => rest;

    const requests = () => outbox.rows.filter((r) => r.payload.event_name === 'runtime.run.requested').map((r) => RuntimeRunRequestedSchema.parse(strip(r.payload.payload)));
    const requested = () => requests().map((r) => r.environment.environmentId);
    return { useCase, requests, requested, setups, targets, git, pool, replies, builder };
}

const event = (patch: Partial<RuntimePullRequestObserved> = {}): RuntimePullRequestObserved => ({
    organizationId: ORG,
    teamId: TEAM,
    repository: { id: REPO, name: 'acme/shop' },
    prNumber: 7,
    event: 'opened',
    headSha: SHA,
    labels: [],
    author: { login: 'dev', isBot: false },
    observedAt: NOW.toISOString(),
    ...patch,
});

const comment = (patch: Partial<RuntimePullRequestObserved> = {}) => event({ event: 'comment', commentId: 'c-1', commenter: { id: 'u-1', login: 'dev' }, ...patch });

describe('several environments of one repository', () => {
    describe("an automatic event where one environment's compose files moved on the base", () => {
        /** A PR in the legacy and mobile scopes; the mobile environment's base moved its compose file (legacy is listed first). */
        const pushed = async (settingUp: string[]) => {
            const w = await world([{ path: 'legacy/app/a.ts' }, { path: 'apps/mobile/b.tsx' }], undefined, settingUp);
            const build = w.builder.build.bind(w.builder);
            jest.spyOn(w.builder, 'build').mockImplementation(async (input) => {
                if (input.env.environmentId === 'env-mobile') throw new BaseEnvironmentChangedException('.kodus/runtime/compose.yml');
                return build(input);
            });
            await w.useCase.execute(event({ event: 'synchronize' }));
            return w;
        };

        it('is answered when no environment ran, even when another one skipped first for its own reason', async () => {
            const w = await pushed(['env-legacy']);
            expect(w.requested()).toEqual([]);
            expect(w.replies.answer.mock.calls.map(([r]) => r)).toEqual([{ organizationId: 'org-a', teamId: 'team-a', repositoryId: 'repo-1', prNumber: 7, headSha: 'a'.repeat(40), reason: 'base_environment_changed', oncePerPullRequest: true, changedFile: '.kodus/runtime/compose.yml' }]);
        });

        it('is not answered when another environment ran: the PR has its Proof, and "did not run" would be wrong', async () => {
            const w = await pushed([]);
            expect(w.requested()).toEqual(['env-legacy']);
            expect(w.replies.answer).not.toHaveBeenCalled();
        });
    });

    it('a PR runs only the environments whose scope it touches, each with its own Run id', async () => {
        const w = await world([{ path: 'legacy/app/dashboard/src/orders.vue' }]);
        expect(await w.useCase.execute(event())).toMatchObject({
            action: 'per_environment',
            outcomes: [
                { environmentId: 'env-legacy', action: 'enqueued', runId: deterministicUuid('pull_request', ORG, REPO, 7, SHA, 'env-legacy') },
                { environmentId: 'env-mobile', action: 'skipped', reason: 'not_in_scope' },
                { environmentId: 'env-self', action: 'skipped', reason: 'not_in_scope' },
            ],
        });
        expect(w.requested()).toEqual(['env-legacy']);
        // The diff is read once for every environment.
        expect(w.git.getPullRequestDiff).toHaveBeenCalledTimes(1);
    });

    it('a PR touching two apps runs both, in parallel Runs', async () => {
        const w = await world([{ path: 'legacy/app/a.ts' }, { path: 'apps/mobile/waiter/b.tsx' }]);
        await w.useCase.execute(event());
        expect(w.requested()).toEqual(['env-legacy', 'env-mobile']);
    });

    it('a Run is told which changed files another environment of the repository tests', async () => {
        const w = await world([{ path: 'legacy/app/a.ts' }, { path: 'apps/mobile/waiter/b.tsx' }, { path: 'infra/deploy.ts' }]);
        await w.useCase.execute(event());
        expect(w.requests().map((r) => [r.environment.environmentId, r.environment.filesOfOtherEnvironments])).toEqual([
            ['env-legacy', [{ path: 'apps/mobile/waiter/b.tsx', environment: 'Mobile apps' }]],
            ['env-mobile', [{ path: 'legacy/app/a.ts', environment: 'legacy' }]],
        ]);
    });

    it("the files of an environment still in setup stay the Run's own: nothing tests them yet", async () => {
        const w = await world([{ path: 'legacy/app/a.ts' }, { path: 'apps/mobile/waiter/b.tsx' }], undefined, ['env-mobile']);
        await w.useCase.execute(event());
        expect(w.requests().map((r) => r.environment)).toEqual([expect.not.objectContaining({ filesOfOtherEnvironments: expect.anything() })]);
    });

    it.each([
        ['of another team, whose switches may be off', { teamId: 'team-2' }],
        ['with another rule for forks', { forkPullRequests: 'skip' as const }],
    ])("the files of an environment %s stay the Run's own", async (_what, patch) => {
        const w = await world(
            [{ path: 'legacy/app/a.ts' }, { path: 'apps/mobile/waiter/b.tsx' }],
            [env('env-legacy', 'legacy', { paths: ['legacy/app/**'] }), { ...env('env-mobile', 'Mobile apps', { paths: ['apps/mobile/**'] }), ...patch }],
        );
        const built = await w.builder.build({ env: { environmentId: 'env-legacy', organizationId: ORG, teamId: TEAM, repositoryId: REPO, repositoryName: 'acme/shop' }, prNumber: 7, head: { headSha: SHA, baseSha: BASE_SHA, fork: false }, trigger: 'comment' });
        expect(built.environment.filesOfOtherEnvironments).toBeUndefined();
    });

    it("a setup that cannot be read leaves every file the Run's own, and the Run still goes", async () => {
        const w = await world([{ path: 'legacy/app/a.ts' }, { path: 'apps/mobile/waiter/b.tsx' }]);
        const env = (await w.builder.build({ env: { environmentId: 'env-legacy', organizationId: ORG, teamId: TEAM, repositoryId: REPO, repositoryName: 'acme/shop' }, prNumber: 7, head: { headSha: SHA, baseSha: BASE_SHA, fork: false }, trigger: 'comment' })).environment;
        expect(env.filesOfOtherEnvironments).toHaveLength(1);
        w.setups.statuses.mockRejectedValue(new Error('the reader is down'));
        const again = await w.builder.build({ env: { environmentId: 'env-legacy', organizationId: ORG, teamId: TEAM, repositoryId: REPO, repositoryName: 'acme/shop' }, prNumber: 7, head: { headSha: SHA, baseSha: BASE_SHA, fork: false }, trigger: 'comment' });
        expect(again.environment.filesOfOtherEnvironments).toBeUndefined();
    });

    it('one product in two shapes: a changed line reading the mode also runs the self-hosted environment', async () => {
        const w = await world([{ path: 'legacy/app/auth.ts', patch: '@@ -1 +1,2 @@\n+if (isSelfHosted) return;' }]);
        await w.useCase.execute(event());
        expect(w.requested()).toEqual(['env-legacy', 'env-self']);
    });

    it('a PR that only changes ignored files runs nothing of that environment', async () => {
        const w = await world([{ path: 'legacy/app/README.md' }]);
        expect(await w.useCase.execute(event())).toMatchObject({ action: 'per_environment', outcomes: [{ reason: 'not_in_scope' }, { reason: 'not_in_scope' }, { reason: 'not_in_scope' }] });
        expect(w.requested()).toEqual([]);
    });

    it('an environment a PR is outside of says so before its setup: not "not ready", and its machines stay cold', async () => {
        const w = await world([{ path: 'legacy/app/a.ts' }], undefined, ['env-mobile']);
        expect(await w.useCase.execute(event())).toMatchObject({
            outcomes: [{ environmentId: 'env-legacy', action: 'enqueued' }, { environmentId: 'env-mobile', reason: 'not_in_scope' }, { environmentId: 'env-self', reason: 'not_in_scope' }],
        });
        expect((w.pool.onPullRequest.mock.calls as unknown as Array<[ProductEnvironment]>).map(([e]) => e.environmentId)).toEqual(['env-legacy']);
        // Named, it is the setup that answers.
        expect(await w.useCase.execute(comment({ environments: ['mobile-apps'] }))).toMatchObject({
            outcomes: [{ reason: 'environment_not_named' }, { environmentId: 'env-mobile', reason: 'environment_not_ready' }, { reason: 'environment_not_named' }],
        });
    });

    it('a comment nothing ran for is answered about the environment the PR needs, not the scope of the others', async () => {
        const w = await world([{ path: 'apps/mobile/waiter/a.tsx' }], undefined, ['env-mobile']);
        await w.useCase.execute(comment());
        expect(w.replies.answer.mock.calls.map(([r]) => r.reason)).toEqual(['environment_not_ready']);
        const none = await world([{ path: 'infra/main.tf' }]);
        await none.useCase.execute(comment());
        expect(none.replies.answer.mock.calls.map(([r]) => r.reason)).toEqual(['not_in_scope']);
    });

    it('`@kody proof mobile-apps` runs the named environment whatever its scope, and only it', async () => {
        const w = await world([{ path: 'legacy/app/a.ts' }]);
        expect(await w.useCase.execute(comment({ environments: ['mobile-apps'] }))).toMatchObject({
            action: 'per_environment',
            outcomes: [
                { environmentId: 'env-legacy', action: 'skipped', reason: 'environment_not_named' },
                { environmentId: 'env-mobile', action: 'enqueued', trigger: 'comment' },
                { environmentId: 'env-self', action: 'skipped', reason: 'environment_not_named' },
            ],
        });
        expect(w.requested()).toEqual(['env-mobile']);
    });

    it('a name no environment has is answered, and nothing runs', async () => {
        const w = await world([{ path: 'legacy/app/a.ts' }]);
        expect(await w.useCase.execute(comment({ environments: ['backend'] }))).toEqual({ action: 'skipped', reason: 'environment_not_found' });
        expect(w.requested()).toEqual([]);
    });

    it('`@kody proof` alone runs the environments the PR needs, and says so when it needs none', async () => {
        const w = await world([{ path: 'apps/mobile/owner/a.tsx' }]);
        await w.useCase.execute(comment());
        expect(w.requested()).toEqual(['env-mobile']);
        const none = await world([{ path: 'infra/main.tf' }]);
        expect(await none.useCase.execute(comment())).toMatchObject({ action: 'per_environment', outcomes: [{ reason: 'not_in_scope' }, { reason: 'not_in_scope' }, { reason: 'not_in_scope' }] });
    });

    it('an environment without a scope keeps running every PR, beside scoped ones', async () => {
        const w = await world([{ path: 'infra/main.tf' }], [env('env-all', 'shop', null), env('env-mobile', 'mobile', { paths: ['apps/mobile/**'] })]);
        await w.useCase.execute(event());
        expect(w.requested()).toEqual(['env-all']);
    });

    it("a repository's only environment, with no scope, keeps the Run id it always had", async () => {
        const w = await world([{ path: 'src/a.ts' }], [env('env-1', 'shop', null)]);
        expect(await w.useCase.execute(event())).toMatchObject({ action: 'enqueued', runId: deterministicUuid('pull_request', ORG, REPO, 7, SHA) });
    });

    it('each scoped environment publishes under its own comment and check, named after it; the repository slot stays where it was', async () => {
        const w = await world([{ path: 'legacy/app/a.ts' }, { path: 'apps/mobile/waiter/b.tsx' }], [
            env('env-all', 'shop', null, '2026-12-01T00:00:00.000Z'),
            env('env-legacy', 'legacy', { paths: ['legacy/app/**'] }, '2026-12-02T00:00:00.000Z'),
            env('env-mobile', 'Mobile apps', { paths: ['apps/mobile/**'] }, '2026-12-03T00:00:00.000Z'),
        ]);
        const outcome: any = await w.useCase.execute(event());
        const slot = async (environmentId: string) => {
            const runId = outcome.outcomes.find((o: any) => o.environmentId === environmentId).runId;
            const target = (await w.targets.get(runId))!;
            return publishEnvironmentOf({ repositoryId: target.repositoryId, workspace: target.workspace, publishEnvironment: target.publishEnvironment });
        };
        const all = await slot('env-all');
        const legacy = await slot('env-legacy');
        const mobile = await slot('env-mobile');
        // The oldest environment without a scope keeps the comment and check open PRs already show.
        expect([checkNameOf(all), commentMarkerOf(all)]).toEqual(['Kody Proof', '<!-- kody-runtime:comment -->']);
        expect(checkNameOf(legacy)).toBe('Kody Proof (legacy)');
        expect(checkNameOf(mobile)).toBe('Kody Proof (Mobile apps)');
        expect(suiteCheckNameOf(mobile)).toMatch(/\(Mobile apps\)$/);
        // Three comments that never overwrite each other; the key is a digest, never the environment's id.
        expect(new Set([commentMarkerOf(all), commentMarkerOf(legacy), commentMarkerOf(mobile)]).size).toBe(3);
        expect(commentMarkerOf(legacy)).not.toContain('env-legacy');
    });

    it("a repository's only environment keeps its slot even with a scope", async () => {
        const w = await world([{ path: 'legacy/app/a.ts' }], [env('env-legacy', 'legacy', { paths: ['legacy/app/**'] })]);
        const outcome: any = await w.useCase.execute(event());
        expect((await w.targets.get(outcome.runId))!.publishEnvironment).toBeUndefined();
    });
});

describe('creating another environment of the repository', () => {
    const creator = (rows: ProductEnvironment[]) => {
        const environments = new Environments(rows);
        const members = new RuntimeEnvironmentMembers(environments, new InMemoryEnvironmentRepositories(environments.rows));
        const requester = { request: jest.fn(async (e: ProductEnvironment) => e) };
        const orgRepos = { list: async () => ({ teamId: TEAM, repositories: [{ repositoryId: REPO, repositoryName: 'acme/shop' }] }) };
        return { environments, create: new CreateRuntimeEnvironmentUseCase(environments, orgRepos, realAuthorization(), requester as any, members) };
    };

    it('keeps its scope, beside the environment the repository already has', async () => {
        const c = creator([env('env-0', 'shop', null)]);
        const created = await c.create.execute({ user: user(Role.OWNER), name: 'Mobile apps', repositoryId: REPO, scope: { paths: ['apps/mobile/**'] } });
        expect(created).toMatchObject({ name: 'Mobile apps', scope: { paths: ['apps/mobile/**'] } });
        expect(c.environments.rows).toHaveLength(2);
    });

    it('refuses a name a sibling already has, written the way a comment writes it, and a scope it cannot read', async () => {
        const c = creator([env('env-0', 'Mobile apps', { paths: ['apps/mobile/**'] })]);
        await expect(c.create.execute({ user: user(Role.OWNER), name: 'mobile  APPS', repositoryId: REPO })).rejects.toThrow('already named');
        await expect(c.create.execute({ user: user(Role.OWNER), name: 'backend', repositoryId: REPO, scope: { paths: ['../x'] } })).rejects.toThrow('repository-relative');
        expect(c.environments.rows).toHaveLength(1);
    });
});

