/**
 * INTEGRATION TEST — null/undefined in where criteria on a real Postgres.
 *
 * The expected numbers are what TypeORM 0.3.31 (unconfigured, as Kodus ran
 * it) returned for the same rows: reads skip a nullish key, writes match no
 * row. TypeORM 1.x alone either throws (default) or widens writes (`ignore`);
 * KodusDataSource must reproduce 0.3 exactly.
 */
require('dotenv').config();

import { EntitySchema, Repository } from 'typeorm';

import { KodusDataSource } from './kodus-data-source';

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

const SCHEMA = 'kodus_ds_where_it';

interface ProbeOrg {
    uuid: string;
}
interface ProbeItem {
    id: number;
    name: string | null;
    flag: number;
    org: ProbeOrg;
}

const Org = new EntitySchema<ProbeOrg>({
    name: 'ProbeOrg',
    tableName: 'probe_org',
    schema: SCHEMA,
    columns: { uuid: { type: 'text', primary: true } },
});
const Item = new EntitySchema<ProbeItem>({
    name: 'ProbeItem',
    tableName: 'probe_item',
    schema: SCHEMA,
    columns: {
        id: { type: 'int', primary: true },
        name: { type: 'text', nullable: true },
        flag: { type: 'int', default: 0 },
    },
    relations: {
        org: {
            type: 'many-to-one',
            target: 'ProbeOrg',
            joinColumn: { name: 'org_uuid' },
        },
    },
});

(skipIntegration ? describe.skip : describe)(
    'KodusDataSource where semantics (integration)',
    () => {
        let ds: KodusDataSource;
        let items: Repository<ProbeItem>;
        const missing: any = undefined;

        beforeAll(async () => {
            ds = new KodusDataSource({
                type: 'postgres',
                host: PG_HOST,
                port: PG_PORT,
                username: PG_USER,
                password: PG_PASSWORD,
                database: PG_DB,
                entities: [Org, Item],
                logging: false,
            });
            await ds.initialize();
            await ds.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
            await ds.query(`CREATE SCHEMA ${SCHEMA}`);
            await ds.synchronize();
            items = ds.getRepository(Item);
        });

        beforeEach(async () => {
            await ds.query(`DELETE FROM ${SCHEMA}.probe_item`);
            await ds.query(`DELETE FROM ${SCHEMA}.probe_org`);
            await ds.query(
                `INSERT INTO ${SCHEMA}.probe_org VALUES ('a'), ('b')`,
            );
            await ds.query(
                `INSERT INTO ${SCHEMA}.probe_item (id, name, org_uuid)
                 VALUES (1, 'x', 'a'), (2, NULL, 'a'), (3, 'y', 'b')`,
            );
        });

        afterAll(async () => {
            if (ds?.isInitialized) {
                await ds.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
                await ds.destroy();
            }
        });

        describe('reads skip the nullish key', () => {
            it('find with an undefined key', async () => {
                const rows = await items.find({
                    where: { org: { uuid: 'a' }, name: missing },
                });
                expect(rows).toHaveLength(2);
            });

            it('find with a null key', async () => {
                const rows = await items.find({
                    where: { org: { uuid: 'a' }, name: null },
                });
                expect(rows).toHaveLength(2);
            });

            it('count with an undefined nested relation key', async () => {
                await expect(
                    items.count({ where: { org: { uuid: missing } } }),
                ).resolves.toBe(3);
            });
        });

        describe('writes match no row', () => {
            it('update with an undefined key next to a defined one', async () => {
                const result = await items.update(
                    { org: { uuid: 'a' }, name: missing },
                    { flag: 1 },
                );
                expect(result.affected).toBe(0);
                await expect(items.countBy({ flag: 1 })).resolves.toBe(0);
            });

            it('update with a null key', async () => {
                const result = await items.update(
                    { id: 2, name: null },
                    { flag: 1 },
                );
                expect(result.affected).toBe(0);
            });

            it('delete with an undefined key next to a defined one', async () => {
                const result = await items.delete({ id: 1, name: missing });
                expect(result.affected).toBe(0);
                await expect(items.count()).resolves.toBe(3);
            });

            it('delete with only an undefined key', async () => {
                const result = await items.delete({ id: missing });
                expect(result.affected).toBe(0);
                await expect(items.count()).resolves.toBe(3);
            });

            it('inside a transaction manager too', async () => {
                const affected = await ds.transaction(async (manager) => {
                    const result = await manager.delete(Item, {
                        org: { uuid: 'a' },
                        name: missing,
                    });
                    return result.affected;
                });
                expect(affected).toBe(0);
                await expect(items.count()).resolves.toBe(3);
            });
        });

        describe('writes without nullish values are unchanged', () => {
            it('update by a nested relation key', async () => {
                const result = await items.update(
                    { org: { uuid: 'a' } },
                    { flag: 1 },
                );
                expect(result.affected).toBe(2);
            });

            it('delete by primary key', async () => {
                const result = await items.delete({ id: 3 });
                expect(result.affected).toBe(1);
            });

            it('still rejects empty criteria', async () => {
                await expect(items.update({}, { flag: 1 })).rejects.toThrow(
                    /Empty criteria/,
                );
            });
        });
    },
);
