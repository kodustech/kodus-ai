import { WebhookFailureMonitorService } from './webhook-failure-monitor.service';

jest.mock('@libs/core/log/logger', () => ({
    createLogger: () => ({
        log: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
        debug: jest.fn(),
    }),
}));

const statementTimeout = () =>
    Object.assign(
        new Error(
            'connect failed for postgres://kodus:not-a-real-password@db:5432',
        ),
        { name: 'QueryFailedError', driverError: { code: '57014' } },
    );

function buildService(getRawOne: () => Promise<unknown>) {
    const queryBuilder: any = {
        select: () => queryBuilder,
        addSelect: () => queryBuilder,
        where: () => queryBuilder,
        andWhere: () => queryBuilder,
        getRawOne: jest.fn(getRawOne),
    };
    const incidentManager = {
        pingHeartbeat: jest.fn(async () => undefined),
        failHeartbeat: jest.fn(async () => undefined),
    };
    const service = new WebhookFailureMonitorService(
        { createQueryBuilder: () => queryBuilder } as any,
        incidentManager as any,
        { get: (_key: string, fallback: unknown) => fallback } as any,
        { acquire: async () => ({ release: async () => undefined }) } as any,
    );
    (service as any).sleep = async () => undefined;
    return { service, queryBuilder, incidentManager };
}

describe('WebhookFailureMonitorService', () => {
    it('says the database is overloaded, not that webhooks fail, when every attempt hits the statement timeout', async () => {
        const { service, queryBuilder, incidentManager } = buildService(() =>
            Promise.reject(statementTimeout()),
        );

        await service.checkWebhookFailureRate();

        expect(queryBuilder.getRawOne).toHaveBeenCalledTimes(3);
        expect(incidentManager.pingHeartbeat).not.toHaveBeenCalled();
        expect(incidentManager.failHeartbeat).toHaveBeenCalledWith(
            'API_BETTERSTACK_HEARTBEAT_WEBHOOK_URL',
            'Webhook failure rate not measured: the database cancelled the query at its statement timeout on 3 attempts (QueryFailedError (57014)). This is database load, not a webhook failure.',
        );
    });

    it('stays healthy when a timed-out read succeeds on the next attempt', async () => {
        let calls = 0;
        const { service, queryBuilder, incidentManager } = buildService(() =>
            ++calls === 1
                ? Promise.reject(statementTimeout())
                : Promise.resolve({ failed: '0', total: '40' }),
        );

        await service.checkWebhookFailureRate();

        expect(queryBuilder.getRawOne).toHaveBeenCalledTimes(2);
        expect(incidentManager.failHeartbeat).not.toHaveBeenCalled();
        expect(incidentManager.pingHeartbeat).toHaveBeenCalledWith(
            'API_BETTERSTACK_HEARTBEAT_WEBHOOK_URL',
        );
    });

    it('does not retry an error that is not a statement timeout', async () => {
        const { service, queryBuilder, incidentManager } = buildService(() =>
            Promise.reject(
                Object.assign(new Error('relation does not exist'), {
                    name: 'QueryFailedError',
                    driverError: { code: '42P01' },
                }),
            ),
        );

        await service.checkWebhookFailureRate();

        expect(queryBuilder.getRawOne).toHaveBeenCalledTimes(1);
        expect(incidentManager.failHeartbeat).toHaveBeenCalledWith(
            'API_BETTERSTACK_HEARTBEAT_WEBHOOK_URL',
            'Webhook failure monitor could not run: QueryFailedError (42P01)',
        );
    });

    it('reports a failed heartbeat when it cannot read the webhook jobs, instead of going silent', async () => {
        const queryBuilder: any = {
            select: () => queryBuilder,
            addSelect: () => queryBuilder,
            where: () => queryBuilder,
            andWhere: () => queryBuilder,
            getRawOne: () =>
                Promise.reject(
                    Object.assign(
                        new Error(
                            'connect failed for postgres://kodus:not-a-real-password@db:5432',
                        ),
                        {
                            name: 'QueryFailedError',
                            driverError: { code: '57014' },
                        },
                    ),
                ),
        };
        const incidentManager = {
            pingHeartbeat: jest.fn(async () => undefined),
            failHeartbeat: jest.fn(async () => undefined),
        };
        const service = new WebhookFailureMonitorService(
            { createQueryBuilder: () => queryBuilder } as any,
            incidentManager as any,
            { get: (_key: string, fallback: unknown) => fallback } as any,
            {
                acquire: async () => ({ release: async () => undefined }),
            } as any,
        );
        (service as any).sleep = async () => undefined;

        await service.checkWebhookFailureRate();

        expect(incidentManager.pingHeartbeat).not.toHaveBeenCalled();
        expect(incidentManager.failHeartbeat).toHaveBeenCalledWith(
            'API_BETTERSTACK_HEARTBEAT_WEBHOOK_URL',
            expect.not.stringContaining('not-a-real-password'),
        );
    });

    it('says so when BetterStack cannot take the failed heartbeat either', async () => {
        const queryBuilder: any = {
            select: () => queryBuilder,
            addSelect: () => queryBuilder,
            where: () => queryBuilder,
            andWhere: () => queryBuilder,
            getRawOne: () => Promise.reject(new Error('statement timeout')),
        };
        const service = new WebhookFailureMonitorService(
            { createQueryBuilder: () => queryBuilder } as any,
            {
                pingHeartbeat: jest.fn(async () => undefined),
                failHeartbeat: jest.fn(async () => {
                    throw new Error('betterstack unreachable');
                }),
            } as any,
            { get: (_key: string, fallback: unknown) => fallback } as any,
            {
                acquire: async () => ({ release: async () => undefined }),
            } as any,
        );
        const warn = (service as any).logger.warn as jest.Mock;

        await expect(
            service.checkWebhookFailureRate(),
        ).resolves.toBeUndefined();

        expect(warn).toHaveBeenCalledWith(
            expect.objectContaining({
                message: expect.stringContaining('BetterStack'),
            }),
        );
    });
});
