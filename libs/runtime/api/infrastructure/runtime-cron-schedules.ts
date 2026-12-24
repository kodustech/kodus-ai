// The schedules of the Runtime's product crons, from one loader. @Cron takes
// its expression when the class is declared, before any provider exists, so
// this module reads the environment once, at import.

export interface RuntimeCronSchedules {
    /** API_RUNTIME_CRON_WEBHOOK_RECONCILER: a tick lists one page of open PRs per automatic repository. */
    webhookReconciler: string;
    productRetention: string;
    prSessionSweep: string;
    poolScheduler: string;
    publicationRedrive: string;
    /** API_RUNTIME_CRON_PUSH_SETUP_DRAIN: the setups a default-branch push held back while another setup ran. */
    pushSetupDrain: string;
    /** API_RUNTIME_CRON_E2E_REPAIR: one repair attempt, and what the open ones proved. */
    e2eRepair: string;
}

export function loadRuntimeCronSchedules(env: NodeJS.ProcessEnv): RuntimeCronSchedules {
    return {
        webhookReconciler: env.API_RUNTIME_CRON_WEBHOOK_RECONCILER || '*/10 * * * *',
        productRetention: env.API_RUNTIME_CRON_PRODUCT_RETENTION || '*/10 * * * *',
        prSessionSweep: env.API_RUNTIME_CRON_PR_SESSION_SWEEP || '*/30 * * * *',
        poolScheduler: env.API_RUNTIME_CRON_POOL_SCHEDULER || '*/5 * * * *',
        publicationRedrive: env.API_RUNTIME_CRON_PUBLICATION_REDRIVE || '* * * * *',
        pushSetupDrain: env.API_RUNTIME_CRON_PUSH_SETUP_DRAIN || '*/2 * * * *',
        e2eRepair: env.API_RUNTIME_CRON_E2E_REPAIR || '*/10 * * * *',
    };
}

export const RUNTIME_CRON_SCHEDULES: RuntimeCronSchedules = loadRuntimeCronSchedules(process.env);
