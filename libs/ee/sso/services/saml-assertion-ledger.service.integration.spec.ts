/**
 * INTEGRATION TEST: SamlAssertionLedgerService against a real Postgres with
 * the migrations applied. One assertion ID is accepted once per organization,
 * the same ID in another organization is its own, and expired records of the
 * organization are dropped.
 *
 * Runs inside a transaction that is rolled back. An unreachable database fails
 * the suite; set SKIP_INTEGRATION=true to skip it explicitly.
 */
require('dotenv').config();

import { randomUUID } from 'node:crypto';

import { DataSource, QueryRunner } from 'typeorm';

import { KodusDataSource } from '@libs/core/infrastructure/database/typeorm/kodus-data-source';
import { ENTITIES } from '@libs/core/infrastructure/database/typeorm/entities';
import { OrganizationModel } from '@libs/organization/infrastructure/adapters/repositories/schemas/organization.model';

import { SamlAssertionLedgerService } from './saml-assertion-ledger.service';

const dataSource = new KodusDataSource({
    type: 'postgres',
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
    logging: false,
    synchronize: false,
    entities: ENTITIES,
});

const UNREACHABLE = new Set([
    'ECONNREFUSED',
    'ENOTFOUND',
    'EAI_AGAIN',
    'ETIMEDOUT',
]);
const skipIntegration = process.env.SKIP_INTEGRATION === 'true';

(skipIntegration ? describe.skip : describe)(
    'SamlAssertionLedgerService (integration, real Postgres)',
    () => {
        let queryRunner: QueryRunner;
        let ledger: SamlAssertionLedgerService;

        beforeAll(async () => {
            try {
                await dataSource.initialize();
            } catch (e: any) {
                if (UNREACHABLE.has(e?.code)) {
                    throw new Error(
                        `Postgres is required for this integration suite but was unreachable (${e.code}). ` +
                            `Start the DB, or set SKIP_INTEGRATION=true to skip it explicitly.`,
                    );
                }
                throw e;
            }
        });

        afterAll(async () => {
            if (dataSource.isInitialized) await dataSource.destroy();
        });

        beforeEach(async () => {
            queryRunner = dataSource.createQueryRunner();
            await queryRunner.connect();
            await queryRunner.startTransaction();
            ledger = new SamlAssertionLedgerService({
                query: (sql: string, params?: unknown[]) =>
                    queryRunner.query(sql, params),
            } as unknown as DataSource);
        });

        afterEach(async () => {
            await queryRunner.rollbackTransaction();
            await queryRunner.release();
        });

        const organization = async () =>
            (
                await queryRunner.manager
                    .getRepository(OrganizationModel)
                    .save({ name: `ledger-${randomUUID().slice(0, 8)}` })
            ).uuid;
        const later = () => new Date(Date.now() + 60 * 60 * 1000);

        it('accepts an assertion once, and refuses it every time after', async () => {
            const org = await organization();
            const use = { assertionId: `_${randomUUID()}`, keepUntil: later() };

            expect(await ledger.useOnce(org, use)).toBe(true);
            expect(await ledger.useOnce(org, use)).toBe(false);
            expect(
                await ledger.useOnce(org, { ...use, keepUntil: later() }),
            ).toBe(false);
        });

        it('keeps one organization’s record apart from another’s', async () => {
            const [a, b] = [await organization(), await organization()];
            const use = { assertionId: `_${randomUUID()}`, keepUntil: later() };

            expect(await ledger.useOnce(a, use)).toBe(true);
            expect(await ledger.useOnce(b, use)).toBe(true);
        });

        it('drops the organization’s records past their end, and keeps the rest', async () => {
            const [a, b] = [await organization(), await organization()];
            const past = new Date(Date.now() - 60 * 1000);
            await queryRunner.query(
                `INSERT INTO "sso_consumed_assertion" ("organization_id", "assertion_id", "expires_at") VALUES ($1, '_old', $2), ($3, '_old', $2)`,
                [a, past, b],
            );

            expect(
                await ledger.useOnce(a, {
                    assertionId: '_new',
                    keepUntil: later(),
                }),
            ).toBe(true);

            const left = await queryRunner.query(
                `SELECT "organization_id", "assertion_id" FROM "sso_consumed_assertion" WHERE "organization_id" IN ($1, $2) ORDER BY "assertion_id", "organization_id"`,
                [a, b],
            );
            expect(left).toEqual(
                expect.arrayContaining([
                    { organization_id: a, assertion_id: '_new' },
                    { organization_id: b, assertion_id: '_old' },
                ]),
            );
            expect(left).toHaveLength(2);
        });

        it('goes with its organization', async () => {
            const org = await organization();
            await ledger.useOnce(org, {
                assertionId: '_gone',
                keepUntil: later(),
            });

            await queryRunner.query(
                `DELETE FROM "organizations" WHERE "uuid" = $1`,
                [org],
            );

            expect(
                await queryRunner.query(
                    `SELECT 1 FROM "sso_consumed_assertion" WHERE "organization_id" = $1`,
                    [org],
                ),
            ).toHaveLength(0);
        });
    },
);
