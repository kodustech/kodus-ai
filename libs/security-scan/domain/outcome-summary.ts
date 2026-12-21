/**
 * What became of a repository's findings after its latest scan, from stored
 * state only (no model): fixed, not counted as fixed, and deferred by the
 * team. Pure, no I/O: the web bundles it and the scoreboard rebuilds its copy.
 *
 * "Fixed" needs two stored facts: the finding is resolved, and the code it
 * was found in changed (a merged pull request whose fix check confirmed the
 * fix, or a scan that read another commit than the one it was last seen at).
 * A finding in a file the latest scan did not read again (stopped at its
 * limit, not reached, or skipped as unchanged) is never fixed: it is listed
 * as not checked again. Whether a reported finding was already guarded in
 * the code is not told: no stored field says it (a refutation keeps only the
 * model's own words).
 */
import { CLASS_WORDS, findingPlaceText, findingReadiness } from './fix-queue';
import { clean } from './repository-checks';

export type OutcomeScan = {
    uuid: string;
    createdAt: string;
    status: string;
    commitSha?: string;
    analyses?: readonly string[];
    coverage?: {
        examinedByClass?: {
            vulnerabilityClass: string;
            filePaths: string[];
        }[];
        inheritedExaminedByClass?: {
            vulnerabilityClass: string;
            filePaths: string[];
        }[];
    };
};

export type DismissalCategory =
    'false-positive' | 'accepted-risk' | 'will-not-fix' | 'mitigated-elsewhere';

export type OutcomeFinding = {
    uuid: string;
    title: string;
    status: string;
    filePath: string;
    vulnerabilityClass?: string;
    startLine?: number;
    createdAt: string;
    lastSeenCommitSha?: string;
    lastMissedScanId?: string;
    resolvedAt?: string;
    duplicateOf?: string;
    verifiedFixes?: { number: number; url: string; at?: string }[];
    dismissal?: {
        category: DismissalCategory;
        reason: string;
        until?: string;
        by?: { userId?: string; email?: string } | 'system';
        at: string;
    };
    evidence?: {
        verified?: boolean;
        reproduction?: { executed?: boolean; reproduced?: boolean };
        assumption?: string;
    };
};

/** A repository check the team accepted, as the accepted-risks list gives it. */
export type OutcomeCheckDecision = {
    key: string;
    reason: string;
    by?: string;
    at: string;
    until?: string;
    expired?: boolean;
};

export type FixedItem = {
    issueId: string;
    title: string;
} & (
    | { how: 'fix-pr'; pr: { number: number; url: string } }
    | { how: 'code-changed'; scanId: string; from: string; to: string }
);

export type NotCheckedItem = {
    issueId: string;
    title: string;
    /**
     * not-read: the latest scan did not read its file for its class again.
     * same-code: not found again, at the commit it was last seen at.
     * change-unknown: not found again; a commit to compare is missing.
     */
    why: 'not-read' | 'same-code' | 'change-unknown';
};

export type DeferredItem = {
    title: string;
    /** Closed words for the kind of decision. */
    category: DismissalCategory;
    /** What the person wrote: shown in quotes, never as Kodus advice. */
    reason: string;
    by?: string;
    at: string;
    until?: string;
    /** The review date passed. */
    due: boolean;
} & ({ kind: 'finding'; issueId: string } | { kind: 'check'; key: string });

export type OutcomeSummary = {
    scanId: string;
    at: string;
    fixed: FixedItem[];
    notChecked: NotCheckedItem[];
    deferred: DeferredItem[];
};

