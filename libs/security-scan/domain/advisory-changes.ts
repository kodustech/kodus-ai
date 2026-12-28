import {
    type AdvisoryDetail,
    type AdvisorySeverity,
    fixFor,
    packageKey,
} from './advisory-details';
import type { Ecosystem } from './lockfiles';

/**
 * What changed in an advisory about a version the repository still uses. A
 * risk that goes down, or leaves the list, is said and never silent: whoever
 * planned on the old answer has to know there is a new one.
 */
export type AdvisoryChange = {
    id: string;
    cve?: string;
    name: string;
    version: string;
    /** Absent: npm. */
    ecosystem?: Ecosystem;
    /** When Kodus saw it, not when it was published. */
    at: string;
} & (
    | { kind: 'severity'; from: AdvisorySeverity; to: AdvisorySeverity }
    /** `from` or `to` absent: no fixed version was, or is, known. */
    | { kind: 'fix'; from?: string; to?: string }
    /**
     * It left the list: its publisher withdrew it, its affected versions no
     * longer cover this one, or it could not be read to say which.
     */
    | { kind: 'withdrawn' | 'not_affected' | 'unlisted' }
);

/** A version in use and the advisories OSV lists for it. */
type PackageNotices = {
    name: string;
    version: string;
    ecosystem?: Ecosystem;
    ids: string[];
};

/** Changes kept per monitor, and for how long. */
const CHANGES_KEPT = 50;
const CHANGE_DAYS = 30;

const installedKey = (p: {
    name: string;
    version: string;
    ecosystem?: Ecosystem;
}) => packageKey(p.name, p.ecosystem) + '@' + p.version;

const subject = (p: PackageNotices, id: string, at: Date, cve?: string) => ({
    id,
    ...(cve ? { cve } : {}),
    name: p.name,
    version: p.version,
    ...(p.ecosystem && p.ecosystem !== 'npm' ? { ecosystem: p.ecosystem } : {}),
    at: at.toISOString(),
});

/** What moved in the advisories read again, for each version they cover. */
export function detailChanges(
    packages: readonly PackageNotices[],
    reread: readonly { before: AdvisoryDetail; now: AdvisoryDetail }[],
    at: Date,
): AdvisoryChange[] {
    const byId = new Map(reread.map((r) => [r.now.id, r]));
    return packages.flatMap((p) =>
        p.ids.flatMap((id) => {
            const read = byId.get(id);
            if (!read) return [];
            const { before, now } = read;
            const about = subject(p, id, at, now.cve ?? before.cve);
            const fixedIn = (d: AdvisoryDetail) => {
                const fix = fixFor(d, p.name, p.version, p.ecosystem);
                return fix && 'fixed' in fix ? fix.fixed : undefined;
            };
            const from = fixedIn(before);
            const to = fixedIn(now);
            const changes: AdvisoryChange[] = [];
            // A first rating is news, not a change of mind.
            if (
                before.severity !== now.severity &&
                before.severity !== 'unknown'
            )
                changes.push({
                    ...about,
                    kind: 'severity',
                    from: before.severity,
                    to: now.severity,
                });
            if (from !== to)
                changes.push({
                    ...about,
                    kind: 'fix',
                    ...(from ? { from } : {}),
                    ...(to ? { to } : {}),
                });
            return changes;
        }),
    );
}

/** The advisories that no longer cover a version the repository still uses. */
export function leftTheList(
    before: readonly PackageNotices[],
    now: readonly PackageNotices[],
    hidden: ReadonlySet<string>,
): { package: PackageNotices; id: string }[] {
    const current = new Map(now.map((p) => [installedKey(p), new Set(p.ids)]));
    return before.flatMap((p) => {
        const ids = current.get(installedKey(p));
        return ids
            ? p.ids
                  .filter((id) => !ids.has(id) && !hidden.has(id))
                  .map((id) => ({ package: p, id }))
            : [];
    });
}

export function leftChange(
    { package: p, id }: { package: PackageNotices; id: string },
    kind: 'withdrawn' | 'not_affected' | 'unlisted',
    at: Date,
    cve?: string,
): AdvisoryChange {
    return { ...subject(p, id, at, cve), kind };
}

/** The newest first, without the old ones and the versions no longer used. */
export function keptChanges(
    changes: readonly AdvisoryChange[],
    packages: readonly PackageNotices[],
    now: Date,
): AdvisoryChange[] {
    const installed = new Set(packages.map(installedKey));
    const oldest = now.getTime() - CHANGE_DAYS * 86_400_000;
    return changes
        .filter(
            (c) =>
                installed.has(installedKey(c)) &&
                new Date(c.at).getTime() >= oldest,
        )
        .sort((a, b) => b.at.localeCompare(a.at))
        .slice(0, CHANGES_KEPT);
}

const RATING: Record<AdvisorySeverity, string> = {
    critical: 'Critical',
    high: 'High',
    medium: 'Medium',
    low: 'Low',
    unknown: 'not rated',
};
const RANK: Record<AdvisorySeverity, number> = {
    critical: 4,
    high: 3,
    medium: 2,
    low: 1,
    unknown: 0,
};

/** The change and what to do about it, in our words and checked values only. */
export function advisoryChangeText(c: AdvisoryChange): string {
    switch (c.kind) {
        case 'severity':
            return RANK[c.to] > RANK[c.from]
                ? `Severity went up from ${RATING[c.from]} to ${RATING[c.to]}. Check whether it needs to be fixed sooner.`
                : `Severity went down from ${RATING[c.from]} to ${RATING[c.to]}. Read the advisory before you put it off.`;
        case 'fix':
            return !c.to
                ? `The advisory no longer names ${c.from} as the fix, and names no other. If you upgraded to it, check again.`
                : c.from
                  ? `The version that fixes it changed from ${c.from} to ${c.to}. Use ${c.to} or later.`
                  : `A fixed version is out: upgrade to ${c.to} or later.`;
        case 'withdrawn':
            return 'The advisory was withdrawn, so it is no longer in the list. Read why before you drop a planned upgrade.';
        case 'not_affected':
            return `The advisory no longer covers ${c.version}, so it is no longer in the list. Read it before you drop a planned upgrade.`;
        case 'unlisted':
            return `OSV.dev no longer lists it for ${c.version}, and Kodus couldn’t read why. Open the advisory to check.`;
    }
}
