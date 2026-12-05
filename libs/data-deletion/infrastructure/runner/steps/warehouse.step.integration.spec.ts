/**
 * INTEGRATION TEST: WarehouseStep on a real Postgres. A scratch database
 * gets every analytics warehouse migration; two organizations are seeded in
 * every warehouse table, and only the deleted one goes. Also the
 * completeness check: every warehouse table is either deleted by the plan
 * or declared global.
 */
import { randomUUID } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';

import { DataSource, MigrationInterface } from 'typeorm';

import {
    WAREHOUSE_DELETION_TABLES,
    WAREHOUSE_GLOBAL_TABLES,
} from '@libs/data-deletion/infrastructure/registry/warehouse-deletion.plan';
import {
    initOrSkip,
    makeTestDataSource,
} from '@libs/data-deletion/test/pg-test-datasource';

import { WarehouseStep } from './warehouse.step';

const MIGRATIONS_DIR = join(
    __dirname,
    '../../../../ee/analytics-warehouse/migrations',
);

/** Every warehouse migration, in timestamp order. */
function warehouseMigrations(): MigrationInterface[] {
    return readdirSync(MIGRATIONS_DIR)
        .filter((file) => /^\d+-.+\.ts$/.test(file))
        .sort((a, b) => Number(a.split('-')[0]) - Number(b.split('-')[0]))
        .map((file) => {
            const exported = require(join(MIGRATIONS_DIR, file));
            const Migration = Object.values(
                exported,
            )[0] as new () => MigrationInterface;
            return new Migration();
        });
}

const admin = makeTestDataSource();