const day = (iso?: string) => (iso ? String(iso).slice(0, 10) : '');
const path = (p: string) =>
    String(p ?? '')
        .trim()
        .replace(/\\/g, '/')
        .replace(/^\.?\//, '');
const short = (sha: string) => sha.slice(0, 7);

/** The title a finding may be shown with: an unproven one by class and place only. */
function shownTitle(f: OutcomeFinding): string {
    const readiness = findingReadiness(f.evidence, f);
    if (readiness.tier !== 'blocked') return clean(f.title, 160);
    const what = CLASS_WORDS[f.vulnerabilityClass ?? ''] ?? 'security';
    return `Unconfirmed ${what} finding at ${findingPlaceText(f)}`;
}

const actor = (
    by: { userId?: string; email?: string } | 'system' | string | undefined,
) =>
    by === 'system'
        ? 'Kodus'
        : typeof by === 'string'
          ? by || undefined
          : (by?.email ?? undefined);

/**
 * The three groups for the latest code scan `latest` of a repository and
 * that repository's deep scan findings. Undefined when the scan did not
 * read code or did not end with results.
 */
export function outcomeSummary(input: {
    latest: OutcomeScan;
    findings: readonly OutcomeFinding[];
    accepted?: readonly OutcomeCheckDecision[];
    now?: Date;
}): OutcomeSummary | undefined {
    const { latest, findings } = input;
    const now = input.now ?? new Date();
    if (!['completed', 'stopped_by_budget'].includes(latest.status))
        return undefined;
    if (latest.analyses && !latest.analyses.includes('code')) return undefined;

    const fixed: FixedItem[] = [];
    const notChecked: NotCheckedItem[] = [];
    const examined = latest.coverage?.examinedByClass;
    // Scans stored before per-class coverage cannot say what they read.
    const read = examined
        ? new Set(
              [
                  ...examined,
                  ...(latest.coverage?.inheritedExaminedByClass ?? []),
              ].flatMap((e) =>
                  e.filePaths.map(
                      (f) => `${e.vulnerabilityClass}\u0000${path(f)}`,
                  ),
              ),
          )
        : undefined;
    const startedBefore = (f: OutcomeFinding) =>
        new Date(f.createdAt).getTime() < new Date(latest.createdAt).getTime();

    for (const f of findings) {
        if (f.duplicateOf) continue;
        const title = shownTitle(f);
        if (f.status === 'resolved') {
            const pr = f.verifiedFixes?.[f.verifiedFixes.length - 1];
            const byLatest = f.lastMissedScanId === latest.uuid;
            // Resolved by a merged fix after the latest scan started.
            const byFixSince =
                !!pr &&
                !!f.resolvedAt &&
                new Date(f.resolvedAt).getTime() >=
                    new Date(latest.createdAt).getTime();
            if (!byLatest && !byFixSince) continue;
            if (pr) {
                fixed.push({
                    issueId: f.uuid,
                    title,
                    how: 'fix-pr',
                    pr: { number: pr.number, url: pr.url },
                });
                continue;
            }
            if (!latest.commitSha || !f.lastSeenCommitSha) {
                notChecked.push({
                    issueId: f.uuid,
                    title,
                    why: 'change-unknown',
                });
                continue;
            }
            if (latest.commitSha === f.lastSeenCommitSha) {
                notChecked.push({ issueId: f.uuid, title, why: 'same-code' });
                continue;
            }
            fixed.push({
                issueId: f.uuid,
                title,
                how: 'code-changed',
                scanId: latest.uuid,
                from: f.lastSeenCommitSha,
                to: latest.commitSha,
            });
            continue;
        }
        if (
            f.status === 'open' &&
            read &&
            startedBefore(f) &&
            f.vulnerabilityClass &&
            !read.has(`${f.vulnerabilityClass}\u0000${path(f.filePath)}`)
        )
            notChecked.push({ issueId: f.uuid, title, why: 'not-read' });
    }

    const deferred: DeferredItem[] = [];
    const due = (until?: string) =>
        !!until && new Date(until).getTime() < now.getTime();
    for (const f of findings) {
        if (f.status !== 'dismissed' || !f.dismissal || f.duplicateOf) continue;
        deferred.push({
            kind: 'finding',
            issueId: f.uuid,
            title: shownTitle(f),
            category: f.dismissal.category,
            reason: clean(f.dismissal.reason ?? '', 300),
            ...(actor(f.dismissal.by) && { by: actor(f.dismissal.by) }),
            at: f.dismissal.at,
            ...(f.dismissal.until && { until: f.dismissal.until }),
            due: due(f.dismissal.until),
        });
    }
    for (const c of input.accepted ?? []) {
        deferred.push({
            kind: 'check',
            key: c.key,
            title: clean(c.key, 200),
            category: 'accepted-risk',
            reason: clean(c.reason ?? '', 300),
            ...(c.by && { by: clean(c.by, 200) }),
            at: c.at,
            ...(c.until && { until: c.until }),
            due: !!c.expired || due(c.until),
        });
    }
    return {
        scanId: latest.uuid,
        at: latest.createdAt,
        fixed,
        notChecked,
        deferred,
    };
}

/** Each kind of team decision, in a developer's words. */
export const DEFERRED_CATEGORY_TEXT: Record<DismissalCategory, string> = {
    'accepted-risk': 'Risk accepted',
    'will-not-fix': 'Will not fix',
    'mitigated-elsewhere':
        "Handled elsewhere, by the team's word (Kodus did not check it)",
    'false-positive':
        "Not a real issue, by the team's word (Kodus did not check it)",
};

/** Whether there is anything to show: an empty summary shows nothing, never "0". */
export const hasOutcome = (s?: OutcomeSummary): s is OutcomeSummary =>
    !!s && s.fixed.length + s.notChecked.length + s.deferred.length > 0;

const plural = (n: number, one: string, many: string) =>
    `${n} ${n === 1 ? one : many}`;

/** One line over the groups; only groups that hold something are named. */
export function outcomeHeadline(s: OutcomeSummary): string {
    const parts = [
        s.fixed.length && `${s.fixed.length} fixed`,
        s.notChecked.length &&
            `${plural(s.notChecked.length, 'finding', 'findings')} not counted as fixed`,
        s.deferred.length &&
            `${plural(s.deferred.length, 'decision', 'decisions')} to defer or set aside`,
    ].filter(Boolean);
    return `After the scan of ${day(s.at)}: ${parts.join(', ')}.`;
}

export const FIXED_HEADING = 'Fixed: no longer found, and the code changed';
export const NOT_CHECKED_HEADING =
    'Not counted as fixed: still open, or gone without a code change';
export const DEFERRED_HEADING = 'Deferred or set aside by the team';

/** Why a fixed finding counts as fixed. */
export function fixedText(item: FixedItem): string {
    return item.how === 'fix-pr'
        ? `${item.title}. Pull request #${item.pr.number} changed the code, and its fix check confirmed the fix.`
        : `${item.title}. The latest scan read commit ${short(item.to)} and did not find it; it was last seen at ${short(item.from)}.`;
}

/** Why a finding is not counted as fixed. */
export function notCheckedText(item: NotCheckedItem): string {
    switch (item.why) {
        case 'not-read':
            return `${item.title}. Not checked again: the latest scan did not read this file for this kind of issue (it stopped at its limit, did not reach it, or skipped it as unchanged). It stays open.`;
        case 'same-code':
            return `${item.title}. Not found again, but at the same commit it was last seen at: the code did not change, so Kodus does not call it fixed.`;
        case 'change-unknown':
            return `${item.title}. Not found again, but Kodus cannot tell whether the code changed, so it does not call it fixed.`;
    }
}

/** A deferred item without the person's own words, which are shown apart. */
export function deferredText(item: DeferredItem): string {
    const who = item.by ? ` by ${item.by}` : '';
    const when = item.until
        ? item.due
            ? ` Its review date, ${day(item.until)}, has passed: decide again.`
            : ` Look at it again by ${day(item.until)}.`
        : '';
    return `${item.title}. ${DEFERRED_CATEGORY_TEXT[item.category]}. Decided${who} on ${day(item.at)}.${when}`;
}
