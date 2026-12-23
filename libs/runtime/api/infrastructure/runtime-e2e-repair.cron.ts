import { Injectable } from '@nestjs/common';

import { GatedCron } from '@libs/core/infrastructure/services/cron-run-gate';
import { createLogger } from '@libs/core/log/logger';
import { type DistributedLock, DistributedLockService } from '@libs/core/workflow/infrastructure/distributed-lock.service';

import { E2E_REPAIR_TIMEOUT_MS, RuntimeE2eRepair } from '../application/e2e-repair/e2e-repair.service';
import { RUNTIME_CRON_SCHEDULES } from './runtime-cron-schedules';

/** Kody's repair of e2e tests that fail on main; does nothing until an environment opts in (API_RUNTIME_E2E_REPAIR_ENVIRONMENTS). */
@Injectable()
export class RuntimeE2eRepairCron {
    private readonly logger = createLogger(RuntimeE2eRepairCron.name);

    constructor(
        private readonly repair: RuntimeE2eRepair,
        private readonly locks: DistributedLockService,
    ) {}

    @GatedCron(RUNTIME_CRON_SCHEDULES.e2eRepair, { name: 'Runtime e2e repair' })
    async handleCron(): Promise<void> {
        if (!this.repair.enabled) return;
        let lock: DistributedLock | null = null;
        try {
            // Longer than one attempt: two replicas never repair at once, and each failure's receipt holds even if they did.
            lock = await this.locks.acquire('CRON:RUNTIME:E2E_REPAIR', { ttl: E2E_REPAIR_TIMEOUT_MS + 5 * 60 * 1000 });
            if (!lock) return;
            await this.repair.tick();
        } catch (error) {
            this.failed('tick failed', error);
        } finally {
            if (lock) await lock.release().catch((error: unknown) => this.failed('the lock was not released; it ends by itself', error));
        }
    }

    private failed(what: string, error: unknown) {
        this.logger.error({ message: `Runtime e2e repair: ${what}`, context: RuntimeE2eRepairCron.name, error: error instanceof Error ? error : undefined });
    }
}
