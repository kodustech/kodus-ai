import { IndexRuntimeGitSource2026121500000002 } from '@libs/core/infrastructure/database/typeorm/migrations/2026121500000002-IndexRuntimeGitSource';
import { Role } from '@libs/identity/domain/permissions/enums/permissions.enum';
import { RuntimeEnvironmentMembers } from '../application/environment-members.service';
import { GetRuntimeEnvironmentSuiteUseCase } from '../application/use-cases/suite.use-cases';
import type { RuntimeSuiteReader } from '../domain/suite';
import { RuntimePoolController } from '../application/pool-controller.service';
import { UpdateEnvironmentSettingsUseCase } from '../application/use-cases/update-environment-settings.use-case';
import { clock, config, FakeOutbox, realAuthorization, user } from './fixtures';
import { MembershipPullRequestGate } from '../infrastructure/membership-pull-request.gate';
import { randomUUID } from 'crypto';

import { Pool } from 'pg';
import { DataSource } from 'typeorm';

import {
    RuntimeEnvironmentModel,
    RuntimeEnvironmentRepositoryModel,
    RuntimeFindingFeedbackModel,
    RuntimeFindingIntentModel,
    RuntimeRepositorySettingsModel,
    RuntimeSettingsModel,
} from '../infrastructure/runtime-product.models';
import {
    TypeOrmEnvironmentRepositoryStore,
    TypeOrmFindingFeedbackStore,
    TypeOrmFindingIntentStore,
    TypeOrmProductEnvironmentStore,
    TypeOrmRuntimeSettingsStore,
} from '../infrastructure/typeorm-runtime-product.stores';
import { describeEnvironmentRepositoryStore } from './environment-repositories.contract';

// The product's Runtime stores against real Postgres: every read and write
// names the org, and another org's row reads as absent and is never written.
// The tables come from the entities (synchronize) in a throwaway schema.

// Opt-in: runs against the Postgres RUNTIME_IT_DATABASE_URL names (locally
// postgres://runtime:runtime@localhost:5442/kodus_runtime_it), and skips when
// none is named, as in the backend CI suite, which starts no such database.
const url = process.env.RUNTIME_IT_DATABASE_URL ?? '';
const skip = !url || process.env.SKIP_INTEGRATION === 'true';
const schema = `it_runtime_product_${process.pid}_${Date.now()}`;

const ORG_A = 'org-a';
const ORG_B = 'org-b';

