import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { KodusDataSource } from '@libs/core/infrastructure/database/typeorm/kodus-data-source';
import { RepositoriesKeyedByConnection2026121500000010 } from '@libs/core/infrastructure/database/typeorm/migrations/2026121500000010-RepositoriesKeyedByConnection';

import { RepositoryRepository } from './repository.repository';
import { AstEdgeModel } from './schemas/astEdge.model';
import { AstNodeModel } from './schemas/astNode.model';
import { AstGraphStatus, RepositoryModel } from './schemas/repository.model';

const schema = `it_repo_scope_${randomUUID().replace(/-/g, '')}`;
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
    entities: [RepositoryModel, AstNodeModel, AstEdgeModel],
    extra: { options: `-c search_path=${schema},public` },
});

const run =
    process.env.SKIP_INTEGRATION !== 'true' &&
    (process.env.TEST_PG_PORT ||
        process.env.API_PG_DB_PORT ||
        process.env.CI === 'true');

/** A team's Git connection: its REPOSITORIES row, on one server. */
async function connection(params: {
    teamId: string;
    platform: string;
    host?: string;
    listed?: string[];
}) {
    const authId = randomUUID();
    const integrationId = randomUUID();
    const configId = randomUUID();
    await db.query(
        `INSERT INTO auth_integrations (uuid, "authDetails") VALUES ($1, $2)`,
        [authId, params.host ? { host: params.host } : {}],
    );
    await db.query(
        `INSERT INTO integrations (uuid, platform, auth_integration_id) VALUES ($1, $2, $3)`,
        [integrationId, params.platform, authId],
    );
    await db.query(
        `INSERT INTO integration_configs (uuid, team_id, integration_id, "configKey", "configValue")
         VALUES ($1, $2, $3, 'repositories', $4)`,
        [
            configId,
            params.teamId,
            integrationId,
            JSON.stringify((params.listed ?? []).map((id) => ({ id }))),
        ],
    );
    return { configId, integrationId, teamId: params.teamId };
}

