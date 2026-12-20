import type { ApplicationReport } from '../domain/application-report';
import {
    reportChanges,
    reportCounts,
    type ReportChange,
} from '../domain/report-changes';
import type { SecurityScanRecord } from '../domain/security-scan.types';
import type { ISecurityScanRepository } from '../infrastructure/security-scan.repository';

/** How many scans before the baseline are searched for a complete read. */
export const LOOK_BACK_SCANS = 5;

/**
 * Marks on the report what moved since the last completed scan of the
 * repository, like compareAgents does for agents. With no such scan nothing
 * is marked: a first report is a picture, not a list of changes.
 *
 * That scan is the report's one baseline. An area it did not read in full
 * is compared with the nearest of the five scans before it that did, and the
 * change names that scan; when none did, the area is listed as not compared
 * with the cause.
 */
export async function compareReports(
    scans: Pick<ISecurityScanRepository, 'findPreviousReport'> &
        Partial<Pick<ISecurityScanRepository, 'findEarlierReports'>>,
    scan: Pick<
        SecurityScanRecord,
        'uuid' | 'organizationId' | 'repository' | 'createdAt' | 'analyses'
    >,
    report: ApplicationReport,
): Promise<void> {
    const repository = {
        platform: scan.repository.platform,
        host: scan.repository.host,
        id: scan.repository.id,
    };
    const previous = await scans.findPreviousReport(
        scan.organizationId,
        repository,
        scan.createdAt,
        scan.uuid,
    );
    if (!previous) return;
    const baseline = { scanId: previous.scanId, at: previous.at };
    const latest = reportCounts(report, repository, scan.analyses);
    const result = reportChanges(
        reportCounts(previous.report, repository, previous.analyses),
        latest,
        baseline,
    );
    const lookups = result.notComparable.filter(
        (n) =>
            n.reason === 'earlier-unread' &&
            latest.some(
                (c) =>
                    c.area === n.area &&
                    c.account === n.account &&
                    c.count !== undefined,
            ),
    );
    if (lookups.length && scans.findEarlierReports) {
        // A failed lookup leaves the area as not compared.
        const older = await scans
            .findEarlierReports(
                scan.organizationId,
                repository,
                previous.at,
                LOOK_BACK_SCANS,
            )
            .catch(() => []);
        const counted = older.map((o) => ({
            scanId: o.scanId,
            at: o.at,
            counts: reportCounts(o.report, repository, o.analyses),
        }));
        for (const entry of lookups) {
            const current = latest.find(
                (c) => c.area === entry.area && c.account === entry.account,
            )!;
            const found = counted.find(
                (o) =>
                    o.counts.find((c) => c.id === current.id)?.count !==
                    undefined,
            );
            if (!found) continue;
            const was = found.counts.find((c) => c.id === current.id)!.count!;
            result.notComparable.splice(result.notComparable.indexOf(entry), 1);
            if (was !== current.count)
                result.changes.push({
                    area: current.area,
                    ...(current.account !== undefined && {
                        account: current.account,
                    }),
                    before: was,
                    now: current.count!,
                    against: { scanId: found.scanId, at: found.at },
                } satisfies ReportChange);
        }
    }
    report.since = { ...baseline, ...result };
}
