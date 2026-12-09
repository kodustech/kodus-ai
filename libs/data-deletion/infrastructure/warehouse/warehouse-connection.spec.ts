jest.mock('@libs/ee/configs/environment', () => ({
    environment: { API_CLOUD_MODE: false },
}));

import { environment } from '@libs/ee/configs/environment';

import { TypeOrmWarehouseConnection } from './warehouse-connection';

const config = (connection: Record<string, unknown> | undefined) =>
    ({ get: jest.fn(() => connection) }) as any;

const SETTINGS = {
    host: 'warehouse.internal',
    port: 5432,
    username: 'u',
    password: 'p',
    database: 'warehouse',
    schema: 'analytics',
};

function makeFactory() {
    const dataSource = {
        initialize: jest.fn(async () => dataSource),
        query: jest.fn(async () => [{ ok: 1 }]),
        destroy: jest.fn(async () => undefined),
        isInitialized: true,
    };
    const factory = jest.fn(() => dataSource);
    return { factory, dataSource };
}

describe('TypeOrmWarehouseConnection', () => {
    const saved = { ...process.env };
    afterEach(() => {
        process.env = { ...saved };
        environment.API_CLOUD_MODE = false;
    });

    it('on cloud, refuses to fall back to the main database when no warehouse host is set', async () => {
        environment.API_CLOUD_MODE = true;
        delete process.env.ANALYTICS_PG_DB_HOST;
        process.env.API_PG_ANALYTICS_HOST = ' ';
        const { factory } = makeFactory();
        const connection = new TypeOrmWarehouseConnection(
            config(SETTINGS),
            factory as any,
        );

        await expect(connection.get()).rejects.toThrow(/API_PG_ANALYTICS_HOST/);
        expect(factory).not.toHaveBeenCalled();
    });

    it('on cloud with a warehouse host, connects once and reuses the connection', async () => {
        environment.API_CLOUD_MODE = true;
        process.env.API_PG_ANALYTICS_HOST = 'warehouse.internal';
        const { factory, dataSource } = makeFactory();
        const connection = new TypeOrmWarehouseConnection(
            config(SETTINGS),
            factory as any,
        );

        const first = await connection.get();
        const second = await connection.get();

        expect(factory).toHaveBeenCalledTimes(1);
        expect(factory).toHaveBeenCalledWith(
            expect.objectContaining({
                host: 'warehouse.internal',
                database: 'warehouse',
                schema: 'analytics',
            }),
        );
        expect(dataSource.initialize).toHaveBeenCalledTimes(1);
        expect(first?.schema).toBe('analytics');
        await expect(second!.query('SELECT 1')).resolves.toEqual([{ ok: 1 }]);
    });

    it('self-hosted, uses the warehouse settings as resolved (the main database by default)', async () => {
        const { factory } = makeFactory();
        const connection = new TypeOrmWarehouseConnection(
            config({ ...SETTINGS, host: 'db_postgres' }),
            factory as any,
        );

        await expect(connection.get()).resolves.toMatchObject({
            schema: 'analytics',
        });
        expect(factory).toHaveBeenCalledWith(
            expect.objectContaining({ host: 'db_postgres' }),
        );
    });

    it('has no warehouse when its settings are missing', async () => {
        const { factory } = makeFactory();
        const connection = new TypeOrmWarehouseConnection(
            config(undefined),
            factory as any,
        );

        await expect(connection.get()).resolves.toBeNull();
    });

    it('tries again after a failed connect', async () => {
        const { factory, dataSource } = makeFactory();
        dataSource.initialize
            .mockRejectedValueOnce(new Error('ECONNREFUSED'))
            .mockResolvedValueOnce(dataSource);
        const connection = new TypeOrmWarehouseConnection(
            config(SETTINGS),
            factory as any,
        );

        await expect(connection.get()).rejects.toThrow('ECONNREFUSED');
        await expect(connection.get()).resolves.not.toBeNull();
        expect(factory).toHaveBeenCalledTimes(2);
    });

    it('closes the connection on shutdown', async () => {
        const { factory, dataSource } = makeFactory();
        const connection = new TypeOrmWarehouseConnection(
            config(SETTINGS),
            factory as any,
        );
        await connection.get();

        await connection.onModuleDestroy();

        expect(dataSource.destroy).toHaveBeenCalled();
    });
});
