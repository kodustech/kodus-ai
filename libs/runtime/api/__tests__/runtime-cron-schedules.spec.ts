
import { loadRuntimeApiConfig } from '../infrastructure/runtime-api.config';
import { loadRuntimeCronSchedules } from '../infrastructure/runtime-cron-schedules';

describe('Runtime product cron schedules', () => {
    it('runs each cron at its default interval when unset', () => {
        expect(loadRuntimeCronSchedules({})).toEqual({
            webhookReconciler: '*/10 * * * *',
            productRetention: '*/10 * * * *',
            prSessionSweep: '*/30 * * * *',
            poolScheduler: '*/5 * * * *',
            publicationRedrive: '* * * * *',
            pushSetupDrain: '*/2 * * * *',
            e2eRepair: '*/10 * * * *',
        });
    });

    it('takes an operator schedule from its RUNTIME_CRON_* variable', () => {
        expect(loadRuntimeCronSchedules({ API_RUNTIME_CRON_POOL_SCHEDULER: '*/1 * * * *' }).poolScheduler).toBe('*/1 * * * *');
    });
});

describe('API tokens per Run', () => {
    it('sets no limit per Run or per PR unless an operator does', () => {
        const none = loadRuntimeApiConfig({ API_RUNTIME_MAX_TOKENS_PER_RUN: '  ', API_RUNTIME_LLM_MAX_TOKENS_PER_PR: '' }).llmBudget;
        expect([none.perRun, none.perPullRequest, none.perOrgPerDay, none.perForkPerDay]).toEqual([undefined, undefined, undefined, undefined]);
        expect(loadRuntimeApiConfig({ API_RUNTIME_MAX_TOKENS_PER_RUN: '500000', API_RUNTIME_LLM_MAX_TOKENS_PER_PR: '900000' }).llmBudget).toMatchObject({ perRun: 500_000, perPullRequest: 900_000 });
    });
});