(run ? describe : describe.skip)(
    'repository records are scoped to one connection',
    () => {
        let repositories: RepositoryRepository;

        beforeAll(async () => {
            await db.initialize();
            await db.query(`CREATE SCHEMA ${schema}`);
            await db.synchronize();
            await db.query(
                `CREATE TABLE auth_integrations (uuid uuid PRIMARY KEY, "authDetails" jsonb)`,
            );
            await db.query(
                `CREATE TABLE integrations (uuid uuid PRIMARY KEY, platform text, auth_integration_id uuid)`,
            );
            await db.query(
                `CREATE TABLE integration_configs (uuid uuid PRIMARY KEY, team_id uuid, integration_id uuid, "configKey" text, "configValue" jsonb)`,
            );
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

        it('gives each server its own record and graph for a repository numbered alike', async () => {
            const a = await connection({
                teamId: randomUUID(),
                platform: 'FORGEJO',
                host: 'https://git.a.example',
            });
            const b = await connection({
                teamId: randomUUID(),
                platform: 'FORGEJO',
                host: 'https://git.b.example',
            });

            const recordA = await repositories.findOrCreate({
                integrationConfigId: a.configId,
                externalId: '1',
                name: 'a-repo',
                fullName: 'org-a/a-repo',
                platform: 'FORGEJO',
            });
            await db
                .getRepository(RepositoryModel)
                .update(
                    { uuid: recordA.uuid },
                    { astGraphStatus: AstGraphStatus.READY },
                );
            const recordB = await repositories.findOrCreate({
                integrationConfigId: b.configId,
                externalId: '1',
                name: 'b-repo',
                fullName: 'org-b/b-repo',
                platform: 'FORGEJO',
            });

            expect(recordB.uuid).not.toBe(recordA.uuid);
            expect(recordB.fullName).toBe('org-b/b-repo');
            expect(recordB.astGraphStatus).toBe(AstGraphStatus.PENDING);

            const readByB = await repositories.findForConnection({
                platform: 'FORGEJO',
                externalId: '1',
                teamId: b.teamId,
            });
            expect(readByB?.uuid).toBe(recordB.uuid);

            const readByA = await repositories.findForConnection({
                platform: 'FORGEJO',
                externalId: '1',
                teamId: a.teamId,
                integrationId: a.integrationId,
            });
            expect(readByA?.uuid).toBe(recordA.uuid);

            // A team with no connection holding the id gets nothing.
            await expect(
                repositories.findForConnection({
                    platform: 'FORGEJO',
                    externalId: '1',
                    teamId: randomUUID(),
                }),
            ).resolves.toBeNull();
        });

        it('returns no record when the team has two connections with the id and names none', async () => {
            const teamId = randomUUID();
            const first = await connection({
                teamId,
                platform: 'GITLAB',
                host: 'https://gitlab.one.example',
            });
            const second = await connection({
                teamId,
                platform: 'GITLAB',
                host: 'https://gitlab.two.example',
            });
            for (const config of [first, second]) {
                await repositories.findOrCreate({
                    integrationConfigId: config.configId,
                    externalId: '7',
                    name: 'repo',
                    fullName: `group/${config.configId}`,
                    platform: 'GITLAB',
                });
            }

            await expect(
                repositories.findForConnection({
                    platform: 'GITLAB',
                    externalId: '7',
                    teamId,
                }),
            ).resolves.toBeNull();
            const named = await repositories.findForConnection({
                platform: 'GITLAB',
                externalId: '7',
                teamId,
                integrationId: second.integrationId,
            });
            expect(named?.fullName).toBe(`group/${second.configId}`);
        });

        describe('migration', () => {
            const nodeCount = async (repoId: string) =>
                (
                    await db.query(
                        `SELECT count(*)::int AS n FROM ast_nodes WHERE repo_id = $1`,
                        [repoId],
                    )
                )[0].n;

            async function insertRecord(
                integrationConfigId: string,
                platform: string,
                externalId: string,
            ) {
                const uuid = randomUUID();
                await db.query(
                    `INSERT INTO repositories (uuid, integration_config_id, external_id, name, full_name, platform, ast_graph_status, ast_graph_node_count)
                     VALUES ($1, $2, $3, 'r', 'o/r', $4, 'ready', 1)`,
                    [uuid, integrationConfigId, externalId, platform],
                );
                await db.query(
                    `INSERT INTO ast_nodes (repo_id, name, kind, qualified_name, file_path) VALUES ($1, 'f', 'function', 'a.ts::f', 'a.ts')`,
                    [uuid],
                );
                return uuid;
            }

            it('drops a graph another server could have written, keeps the rest, and changes the key', async () => {
                await db.query(`DELETE FROM repositories`);
                await db.query(
                    `ALTER TABLE repositories DROP CONSTRAINT "UQ_repositories_connection_external"`,
                );
                await db.query(
                    `ALTER TABLE repositories ADD CONSTRAINT "UQ_repositories_platform_external" UNIQUE (platform, external_id)`,
                );

                // Two servers list Forgejo id 40: the record's graph is suspect.
                const owner = await connection({
                    teamId: randomUUID(),
                    platform: 'FORGEJO',
                    host: 'https://git.owner.example',
                    listed: ['40'],
                });
                await connection({
                    teamId: randomUUID(),
                    platform: 'FORGEJO',
                    host: 'https://git.other.example/',
                    listed: ['40'],
                });
                const shared = await insertRecord(
                    owner.configId,
                    'FORGEJO',
                    '40',
                );

                // Two teams on github.com list id 41: the same repository.
                const gh = await connection({
                    teamId: randomUUID(),
                    platform: 'GITHUB',
                    listed: ['41'],
                });
                await connection({
                    teamId: randomUUID(),
                    platform: 'GITHUB',
                    listed: ['41'],
                });
                const sameServer = await insertRecord(
                    gh.configId,
                    'GITHUB',
                    '41',
                );

                // Written with the team id before #2100.
                const legacyTeam = randomUUID();
                const legacyConnection = await connection({
                    teamId: legacyTeam,
                    platform: 'GITLAB',
                    listed: ['42'],
                });
                const legacy = await insertRecord(legacyTeam, 'GITLAB', '42');

                // Its connection is gone.
                const orphan = await insertRecord(randomUUID(), 'GITLAB', '43');

                const runner = db.createQueryRunner();
                try {
                    await new RepositoriesKeyedByConnection2026121500000010().up(
                        runner,
                    );
                } finally {
                    await runner.release();
                }

                const byId = async (uuid: string) =>
                    (
                        await db.query(
                            `SELECT integration_config_id, ast_graph_status::text AS status, ast_graph_node_count AS nodes
                               FROM repositories WHERE uuid = $1`,
                            [uuid],
                        )
                    )[0];

                expect(await byId(shared)).toEqual({
                    integration_config_id: owner.configId,
                    status: 'pending',
                    nodes: 0,
                });
                expect(await nodeCount(shared)).toBe(0);

                expect((await byId(sameServer)).status).toBe('ready');
                expect(await nodeCount(sameServer)).toBe(1);

                expect((await byId(legacy)).integration_config_id).toBe(
                    legacyConnection.configId,
                );
                expect(await byId(orphan)).toBeUndefined();
                expect(await nodeCount(orphan)).toBe(0);

                // The other server's connection can now hold its own record.
                const other = await connection({
                    teamId: randomUUID(),
                    platform: 'FORGEJO',
                    host: 'https://git.third.example',
                });
                const own = await repositories.findOrCreate({
                    integrationConfigId: other.configId,
                    externalId: '40',
                    name: 'r',
                    fullName: 'third/r',
                    platform: 'FORGEJO',
                });
                expect(own.uuid).not.toBe(shared);
            });
        });
    },
);
