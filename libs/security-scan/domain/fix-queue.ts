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
    /**
     * Cloud items only: the ids of the account findings it covers (see
     * cloudFindingId). Absent on reports that did not record them.
     */
    members?: string[];
    /** One or two sentences on what to do, from the source that found it. */
    fix?: string;
    /** Where the evidence is: a tab of the page, and for code the finding. */
    link?: {
        view: 'findings' | 'dependencies' | 'infrastructure';
        peek?: string;
    };
    /** Code only: the finding's id, what the copy-fix prompt takes. */
    issueId?: string;
};

/** The first sentence of a text: a queue row stays short. */
export const firstSentence = (text: string) =>
    (text.trim().match(/^[\s\S]*?[.!?](?=\s|$)/)?.[0] ?? text).trim();

const NO_FIXED_VERSION =
    'No fixed version is published: remove it, pin another, or accept the risk.';

/**
 * One account finding, the same on every scan whatever the ranking called
 * it. `account` is the connection's name, as the cloud ranking records it.
 */
export const cloudFindingId = (
    account: string,
    f: { kind?: string; title?: string; resource?: string },
) => [account, f.kind ?? '', f.title ?? '', f.resource ?? ''].join('|');

/** A short stable hash (FNV-1a) of the sorted ids: one key per set of findings. */
function memberKey(ids: string[]) {
    let h = 0x811c9dc5;
    for (const ch of [...new Set(ids)].sort().join('\n'))
        h = Math.imul(h ^ ch.charCodeAt(0), 0x01000193) >>> 0;
    return h.toString(16).padStart(8, '0');
}

const rank: Record<QueueSeverity, number> = {
    critical: 0,
    high: 1,
    medium: 2,
    low: 3,
};
const sureRank = { confirmed: 0, checked: 1, reported: 2 };
/**
 * A code finding the second read did not judge still sorts ahead of a
 * repository check, as it did before the label told the two apart.
 */
const orderRank = (item: QueueItem) =>
    item.area === 'code'
        ? item.sure === 'confirmed'
            ? 0
            : 0.5
        : sureRank[item.sure];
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

/**
 * What to do about a package. A report from before the upgrade version was
 * kept has advisories that name a fix but no version here: no line, rather
 * than a wrong one.
 */
function packageFix(p: {
    upgradeTo?: string;
    advisories: { fixed?: string }[];
}): { fix?: string } {
    if (p.upgradeTo) return { fix: 'Upgrade to ' + p.upgradeTo + '.' };
    return p.advisories.some((a) => a.fixed) ? {} : { fix: NO_FIXED_VERSION };
}

export function fixQueue(input: {
    findings?: {
        uuid: string;
        title: string;
        severity: string;
        status: string;
        filePath?: string;
        owner?: string;
        /** Code: a second read judged it (true), or it stands as reported. */
        evidence?: { verified?: boolean; assumption?: string };
    }[];
    checks?: {
        key: string;
        title: string;
        severity: string;
        source?: string;
        /** 'dev': development and test files, never queued. */
        group?: string;
        resources: { id: string }[];
        fix?: { text: string };
    }[];
    packages?: {
        name: string;
        version: string;
        ecosystem?: string;
        urgency: string;
        /** `fixed` is the version that fixes it, when one is published. */
        upgradeTo?: string;
        advisories: { severity: string; fixed?: string }[];
        /** See PackageReach in advisory-details.ts. */
        reach?: { status: string; file?: string; line?: number };
    }[];
    /** `id` is cloudFindingId; reports older than that carry none. */
    cloud?: {
        title: string;
        fix?: string;
        findings: { severity: string; id?: string }[];
    }[];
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
                // Confirmed only when the second read judged it: a failed or
                // missing verdict is a report, not a confirmation.
                sure: f.evidence?.verified === true ? 'confirmed' : 'reported',
                issueId: f.uuid,
                link: { view: 'findings', peek: f.uuid },
            })),
        ...(input.checks ?? [])
            .filter((c) => c.group !== 'dev')
            .map((c): QueueItem => ({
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
                ...(c.fix?.text ? { fix: firstSentence(c.fix.text) } : {}),
                link: { view: 'infrastructure' },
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
                ...packageFix(p),
                link: { view: 'dependencies' },
            })),
        ...(input.cloud ?? []).map((c): QueueItem => {
            const members = c.findings.flatMap((f) => (f.id ? [f.id] : []));
            return {
                // By the findings it covers: the title is written by the ranking.
                key: 'cloud:' + (members.length ? memberKey(members) : c.title),
                ...(members.length ? { members } : {}),
                area: 'cloud',
                severity: c.findings
                    .map((f) => severityOf(f.severity))
                    .reduce<QueueSeverity>(
                        (worst, s) => (rank[s] < rank[worst] ? s : worst),
                        'low',
                    ),
                title: c.title,
                sure: 'checked',
                ...(c.fix ? { fix: c.fix } : {}),
                link: { view: 'infrastructure' },
            };
        }),
    ];
    return items.sort(
        (a, b) =>
            rank[a.severity] - rank[b.severity] ||
            orderRank(a) - orderRank(b) ||
            areaRank[a.area] - areaRank[b.area],
    );
}

/** Keys the earlier scan listed that the latest no longer does. */
export function fixedSince(earlier: string[], latest: string[]): string[] {
    const now = new Set(latest);
    return [...new Set(earlier)].filter((k) => !now.has(k));
}

/**
 * What moved between two queues. `comparable` says whether both scans read
 * the item's area in full: an item of an area that was not is neither new
 * nor fixed. A cloud item is the same item while any finding it covers is
 * still in the account (`present` tells, and defaults to the latest queue's
 * members), and is fixed only when all of them are gone; one without
 * recorded findings is never fixed.
 */
export function diffQueues(
    earlier: QueueItem[],
    latest: QueueItem[],
    comparable: (item: QueueItem) => boolean,
    present?: (id: string) => boolean,
): { new: QueueItem[]; fixed: QueueItem[]; open: QueueItem[] } {
    const nowKeys = new Set(latest.map((i) => i.key));
    const nowMembers = new Set(latest.flatMap((i) => i.members ?? []));
    const here = present ?? ((id: string) => nowMembers.has(id));
    const wasKeys = new Set(earlier.map((i) => i.key));
    const wasMembers = new Set(earlier.flatMap((i) => i.members ?? []));
    const open: QueueItem[] = [];
    const added: QueueItem[] = [];
    for (const item of latest) {
        if (
            wasKeys.has(item.key) ||
            (item.members ?? []).some((m) => wasMembers.has(m))
        )
            open.push(item);
        else if (comparable(item)) added.push(item);
    }
    const fixed = earlier.filter((item) => {
        if (item.members?.length) {
            if (item.members.some(here)) return false;
        } else if (item.area === 'cloud' || nowKeys.has(item.key)) return false;
        return comparable(item);
    });
    return { new: added, fixed, open };
}
