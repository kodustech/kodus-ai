import { agentChanges } from '../domain/agent-inventory';
import type { ApplicationReport } from '../domain/application-report';
import type { SecurityScanRecord } from '../domain/security-scan.types';
import type { ISecurityScanRepository } from '../infrastructure/security-scan.repository';
import type { AgentClass } from '../domain/agent-surface';
import { LOOK_BACK_SCANS } from './report-since';

/**
 * Marks on the scanned repository's source what changed in its agents since
 * the report's baseline: the scan `report.since` names, so one report has
 * one "since". When that scan did not record its agents, or recorded them
 * in part, the nearest of the five scans before it that read them in full
 * is used instead and the mark says so (`carried`). With no baseline
 * nothing is marked: a first inventory is a list, not a list of changes.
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
        LOOK_BACK_SCANS + 1,
    );
    const own = history.find((h) => h.scanId === baseline.scanId);
    const complete = (h: (typeof history)[number]) =>
        !!h.agents && !h.incomplete;
    const earlier =
        own && complete(own)
            ? own
            : (history.find(
                  (h) => h.scanId !== baseline.scanId && complete(h),
              ) ?? (own?.agents ? own : undefined));
    if (!earlier?.agents) {
        // Nothing within reach read the agents: say so, do not guess.
        source.agentsSince = {
            scanId: baseline.scanId,
            at: baseline.at,
            unavailable: true,
            ...(own && { scanner: own.scanner }),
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
        },
    );
    source.agentsSince = {
        scanId: earlier.scanId,
        at: earlier.at,
        scanner: earlier.scanner,
        ...(incomplete && { incomplete: true as const }),
        ...(earlier.scanId !== baseline.scanId && { carried: true as const }),
    };
}
