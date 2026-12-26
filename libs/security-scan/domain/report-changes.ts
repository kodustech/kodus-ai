/**
 * What moved since the last scan of the same repository: a few counts of
 * things to act on, compared only where both scans read the same thing in
 * full. A count from a scan that left its area unread is never compared, so
 * a first complete read is not taken for "N new", nor an unread area for
 * "all fixed". Pure, no I/O: the web bundles it.
 */
import { severeCut } from './cloud-groups';
import { partialAreas } from './read-gaps';

export type ChangeArea =
    | 'secrets'
    | 'agents'
    | 'vulnerable-packages'
    | 'container-risks'
    | 'sensitive-files'
    | 'cloud';

/** One area of one report, or one cloud account. */
export type ChangeKey = { area: ChangeArea; account?: string };

/** The scan a count was compared with. */
export type ChangeBaseline = { scanId: string; at: string };

/**
 * What a count counts. Two counts are compared only when they have the same
 * unit; `agents` counts risk rows, never agent files.
 */
export type ChangeUnit =
    | 'places'
    | 'agent risk rows'
    | 'packages'
    | 'container risks'
    | 'files'
    | 'findings';

/** The unit of each area's count. */
export const CHANGE_AREA_UNIT: Record<ChangeArea, ChangeUnit> = {
    'secrets': 'places',
    'agents': 'agent risk rows',
    'vulnerable-packages': 'packages',
    'container-risks': 'container risks',
    'sensitive-files': 'files',
    'cloud': 'findings',
};

/** A count that moved; `account` is the connection's name for cloud. */
export type ReportChange = ChangeKey & {
    before: number;
    now: number;
    /** What both counts count; absent on reports stored before it. */
    unit?: ChangeUnit;
    /** Set when the count was compared with a scan other than the report's baseline. */
    against?: ChangeBaseline;
};

/**
 * Why an area was not compared: the earlier scan did not read it in full,
 * this scan did not, or one of them did not choose to analyse it.
 */
export type NotComparedReason =
    'earlier-unread' | 'now-unread' | 'not-selected';

export type NotComparable = ChangeKey & {
    /** The earlier scan the area would have been compared with. */
    against?: ChangeBaseline;
    reason?: NotComparedReason;
    /** The cause, from areaGap: a closed phrase, never file text. */
    detail?: string;
};

export type ReportSince = {
    scanId: string;
    at: string;
    changes: ReportChange[];
    /** Areas both scans covered, where one of them did not read it in full. */
    notComparable: NotComparable[];
    /**
     * Areas both scans read in full whose count did not move. Absent on a
     * report stored before it was recorded: then nothing says whether any
     * area was compared at all.
     */
    unchanged?: number;
    /** Serious cloud checks that are new or worse since the last good read: see cloudNews. */
    cloudNew?: number;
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
        /** The version of the agent checks; absent means the first one. */
        agentsScanner?: number;
        sensitiveFiles?: unknown[];
        sensitiveFilesMore?: boolean;
    }[];
    accounts?: {
        connectionId: string;
        name: string;
        status: string;
        total: number;
        severeLeftOut?: string[];
        modules?: Partial<Record<string, string>>;
        coverage?: {
            buckets?: { notRead?: number };
            threats?: { incomplete?: string };
            instances?: { notRead?: string[] };
            network?: { notRead?: string[] };
            access?: { notRead?: string[] };
        };
        findings?: {
            module?: string;
            severity?: string;
            kind?: string;
            title?: string;
            resource?: string;
        }[];
    }[];
};

type Count = ChangeKey & {
    id: string;
    count?: number;
    /** Why `count` is undefined, from areaGap. */
    gap?: string;
    /** agents only: the version of the checks that produced the count. */
    scanner?: number;
};

/** Why an agents count from older checks is not compared: the checks changed, not the repository. */
export const OLDER_AGENT_CHECKS = 'used an older version of the agent checks';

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
    }
    // Only Infrastructure reads them. Without it the area was not selected,
    // which is not the same as an older scanner having read it.
    if (source && has('infrastructure'))
        // Agent files are read by class and capped: a cut list is a floor.
        counts.push({
            id: 'agents',
            area: 'agents',
            scanner: source.agentsScanner ?? 1,
            count:
                source.agentsMore || source.agentsIncomplete
                    ? undefined
                    : (source.agentRisks ?? []).filter((r) =>
                          severe(r.severity),
                      ).length,
        });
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
    // The list is written whenever the scan listed the tree, empty or not:
    // a scan from before it has none and is never compared.
    if (source && has('infrastructure'))
        counts.push({
            id: 'sensitive-files',
            area: 'sensitive-files',
            count:
                source.sensitiveFiles === undefined || source.sensitiveFilesMore
                    ? undefined
                    : source.sensitiveFiles.length,
        });
    if (has('cloud'))
        for (const account of report.accounts ?? []) {
            const kept = account.findings ?? [];
            const worst = kept.filter((f) => severe(f.severity)).length;
            counts.push({
                id: 'cloud:' + account.connectionId,
                area: 'cloud',
                account: account.name,
                // The list is capped: with a severe one left out, the count
                // is a floor.
                count:
                    account.status !== 'read' || severeCut(account)
                        ? undefined
                        : worst,
            });
        }
    return counts.map((c) =>
        c.count === undefined
            ? { ...c, gap: areaGap(report, repository, c.id) }
            : c,
    );
}

