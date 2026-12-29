import { Injectable } from '@nestjs/common';

import { GatedCron } from '@libs/core/infrastructure/services/cron-run-gate';
import { createLogger } from '@libs/core/log/logger';
import { type DistributedLock, DistributedLockService } from '@libs/core/workflow/infrastructure/distributed-lock.service';
import { kodyRuntimeEnabledInThisProcess } from '@libs/runtime-publish/runtime-feature';

import { RuntimeTemplateSetupRequests } from '../application/template-setup-requests.service';

/** A template's machine is up and billed while it waits for this: one read of the pending rows each time. */
export const TEMPLATE_SETUPS_SCHEDULE = '*/20 * * * * *';

/**
 * Asks for the setups the fleet's template builds wait for, on one API replica at a time. Not on the pool scheduler's tick: at
 * every 5 minutes, a build waited 4m25s of its 9 minutes for it (seen live, 2026-12-28).
 */
@Injectable()
export class RuntimeTemplateSetupsCron {
    private readonly logger = createLogger(RuntimeTemplateSetupsCron.name);

    constructor(
        private readonly templateSetups: RuntimeTemplateSetupRequests,
        private readonly locks: DistributedLockService,
    ) {}

    @GatedCron(TEMPLATE_SETUPS_SCHEDULE, { name: 'Runtime template setups' })
    async handleCron(): Promise<void> {
        if (!kodyRuntimeEnabledInThisProcess()) return;
        let lock: DistributedLock | null;
        try {
            lock = await this.locks.acquire('CRON:RUNTIME:TEMPLATE_SETUPS', { ttl: 4 * 60 * 1000 });
        } catch (error) {
            this.fail('Runtime template setups: lock failed', error);
            return;
        }
        if (!lock) return;
        try {
            const out = await this.templateSetups.run();
            if (out.requested || out.failed) this.logger.log({ message: 'Runtime template setups: pass', context: RuntimeTemplateSetupsCron.name, metadata: out });
        } catch (error) {
            this.fail('Runtime template setups: pass failed', error);
        } finally {
            await lock.release();
        }
    }

    private fail(message: string, error: unknown): void {
        this.logger.error({ message, context: RuntimeTemplateSetupsCron.name, error: error instanceof Error ? error : undefined });
    }
}
