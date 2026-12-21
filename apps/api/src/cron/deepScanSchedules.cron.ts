import { ScanFixReview } from '@libs/security-scan/application/scan-fix-review';
import { AdvisoryMonitor } from '@libs/security-scan/application/advisory-monitor';
import { Injectable } from '@nestjs/common';

import { GatedCron } from '@libs/core/infrastructure/services/cron-run-gate';
import { createLogger } from '@libs/core/log/logger';
import { SecurityScanSchedulesUseCase } from '@libs/security-scan/application/security-scan-schedules.use-case';
import { LostScanJobs } from '@libs/security-scan/application/lost-scan-jobs';

const API_CRON_DEEP_SCAN_SCHEDULES =
    process.env.API_CRON_DEEP_SCAN_SCHEDULES || '*/15 * * * *';

/**
 * Starts the deep scans their schedules have due. Every API instance runs it:
 * each schedule is claimed before it starts, so none starts twice.
 */
@Injectable()
export class DeepScanSchedulesCronProvider {
    private readonly logger = createLogger(DeepScanSchedulesCronProvider.name);

    constructor(
        private readonly schedules: SecurityScanSchedulesUseCase,
        private readonly advisoryMonitor: AdvisoryMonitor,
        private readonly fixes: ScanFixReview,
        private readonly lostJobs: LostScanJobs,
    ) {}

    /** Fails the queued scans whose next job will never run (dead-lettered). */
    @GatedCron('*/2 * * * *', { name: 'Deep Scan lost jobs' })
    async failLostJobs(): Promise<void> {
        try {
            const failed = await this.lostJobs.run();
            if (failed > 0) {
                this.logger.warn({
                    message: 'Deep scans failed: their next job will never run',
                    context: DeepScanSchedulesCronProvider.name,
                    metadata: { failed },
                });
            }
        } catch (error) {
            this.logger.error({
                message: 'Could not check deep scans for lost jobs',
                context: DeepScanSchedulesCronProvider.name,
                error: error instanceof Error ? error : undefined,
            });
        }
    }

    @GatedCron('* * * * *', { name: 'Deep Scan PR fixes' })
    async checkPullRequests() {
        try {
            await this.fixes.runDue();
        } catch {
            this.logger.error({
                context: DeepScanSchedulesCronProvider.name,
                message: 'Could not process scan fix queue',
            });
        }
    }
    @GatedCron('* * * * *', { name: 'Deep Scan dependency advisories' })
    async checkAdvisories() {
        try {
            await this.advisoryMonitor.runDue();
        } catch {
            this.logger.error({
                context: DeepScanSchedulesCronProvider.name,
                message: 'Could not refresh dependency advisories',
            });
        }
    }

    @GatedCron(API_CRON_DEEP_SCAN_SCHEDULES, {
        name: 'Deep scan schedules',
    })
    async handleCron(): Promise<void> {
        try {
            const started = await this.schedules.runDue();
            if (started > 0) {
                this.logger.log({
                    message: 'Scheduled deep scans started',
                    context: DeepScanSchedulesCronProvider.name,
                    metadata: { started },
                });
            }
        } catch (error) {
            this.logger.error({
                message: 'Could not run the due deep scan schedules',
                context: DeepScanSchedulesCronProvider.name,
                error: error instanceof Error ? error : undefined,
            });
        }
    }
}
