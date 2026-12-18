/**
 * One list of what to fix, across what a deep scan found: confirmed code
 * findings, repository checks, dependency alerts and cloud priorities, in
 * one order. Pure and import-free: the web bundles it.
 */
export type QueueSeverity = 'critical' | 'high' | 'medium' | 'low';
export type QueueArea = 'code' | 'repository' | 'dependency' | 'cloud';
export type QueueItem = {
    /** Stable across scans: how "fixed since last scan" is told. */
    key: string;
    area: QueueArea;
    severity: QueueSeverity;
    title: string;
    where?: string;
    owner?: string;
    /** How sure: an independent agent confirmed it, or a deterministic check found it. */
    sure: 'confirmed' | 'checked' | 'reported';
};

const rank: Record<QueueSeverity, number> = {
    critical: 0,
    high: 1,
    medium: 2,
    low: 3,
};
const sureRank = { confirmed: 0, checked: 1, reported: 2 };
// Within one severity: code a person can exploit, then secrets and agent
// files in the repository, then dependencies, then cloud settings.
const areaRank: Record<QueueArea, number> = {
    code: 0,
    repository: 1,
    dependency: 2,
    cloud: 3,
};

const severityOf = (s: string): QueueSeverity =>
    s in rank ? (s as QueueSeverity) : 'low';

/**
 * An image check is titled by its reference alone, which reads fine under
 * "Images" but says nothing in a mixed queue: say what is wrong with it.
 */
function checkTitle(c: { key: string; title: string; source?: string }) {
    if (!c.key.startsWith('image:')) return c.title;
    if (c.source?.includes('build context'))
        return 'FROM names no stage of this Dockerfile: ' + c.title;
    return 'Base image not pinned to a digest: ' + c.title;
}

export function fixQueue(input: {
    findings?: {
        uuid: string;
        title: string;
        severity: string;
        status: string;
        filePath?: string;
        owner?: string;
    }[];
    checks?: {
        key: string;
        title: string;
        severity: string;
        source?: string;
        resources: { id: string }[];
    }[];
    packages?: {
        name: string;
        version: string;
        ecosystem?: string;
        urgency: string;
        advisories: { severity: string }[];
        /** See PackageReach in advisory-details.ts. */
        reach?: { status: string; file?: string; line?: number };
    }[];
    cloud?: { title: string; findings: { severity: string }[] }[];
}): QueueItem[] {
    const items: QueueItem[] = [
        ...(input.findings ?? [])
            .filter((f) => f.status === 'open')
            .map((f): QueueItem => ({
                key: 'code:' + f.uuid,
                area: 'code',
                severity: severityOf(f.severity),
                title: f.title,
                ...(f.filePath ? { where: f.filePath } : {}),
                ...(f.owner ? { owner: f.owner } : {}),
                sure: 'confirmed',
            })),
        ...(input.checks ?? []).map((c): QueueItem => ({
            key: c.key,
            area: 'repository',
            severity: severityOf(c.severity),
            title: checkTitle(c),
            ...(c.resources[0]
                ? {
                      where:
                          c.resources[0].id +
                          (c.resources.length > 1
                              ? ' +' + (c.resources.length - 1)
                              : ''),
                  }
                : {}),
            sure: 'checked',
        })),
        ...(input.packages ?? [])
            .filter((p) => p.urgency !== 'later')
            .map((p): QueueItem => ({
                key:
                    'package:' +
                    (p.ecosystem ?? 'npm') +
                    ':' +
                    p.name +
                    '@' +
                    p.version,
                area: 'dependency',
                severity: severityOf(p.advisories[0]?.severity ?? 'medium'),
                title: p.name + '@' + p.version,
                ...(p.reach?.file
                    ? {
                          where:
                              (p.reach.status === 'called'
                                  ? 'Called in '
                                  : 'Imported in ') +
                              p.reach.file +
                              ':' +
                              p.reach.line,
                      }
                    : p.reach?.status === 'unused'
                      ? {
                            where: 'Not imported by the code (it may still run as a tool)',
                        }
                      : {}),
                sure: 'reported',
            })),
        ...(input.cloud ?? []).map((c): QueueItem => ({
            key: 'cloud:' + c.title,
            area: 'cloud',
            severity: c.findings
                .map((f) => severityOf(f.severity))
                .reduce<QueueSeverity>(
                    (worst, s) => (rank[s] < rank[worst] ? s : worst),
                    'low',
                ),
            title: c.title,
            sure: 'checked',
        })),
    ];
    return items.sort(
        (a, b) =>
            rank[a.severity] - rank[b.severity] ||
            sureRank[a.sure] - sureRank[b.sure] ||
            areaRank[a.area] - areaRank[b.area],
    );
}

/** Keys the earlier scan listed that the latest no longer does. */
export function fixedSince(earlier: string[], latest: string[]): string[] {
    const now = new Set(latest);
    return [...new Set(earlier)].filter((k) => !now.has(k));
}
