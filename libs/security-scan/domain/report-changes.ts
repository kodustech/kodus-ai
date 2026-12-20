/**
 * What moved since the last scan of the same repository: a few counts of
 * things to act on, compared only where both scans read the same thing in
 * full. A count from a scan that left its area unread is never compared, so
 * a first complete read is not taken for "N new", nor an unread area for
 * "all fixed". Pure, no I/O: the web bundles it.
 */
import { partialAreas } from './read-gaps';

export type ChangeArea =
    'secrets' | 'agents' | 'vulnerable-packages' | 'container-risks' | 'cloud';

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
        partialCauses?: {
            packages?: boolean;
            containers?: boolean;
            terraform?: boolean;
            other?: boolean;
        };
        secretRisks?: { severity?: string; alsoIn?: string[] }[];
        secretsMore?: boolean;
        secretsUnread?: boolean;
        advisoriesChecked?: boolean;
        packages?: { advisories?: unknown[] }[];
        containerRisks?: unknown[];
        agentRisks?: { severity?: string }[];
        agentsMore?: boolean;
        agentsIncomplete?: boolean;
    }[];
    accounts?: {
        connectionId: string;
        name: string;
        status: string;
        total: number;
        findings?: {
            severity?: string;
            kind?: string;
            title?: string;
            resource?: string;
        }[];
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
        // Every place counts, whatever its severity.
        counts.push({
            id: 'secrets',
            area: 'secrets',
            count:
                source.secretsMore || source.secretsUnread
                    ? undefined
                    : // A row folded across doc languages counts every place.
                      (source.secretRisks ?? []).reduce(
                          (n, r) => n + 1 + (r.alsoIn?.length ?? 0),
                          0,
                      ),
        });
        // Agent files are read by class and capped: a cut list is a floor.
        counts.push({
            id: 'agents',
            area: 'agents',
            count:
                source.agentsMore || source.agentsIncomplete
                    ? undefined
                    : (source.agentRisks ?? []).filter((r) =>
                          severe(r.severity),
                      ).length,
        });
    }
    if (source && has('supply'))
        counts.push({
            id: 'vulnerable-packages',
            area: 'vulnerable-packages',
            count:
                !partialAreas(source).packages &&
                (report.catalog || source.advisoriesChecked)
                    ? (source.packages ?? []).filter(
                          (p) => p.advisories?.length,
                      ).length
                    : undefined,
        });
    if (source && has('infrastructure'))
        counts.push({
            id: 'container-risks',
            area: 'container-risks',
            count: (() => {
                const a = partialAreas(source);
                return a.containers || a.terraform;
            })()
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

/**
 * Whether both reports read the area in full, so a place missing from the
 * later one is gone and not just unread. `area` is a count id: `secrets`,
 * `agents`, `vulnerable-packages`, `container-risks` or `cloud:<connection>`.
 */
export function areaComparable(
    earlier: CountedReport,
    latest: CountedReport,
    repository: { id: string; host: string },
    analyses: { earlier?: readonly string[]; latest?: readonly string[] },
    area: string,
): boolean {
    const read = (r: CountedReport, a?: readonly string[]) =>
        reportCounts(r, repository, a).find((c) => c.id === area)?.count !==
        undefined;
    return read(earlier, analyses.earlier) && read(latest, analyses.latest);
}

/** Why an area was not compared, in a developer's words. */
export const NOT_COMPARED_REASON: Record<ChangeArea, string> = {
    'secrets': 'the search found more places than it lists, or did not finish',
    'agents': 'not every agent file was read',
    'vulnerable-packages': 'not every lockfile was read or checked',
    'container-risks': 'not every file was read',
    'cloud': 'not read in full',
};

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
    'secrets': 'Credentials written in the code (all places)',
    'agents': 'High and critical AI agent risks',
    'vulnerable-packages': 'Packages with known vulnerabilities',
    'container-risks': 'Container setup risks',
    'cloud': 'Critical and high cloud findings',
};
