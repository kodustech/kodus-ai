import { CronTime } from 'cron';

import { RuntimeTemplateSetupsCron, TEMPLATE_SETUPS_SCHEDULE } from './runtime-template-setups.cron';

jest.mock('@libs/core/log/logger', () => {
    const logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };
    return { createLogger: () => logger };
});
const logger = jest.requireMock<{ createLogger: () => Record<'log' | 'error', jest.Mock> }>('@libs/core/log/logger').createLogger();

const NOTHING = { pending: 0, requested: 0, skipped: 0, failed: 0 };

function setup(opts: { run?: () => Promise<typeof NOTHING>; acquire?: () => Promise<unknown> } = {}) {
    const release = jest.fn().mockResolvedValue(undefined);
    const run = jest.fn(opts.run ?? (async () => ({ ...NOTHING, pending: 1, requested: 1 })));
    const acquire = jest.fn(opts.acquire ?? (async () => ({ release })));
    return { cron: new RuntimeTemplateSetupsCron({ run } as any, { acquire } as any), run, acquire, release };
}

describe('RuntimeTemplateSetupsCron', () => {
    const saved = process.env.API_RUNTIME_ENABLED;
    beforeEach(() => {
        jest.clearAllMocks();
        process.env.API_RUNTIME_ENABLED = 'true';
    });
    afterEach(() => {
        if (saved === undefined) delete process.env.API_RUNTIME_ENABLED;
        else process.env.API_RUNTIME_ENABLED = saved;
    });

    // Seen live (2026-12-28): on the pool scheduler's 5 minutes, a template's machine sat 4m25s waiting for its setup to be asked.
    it('asks every 20 seconds', () => {
        const [first, second] = new CronTime(TEMPLATE_SETUPS_SCHEDULE).sendAt(2);
        expect(second.toMillis() - first.toMillis()).toBe(20_000);
    });

    it('asks for the pending setups under its lock, and releases it', async () => {
        const t = setup();
        await t.cron.handleCron();
        expect(t.run).toHaveBeenCalledTimes(1);
        expect(t.release).toHaveBeenCalledTimes(1);
    });

    it('does nothing while another replica asks, or with the Runtime off', async () => {
        const held = setup({ acquire: async () => null });
        await held.cron.handleCron();
        expect(held.run).not.toHaveBeenCalled();

        process.env.API_RUNTIME_ENABLED = 'false';
        const off = setup();
        await off.cron.handleCron();
        expect(off.acquire).not.toHaveBeenCalled();
    });

    it('logs a pass or a lock that fails, never throws, and still releases what it took', async () => {
        const failed = setup({ run: async () => Promise.reject(new Error('x')) });
        await failed.cron.handleCron();
        expect(failed.release).toHaveBeenCalledTimes(1);
        expect(logger.error).toHaveBeenLastCalledWith({ message: 'Runtime template setups: pass failed', context: 'RuntimeTemplateSetupsCron', error: new Error('x') });

        const locks = setup({ acquire: async () => Promise.reject(new Error('db down')) });
        await locks.cron.handleCron();
        expect(locks.run).not.toHaveBeenCalled();
        expect(logger.error).toHaveBeenLastCalledWith({ message: 'Runtime template setups: lock failed', context: 'RuntimeTemplateSetupsCron', error: new Error('db down') });
    });

    it('says nothing on a pass that asked for nothing', async () => {
        await setup({ run: async () => NOTHING }).cron.handleCron();
        expect(logger.log).not.toHaveBeenCalled();
    });
});
