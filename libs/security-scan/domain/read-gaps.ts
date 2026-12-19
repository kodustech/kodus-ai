/**
 * What an application context scan could not read, so no view shows it as
 * clean (see ApplicationReport): a cloud account that refused or only partly answered, packages
 * never matched against advisories, files left out of the inventory. Pure,
 * type imports only: the web bundles it.
 */
export type ReadGap = 'cloud' | 'advisories' | 'alerts-off' | 'files';

export function readGaps(report: {
    partial: boolean;
    catalog: boolean;
    sources: {
        packages: unknown[];
        partial: boolean;
        advisoriesChecked?: boolean;
        advisoriesFailed?: boolean;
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
    return gaps;
}

/** Each gap in a developer's words. */
export const READ_GAP_TEXT: Record<ReadGap, string> = {
    'cloud': 'a cloud account was not fully read',
    'advisories':
        'packages were not checked for vulnerabilities: OSV.dev did not answer',
    'alerts-off':
        'packages were not checked for vulnerabilities: turn on Dependency alerts for this repository to check them',
    'files': 'some files were not read',
};
