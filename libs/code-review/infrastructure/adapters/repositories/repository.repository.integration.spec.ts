import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { EntitySchema } from 'typeorm';
import { KodusDataSource } from '@libs/core/infrastructure/database/typeorm/kodus-data-source';

import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';

import { RepositoryRepository } from './repository.repository';
import { AstEdgeModel } from './schemas/astEdge.model';
import { AstNodeModel } from './schemas/astNode.model';
import { RepositoryModel } from './schemas/repository.model';

const schema = `it_repo_link_${randomUUID().replace(/-/g, '')}`;
const IntegrationConfigRow = new EntitySchema<{ uuid: string }>({
    name: 'IntegrationConfigRow',
    tableName: 'integration_configs',
    schema,
    columns: { uuid: { type: 'uuid', primary: true } },
});
const db = new KodusDataSource({
    type: 'postgres',
    host: process.env.TEST_PG_HOST ?? 'localhost',
    port: Number(
        process.env.TEST_PG_PORT ?? process.env.API_PG_DB_PORT ?? 5432,
    ),
    username:
        process.env.TEST_PG_USER ??
        process.env.API_PG_DB_USERNAME ??
        'kodusdev',
    password:
        process.env.TEST_PG_PASSWORD ??
        process.env.API_PG_DB_PASSWORD ??
        'kodusdev',
    database:
        process.env.TEST_PG_DB ?? process.env.API_PG_DB_DATABASE ?? 'kodus_db',
    schema,
    entities: [
        RepositoryModel,
        AstNodeModel,
        AstEdgeModel,
        IntegrationConfigRow,
    ],
    // The schema first, so the unqualified tables in the record's SQL are
    // this test's own; public only for the uuid default.
    extra: { options: `-c search_path=${schema},public` },
});

const run =
    process.env.SKIP_INTEGRATION !== 'true' &&
    (process.env.TEST_PG_PORT ||
        process.env.API_PG_DB_PORT ||
        process.env.CI === 'true');

(run ? describe : describe.skip)(
    'repository record link to its Git connection, in Postgres',
    () => {
        let repositories: RepositoryRepository;
        let externalId = 0;

        const config = async () => {
            const uuid = randomUUID();
            await db.getRepository(IntegrationConfigRow).insert({ uuid });
            return uuid;
        };
        const record = async (integrationConfigId: string) => {
            const row = {
                uuid: randomUUID(),
                integrationConfigId,
                externalId: String(++externalId),
                name: 'repo',
                fullName: 'acme/repo',
                platform: PlatformType.GITLAB,
            };
            await db.getRepository(RepositoryModel).insert(row);
            return row;
        };
        const stored = (uuid: string) =>
            db
                .getRepository(RepositoryModel)
                .findOneByOrFail({ uuid })
                .then((row) => row.integrationConfigId);
        const reuse = (
            row: { externalId: string; platform: string },
            integrationConfigId: string,
        ) =>
            repositories.findOrCreate({
                integrationConfigId,
                externalId: row.externalId,
                name: 'repo',
                fullName: 'acme/repo',
                platform: row.platform,
            });

        beforeAll(async () => {
            await db.initialize();
            await db.query(`CREATE SCHEMA ${schema}`);
            await db.synchronize();
            repositories = new RepositoryRepository(
                db.getRepository(RepositoryModel),
            );
        });
        afterAll(async () => {
            if (!db.isInitialized) return;
            try {
                await db.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
            } finally {
                await db.destroy();
            }
        });
        afterEach(() => jest.restoreAllMocks());

        it('creates a new record under the given config', async () => {
            const configId = await config();

            const created = await repositories.findOrCreate({
                integrationConfigId: configId,
                externalId: 'new-repo',
                name: 'repo',
                fullName: 'acme/repo',
                platform: PlatformType.GITLAB,
            });

            expect(created.integrationConfigId).toBe(configId);
            expect(await stored(created.uuid)).toBe(configId);
        });

        it('relinks a record that holds a team id', async () => {
            const teamId = randomUUID();
            const configId = await config();
            const row = await record(teamId);

            const found = await reuse(row, configId);

            expect(found.integrationConfigId).toBe(configId);
            expect(await stored(row.uuid)).toBe(configId);
        });

        it('relinks a record whose config was deleted', async () => {
            const deletedConfigId = await config();
            const row = await record(deletedConfigId);
            await db
                .getRepository(IntegrationConfigRow)
                .delete({ uuid: deletedConfigId });
            const configId = await config();

            const found = await reuse(row, configId);

            expect(found.integrationConfigId).toBe(configId);
            expect(await stored(row.uuid)).toBe(configId);
        });

        it("keeps a record linked to another team's live config", async () => {
            const otherTeamConfigId = await config();
            const row = await record(otherTeamConfigId);
            const configId = await config();

            const found = await reuse(row, configId);

            expect(found.integrationConfigId).toBe(otherTeamConfigId);
            expect(await stored(row.uuid)).toBe(otherTeamConfigId);
        });

        it('never relinks to an id that is not a config', async () => {
            const teamId = randomUUID();
            const row = await record(teamId);

            const found = await reuse(row, randomUUID());

            expect(found.integrationConfigId).toBe(teamId);
            expect(await stored(row.uuid)).toBe(teamId);
        });

        it('runs no update for a record already under the config', async () => {
            const configId = await config();
            const row = await record(configId);
            const query = jest.spyOn(
                db.getRepository(RepositoryModel),
                'query',
            );

            const found = await reuse(row, configId);

            expect(found.integrationConfigId).toBe(configId);
            expect(query).not.toHaveBeenCalled();
        });
    },
);
