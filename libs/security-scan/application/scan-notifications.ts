import { Inject, Injectable, Optional } from '@nestjs/common';
import type { PlatformType } from '@libs/core/domain/enums/platform-type.enum';
import {
    ISSUES_SERVICE_TOKEN,
    type IIssuesService,
} from '@libs/issues/domain/contracts/issues.service.contract';
import { createLogger } from '@libs/core/log/logger';
import { NotificationService } from '@libs/notifications/application/notification.service';
import { NotificationEvent } from '@libs/notifications/domain/catalog/events';
import { groupByOwner, ownerLine } from '../domain/owner-notice';
import {
    SecurityScanStatus,
    type SecurityScanRecord,
} from '../domain/security-scan.types';

/** The most owners one scan writes to, and lines one notice carries. */
const MAX_OWNER_NOTICES = 50;
const LINES_PER_NOTICE = 3;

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
    constructor(
        private readonly notifications: NotificationService,
        @Optional()
        @Inject(ISSUES_SERVICE_TOKEN)
        private readonly issues?: Pick<
            IIssuesService,
            'findNewScanFindingOwners'
        >,
    ) {}

    /** The findings this scan opened, by owner; none when they cannot be read. */
    private async owned(scan: SecurityScanRecord) {
        if (
            !this.issues ||
            scan.status === SecurityScanStatus.FAILED ||
            (scan.analyses && !scan.analyses.includes('code'))
        )
            return undefined;
        try {
            return groupByOwner(
                await this.issues.findNewScanFindingOwners({
                    organizationId: scan.organizationId,
                    repositoryPlatform: scan.repository
                        .platform as PlatformType,
                    repositoryHost: scan.repository.host ?? '',
                    repositoryId: scan.repository.id,
                    since: new Date(
                        scan.startedAt ?? scan.createdAt,
                    ).toISOString(),
                }),
            );
        } catch {
            this.logger.error({
                message: 'Failed to read the owners of Deep Scan findings',
                context: ScanNotifications.name,
                metadata: { scanId: scan.uuid },
            });
            return undefined;
        }
    }

    async ended(scan: SecurityScanRecord) {
        if (!(scan.status in events)) return;
        const userId = scan.requestedBy?.userId;
        const owned = await this.owned(scan);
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
                    ...(scan.applicationReport?.since?.cloudNew && {
                        cloudNew: scan.applicationReport.since.cloudNew,
                    }),
                    // Who owns the new findings, by name: shown in the app.
                    ...(owned?.owners.length && {
                        owners: owned.owners.slice(0, 10),
                    }),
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
        await this.tellOwners(scan, owned?.groups ?? []);
        if (owned)
            // Counts only: how far owner routing reaches, per scan.
            this.logger.log({
                message: 'Deep Scan owner notices',
                context: ScanNotifications.name,
                metadata: {
                    scanId: scan.uuid,
                    owners: owned.groups.length,
                    noticesQueued: Math.min(
                        owned.groups.length,
                        MAX_OWNER_NOTICES,
                    ),
                    findingsWithoutAddress: owned.unreachable,
                    findingsWithoutOwner: owned.unowned,
                },
            });
    }

    /**
     * One notice per owner with an address: the dispatcher reaches only the
     * member it belongs to, and only while they read the repository.
     */
    private async tellOwners(
        scan: SecurityScanRecord,
        groups: NonNullable<
            Awaited<ReturnType<ScanNotifications['owned']>>
        >['groups'],
    ) {
        for (const [n, group] of groups.slice(0, MAX_OWNER_NOTICES).entries()) {
            try {
                await this.notifications.emit({
                    event: NotificationEvent.DEEP_SCAN_OWNED_FINDINGS,
                    organizationId: scan.organizationId,
                    repository: {
                        id: scan.repository.id,
                        name: scan.repository.fullName,
                    },
                    // No address in the id: it is logged.
                    correlationId: `${scan.uuid}:owner:${n}`,
                    recipients: { kind: 'email', email: group.email },
                    payload: {
                        scanId: scan.uuid,
                        repoName: scan.repository.fullName,
                        scheduled: !!scan.scheduleId,
                        owner: group.name,
                        total: group.findings.length,
                        tiers: group.tiers,
                        lines: group.findings
                            .slice(0, LINES_PER_NOTICE)
                            .map(ownerLine),
                        ...(group.findings.length === 1 && {
                            issueId: group.findings[0].uuid,
                        }),
                    },
                });
            } catch {
                this.logger.error({
                    message: 'Failed to enqueue a Deep Scan owner notification',
                    context: ScanNotifications.name,
                    metadata: { scanId: scan.uuid },
                });
            }
        }
    }
}