(process.env.SKIP_INTEGRATION === 'true' ? describe.skip : describe)(
    'WarehouseStep (integration, real Postgres)',
    () => {
        let canRun = true;
        let warehouse: DataSource;
        const dbName = `warehouse_it_${randomUUID().slice(0, 8)}`;

        beforeAll(async () => {
            canRun = await initOrSkip(admin);
            if (!canRun) return;
            await admin.query(`CREATE DATABASE ${dbName}`);
            const options = admin.options as {
                host: string;
                port: number;
                username: string;
                password: string;
            };
            warehouse = new DataSource({
                type: 'postgres',
                host: options.host,
                port: options.port,
                username: options.username,
                password: options.password,
                database: dbName,
                logging: false,
            });
            await warehouse.initialize();
            const runner = warehouse.createQueryRunner();
            try {
                for (const migration of warehouseMigrations()) {
                    await migration.up(runner);
                }
            } finally {
                await runner.release();
            }
        });

        afterAll(async () => {
            if (warehouse?.isInitialized) await warehouse.destroy();
            if (admin.isInitialized) {
                await admin
                    .query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`)
                    .catch(() => undefined);
                await admin.destroy();
            }
        });

        const q = (sql: string, params: unknown[] = []) =>
            warehouse.query(sql, params);

        /** One row in `table` for the organization, every required column filled. */
        async function insertRow(table: string, column: string, org: string) {
            const [schema, name] = table.split('.');
            const columns: Array<{ column_name: string; data_type: string }> =
                await q(
                    `SELECT column_name, data_type FROM information_schema.columns
                      WHERE table_schema = $1 AND table_name = $2
                        AND is_nullable = 'NO' AND column_default IS NULL`,
                    [schema, name],
                );
            const values: Record<string, unknown> = { [column]: org };
            for (const c of columns) {
                if (c.column_name in values) continue;
                values[c.column_name] = (() => {
                    switch (c.data_type) {
                        case 'integer':
                        case 'bigint':
                        case 'smallint':
                        case 'numeric':
                        case 'double precision':
                        case 'real':
                            return Math.floor(Math.random() * 1e9);
                        case 'boolean':
                            return false;
                        case 'jsonb':
                        case 'json':
                            return '{}';
                        case 'ARRAY':
                            return '{}';
                        case 'uuid':
                            return randomUUID();
                        case 'timestamp with time zone':
                        case 'timestamp without time zone':
                        case 'date':
                            return new Date().toISOString();
                        default:
                            return randomUUID();
                    }
                })();
            }
            const names = Object.keys(values);
            await q(
                `INSERT INTO ${table} (${names.map((n) => `"${n}"`).join(', ')})
                 VALUES (${names.map((_, i) => `$${i + 1}`).join(', ')})`,
                names.map((n) => values[n]),
            );
        }

        const countOf = async (table: string, column: string, org: string) => {
            const [{ n }] = await q(
                `SELECT count(*)::int AS n FROM ${table} WHERE "${column}" = $1`,
                [org],
            );
            return n;
        };

        const makeStep = () =>
            new WarehouseStep({
                get: async () => ({
                    query: (sql: string, params?: unknown[]) =>
                        warehouse.query(sql, params),
                    schema: 'analytics',
                }),
            });

        const context = (organizationId: string) => ({
            deletion: {} as never,
            deletionId: randomUUID(),
            organizationId,
            state: undefined,
            steps: {},
            report: {} as Record<string, unknown>,
            checkpoint: jest.fn().mockResolvedValue(true),
        });

        it('deletes the organization from every warehouse table and leaves another one alone', async () => {
            if (!canRun) return;
            const deleted = randomUUID();
            const kept = randomUUID();
            for (const { table, column } of WAREHOUSE_DELETION_TABLES) {
                const qualified = `analytics.${table}`;
                await insertRow(qualified, column, deleted);
                await insertRow(qualified, column, deleted);
                await insertRow(qualified, column, kept);
            }

            const ctx = context(deleted);
            await expect(makeStep().run(ctx)).resolves.toMatchObject({
                status: 'done',
            });

            for (const { table, column } of WAREHOUSE_DELETION_TABLES) {
                const qualified = `analytics.${table}`;
                expect({
                    table,
                    deleted: await countOf(qualified, column, deleted),
                    kept: await countOf(qualified, column, kept),
                }).toEqual({ table, deleted: 0, kept: 1 });
            }
            expect(ctx.report.warehouse).toEqual(
                Object.fromEntries(
                    WAREHOUSE_DELETION_TABLES.map(({ table }) => [
                        `analytics.${table}`,
                        2,
                    ]),
                ),
            );

            const again = context(deleted);
            await expect(makeStep().run(again)).resolves.toMatchObject({
                status: 'done',
            });
            expect(again.report.warehouse).toEqual({});
        });

        it('counts what is left for verify, per table', async () => {
            if (!canRun) return;
            const org = randomUUID();
            const [first] = WAREHOUSE_DELETION_TABLES;
            await insertRow(`analytics.${first.table}`, first.column, org);

            await expect(makeStep().countRemaining(org)).resolves.toEqual({
                [`analytics.${first.table}`]: 1,
            });
        });

        it('covers every warehouse table: deleted by the plan, or declared global', async () => {
            if (!canRun) return;
            const tables: Array<{ table_name: string }> = await q(
                `SELECT table_name FROM information_schema.tables
                  WHERE table_schema = 'analytics' AND table_type = 'BASE TABLE'`,
            );
            const planned = new Set(
                WAREHOUSE_DELETION_TABLES.map(({ table }) => table),
            );
            const uncovered = tables
                .map((t) => t.table_name)
                .filter(
                    (t) =>
                        !planned.has(t) && !WAREHOUSE_GLOBAL_TABLES.includes(t),
                );
            expect(uncovered).toEqual([]);

            const withOrganization: Array<{ table_name: string }> = await q(
                `SELECT DISTINCT table_name FROM information_schema.columns
                  WHERE table_schema = 'analytics'
                    AND column_name ILIKE '%organization%'`,
            );
            expect(
                withOrganization
                    .map((t) => t.table_name)
                    .filter((t) => !planned.has(t)),
            ).toEqual([]);
        });
    },
);
