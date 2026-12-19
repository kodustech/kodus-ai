import { agentChanges } from '../domain/agent-inventory';
import type { ApplicationReport } from '../domain/application-report';
import type { SecurityScanRecord } from '../domain/security-scan.types';
import type { ISecurityScanRepository } from '../infrastructure/security-scan.repository';

/**
 * Marks on the scanned repository's source what changed in its agents since
 * the last earlier scan that recorded them. With no such scan nothing is
 * marked: a first inventory is a list, not a list of changes.
 */
export async function compareAgents(
    scans: Pick<ISecurityScanRepository, 'findPreviousAgents'>,
    scan: Pick<
        SecurityScanRecord,
        'uuid' | 'organizationId' | 'repository' | 'createdAt'
    >,
    report: ApplicationReport,
): Promise<void> {
    const source = report.sources.find(
        (s) =>
            s.repository.id === scan.repository.id &&
            s.repository.host === scan.repository.host,
    );
    if (!source?.agents) return;
    const previous = await scans.findPreviousAgents(
        scan.organizationId,
        {
            platform: scan.repository.platform,
            host: scan.repository.host,
            id: scan.repository.id,
        },
        scan.createdAt,
        scan.uuid,
    );
    if (!previous) return;
    const incomplete =
        previous.incomplete || !!source.agentsMore || !!source.agentsIncomplete;
    source.agentChanges = agentChanges(
        previous.agents,
        source.agents,
        incomplete,
    );
    source.agentsSince = {
        scanId: previous.scanId,
        at: previous.at,
        ...(incomplete && { incomplete: true as const }),
    };
}
