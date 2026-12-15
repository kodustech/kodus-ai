import { VerifyStep, VERIFY_AFTER_MS } from './verify.step';

const logger = {
    log: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
};
jest.mock('@libs/core/log/logger', () => ({ createLogger: () => logger }));

const purgedAt = new Date('2026-12-03T10:00:00Z');

function make(opts: {
    mongoLeft?: Record<string, number>;
    pgLeft?: Record<string, number>;
    warehouseLeft?: Record<string, number>;
    runtimeLeft?: Record<string, number>;
    now: Date;
}) {
    const mongo = {
        collection: jest.fn((name: string) => ({
            countDocuments: jest.fn(async () => opts.mongoLeft?.[name] ?? 0),
        })),
    };
    const dataSource = {
        query: jest.fn(async (sql: string) => {
            const table = /FROM ([\w."]+) WHERE/.exec(sql)?.[1];
            return [{ n: opts.pgLeft?.[table] ?? 0 }];
        }),
    };
    const mongoStep = { run: jest.fn().mockResolvedValue({ status: 'done' }) };
    const postgresStep = {
        run: jest.fn().mockResolvedValue({ status: 'done' }),
    };
    const warehouseStep = {
        run: jest.fn().mockResolvedValue({ status: 'done' }),
        countRemaining: jest.fn(async () => opts.warehouseLeft ?? {}),
    };
    const runtimeStep = {
        run: jest.fn().mockResolvedValue({ status: 'done' }),
        countRemaining: jest.fn(async () => opts.runtimeLeft ?? {}),
    };
    const step = new VerifyStep(
        mongo as any,
        dataSource as any,
        mongoStep as any,
        postgresStep as any,
        warehouseStep as any,
        runtimeStep as any,
        () => opts.now,
    );
    return { step, mongoStep, postgresStep, warehouseStep, runtimeStep };
}

const ctx = () =>
    ({
        deletionId: 'del-1',
        organizationId: 'org-1',
        steps: {
            postgres: { status: 'done', finishedAt: purgedAt.toISOString() },
        },
        report: {},
        checkpoint: jest.fn().mockResolvedValue(true),
    }) as any;

describe('VerifyStep', () => {
    beforeEach(() => jest.clearAllMocks());

    it('waits three hours after the purge: longer than any job timeout plus retry wait', async () => {
        const { step } = make({ now: new Date(purgedAt.getTime() + 60_000) });
        await expect(step.run(ctx())).resolves.toEqual({
            status: 'wait',
            until: new Date(purgedAt.getTime() + VERIFY_AFTER_MS),
            reason: expect.any(String),
        });
    });

    it('passes when every registered store is empty for the organization', async () => {
        const { step, mongoStep } = make({
            now: new Date(purgedAt.getTime() + VERIFY_AFTER_MS),
        });
        const context = ctx();
        await expect(step.run(context)).resolves.toMatchObject({
            status: 'done',
        });
        expect(context.report.verify).toMatchObject({ leaks: {} });
        expect(mongoStep.run).not.toHaveBeenCalled();
    });

    it('on a leak, logs the store and count, purges again and checks again later', async () => {
        const now = new Date(purgedAt.getTime() + VERIFY_AFTER_MS);
        const { step, mongoStep, postgresStep, warehouseStep } = make({
            now,
            mongoLeft: { pullRequests: 2 },
            pgLeft: { session_events: 1 },
            warehouseLeft: { 'analytics.pull_requests_opt': 3 },
        });

        const outcome = await step.run(ctx());

        expect(outcome).toMatchObject({
            status: 'wait',
            until: new Date(now.getTime() + VERIFY_AFTER_MS),
        });
        expect(logger.warn).toHaveBeenCalledWith(
            expect.objectContaining({
                metadata: expect.objectContaining({
                    leaks: {
                        'mongo.pullRequests': 2,
                        'postgres.session_events': 1,
                        'warehouse.analytics.pull_requests_opt': 3,
                    },
                }),
            }),
        );
        expect(mongoStep.run).toHaveBeenCalled();
        expect(postgresStep.run).toHaveBeenCalled();
        expect(warehouseStep.run).toHaveBeenCalled();
    });

    it('counts the analytics warehouse too, and purges it again when rows came back', async () => {
        const { step, mongoStep, warehouseStep } = make({
            now: new Date(purgedAt.getTime() + VERIFY_AFTER_MS),
            warehouseLeft: { 'analytics.suggestions_mv': 4 },
        });
        const context = ctx();

        await expect(step.run(context)).resolves.toMatchObject({
            status: 'wait',
            reason: expect.stringContaining(
                'warehouse.analytics.suggestions_mv',
            ),
        });
        expect(warehouseStep.countRemaining).toHaveBeenCalledWith('org-1');
        expect(warehouseStep.run).toHaveBeenCalled();
        expect(mongoStep.run).toHaveBeenCalled();
    });

    it('counts the Kody Runtime tables too, and runs the Runtime purge again when rows came back', async () => {
        const { step, runtimeStep, postgresStep } = make({
            now: new Date(purgedAt.getTime() + VERIFY_AFTER_MS),
            runtimeLeft: { runtime_pr_comments: 1 },
        });

        await expect(step.run(ctx())).resolves.toMatchObject({
            status: 'wait',
            reason: expect.stringContaining('runtime.runtime_pr_comments'),
        });
        expect(runtimeStep.countRemaining).toHaveBeenCalledWith('org-1');
        expect(runtimeStep.run).toHaveBeenCalled();
        // Before the Postgres plan, as in the first pass.
        expect(runtimeStep.run.mock.invocationCallOrder[0]).toBeLessThan(
            postgresStep.run.mock.invocationCallOrder[0],
        );
    });

    // The Runtime purge logs, and a log line can be filed under the
    // organization: run on every leak, it would leave one behind each time.
    it('runs the Runtime purge again only when a Runtime table leaked', async () => {
        const { step, runtimeStep, mongoStep } = make({
            now: new Date(purgedAt.getTime() + VERIFY_AFTER_MS),
            mongoLeft: { observability_logs_ts: 1 },
        });

        await step.run(ctx());

        expect(mongoStep.run).toHaveBeenCalled();
        expect(runtimeStep.run).not.toHaveBeenCalled();
    });
});