(skip ? describe.skip : describe)('Runtime product stores (integration, real Postgres)', () => {
    let admin: Pool;
    let source: DataSource;

    beforeAll(async () => {
        admin = new Pool({ connectionString: url, max: 1 });
        await admin.query(`CREATE SCHEMA "${schema}"`);
        source = new DataSource({
            type: 'postgres',
            url,
            schema,
            entities: [RuntimeEnvironmentModel, RuntimeEnvironmentRepositoryModel, RuntimeSettingsModel, RuntimeRepositorySettingsModel, RuntimeFindingFeedbackModel, RuntimeFindingIntentModel],
            synchronize: true,
            uuidExtension: 'pgcrypto',
            installExtensions: false,
            extra: { max: 2 },
        });
        await source.initialize();
    });

    afterAll(async () => {
        await source?.destroy();
        if (admin) {
            await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
            await admin.end();
        }
    });

    it('applies and reverts the Git source index through the production transaction mode', async () => {
        const migrations = new DataSource({
            type: 'postgres', url, schema, migrationsTransactionMode: 'each',
            migrations: [IndexRuntimeGitSource2026121500000002],
            extra: { options: `-c search_path=${schema}`, max: 2 },
        });
        await migrations.initialize();
        try {
            const indexes = () => migrations.query("SELECT indexname FROM pg_indexes WHERE schemaname = current_schema() AND indexname = 'runtime_git_source_branch_idx'");
            const expected = [{ indexname: 'runtime_git_source_branch_idx' }];
            await migrations.runMigrations();
            expect(await indexes()).toEqual(expected);
            await migrations.undoLastMigration();
            expect(await indexes()).toEqual([]);
            await migrations.runMigrations();
            expect(await indexes()).toEqual(expected);
            await migrations.undoLastMigration({ transaction: 'none' });
            expect(await indexes()).toEqual([]);
        } finally {
            await migrations.destroy();
        }
    });

    describe('TypeOrmProductEnvironmentStore', () => {
        const store = () => new TypeOrmProductEnvironmentStore(source.getRepository(RuntimeEnvironmentModel));
        it('allows only the chosen configuration branch to rebuild the owning environment, never PR events', async () => {
            const env = await store().create({ organizationId: ORG_A, teamId: 'a', repositoryId: 'checkout', repositoryName: 'org/checkout' });
            const gitSource = { repositoryId: 'infra', repositoryName: 'org/infra', branch: 'release', path: 'shop.yaml' };
            await store().setSubmittedRecipe(ORG_A, env.environmentId, { gitSource, content: 'version: 1', submittedAt: new Date().toISOString(), keyId: 'owner' });
            const gate = new MembershipPullRequestGate(source.getRepository(RuntimeEnvironmentRepositoryModel), source.getRepository(RuntimeEnvironmentModel));
            const push = { organizationId: ORG_A, repositoryId: 'infra', branch: 'release', defaultBranch: false };
            expect(await gate.shouldRecord(push)).toBe(false);
            expect(await gate.shouldRecordPush(push)).toBe(true);
            expect(await gate.shouldRecordPush({ ...push, organizationId: ORG_B })).toBe(false);
            expect(await gate.shouldRecordPush({ ...push, branch: 'main', defaultBranch: true })).toBe(false);
            expect((await store().listByRecipeRepository(ORG_A, 'infra')).map(e => e.environmentId)).toEqual([env.environmentId]);
            expect(await store().listByRecipeRepository(ORG_B, 'infra')).toEqual([]);
            await store().setSubmittedRecipe(ORG_A, env.environmentId, { content: 'version: 1', submittedAt: new Date().toISOString(), keyId: 'owner' });
            expect(await gate.shouldRecordPush(push)).toBe(false);
        });

        const create = (organizationId: string, repositoryId = randomUUID()) =>
            store().create({ organizationId, teamId: `team-${organizationId}`, repositoryId, repositoryName: 'acme/shop' });

        it('another org reads none of the environment', async () => {
            const env = await create(ORG_A);
            expect(await store().get(ORG_A, env.environmentId)).toMatchObject({ environmentId: env.environmentId, organizationId: ORG_A });
            expect(await store().get(ORG_B, env.environmentId)).toBeNull();
            expect(await store().findByRepository(ORG_B, env.repositoryId)).toBeNull();
            expect((await store().listByOrganization(ORG_B)).map((e) => e.environmentId)).not.toContain(env.environmentId);
            // An id that is not a uuid never reaches Postgres.
            expect(await store().get(ORG_A, 'not-a-uuid')).toBeNull();
        });

        it('the same repository in two orgs is two environments', async () => {
            const repo = randomUUID();
            const a = await create(ORG_A, repo);
            const b = await create(ORG_B, repo);
            expect(a.environmentId).not.toBe(b.environmentId);
            // Environments are standalone and may share a repository (15c3d9fe03): a second create is a new environment of that org.
            const again = await create(ORG_A, repo);
            expect([a.environmentId, b.environmentId]).not.toContain(again.environmentId);
            expect(await store().get(ORG_B, again.environmentId)).toBeNull();
        });

        it('writes all settings in one update, and never another org\'s environment', async () => {
            const env = await create(ORG_A);
            const policy = { schedule: { timezone: 'UTC', days: ['mon' as const], start: '08:00', end: '19:00' }, monthlyBudgetUsd: 10 };
            await store().updateSettings(ORG_B, env.environmentId, { diagnosticHold: true, poolSize: 3 });
            await store().markSetupRequested(ORG_B, env.environmentId, new Date());
            await store().markPoolActivity(ORG_B, env.environmentId, new Date());
            await store().setPoolApplied(ORG_B, env.environmentId, 3, { month: '2026-11', machineMinutes: 1, countedAt: new Date().toISOString() });
            const untouched = await store().get(ORG_A, env.environmentId);
            expect(untouched).toMatchObject({ diagnosticHold: false, poolSize: null, poolActivityAt: null, poolAppliedSize: null });
            expect(untouched).not.toHaveProperty('setupRequestedAt');

            await store().updateSettings(ORG_A, env.environmentId, { diagnosticHold: true, machineSize: 'medium', forkPullRequests: 'skip', poolSize: 2, poolPolicy: policy as never });
            expect(await store().get(ORG_A, env.environmentId)).toMatchObject({ diagnosticHold: true, machineSize: 'medium', forkPullRequests: 'skip', poolSize: 2, poolPolicy: policy });
            // A field left out keeps its value; an empty patch writes nothing.
            await store().updateSettings(ORG_A, env.environmentId, { poolSize: null });
            await store().updateSettings(ORG_A, env.environmentId, {});
            expect(await store().get(ORG_A, env.environmentId)).toMatchObject({ diagnosticHold: true, machineSize: 'medium', poolSize: null });
        });
    });

    describeEnvironmentRepositoryStore('TypeORM, real Postgres', () => {
        const environments = new TypeOrmProductEnvironmentStore(source.getRepository(RuntimeEnvironmentModel));
        return {
            store: new TypeOrmEnvironmentRepositoryStore(source.getRepository(RuntimeEnvironmentRepositoryModel), source.getRepository(RuntimeEnvironmentModel)),
            environment: async (organizationId: string) =>
                (await environments.create({ organizationId, teamId: `team-${organizationId}`, repositoryId: randomUUID(), repositoryName: 'acme/shop' })).environmentId,
        };
    });

    it('deleting an environment deletes its repositories', async () => {
        const environments = new TypeOrmProductEnvironmentStore(source.getRepository(RuntimeEnvironmentModel));
        const store = new TypeOrmEnvironmentRepositoryStore(source.getRepository(RuntimeEnvironmentRepositoryModel), source.getRepository(RuntimeEnvironmentModel));
        const env = await environments.create({ organizationId: ORG_A, teamId: 'team-a', repositoryId: randomUUID(), repositoryName: 'acme/shop' });
        await store.add({ environmentId: env.environmentId, organizationId: ORG_A, repositoryId: env.repositoryId, repositoryName: 'acme/shop', fullName: 'acme/shop', role: 'primary', alias: 'shop', triggers: true, pairBranches: false });
        await source.getRepository(RuntimeEnvironmentModel).delete({ uuid: env.environmentId });
        expect(await store.listByEnvironment(ORG_A, env.environmentId)).toEqual([]);
    });

    describe('TypeOrmRuntimeSettingsStore', () => {
        const store = () => new TypeOrmRuntimeSettingsStore(source.getRepository(RuntimeSettingsModel), source.getRepository(RuntimeRepositorySettingsModel));

        it('another org reads none of the org or repository settings', async () => {
            const org = `org-${randomUUID()}`;
            const other = `org-${randomUUID()}`;
            await store().setTokenBudget(org, 5_000);
            await store().upsertRepository(org, { repositoryId: '42', pilot: true, whoCanAsk: 'maintainers' });
            expect(await store().getOrganization(org)).toEqual({ tokenBudgetPerDay: 5_000, exercisedLinesThresholdPercent: null, machineUsdPerHostHour: null, partlyTestedCheck: null });
            expect(await store().getOrganization(other)).toBeNull();
            expect(await store().listRepositories(org)).toEqual([expect.objectContaining({ repositoryId: '42', pilot: true, whoCanAsk: 'maintainers' })]);
            expect(await store().listRepositories(other)).toEqual([]);
        });

        it('the token budget and the exercised-lines threshold are written apart: one never clears the other', async () => {
            const org = `org-${randomUUID()}`;
            await store().setExercisedLinesThreshold(org, 30);
            expect(await store().getOrganization(org)).toEqual({ tokenBudgetPerDay: null, exercisedLinesThresholdPercent: 30, machineUsdPerHostHour: null, partlyTestedCheck: null });
            await store().setTokenBudget(org, 5_000);
            expect(await store().getOrganization(org)).toEqual({ tokenBudgetPerDay: 5_000, exercisedLinesThresholdPercent: 30, machineUsdPerHostHour: null, partlyTestedCheck: null });
            await store().setExercisedLinesThreshold(org, 0);
            expect(await store().getOrganization(org)).toEqual({ tokenBudgetPerDay: 5_000, exercisedLinesThresholdPercent: 0, machineUsdPerHostHour: null, partlyTestedCheck: null });
            await store().setExercisedLinesThreshold(org, null);
            expect(await store().getOrganization(org)).toEqual({ tokenBudgetPerDay: 5_000, exercisedLinesThresholdPercent: null, machineUsdPerHostHour: null, partlyTestedCheck: null });
        });

        it('the price per host-hour is written apart from the other settings, and reads back as a number', async () => {
            const org = `org-${randomUUID()}`;
            await store().setTokenBudget(org, 5_000);
            await store().setMachineUsdPerHostHour(org, 0.1344);
            expect(await store().getOrganization(org)).toEqual({ tokenBudgetPerDay: 5_000, exercisedLinesThresholdPercent: null, machineUsdPerHostHour: 0.1344, partlyTestedCheck: null });
            await store().setExercisedLinesThreshold(org, 30);
            expect(await store().getOrganization(org)).toMatchObject({ exercisedLinesThresholdPercent: 30, machineUsdPerHostHour: 0.1344 });
            await store().setMachineUsdPerHostHour(org, null);
            expect(await store().getOrganization(org)).toEqual({ tokenBudgetPerDay: 5_000, exercisedLinesThresholdPercent: 30, machineUsdPerHostHour: null, partlyTestedCheck: null });
        });

        it('a preview option the write leaves out keeps its stored value, and the other settings stay', async () => {
            const org = `org-${randomUUID()}`;
            const other = `org-${randomUUID()}`;
            const old = { enabled: true, forks: 'off', idleMinutes: 20, ceilingMinutes: 60, monthlyMachineMinutes: 600 } as const;
            await store().setPreviewSettings(org, old);
            expect(await store().getPreviewSettings(org)).toEqual({ ...old, whilePullRequestOpen: false });
            await store().setTokenBudget(org, 5_000);
            await store().setPreviewSettings(org, { ...old, whilePullRequestOpen: true });
            await store().setPreviewSettings(org, { ...old, enabled: false, monthlyMachineMinutes: null });
            expect(await store().getPreviewSettings(org)).toEqual({ ...old, enabled: false, monthlyMachineMinutes: null, whilePullRequestOpen: true });
            expect(await store().getOrganization(org)).toMatchObject({ tokenBudgetPerDay: 5_000 });
            await store().setTokenBudget(other, 1);
            await store().setPreviewSettings(other, old);
            expect(await store().getPreviewSettings(other)).toEqual({ ...old, whilePullRequestOpen: false });
        });

        it("the partly tested check is written apart from the other settings, and an unknown value reads as the default", async () => {
            const org = `org-${randomUUID()}`;
            await store().setTokenBudget(org, 5_000);
            await store().setPartlyTestedCheck(org, 'neutral');
            expect(await store().getOrganization(org)).toMatchObject({ tokenBudgetPerDay: 5_000, partlyTestedCheck: 'neutral' });
            await store().setPartlyTestedCheck(org, null);
            expect(await store().getOrganization(org)).toMatchObject({ tokenBudgetPerDay: 5_000, partlyTestedCheck: null });
        });

        it('the same repository in another org is its own row', async () => {
            const org = `org-${randomUUID()}`;
            const other = `org-${randomUUID()}`;
            await store().upsertRepository(org, { repositoryId: '42', pilot: true, whoCanAsk: 'maintainers' });
            await store().upsertRepository(other, { repositoryId: '42', pilot: false, whoCanAsk: 'writers' });
            expect(await store().listRepositories(org)).toEqual([expect.objectContaining({ pilot: true, whoCanAsk: 'maintainers' })]);
        });

        it('the reconciler discovers explicitly enabled CI with on-request Proofs and respects the organization and off switch', async () => {
            const org = randomUUID();
            const environments = new TypeOrmProductEnvironmentStore(source.getRepository(RuntimeEnvironmentModel));
            const rows = async () => (await store().listAutomaticAcrossOrganizations(1000)).filter((r) => r.organizationId === org);
            for (const mode of ['on_request', 'off'] as const) {
                await store().upsertRepository(org, { repositoryId: mode, pilot: true, whoCanAsk: 'writers', mode });
                const e = await environments.create({ organizationId: mode === 'off' ? org : randomUUID(), teamId: 'a', repositoryId: mode, repositoryName: 'acme/shop' });
                await environments.updateSettings(e.organizationId, e.environmentId, { suiteCi: true });
            }
            expect(await rows()).toHaveLength(0);
            const e = await environments.create({ organizationId: org, teamId: 'a', repositoryId: 'on_request', repositoryName: 'acme/shop' });
            await environments.updateSettings(org, e.environmentId, { suiteCi: true });
            expect(await rows()).toEqual([expect.objectContaining({ suiteOnlyEnvironmentId: e.environmentId, repositoryId: 'on_request' })]);
            const suiteCiPolicy = { merge: true, paths: ['src/**'] };
            const catalog = { list: async () => ({ teamId: e.teamId, repositories: [{ repositoryId: e.repositoryId, repositoryName: e.repositoryName, github: true }] }) };
            const update = new UpdateEnvironmentSettingsUseCase(
                environments, realAuthorization([e.repositoryId]), config(),
                new RuntimePoolController(environments, config(), new FakeOutbox(), clock), undefined, undefined, catalog,
            );
            await update.execute({
                user: user(Role.OWNER, { org }), environmentId: e.environmentId,
                body: { suiteCiPolicy, suiteCiEvents: ['synchronize', 'approved'] },
            });
            const reader = new TypeOrmProductEnvironmentStore(source.getRepository(RuntimeEnvironmentModel));
            const saved = await reader.get(org, e.environmentId);
            expect(saved?.suiteCiPolicy).toEqual(suiteCiPolicy);
            expect(saved?.suiteCiEvents).toEqual(['synchronize', 'approved']);
            const suite = new GetRuntimeEnvironmentSuiteUseCase(
                reader, realAuthorization([e.repositoryId]), RuntimeEnvironmentMembers.primaryOnly(reader),
                {
                    selectionState: async () => ({ off: false, fullPrsLeft: 0 }),
                    lastBaseline: async () => null,
                    lastBaselineRequest: async () => null,
                } as RuntimeSuiteReader,
                { readFileAtCommit: async () => null }, { get: async () => null }, config(), catalog,
            );
            const reloaded = await suite.execute({ user: user(Role.OWNER, { org }), environmentId: e.environmentId });
            expect(reloaded.ci.events).toEqual(['synchronize', 'approved']);
            await environments.updateSettings(org, e.environmentId, { suiteCiEvents: null });
            expect((await environments.get(org, e.environmentId))?.suiteCiEvents).toBeNull();
            await environments.updateSettings(org, e.environmentId, { suiteCi: false });
            expect(await rows()).toHaveLength(0);
        });

        it('reserves space for suite-only recovery and selects the same oldest enabled primary as normal CI', async () => {
            const org = randomUUID();
            const environments = new TypeOrmProductEnvironmentStore(source.getRepository(RuntimeEnvironmentModel));
            for (const repositoryId of ['a', 'b', 'c']) {
                await store().upsertRepository(org, { repositoryId, pilot: true, whoCanAsk: 'writers', mode: repositoryId === 'c' ? 'on_request' : 'rules' });
            }
            const create = async () => {
                const e = await environments.create({ organizationId: org, teamId: 'a', repositoryId: 'c', repositoryName: 'acme/shop' });
                await environments.updateSettings(org, e.environmentId, { suiteCi: true });
                return e;
            };
            const first = await create();
            const second = await create();
            const rows = await store().listAutomaticAcrossOrganizations(2);
            expect(rows).toHaveLength(2);
            expect(rows[0].suiteOnlyEnvironmentId).toBeUndefined();
            expect(rows[1]).toMatchObject({ organizationId: org, repositoryId: 'c', suiteOnlyEnvironmentId: first.environmentId });
            const next = await store().listAutomaticAcrossOrganizations(2, {
                rules: { organizationId: rows[0].organizationId, repositoryId: rows[0].repositoryId },
                suites: { organizationId: org, repositoryId: 'c' },
            });
            expect(next).toEqual([{ organizationId: org, repositoryId: 'b', updatedAt: expect.any(String) }]);
            await environments.updateSettings(org, first.environmentId, { suiteCi: false });
            expect((await store().listAutomaticAcrossOrganizations(2))[1].suiteOnlyEnvironmentId).toBe(second.environmentId);
            await environments.updateSettings(org, second.environmentId, { suiteCi: false });
        });

        it('the reconciler reads only repositories in mode rules, of every org, with when their settings last changed', async () => {
            const org = `org-${randomUUID()}`;
            const other = `org-${randomUUID()}`;
            await store().upsertRepository(org, { repositoryId: 'r-rules', pilot: true, whoCanAsk: 'writers', mode: 'rules', rules: [] });
            await store().upsertRepository(org, { repositoryId: 'r-asked', pilot: true, whoCanAsk: 'writers', mode: 'on_request' });
            await store().upsertRepository(org, { repositoryId: 'r-legacy', pilot: true, whoCanAsk: 'writers' });
            await store().upsertRepository(other, { repositoryId: 'r-off', pilot: false, whoCanAsk: 'writers', mode: 'off' });
            await store().upsertRepository(other, { repositoryId: 'r-rules', pilot: true, whoCanAsk: 'writers', mode: 'rules', rules: [] });
            const before = (await store().listAutomaticAcrossOrganizations(1_000)).filter((r) => r.organizationId === org && r.repositoryId === 'r-rules')[0];
            const rows = (await store().listAutomaticAcrossOrganizations(1_000)).filter((r) => r.organizationId === org || r.organizationId === other);
            expect(rows.map((r) => [r.organizationId, r.repositoryId]).sort()).toEqual([[org, 'r-rules'], [other, 'r-rules']].sort());
            // Saving the settings again moves the time: a PR updated before it is outside the reconciler's reach.
            await new Promise((r) => setTimeout(r, 20));
            await store().upsertRepository(org, { repositoryId: 'r-rules', pilot: true, whoCanAsk: 'writers', mode: 'rules', rules: [] });
            const after = (await store().listAutomaticAcrossOrganizations(1_000)).find((r) => r.organizationId === org && r.repositoryId === 'r-rules')!;
            expect(Date.parse(after.updatedAt)).toBeGreaterThan(Date.parse(before.updatedAt));
        });
    });

    describe('TypeOrmFindingFeedbackStore', () => {
        const store = () => new TypeOrmFindingFeedbackStore(source.getRepository(RuntimeFindingFeedbackModel));

        it('another org neither reads, clears nor overwrites a vote', async () => {
            const runId = randomUUID();
            const vote = { runId, probeId: 'p-1', userId: 'u-1' };
            await store().set({ ...vote, organizationId: ORG_A, value: 'up' });
            expect(await store().listForRun(ORG_B, runId)).toEqual([]);
            await store().set({ ...vote, organizationId: ORG_B, value: null });
            // Same Run, probe and user under another org: the row stays the first org's, with its value.
            await store().set({ ...vote, organizationId: ORG_B, value: 'down' });
            expect(await store().listForRun(ORG_A, runId)).toEqual([expect.objectContaining({ organizationId: ORG_A, value: 'up' })]);
            expect(await store().listForRun(ORG_B, runId)).toEqual([]);

            await store().set({ ...vote, organizationId: ORG_A, value: 'down' });
            expect(await store().listForRun(ORG_A, runId)).toEqual([expect.objectContaining({ value: 'down' })]);
            await store().set({ ...vote, organizationId: ORG_A, value: null });
            expect(await store().listForRun(ORG_A, runId)).toEqual([]);
        });
    });

    describe('TypeOrmFindingIntentStore', () => {
        const store = () => new TypeOrmFindingIntentStore(source.getRepository(RuntimeFindingIntentModel));

        it('another org neither reads, clears nor overwrites a mark', async () => {
            const runId = randomUUID();
            await store().set({ organizationId: ORG_A, runId, probeId: 'p-1', userId: 'u-1', intended: true });
            expect(await store().listForRun(ORG_B, runId)).toEqual([]);
            await store().set({ organizationId: ORG_B, runId, probeId: 'p-1', userId: 'u-2', intended: false });
            await store().set({ organizationId: ORG_B, runId, probeId: 'p-1', userId: 'u-2', intended: true });
            expect(await store().listForRun(ORG_A, runId)).toEqual([expect.objectContaining({ organizationId: ORG_A, userId: 'u-1' })]);
            expect(await store().listForRun(ORG_B, runId)).toEqual([]);

            // The latest marker of the same org wins.
            await store().set({ organizationId: ORG_A, runId, probeId: 'p-1', userId: 'u-3', intended: true });
            expect(await store().listForRun(ORG_A, runId)).toEqual([expect.objectContaining({ userId: 'u-3' })]);
        });
    });
});
