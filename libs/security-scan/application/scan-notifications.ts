import { Injectable } from '@nestjs/common';
import { createLogger } from '@libs/core/log/logger';
import { NotificationService } from '@libs/notifications/application/notification.service';
import { NotificationEvent } from '@libs/notifications/domain/catalog/events';
import {
    SecurityScanStatus,
    type SecurityScanRecord,
} from '../domain/security-scan.types';

const events = {
    [SecurityScanStatus.COMPLETED]: NotificationEvent.DEEP_SCAN_COMPLETED,
    [SecurityScanStatus.FAILED]: NotificationEvent.DEEP_SCAN_FAILED,
    [SecurityScanStatus.STOPPED_BY_BUDGET]:
        NotificationEvent.DEEP_SCAN_BUDGET_REACHED,
} as const;

const wentUp = (scan: SecurityScanRecord) =>
    scan.applicationReport?.since?.changes.filter((c) => c.now > c.before)
        .length ?? 0;

@Injectable()
export class ScanNotifications {
    private readonly logger = createLogger(ScanNotifications.name);
    constructor(private readonly notifications: NotificationService) {}

    async ended(scan: SecurityScanRecord) {
        if (!(scan.status in events)) return;
        const userId = scan.requestedBy?.userId;
        try {
            await this.notifications.emit({
                event: events[scan.status as keyof typeof events],
                organizationId: scan.organizationId,
                repository: {
                    id: scan.repository.id,
                    name: scan.repository.fullName,
                },
                correlationId: scan.uuid,
                recipients: userId ? { kind: 'user', userId } : [],
                // Keep source, findings, policy text and failure messages behind authenticated access.
                payload: {
                    scanId: scan.uuid,
                    repoName: scan.repository.fullName,
                    scheduled: !!scan.scheduleId,
                    partial: !!(
                        scan.applicationReport?.partial ||
                        scan.contractReport?.partial ||
                        scan.progress.some((p) => p.state === 'failed')
                    ),
                    // Counts only: what went up stays behind authenticated access.
                    ...(wentUp(scan) && { wentUp: wentUp(scan) }),
                },
            });
        } catch {
            // The scan is already committed. Never retry the scan to retry an alert.
            this.logger.error({
                message: 'Failed to enqueue Deep Scan notification',
                context: ScanNotifications.name,
                metadata: { scanId: scan.uuid },
            });
        }
    }
}
