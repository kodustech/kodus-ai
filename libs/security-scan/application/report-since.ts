import type { ApplicationReport } from '../domain/application-report';
import { cloudNews } from '../domain/cloud-news';
import { reportChanges, reportCounts } from '../domain/report-changes';
import type { SecurityScanRecord } from '../domain/security-scan.types';
import type { ISecurityScanRepository } from '../infrastructure/security-scan.repository';

/** Earlier scans searched for the last good read of a cloud account. */
const CLOUD_LOOK_BACK = 10;

/**
 * Marks on the report what moved since the last completed scan of the
 * repository, like compareAgents does for agents. With no such scan nothing
 * is marked: a first report is a picture, not a list of changes.
 *
 * That scan is the report's one baseline: every change, and the agents,
 * are compared with it and with no other. An area it did not read in full
 * is listed as not compared, with the cause.
 */
export async function compareReports(
    scans: Pick<
        ISecurityScanRepository,
        'findPreviousReport' | 'findEarlierReports'
    >,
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
    const news = report.accounts?.length
        ? cloudNews(
              report,
              (
                  await scans.findEarlierReports(
                      scan.organizationId,
                      repository,
                      scan.createdAt,
                      CLOUD_LOOK_BACK,
                  )
              ).map((e) => e.report),
          )
        : 0;
    report.since = { ...baseline, ...result, ...(news && { cloudNew: news }) };
}
