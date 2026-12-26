import { agentChanges } from '../domain/agent-inventory';
import type { ApplicationReport } from '../domain/application-report';
import type { SecurityScanRecord } from '../domain/security-scan.types';
import type { ISecurityScanRepository } from '../infrastructure/security-scan.repository';
import type { AgentClass } from '../domain/agent-surface';

/**
 * Marks on the scanned repository's source what changed in its agents since
 * the report's baseline: the scan `report.since` names, and no other, so one
 * report has one "since". When that scan did not record its agents nothing
 * is compared and the mark says so (`unavailable`). When it read a class in
 * part, what is absent from it is newly detected, not added. With no
 * baseline nothing is marked: a first inventory is a list, not a list of
 * changes.
 * Run after compareReports.
 */
export async function compareAgents(
    scans: Pick<ISecurityScanRepository, 'findAgentHistory'>,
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
    const baseline = report.since;
    if (!source?.agents || !baseline) return;
    const history = await scans.findAgentHistory(
        scan.organizationId,
        {
            platform: scan.repository.platform,
            host: scan.repository.host,
            id: scan.repository.id,
        },
        baseline.at,
        scan.uuid,
        3,
    );
    const earlier = history.find((h) => h.scanId === baseline.scanId);
    if (!earlier?.agents) {
        // The baseline did not record its agents: say so, compare nothing.
        source.agentsSince = {
            scanId: baseline.scanId,
            at: baseline.at,
            unavailable: true,
            ...(earlier && { scanner: earlier.scanner }),
            ...(earlier?.notSelected && { notSelected: true as const }),
        };
        return;
    }
    const incomplete =
        earlier.incomplete || !!source.agentsMore || !!source.agentsIncomplete;
    source.agentChanges = agentChanges(
        earlier.agents,
        source.agents,
        incomplete,
        {
            earlierVersion: earlier.scanner,
            earlierCapped: earlier.capped as AgentClass[],
            earlierCoverage: earlier.coverage,
            earlierIncomplete: earlier.cut,
        },
    );
    source.agentsSince = {
        scanId: baseline.scanId,
        at: baseline.at,
        scanner: earlier.scanner,
        ...(incomplete && { incomplete: true as const }),
    };
}
