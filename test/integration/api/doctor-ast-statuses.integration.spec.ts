/**
 * INTEGRATION TEST — the doctor's code graph status per selected repository
 * (real Postgres).
 *
 * AST_STATUSES_SQL runs against a temp table that shadows `repositories`
 * (pg_temp is searched first), so the query is exercised by Postgres itself
 * without touching the real rows.
 */
require('dotenv').config();

import { randomUUID } from 'node:crypto';
import { DataSource, QueryRunner } from 'typeorm';
import { KodusDataSource } from '@libs/core/infrastructure/database/typeorm/kodus-data-source';

import {
    AST_STATUSES_SQL,
    astStatusesParams,
} from '../../../apps/api/src/doctor/self-hosted-doctor.service';

const PG_HOST = process.env.TEST_PG_HOST ?? 'localhost';
const PG_PORT = parseInt(
    process.env.TEST_PG_PORT ?? process.env.API_PG_DB_PORT ?? '5432',
    10,
);
const PG_USER =
    process.env.TEST_PG_USER ?? process.env.API_PG_DB_USERNAME ?? 'kodusdev';
const PG_PASSWORD =
    process.env.TEST_PG_PASSWORD ??
    process.env.API_PG_DB_PASSWORD ??
    'kodusdev';
const PG_DB =
    process.env.TEST_PG_DB ?? process.env.API_PG_DB_DATABASE ?? 'kodus_db';

const skipIntegration = process.env.SKIP_INTEGRATION === 'true';

function makeDataSource(): DataSource {
    return new KodusDataSource({
        type: 'postgres',
        host: PG_HOST,
        port: PG_PORT,
        username: PG_USER,
        password: PG_PASSWORD,
        database: PG_DB,
        logging: false,
        synchronize: false,
        entities: [],
    });
}

async function isPostgresReachable(): Promise<boolean> {
    const probe = makeDataSource();
    try {
        await probe.initialize();
        await probe.query('SELECT 1');
        return true;
    } catch {
        return false;
    } finally {
        if (probe.isInitialized) await probe.destroy();
    }
}

describe('doctor code graph status (real Postgres)', () => {
    let dataSource: DataSource;
    let runner: QueryRunner;
    let reachable = false;

    const team = (platform: string, ids: string[]) => ({
        platform,
        repositories: ids.map((id) => ({ id, name: `acme/${id}` })),
    });

    async function graph(opts: {
        externalId: string;
        platform: string;
        status: string;
        integrationConfigId?: string;
    }): Promise<void> {
        await runner.query(
            `INSERT INTO repositories (integration_config_id, external_id, platform, ast_graph_status)
             VALUES ($1, $2, $3, $4)`,
            [
                opts.integrationConfigId ?? randomUUID(),
                opts.externalId,
                opts.platform,
                opts.status,
            ],
        );
    }

    const statuses = (forTeam: ReturnType<typeof team>) =>
        runner.query(AST_STATUSES_SQL, astStatusesParams(forTeam));

    beforeAll(async () => {
        if (skipIntegration) return;
        reachable = await isPostgresReachable();
        if (!reachable) return;
        dataSource = makeDataSource();
        await dataSource.initialize();
    });

    afterAll(async () => {
        if (dataSource?.isInitialized) await dataSource.destroy();
    });

    beforeEach(async () => {
        if (!reachable) return;
        runner = dataSource.createQueryRunner();
        await runner.connect();
        await runner.query(
            `CREATE TEMP TABLE repositories (integration_config_id uuid, external_id text, platform text, ast_graph_status text)`,
        );
    });

    afterEach(async () => {
        if (!reachable) return;
        // Temp tables live as long as the pooled connection, not the runner.
        await runner.query('DROP TABLE IF EXISTS pg_temp.repositories');
        await runner.release();
    });

    const itPg = (name: string, fn: () => Promise<void>) =>
        it(name, async () => {
            if (skipIntegration) {
                console.warn(`[skip] SKIP_INTEGRATION=true: ${name}`);
                return;
            }
            expect(reachable).toBe(true);
            await fn();
        });

    itPg(
        'reports a ready graph whatever config its record points at',
        async () => {
            const teamId = randomUUID();
            await graph({
                externalId: '7',
                platform: 'GITLAB',
                status: 'ready',
                integrationConfigId: teamId,
            });

            expect(await statuses(team('GITLAB', ['7']))).toEqual([
                { externalId: '7', status: 'ready' },
            ]);
        },
    );

    itPg(
        'reports the graph to every team that selected the repository',
        async () => {
            await graph({
                externalId: '7',
                platform: 'GITHUB',
                status: 'ready',
            });

            const firstTeam = await statuses(team('GITHUB', ['7', '8']));
            const secondTeam = await statuses(team('GITHUB', ['7']));

            expect(firstTeam).toEqual([{ externalId: '7', status: 'ready' }]);
            expect(secondTeam).toEqual(firstTeam);
        },
    );

    itPg("ignores another platform's record with the same id", async () => {
        await graph({
            externalId: '7',
            platform: 'GITLAB',
            status: 'ready',
        });

        expect(await statuses(team('GITHUB', ['7']))).toEqual([]);
    });

    itPg('reads only the selected repositories', async () => {
        await graph({ externalId: '7', platform: 'FORGEJO', status: 'ready' });
        await graph({
            externalId: '8',
            platform: 'FORGEJO',
            status: 'failed',
        });

        expect(await statuses(team('FORGEJO', ['8']))).toEqual([
            { externalId: '8', status: 'failed' },
        ]);
    });
});
