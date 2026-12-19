import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { DataSource } from 'typeorm';
import { CreateRuntimeProductSettings2026103000000001 } from '@libs/core/infrastructure/database/typeorm/migrations/2026103000000001-CreateRuntimeProductSettings';
import { CreateRuntimeSecrets2026111200000010 } from '@libs/core/infrastructure/database/typeorm/migrations/2026111200000010-CreateRuntimeSecrets';
import { EnvironmentConfiguration2026120500000000 } from '@libs/core/infrastructure/database/typeorm/migrations/2026120500000000-EnvironmentConfiguration';
import { AddRuntimeLoginEmailRef2026122000000000 } from '@libs/core/infrastructure/database/typeorm/migrations/2026122000000000-AddRuntimeLoginEmailRef';
import { EnvironmentConfigurationUseCase } from '../application/use-cases/environment-configuration.use-case';
import { EnvironmentBindingInputs } from '../application/environment-binding-inputs.service';
import { TypeOrmEnvironmentConfigurationStore } from '../infrastructure/typeorm-environment-configuration.store';
import { TypeOrmSql } from '../infrastructure/typeorm-sql';

const url = process.env.RUNTIME_IT_DATABASE_URL;
(url && process.env.SKIP_INTEGRATION !== 'true' ? describe : describe.skip)(
    'Runtime configuration on an active product environment',
    () => {
        const organizationId = 'test-org',
            environmentId = randomUUID();
        const caller = { organizationId, environmentId, credentials: true, actor: randomUUID(), user: {} };
        const schema = 'it_bindings_' + randomUUID().replaceAll('-', '');
        let admin: Pool, source: DataSource, actions: EnvironmentConfigurationUseCase, inputs: EnvironmentBindingInputs;
        const writes: string[] = [];
        beforeAll(async () => {
            admin = new Pool({ connectionString: url });
            await admin.query('CREATE SCHEMA ' + schema);
            source = await new DataSource({
                type: 'postgres',
                url,
                extra: { options: '-c search_path=' + schema },
                entities: [],
            }).initialize();
            const runner = source.createQueryRunner();
            try {
                await runner.query(
                    "CREATE FUNCTION uuid_generate_v4() RETURNS uuid LANGUAGE sql AS 'SELECT gen_random_uuid()'",
                );
                await new CreateRuntimeProductSettings2026103000000001().up(runner);
                await new CreateRuntimeSecrets2026111200000010().up(runner);
                await new EnvironmentConfiguration2026120500000000().up(runner);
                await new AddRuntimeLoginEmailRef2026122000000000().up(runner);
            } finally {
                await runner.release();
            }
            await source.query(
                "INSERT INTO runtime_environments (uuid,organization_id,team_id,repository_id,repository_name,state) VALUES ($1,$2,'team','repo','org/repo','active')",
                [environmentId, organizationId],
            );
            await source.query('CREATE TABLE test_outbox (revision text PRIMARY KEY)');
            const store = new TypeOrmEnvironmentConfigurationStore(new TypeOrmSql(source), {
                create: async (msg: { revision: string }, manager: DataSource) =>
                    manager.query('INSERT INTO test_outbox VALUES ($1)', [msg.revision]),
            } as never);
            inputs = new EnvironmentBindingInputs(store, { secretSealKey: '0'.repeat(64) } as never);
            actions = new EnvironmentConfigurationUseCase(
                { ensure: jest.fn() } as never,
                {
                    command: async (_env: unknown, _user: unknown, opts: { key: string }) => ({ revision: opts.key }),
                } as never,
                undefined as never,
                store,
                { get: async () => ({ ...caller, repositoryId: 'repo' }) } as never,
                { get: async () => ({ state: 'active' }) } as never,
                { list: async () => [] } as never,
                {
                    writeEnvironment: async (_org: string, _env: string, ref: string) => {
                        writes.push(ref);
                    },
                } as never,
            );
        });
        afterAll(async () => {
            await source?.destroy();
            if (admin) {
                await admin.query('DROP SCHEMA ' + schema + ' CASCADE');
                await admin.end();
            }
        });
        it('keeps the old suite value until setup succeeds and commits the effective revision with its outbox entry', async () => {
            const row = await actions.change(caller, 'variables', 'create', undefined, {
                name: 'REGION',
                scope: 'e2e',
                kind: 'plain',
                plainValue: 'old',
            });
            await actions.change(caller, 'variables', 'edit', row.id, { version: 1, scope: 'both', plainValue: 'new' });
            const [{ revision }] = await source.query('SELECT revision FROM test_outbox');
            expect((await inputs.pin(caller, 'old-run', true)).suite?.plain).toEqual({ REGION: 'old' });
            expect((await inputs.pin(caller, 'new-run', true, revision)).suite?.plain.REGION).toBeUndefined();
            const [{ state, configuration_setup_revision }] = await source.query(
                'SELECT state, configuration_setup_revision FROM runtime_environments',
            );
            expect([state, configuration_setup_revision]).toEqual(['setup_requested', revision]);
        });
        it('serializes writes racing on the same credential version and keeps values out of reads and SQL', async () => {
            const account = await actions.change(caller, 'accounts', 'create', undefined, {
                role: 'admin',
                method: 'header_token',
                header: 'Authorization',
                service: 'api',
                value: 'fixture-secret',
                tokenEnv: 'TEST_TOKEN',
            });
            const results = await Promise.allSettled(
                [1, 2].map(() =>
                    actions.change(caller, 'accounts', 'rotate', account.id, { version: 1, value: 'rotated-secret' }),
                ),
            );
            expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
            expect(writes).toHaveLength(2);
            const [row] = await source.query('SELECT * FROM runtime_environment_auth_accounts');
            expect(row.version).toBe(2);
            expect(JSON.stringify(row)).not.toMatch(/fixture-secret|rotated-secret/);
            const view = await actions.view(caller);
            expect(JSON.stringify(view)).not.toMatch(/secretRef|secretVersion|rotated-secret/);
        });
    },
);
