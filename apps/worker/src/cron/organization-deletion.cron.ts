import { Injectable } from '@nestjs/common';

import { GatedCron } from '@libs/core/infrastructure/services/cron-run-gate';
import { createLogger } from '@libs/core/log/logger';
import { OrganizationDeletionRunner } from '@libs/data-deletion/infrastructure/runner/organization-deletion.runner';

/**
 * Advances organization deletions every minute. Each tick claims one due
 * deletion under a lease, so several workers never run the same one.
 */
@Injectable()
export class OrganizationDeletionCron {
    private readonly logger = createLogger(OrganizationDeletionCron.name);
    private running = false;

    constructor(private readonly runner: OrganizationDeletionRunner) {}

    @GatedCron('* * * * *', {
        name: 'organization-deletion-runner',
        timeZone: 'UTC',
    })
    async handle(): Promise<void> {
        if (this.running) return;
        this.running = true;
        try {
            await this.runner.tick();
        } catch (error) {
            this.logger.error({
                message: 'Organization deletion tick failed',
                context: OrganizationDeletionCron.name,
                error,
                metadata: { job: 'organization-deletion-runner' },
            });
        } finally {
            this.running = false;
        }
    }
}
