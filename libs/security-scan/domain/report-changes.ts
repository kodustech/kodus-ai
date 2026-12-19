/**
 * What moved since the last scan of the same repository: a few counts of
 * things to act on, compared only where both scans read the same thing in
 * full. A count from a scan that left its area unread is never compared, so
 * a first complete read is not taken for "N new", nor an unread area for
 * "all fixed". Pure, type imports only: the web bundles it.
 */

export type ChangeArea =
    'secrets' | 'vulnerable-packages' | 'container-risks' | 'cloud';

/** One area of one report, or one cloud account. */
export type ChangeKey = { area: ChangeArea; account?: string };

/** A count that moved; `account` is the connection's name for cloud. */
export type ReportChange = ChangeKey & { before: number; now: number };

export type ReportSince = {
    scanId: string;
    at: string;
    changes: ReportChange[];
    /** Areas both scans covered, where one of them did not read it in full. */
    notComparable: ChangeKey[];
};

/** The parts of a report the counts read; older reports may lack any. */
export type CountedReport = {
    catalog?: boolean;
    sources?: {
        repository?: { id?: string; host?: string };
        partial?: boolean;
        secretRisks?: { severity?: string }[];
        secretsMore?: boolean;
        secretsUnread?: boolean;
        advisoriesChecked?: boolean;
        packages?: { advisories?: unknown[] }[];
        containerRisks?: unknown[];
    }[];
    accounts?: {
        connectionId: string;
        name: string;
        status: string;
        total: number;
        findings?: { severity?: string }[];
    }[];
};

type Count = ChangeKey & { id: string; count?: number };

const severe = (s?: string) => s === 'critical' || s === 'high';

/**
 * The counts one report holds for the scanned repository, each undefined
 * when the scan did not read its area in full. `analyses` is the scan's
 * choice; absent means every analysis (older scans).
 */
export function reportCounts(
    report: CountedReport,
    repository: { id: string; host: string },
    analyses?: readonly string[],
): Count[] {
    const has = (a: string) => !analyses || analyses.includes(a);
    const counts: Count[] = [];
    const source = report.sources?.find(
        (s) =>
            s.repository?.id === repository.id &&
            s.repository?.host === repository.host,
    );
    if (source && (has('supply') || has('infrastructure'))) {
        // The sweep reads every file; past its cap the count is a floor.
        counts.push({
            id: 'secrets',
            area: 'secrets',
            count:
                source.secretsMore || source.secretsUnread
                    ? undefined
                    : (source.secretRisks ?? []).filter(
                          (r) => r.severity === 'high',
                      ).length,
        });
    }
    if (source && has('supply'))
        counts.push({
            id: 'vulnerable-packages',
            area: 'vulnerable-packages',
            count:
                !source.partial && (report.catalog || source.advisoriesChecked)
                    ? (source.packages ?? []).filter(
                          (p) => p.advisories?.length,
                      ).length
                    : undefined,
        });
    if (source && has('infrastructure'))
        counts.push({
            id: 'container-risks',
            area: 'container-risks',
            count: source.partial
                ? undefined
                : (source.containerRisks ?? []).length,
        });
    if (has('cloud'))
        for (const account of report.accounts ?? []) {
            const kept = account.findings ?? [];
            const worst = kept.filter((f) => severe(f.severity)).length;
            counts.push({
                id: 'cloud:' + account.connectionId,
                area: 'cloud',
                account: account.name,
                // Kept findings are worst first and capped: when every kept
                // one is severe and more were found, the count is a floor.
                count:
                    account.status !== 'read' ||
                    (worst === kept.length && account.total > kept.length)
                        ? undefined
                        : worst,
            });
        }
    return counts;
}

/** What moved between two scans' counts, and what could not be compared. */
export function reportChanges(
    before: Count[],
    now: Count[],
): Pick<ReportSince, 'changes' | 'notComparable'> {
    const earlier = new Map(before.map((c) => [c.id, c]));
    const changes: ReportChange[] = [];
    const notComparable: ChangeKey[] = [];
    for (const current of now) {
        const previous = earlier.get(current.id);
        // Not read by the earlier scan at all: nothing to compare with.
        if (!previous) continue;
        const key: ChangeKey = {
            area: current.area,
            ...(current.account !== undefined && { account: current.account }),
        };
        if (previous.count === undefined || current.count === undefined)
            notComparable.push(key);
        else if (previous.count !== current.count)
            changes.push({
                ...key,
                before: previous.count,
                now: current.count,
            });
    }
    return { changes, notComparable };
}

/** Each area in a developer's words. */
export const CHANGE_AREA_TEXT: Record<ChangeArea, string> = {
    'secrets': 'Credentials written in the code',
    'vulnerable-packages': 'Packages with known vulnerabilities',
    'container-risks': 'Container setup risks',
    'cloud': 'Critical and high cloud findings',
};
