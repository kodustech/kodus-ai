/**
 * What an application context scan could not read, so no view shows it as
 * clean (see ApplicationReport): a cloud account that refused or only partly answered, packages
 * never matched against advisories, files left out of the inventory. Pure,
 * type imports only: the web bundles it.
 */
export type ReadGap = 'cloud' | 'advisories' | 'files';

export function readGaps(report: {
    partial: boolean;
    catalog: boolean;
    sources: {
        packages: unknown[];
        partial: boolean;
        advisoriesChecked?: boolean;
    }[];
    accounts?: { status: string }[];
}): ReadGap[] {
    const gaps: ReadGap[] = [];
    if (report.accounts?.some((a) => a.status !== 'read')) gaps.push('cloud');
    if (
        !report.catalog &&
        report.sources.some((s) => s.packages.length && !s.advisoriesChecked)
    )
        gaps.push('advisories');
    if (report.partial || report.sources.some((s) => s.partial))
        gaps.push('files');
    return gaps;
}

/** Each gap in a developer's words. */
export const READ_GAP_TEXT: Record<ReadGap, string> = {
    cloud: 'a cloud account was not fully read',
    advisories: 'packages were not checked for vulnerabilities',
    files: 'some files were not read',
};
