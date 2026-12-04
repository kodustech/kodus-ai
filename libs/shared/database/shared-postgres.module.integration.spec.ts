/**
 * INTEGRATION TEST — the Nest wiring of the main Postgres connection.
 *
 * Every repository injected through SharedPostgresModule must run on
 * KodusDataSource, otherwise TypeORM 1.x's own where semantics apply
 * (throw on reads, widened writes) instead of the 0.3 ones Kodus relies on.
 */
require('dotenv').config();

import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken, TypeOrmModule } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';

import {
    KodusDataSource,
    V03WhereEntityManager,
} from '@libs/core/infrastructure/database/typeorm/kodus-data-source';
import { OrganizationModel } from '@libs/organization/infrastructure/adapters/repositories/schemas/organization.model';

import { SharedPostgresModule } from './shared-postgres.module';

const skipIntegration = process.env.SKIP_INTEGRATION === 'true';

(skipIntegration ? describe.skip : describe)(
    'SharedPostgresModule (integration)',
    () => {
        let moduleRef: TestingModule;
        const saved = { ...process.env };

        beforeAll(async () => {
            // The connection comes from API_PG_DB_*; point it at the test DB.
            process.env.DATABASE_URL = '';
            process.env.API_PG_DB_URL = '';
            process.env.API_PG_DB_HOST =
                process.env.TEST_PG_HOST ?? 'localhost';
            process.env.API_PG_DB_PORT =
                process.env.TEST_PG_PORT ??
                process.env.API_PG_DB_PORT ??
                '5432';
            process.env.API_PG_DB_USERNAME =
                process.env.TEST_PG_USER ??
                process.env.API_PG_DB_USERNAME ??
                'kodusdev';
            process.env.API_PG_DB_PASSWORD =
                process.env.TEST_PG_PASSWORD ??
                process.env.API_PG_DB_PASSWORD ??
                'kodusdev';
            process.env.API_PG_DB_DATABASE =
                process.env.TEST_PG_DB ??
                process.env.API_PG_DB_DATABASE ??
                'kodus_db';

            moduleRef = await Test.createTestingModule({
                imports: [
                    SharedPostgresModule.forRoot({ poolSize: 2 }),
                    TypeOrmModule.forFeature([OrganizationModel]),
                ],
            }).compile();
            await moduleRef.init();
        }, 60_000);

        afterAll(async () => {
            await moduleRef?.close();
            process.env = saved;
        });

        it('builds the connection as a KodusDataSource', async () => {
            const dataSource = moduleRef.get(DataSource);
            expect(dataSource).toBeInstanceOf(KodusDataSource);
            expect(dataSource.isInitialized).toBe(true);
            await expect(dataSource.query('SELECT 1 AS ok')).resolves.toEqual([
                { ok: 1 },
            ]);
        });

        it('hands injected repositories the 0.3 where manager', () => {
            const repository = moduleRef.get<Repository<OrganizationModel>>(
                getRepositoryToken(OrganizationModel),
            );
            expect(repository.manager).toBeInstanceOf(V03WhereEntityManager);
        });

        it('uses the 0.3 where manager inside transactions', async () => {
            const dataSource = moduleRef.get(DataSource);
            await dataSource.transaction(async (manager) => {
                expect(manager).toBeInstanceOf(V03WhereEntityManager);
            });
        });
    },
);
