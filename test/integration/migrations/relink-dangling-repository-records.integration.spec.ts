/**
 * INTEGRATION TEST — RelinkDanglingRepositoryRecords2026120800000000 against
 * real Postgres.
 *
 * Runs in a throwaway schema holding copies of `repositories`,
 * `integration_configs` and `integrations` (`LIKE public.<table> INCLUDING
 * ALL`: same enums, jsonb, defaults, no foreign keys). The connection's
 * search_path points at that schema only, so the migration's unqualified
 * statements touch nothing else.
 *
 * Fails if Postgres isn't reachable; SKIP_INTEGRATION=true skips it.
 */
require('dotenv').config();

import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';
import { KodusDataSource } from '@libs/core/infrastructure/database/typeorm/kodus-data-source';

import { RelinkDanglingRepositoryRecords2026120800000000 } from '@libs/core/infrastructure/database/typeorm/migrations/2026120800000000-RelinkDanglingRepositoryRecords';

const PG = {
    host: process.env.TEST_PG_HOST ?? 'localhost',
    port: parseInt(
        process.env.TEST_PG_PORT ?? process.env.API_PG_DB_PORT ?? '5432',
        10,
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
};
const SCHEMA = `mig_relink_${randomUUID().replace(/-/g, '')}`;
const TABLES = ['repositories', 'integration_configs', 'integrations'];
const describePg =
    process.env.SKIP_INTEGRATION === 'true' ? describe.skip : describe;

const dataSource = (searchPath?: string) =>
    new KodusDataSource({
        type: 'postgres',
        ...PG,
        logging: false,
        synchronize: false,
        migrations: [RelinkDanglingRepositoryRecords2026120800000000],
        migrationsTransactionMode: 'each',
        extra: {
            max: 2,
            ...(searchPath ? { options: `-c search_path=${searchPath}` } : {}),
        },
    });

async function reachable(): Promise<boolean> {
    const probe = dataSource();
    try {
        await probe.initialize();
        await probe.query('SELECT 1 FROM public.repositories LIMIT 1');
        return true;
    } catch {
        return false;
    } finally {
        if (probe.isInitialized) await probe.destroy();
    }
}

describePg('RelinkDanglingRepositoryRecords migration (real Postgres)', () => {
    let available = false;
    let admin: DataSource;
    let ds: DataSource;
    let log: jest.SpyInstance;
    let externalId = 1000;

    const nextId = () => String(++externalId);

    /** A Git connection of a team, with its REPOSITORIES config row. */
    const connection = async (params: {
        teamId?: string;
        organizationId?: string;
        platform?: string;
        listed?: unknown;
        configKey?: string;
        status?: boolean;
    }) => {
        const integrationId = randomUUID();
        const configId = randomUUID();
        const teamId = params.teamId ?? randomUUID();
        await ds.query(
            `INSERT INTO integrations (uuid, status, platform, "integrationCategory", organization_id, team_id)
             VALUES ($1, $2, $3, 'CODE_MANAGEMENT', $4, $5)`,
            [
                integrationId,
                params.status ?? true,
                params.platform ?? 'GITLAB',
                params.organizationId ?? randomUUID(),
                teamId,
            ],
        );
        await ds.query(
            `INSERT INTO integration_configs (uuid, "configKey", "configValue", integration_id, team_id)
             VALUES ($1, $2, $3::jsonb, $4, $5)`,
            [
                configId,
                params.configKey ?? 'repositories',
                JSON.stringify(params.listed ?? []),
                integrationId,
                teamId,
            ],
        );
        return { configId, teamId, integrationId };
    };

    const record = async (params: {
        integrationConfigId: string;
        externalId: string;
        platform?: string;
    }) => {
        const uuid = randomUUID();
        await ds.query(
            `INSERT INTO repositories (uuid, integration_config_id, external_id, name, full_name, platform, "updatedAt")
             VALUES ($1, $2, $3, 'repo', 'acme/repo', $4, '2020-01-01')`,
            [
                uuid,
                params.integrationConfigId,
                params.externalId,
                params.platform ?? 'GITLAB',
            ],
        );
        return uuid;
    };

    const linkOf = async (uuid: string) =>
        (
            await ds.query(
                `SELECT integration_config_id AS id FROM repositories WHERE uuid = $1`,
                [uuid],
            )
        )[0].id;

    const up = async () => {
        const runner = ds.createQueryRunner();
        try {
            await new RelinkDanglingRepositoryRecords2026120800000000().up(
                runner,
            );
        } finally {
            await runner.release();
        }
    };

    const logged = () => log.mock.calls.map(([line]) => String(line));

    const waitForRowLock = async () => {
        for (let attempt = 0; attempt < 200; attempt++) {
            const [{ waiting }] = await admin.query(
                `SELECT count(*)::int AS waiting FROM pg_stat_activity
                  WHERE datname = current_database()
                    AND wait_event_type = 'Lock'
                    AND query LIKE '%WITH listed AS (%'`,
            );
            if (waiting > 0) return;
            await new Promise((resolve) => setTimeout(resolve, 25));
        }
        throw new Error('the migration never waited on the row lock');
    };

    beforeAll(async () => {
        available = await reachable();
        if (!available) return;
        admin = dataSource();
        await admin.initialize();
        await admin.query(`CREATE SCHEMA "${SCHEMA}"`);
        for (const table of TABLES) {
            await admin.query(
                `CREATE TABLE "${SCHEMA}".${table} (LIKE public.${table} INCLUDING ALL)`,
            );
        }
        ds = dataSource(SCHEMA);
        await ds.initialize();
    }, 60_000);

    afterAll(async () => {
        if (!available) return;
        await ds?.destroy();
        await admin.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
        await admin.destroy();
    });

    beforeEach(async () => {
        log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
        if (!available) return;
        await ds.query(`DROP TABLE IF EXISTS migrations`);
        for (const table of TABLES) {
            await ds.query(`DELETE FROM ${table}`);
        }
    });
    afterEach(() => log.mockRestore());

    const itPg = (name: string, fn: () => Promise<void>) =>
        it(
            name,
            async () => {
                expect(available).toBe(true);
                await fn();
            },
            60_000,
        );

    itPg(
        "relinks a record holding a team id to that team's config",
        async () => {
            const id = nextId();
            const { configId, teamId } = await connection({
                listed: [{ id }],
            });
            const uuid = await record({
                integrationConfigId: teamId,
                externalId: id,
            });

            await up();

            expect(await linkOf(uuid)).toBe(configId);
        },
    );

    itPg(
        'relinks a record whose config was deleted to the one config listing it',
        async () => {
            const id = nextId();
            const { configId } = await connection({ listed: [{ id }] });
            const uuid = await record({
                integrationConfigId: randomUUID(),
                externalId: id,
            });

            await up();

            expect(await linkOf(uuid)).toBe(configId);
        },
    );

    itPg("prefers the stored team's config over another team's", async () => {
        const id = nextId();
        const own = await connection({ listed: [{ id }] });
        await connection({ listed: [{ id }] });
        const uuid = await record({
            integrationConfigId: own.teamId,
            externalId: id,
        });

        await up();

        expect(await linkOf(uuid)).toBe(own.configId);
    });

    itPg('leaves a record that two configs list as it is', async () => {
        const id = nextId();
        await connection({ listed: [{ id }] });
        await connection({ listed: [{ id }] });
        const stale = randomUUID();
        const uuid = await record({
            integrationConfigId: stale,
            externalId: id,
        });

        await up();

        expect(await linkOf(uuid)).toBe(stale);
    });

    itPg(
        "leaves a record two of its own team's connections list as it is",
        async () => {
            const id = nextId();
            const teamId = randomUUID();
            await connection({ teamId, listed: [{ id }] });
            await connection({ teamId, listed: [{ id }] });
            const uuid = await record({
                integrationConfigId: teamId,
                externalId: id,
            });

            await up();

            expect(await linkOf(uuid)).toBe(teamId);
        },
    );

    itPg('leaves a record no config lists as it is', async () => {
        const { teamId } = await connection({ listed: [{ id: nextId() }] });
        const uuid = await record({
            integrationConfigId: teamId,
            externalId: nextId(),
        });

        await up();

        expect(await linkOf(uuid)).toBe(teamId);
    });

    itPg('never moves a record linked to a live config', async () => {
        const id = nextId();
        const live = await connection({ listed: [] });
        await connection({ listed: [{ id }] });
        const uuid = await record({
            integrationConfigId: live.configId,
            externalId: id,
        });

        await up();

        expect(await linkOf(uuid)).toBe(live.configId);
    });

    itPg('only matches a config of the same platform', async () => {
        const id = nextId();
        const { teamId } = await connection({
            platform: 'GITLAB',
            listed: [{ id }],
        });
        const uuid = await record({
            integrationConfigId: teamId,
            externalId: id,
            platform: 'GITHUB',
        });

        await up();

        expect(await linkOf(uuid)).toBe(teamId);
    });

    itPg('only reads REPOSITORIES configs', async () => {
        const id = nextId();
        const { teamId } = await connection({
            configKey: 'webhook_creation_failures',
            listed: [{ id }],
        });
        const uuid = await record({
            integrationConfigId: teamId,
            externalId: id,
        });

        await up();

        expect(await linkOf(uuid)).toBe(teamId);
    });

    itPg(
        'counts a repository listed twice by one config as one candidate',
        async () => {
            const id = nextId();
            const { configId, teamId } = await connection({
                listed: [{ id }, { id }],
            });
            const uuid = await record({
                integrationConfigId: teamId,
                externalId: id,
            });

            await up();

            expect(await linkOf(uuid)).toBe(configId);
        },
    );

    itPg('skips a config whose value is not a list', async () => {
        const { teamId } = await connection({ listed: { id: nextId() } });
        const uuid = await record({
            integrationConfigId: teamId,
            externalId: String(externalId),
        });

        await expect(up()).resolves.toBeUndefined();
        expect(await linkOf(uuid)).toBe(teamId);
    });

    it.each([
        ['GITHUB', 'a number', 123456789, '123456789'],
        ['GITLAB', 'a number', 42, '42'],
        [
            'AZURE_REPOS',
            'a GUID',
            '6f1c2a5e-0b7e-4c1a-9d8e-2f4b6a8c0e1d',
            '6f1c2a5e-0b7e-4c1a-9d8e-2f4b6a8c0e1d',
        ],
        [
            'BITBUCKET',
            'a braced uuid (Cloud)',
            '{0d9a7c1e-5b3f-4e2a-8c6d-1f0e9b8a7c6d}',
            '{0d9a7c1e-5b3f-4e2a-8c6d-1f0e9b8a7c6d}',
        ],
        ['BITBUCKET', 'a number (Data Center)', 77, '77'],
        ['FORGEJO', 'a number', 9, '9'],
    ])(
        'matches a %s repository whose id is %s',
        async (platform, _shape, listedId, storedId) => {
            expect(available).toBe(true);
            const { configId, teamId } = await connection({
                platform,
                listed: [{ id: listedId, name: 'repo' }],
            });
            const uuid = await record({
                integrationConfigId: teamId,
                externalId: storedId,
                platform,
            });

            await up();

            expect(await linkOf(uuid)).toBe(configId);
        },
        60_000,
    );

    itPg("never relinks to a disabled connection's config", async () => {
        const id = nextId();
        const { teamId } = await connection({
            listed: [{ id }],
            status: false,
        });
        const uuid = await record({
            integrationConfigId: teamId,
            externalId: id,
        });

        await up();

        expect(await linkOf(uuid)).toBe(teamId);
    });

    itPg(
        "relinks to the team's active connection, not its disabled one",
        async () => {
            const id = nextId();
            const teamId = randomUUID();
            await connection({ teamId, listed: [{ id }], status: false });
            const active = await connection({ teamId, listed: [{ id }] });
            const uuid = await record({
                integrationConfigId: teamId,
                externalId: id,
            });

            await up();

            expect(await linkOf(uuid)).toBe(active.configId);
        },
    );

    itPg('keeps a link another writer set while it was choosing', async () => {
        const id = nextId();
        const own = await connection({ listed: [{ id }] });
        const other = await connection({ listed: [] });
        const uuid = await record({
            integrationConfigId: own.teamId,
            externalId: id,
        });
        const writer = ds.createQueryRunner();
        await writer.connect();
        try {
            await writer.startTransaction();
            await writer.query(
                `UPDATE repositories SET integration_config_id = $1 WHERE uuid = $2`,
                [other.configId, uuid],
            );
            // The migration reads the record as dangling, then waits on the
            // writer's row lock; the writer commits while it waits.
            const migrating = up();
            await waitForRowLock();
            await writer.commitTransaction();
            await migrating;
        } finally {
            await writer.release();
        }

        expect(await linkOf(uuid)).toBe(other.configId);
    });

    itPg('changes nothing on a second run', async () => {
        const id = nextId();
        const { configId, teamId } = await connection({ listed: [{ id }] });
        const uuid = await record({
            integrationConfigId: teamId,
            externalId: id,
        });
        await up();
        const [{ updatedAt }] = await ds.query(
            `SELECT "updatedAt" FROM repositories WHERE uuid = $1`,
            [uuid],
        );

        await up();

        const [after] = await ds.query(
            `SELECT integration_config_id AS id, "updatedAt" FROM repositories WHERE uuid = $1`,
            [uuid],
        );
        expect(after.id).toBe(configId);
        expect(after.updatedAt).toEqual(updatedAt);
    });

    itPg('logs each team it relinked, by id, and what it left', async () => {
        const organizationId = randomUUID();
        const id = nextId();
        const relinked = await connection({
            organizationId,
            listed: [{ id }],
        });
        await record({
            integrationConfigId: relinked.teamId,
            externalId: id,
        });
        const ambiguousId = nextId();
        await connection({ listed: [{ id: ambiguousId }] });
        await connection({ listed: [{ id: ambiguousId }] });
        await record({
            integrationConfigId: randomUUID(),
            externalId: ambiguousId,
        });
        await record({
            integrationConfigId: randomUUID(),
            externalId: nextId(),
        });

        await up();

        expect(logged()).toEqual([
            `[RelinkDanglingRepositoryRecords] org ${organizationId} team ${relinked.teamId}: relinked 1`,
            '[RelinkDanglingRepositoryRecords] relinked 1 record(s); still unlinked 2: 1 listed by more than one active connection, 1 by no active connection',
        ]);
    });

    itPg('runs through the migration runner', async () => {
        const id = nextId();
        const { configId, teamId } = await connection({ listed: [{ id }] });
        const uuid = await record({
            integrationConfigId: teamId,
            externalId: id,
        });

        await ds.runMigrations();

        expect(await linkOf(uuid)).toBe(configId);
        await expect(ds.undoLastMigration()).resolves.toBeUndefined();
        expect(await linkOf(uuid)).toBe(configId);
    });
});