/**
 * Why a report did not read an area in full, as the phrase that finishes
 * "The scan ...". It mirrors the conditions in reportCounts: a count is
 * undefined exactly when one of these holds. Undefined when the area was
 * read in full.
 */
export function areaGap(
    report: CountedReport,
    repository: { id: string; host: string },
    id: string,
): string | undefined {
    const source = report.sources?.find(
        (s) =>
            s.repository?.id === repository.id &&
            s.repository?.host === repository.host,
    );
    if (id.startsWith('cloud:')) {
        const account = report.accounts?.find(
            (a) => 'cloud:' + a.connectionId === id,
        );
        if (!account) return undefined;
        if (account.status !== 'read')
            return 'did not read the account in full';
        return severeCut(account)
            ? 'found more cloud findings than it lists'
            : undefined;
    }
    if (!source) return undefined;
    switch (id) {
        case 'secrets':
            return source.secretsMore
                ? 'found more credential places than it lists'
                : source.secretsUnread
                  ? 'did not finish the credential search'
                  : undefined;
        case 'agents':
            return source.agentsMore || source.agentsIncomplete
                ? 'did not read every agent file'
                : undefined;
        case 'vulnerable-packages':
            return partialAreas(source).packages
                ? 'did not read every lockfile'
                : report.catalog || source.advisoriesChecked
                  ? undefined
                  : 'did not look up known vulnerabilities';
        case 'sensitive-files':
            return source.sensitiveFilesMore
                ? 'found more credential file names than it lists'
                : source.sensitiveFiles === undefined
                  ? 'did not list credential file names'
                  : undefined;
        case 'container-risks': {
            const a = partialAreas(source);
            return a.containers || a.terraform
                ? 'did not read every file'
                : undefined;
        }
    }
    return undefined;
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
    'sensitive-files': 'the earlier scan did not list credential file names',
    'cloud': 'not read in full',
};

/**
 * What moved between two scans' counts, and what could not be compared.
 * `baseline` is the earlier scan the counts come from: each area that could
 * not be compared names it and the cause.
 */
export function reportChanges(
    before: Count[],
    now: Count[],
    baseline?: ChangeBaseline,
): Pick<ReportSince, 'changes' | 'notComparable' | 'unchanged'> {
    const earlier = new Map(before.map((c) => [c.id, c]));
    const latest = new Map(now.map((c) => [c.id, c]));
    const changes: ReportChange[] = [];
    const notComparable: NotComparable[] = [];
    let unchanged = 0;
    const keyOf = (c: Count): ChangeKey => ({
        area: c.area,
        ...(c.account !== undefined && { account: c.account }),
    });
    const skip = (
        c: Count,
        reason: NotComparedReason,
        detail?: string,
    ): NotComparable => ({
        ...keyOf(c),
        ...(baseline && { against: baseline }),
        reason,
        ...(detail && { detail }),
    });
    // Areas of the scanned repository only: a cloud account that one scan
    // did not have is new, not unselected.
    const repoCounts = (counts: Count[]) =>
        counts.filter((c) => c.area !== 'cloud');
    for (const current of now) {
        const previous = earlier.get(current.id);
        if (!previous) {
            // The earlier scan did not analyse this area at all.
            if (current.area !== 'cloud' && repoCounts(before).length)
                notComparable.push(skip(current, 'not-selected'));
            continue;
        }
        if (previous.count === undefined)
            notComparable.push(skip(current, 'earlier-unread', previous.gap));
        else if (current.count === undefined)
            notComparable.push(skip(current, 'now-unread', current.gap));
        // Newer checks find rows the older ones did not look for: the
        // count moved for a reason that is not the repository.
        else if ((previous.scanner ?? 0) < (current.scanner ?? 0))
            notComparable.push(
                skip(current, 'earlier-unread', OLDER_AGENT_CHECKS),
            );
        else if (previous.count !== current.count)
            changes.push({
                ...keyOf(current),
                before: previous.count,
                now: current.count,
                unit: CHANGE_AREA_UNIT[current.area],
            });
        else unchanged++;
    }
    // An area this scan did not analyse, though the earlier one did.
    if (repoCounts(now).length)
        for (const previous of repoCounts(before))
            if (!latest.has(previous.id))
                notComparable.push(skip(previous, 'not-selected'));
    return { changes, notComparable, unchanged };
}

/** Each area in a developer's words. */
export const CHANGE_AREA_TEXT: Record<ChangeArea, string> = {
    'secrets': 'Credentials written in the code (all places)',
    'agents': 'High and critical agent risk rows',
    'vulnerable-packages': 'Packages with known vulnerabilities',
    'container-risks': 'Container setup risks',
    'sensitive-files': 'Credential files committed to the repository',
    'cloud': 'Critical and high cloud findings',
};
