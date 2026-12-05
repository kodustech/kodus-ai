require('dotenv').config();

import { DataSource } from 'typeorm';

import { ENTITIES } from '@libs/core/infrastructure/database/typeorm/entities';

/**
 * A DataSource for the data-deletion integration specs. Same resolution as
 * `user.repository.integration.spec.ts`: TEST_PG_* first, then the app's
 * API_PG_DB_* settings.
 */
export function makeTestDataSource(): DataSource {
    return new DataSource({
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
            process.env.TEST_PG_DB ??
            process.env.API_PG_DB_DATABASE ??
            'kodus_db',
        logging: false,
        synchronize: false,
        entities: ENTITIES,
        // Two concurrent transactions in the sole-owner race.
        extra: { max: 4 },
    });
}

/** Postgres not running or not reachable: the spec skips. */
const UNREACHABLE = new Set([
    'ECONNREFUSED',
    'ENOTFOUND',
    'EAI_AGAIN',
    'ETIMEDOUT',
]);

/**
 * Initializes the DataSource. Returns false when Postgres is unreachable or
 * the deletion tables are missing (migrations not run), so the spec skips;
 * any other error fails it.
 */
export async function initOrSkip(dataSource: DataSource): Promise<boolean> {
    // REQUIRE_INTEGRATION=true turns a skip into a failure, to prove a run
    // really exercised the database.
    const skip = (why: string) => {
        if (process.env.REQUIRE_INTEGRATION === 'true') {
            throw new Error(`integration spec cannot run: ${why}`);
        }
        return false;
    };
    try {
        await dataSource.initialize();
    } catch (error) {
        if (UNREACHABLE.has((error as { code?: string })?.code)) {
            return skip('Postgres unreachable');
        }
        throw error;
    }
    const [{ present }] = await dataSource.query(
        `SELECT to_regclass('public.organization_deletions') IS NOT NULL AS present`,
    );
    return present ? true : skip('deletion migration not run');
}
