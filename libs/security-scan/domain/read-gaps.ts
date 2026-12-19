/**
 * What an application context scan could not read, so no view shows it as
 * clean (see ApplicationReport): a cloud account that refused or only partly answered, packages
 * never matched against advisories, files left out of the inventory. Pure,
 * type imports only: the web bundles it.
 */
export type ReadGap =
    'cloud' | 'advisories' | 'alerts-off' | 'files' | 'agents' | 'secrets';

export function readGaps(report: {
    partial: boolean;
    catalog: boolean;
    sources: {
        packages: unknown[];
        partial: boolean;
        advisoriesChecked?: boolean;
        advisoriesFailed?: boolean;
        secretsMore?: boolean;
        secretsUnread?: boolean;
        agentsMore?: boolean;
        agentsIncomplete?: boolean;
        agentCoverage?: Record<string, { found: number; read: number }>;
    }[];
    accounts?: { status: string }[];
}): ReadGap[] {
    const gaps: ReadGap[] = [];
    if (report.accounts?.some((a) => a.status !== 'read')) gaps.push('cloud');
    const unchecked = report.catalog
        ? []
        : report.sources.filter(
              (s) => s.packages.length && !s.advisoriesChecked,
          );
    // Dependency alerts on and OSV down, or alerts off: what to do differs.
    if (unchecked.some((s) => s.advisoriesFailed)) gaps.push('advisories');
    else if (unchecked.length) gaps.push('alerts-off');
    if (report.partial || report.sources.some((s) => s.partial))
        gaps.push('files');
    if (
        report.sources.some(
            (s) =>
                s.agentsIncomplete ||
                s.agentsMore ||
                Object.values(s.agentCoverage ?? {}).some(
                    (c) => c.read < c.found,
                ),
        )
    )
        gaps.push('agents');
    if (report.sources.some((s) => s.secretsMore || s.secretsUnread))
        gaps.push('secrets');
    return gaps;
}

/** Each gap in a developer's words. */
export const READ_GAP_TEXT: Record<ReadGap, string> = {
    'cloud': 'a cloud account was not fully read',
    'advisories':
        'packages were not checked for vulnerabilities: the advisory lookup did not answer, run the scan again',
    'alerts-off':
        'packages were not checked for vulnerabilities: turn on Dependency alerts for this repository to check them',
    'files': 'some files were not read',
    'agents':
        'some AI agent files were not read, so the agent checks may be incomplete',
    'secrets':
        'possible secrets may be missing from the report: the search stopped early or found more places than it lists',
};

/**
 * Where each gap shows on the overview, so an area the scan only partly
 * read never shows as completed. Unpacked lockfiles and manifests leave
 * both the dependency and the infrastructure lists short.
 */
export const READ_GAP_AREAS: Record<
    ReadGap,
    ('supply' | 'infrastructure' | 'cloud')[]
> = {
    'cloud': ['cloud'],
    'advisories': ['supply'],
    'alerts-off': ['supply'],
    'files': ['supply', 'infrastructure'],
    'agents': ['infrastructure'],
    'secrets': ['infrastructure'],
};
