import { Inject, Injectable, OnModuleDestroy, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DataSource, DataSourceOptions } from 'typeorm';

import { AnalyticsDatabaseConnection } from '@libs/core/infrastructure/config/types/database/database-connection.type';
import { AnalyticsTypeORMFactory } from '@libs/ee/analytics-warehouse/infrastructure/typeORM.factory';
import { environment } from '@libs/ee/configs/environment';

export const WAREHOUSE_CONNECTION_TOKEN = Symbol.for(
    'DeletionWarehouseConnection',
);
export const WAREHOUSE_DATASOURCE_FACTORY = Symbol.for(
    'DeletionWarehouseDataSourceFactory',
);

export interface WarehouseQueryable {
    query(sql: string, params?: unknown[]): Promise<any>;
    /** The schema the warehouse tables live in. */
    schema: string;
}

export interface WarehouseConnection {
    /** The analytics warehouse, or null when this install has none. */
    get(): Promise<WarehouseQueryable | null>;
}

type WarehouseDataSource = Pick<
    DataSource,
    'initialize' | 'query' | 'destroy' | 'isInitialized'
>;
type DataSourceFactory = (options: DataSourceOptions) => WarehouseDataSource;

/** The variables that point at a dedicated warehouse instance. */
const WAREHOUSE_HOST_VARS = ['ANALYTICS_PG_DB_HOST', 'API_PG_ANALYTICS_HOST'];

/**
 * The deletion's own connection to the analytics warehouse. The worker role
 * that runs deletions does not load the warehouse at boot, so this connects
 * on first use, with a small pool, and is reused after.
 *
 * Self-hosted, the warehouse settings fall back to the main database (the
 * `analytics` schema). On cloud the warehouse is a separate instance, and
 * the same fallback would quietly delete from the wrong database, so a
 * worker without a warehouse host refuses instead.
 */
@Injectable()
export class TypeOrmWarehouseConnection
    implements WarehouseConnection, OnModuleDestroy
{
    private pending?: Promise<WarehouseQueryable>;
    private dataSource?: WarehouseDataSource;

    private readonly factory: DataSourceFactory;

    constructor(
        private readonly config: ConfigService,
        @Optional()
        @Inject(WAREHOUSE_DATASOURCE_FACTORY)
        factory?: DataSourceFactory,
    ) {
        this.factory = factory ?? ((options) => new DataSource(options));
    }

    async get(): Promise<WarehouseQueryable | null> {
        const settings = this.config.get<AnalyticsDatabaseConnection>(
            'analyticsPostgresDatabase',
        );
        if (!settings) return null;

        const dedicatedHost = WAREHOUSE_HOST_VARS.some(
            (name) => (process.env[name] ?? '').trim() !== '',
        );
        if (environment.API_CLOUD_MODE && !dedicatedHost) {
            throw new Error(
                'The analytics warehouse is not configured on this worker: set API_PG_ANALYTICS_HOST and its credentials',
            );
        }

        this.pending ??= this.connect(settings).catch((error) => {
            this.pending = undefined;
            throw error;
        });
        return this.pending;
    }

    async onModuleDestroy(): Promise<void> {
        if (this.dataSource?.isInitialized) {
            await this.dataSource.destroy();
        }
    }

    private async connect(
        settings: AnalyticsDatabaseConnection,
    ): Promise<WarehouseQueryable> {
        const schema = settings.schema ?? 'analytics';
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(schema)) {
            throw new Error(
                `Unsupported analytics warehouse schema: ${schema}`,
            );
        }
        const options = new AnalyticsTypeORMFactory(
            this.config,
        ).createTypeOrmOptions() as DataSourceOptions & {
            extra?: Record<string, unknown>;
        };
        const dataSource = this.factory({
            ...options,
            entities: [],
            migrations: [],
            logging: false,
            extra: { ...(options.extra ?? {}), max: 2, min: 0 },
        } as DataSourceOptions);
        await dataSource.initialize();
        this.dataSource = dataSource;
        return {
            schema,
            query: (sql, params) => dataSource.query(sql, params),
        };
    }
}
