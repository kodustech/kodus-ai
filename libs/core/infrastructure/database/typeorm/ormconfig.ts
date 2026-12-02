import 'dotenv/config';
import { join } from 'path';

import { DataSourceOptions } from 'typeorm';
import { SeederOptions } from 'typeorm-extension';

import MainSeeder from './seed/main.seeder';
import { ENTITIES } from './entities';
import { KodusDataSource } from './kodus-data-source';
import { sortedMigrationFiles } from './migration-files';
import { resolveSessionConnection } from './postgres-connection-env';

const env = process.env.API_DATABASE_ENV ?? process.env.API_NODE_ENV;
const isProduction = !['development', 'test'].includes(env);
const disableSSL = process.env.API_DATABASE_DISABLE_SSL === 'true';
const useSSL = isProduction && !disableSSL;

// Migrations and seeds run on the DIRECT connection when one is configured:
// several migrations `SET statement_timeout = 0` and then run `CREATE INDEX
// CONCURRENTLY` outside a transaction, which only holds on a real session.
// Behind a transaction-mode pooler the SET would land on one server
// connection and the index build on another. Without a direct connection
// this is the pooled one, as before (postgres-connection-env.ts).
const connection = resolveSessionConnection();
const connectionUrl = connection.url;

// When the URL already declares SSL behavior via ?sslmode=, defer to the
// driver. Forcing ssl=true here breaks setups where pgbouncer / a TCP proxy
// in front of Postgres only speaks plain TCP.
const urlControlsSsl =
    !!connectionUrl && /[?&]sslmode=/i.test(connectionUrl);

const connectionConfig = connectionUrl
    ? { url: connectionUrl }
    : {
          host: connection.host,
          port: connection.port,
          username: connection.username,
          password: connection.password,
          database: connection.database,
      };

const optionsDataBase: DataSourceOptions = {
    type: 'postgres',
    ...connectionConfig,
    logging: false,
    // Stream CLI logs (migrations, seeds) to stdout instead of writing
    // ./ormlogs.log — that file write breaks under restricted PSA with
    // readOnlyRootFilesystem=true, and the runtime TypeOrmFactory
    // already uses a stdout-based TypeOrmCustomLogger anyway.
    logger: 'advanced-console',
    synchronize: false,
    cache: false,
    migrationsRun: false,
    // Allow individual migrations to override transaction mode
    // Required for CREATE INDEX CONCURRENTLY (must run outside transactions)
    migrationsTransactionMode: 'each',
    entities: ENTITIES,
    migrations: sortedMigrationFiles(join(__dirname, 'migrations')),
    ...(urlControlsSsl ? {} : { ssl: useSSL }),
    extra: {
        max: 10,
        min: 1,
        idleTimeoutMillis: 60000,
        connectionTimeoutMillis: 60000,
        keepAlive: true,
        ...(!urlControlsSsl && useSSL
            ? {
                  ssl: {
                      rejectUnauthorized: false,
                  },
              }
            : {}),
    },
};

const mergedConfig = optionsDataBase;

const optionsSeeder: SeederOptions = {
    factories: [],
    seeds: [MainSeeder],
};

const AppDataSource = new KodusDataSource({
    ...mergedConfig,
    ...optionsSeeder,
});

export const dataSourceInstance = AppDataSource;
