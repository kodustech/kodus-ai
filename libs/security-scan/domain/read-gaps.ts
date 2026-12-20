/**
 * What an application context scan could not read, so no view shows it as
 * clean (see ApplicationReport): a cloud account that refused or only partly answered, packages
 * never matched against advisories, files left out of the inventory. Pure,
 * type imports only: the web bundles it.
 */
export type ReadGap =
    'cloud' | 'advisories' | 'alerts-off' | 'files' | 'agents' | 'secrets';

/** A gap shown on the overview: the stored ones plus `code`, computed at read time. */
export type ViewGap = ReadGap | 'code';

/** What a scan knows of how much of the code it read. */
export type CodeCoverage = {
    unitsTotal?: number;
    unitsDone?: number;
    unitsFailed?: number;
    unitsSkippedByBudget?: number;
    notExaminedTotal?: number;
    mapFailedLanguages?: string[];
    filesBeyondPlan?: number;
};

/**
 * True when some of the code was not read. Computed from the scan's coverage
 * each time it is shown (never stored in `readGaps`), so older scans get it
 * too and the overview and the release gate use one definition.
 */
export function codeReadGap(coverage?: CodeCoverage): boolean {
    const c = coverage;
    if (!c) return false;
    return (
        (c.unitsFailed ?? 0) > 0 ||
        (c.unitsSkippedByBudget ?? 0) > 0 ||
        (c.notExaminedTotal ?? 0) > 0 ||
        (c.mapFailedLanguages?.length ?? 0) > 0 ||
        (c.filesBeyondPlan ?? 0) > 0 ||
        (c.unitsDone ?? 0) + (c.unitsFailed ?? 0) < (c.unitsTotal ?? 0)
    );
}

function share(done: number, total: number): string {
    if (done <= 0 || total <= 0) return '0';
    const k = (done / total) * 100;
    if (k >= 10) return String(Math.round(k));
    const one = Math.round(k * 10) / 10;
    return one < 0.1 ? 'under 0.1' : String(one);
}

/**
 * The code line of a scan that did not read all of it: how much was read,
 * then why it stopped. Empty when nothing is missing or nothing is known.
 */
export function codeCoverageText(
    status: string,
    coverage?: CodeCoverage,
): string {
    if (!coverage) return '';
    const total = coverage.unitsTotal ?? 0;
    const done = coverage.unitsDone ?? 0;
    const beyond = coverage.filesBeyondPlan ?? 0;
    if (done >= total && !codeReadGap(coverage)) return '';
    const n = (v: number) => v.toLocaleString('en-US');
    if (total <= 0 && !beyond) return '';
    const reason =
        status === 'stopped_by_budget'
            ? ' The scan stopped at the spending limit.'
            : status === 'failed'
              ? ' The scan failed.'
              : '';
    const head = `Code: ${n(done)} of ${n(total)} files read (${share(done, total)} percent).`;
    const past = beyond
        ? beyond === 1
            ? ' 1 file past the plan was never planned.'
            : ` ${n(beyond)} files past the plan were never planned.`
        : '';
    return head + reason + past;
}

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
export const READ_GAP_TEXT: Record<ViewGap, string> = {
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
    'code': 'some of the code was not read, so the code findings are a sample',
};

/**
 * Where each gap shows on the overview, so an area the scan only partly
 * read never shows as completed. Unpacked lockfiles and manifests leave
 * both the dependency and the infrastructure lists short.
 */
export const READ_GAP_AREAS: Record<
    ViewGap,
    ('code' | 'supply' | 'infrastructure' | 'cloud')[]
> = {
    'cloud': ['cloud'],
    'advisories': ['supply'],
    'alerts-off': ['supply'],
    'files': ['supply', 'infrastructure'],
    'agents': ['infrastructure'],
    'secrets': ['infrastructure'],
    'code': ['code'],
};
