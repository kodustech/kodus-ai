import {
    findingIds,
    fixQueue,
    type QueueItem,
} from "@libs/security-scan/domain/fix-queue";
import { repositoryChecks } from "@libs/security-scan/domain/repository-checks";
import type { AccountFinding } from "@services/security-scans/cloud";
import { groupIssues } from "@services/security-scans/cloud-issues";
import type { SecurityScan } from "@services/security-scans/types";

type Report = NonNullable<SecurityScan["applicationReport"]>;

type Finding = NonNullable<
    NonNullable<Report["accounts"]>[number]["findings"]
>[number] & { fixText?: string };

/** One finding per resource, as the queue takes them. */
const queueFindings = (account: string, f: Finding) =>
    findingIds(account, f).map((id) => ({ severity: f.severity, id }));

const resourcesOf = (findings: Finding[]) => [
    ...new Set(
        findings.flatMap((f) =>
            f.resources?.length ? f.resources : [f.resource],
        ),
    ),
];

/**
 * Everything the account read found, as the queue takes it. The AI ranking
 * words the items it chose; it is short and can fail, so what it left out is
 * listed too, one item per check. A list without them would read as clean.
 */
export function cloudOf(report: Report) {
    const ranked = (report.cloudPriorities ?? []).map((p) => ({
        title: p.title,
        fix: p.fix as string | undefined,
        what: [p.why, p.impact].filter(Boolean).join(" ") as string | undefined,
        findings: p.findings.flatMap((f) => queueFindings(f.account, f)),
        resources: resourcesOf(p.findings),
    }));
    const covered = new Set(ranked.flatMap((r) => r.findings.map((f) => f.id)));
    // More advisories of a package on a resource an item already covers are
    // the same work: they join it, never a second row.
    const onIt = new Map(
        (report.cloudPriorities ?? []).flatMap((p, i) =>
            p.findings.flatMap((f) =>
                f.kind === "vulnerability" && f.package
                    ? [[[f.account, f.package, f.resource].join("\0"), i]]
                    : [],
            ),
        ) as [string, number][],
    );
    const rest = (report.accounts ?? []).flatMap((account) => {
        const groups = new Map<string, Finding[]>();
        for (const f of account.findings ?? []) {
            if (findingIds(account.name, f).every((id) => covered.has(id)))
                continue;
            const same = onIt.get(
                [account.name, f.package, f.resource].join("\0"),
            );
            if (f.kind === "vulnerability" && same !== undefined) {
                ranked[same].findings.push(...queueFindings(account.name, f));
                continue;
            }
            const [issue] = groupIssues([asAccountFinding(f)]);
            // Kinds the product no longer reports.
            if (!issue) continue;
            groups.set(issue.key, [...(groups.get(issue.key) ?? []), f]);
        }
        return [...groups.values()].map((findings) => {
            const [issue] = groupIssues(findings.map(asAccountFinding));
            return {
                title: issue.advisories
                    ? "Known vulnerabilities in " + issue.title
                    : issue.title,
                fix: issue.step,
                what: issue.meaning,
                findings: findings.flatMap((f) =>
                    queueFindings(account.name, f),
                ),
                resources: resourcesOf(findings),
            };
        });
    });
    return [...ranked, ...rest];
}

/** A finding as the scan stored it, in the shape the account check groups. */
const asAccountFinding = (f: Finding) =>
    ({
        ...f,
        ...(f.fixText ? { fix: { text: f.fixText } } : {}),
    }) as unknown as AccountFinding;

/**
 * Accounts with more findings than the report keeps: the list holds some of
 * each check, never all.
 */
export const cloudCut = (report: Report) =>
    (report.accounts ?? []).flatMap((a) => {
        const listed = (a.findings ?? []).reduce(
            (n, f) => n + (f.resources?.length || 1),
            0,
        );
        return a.total > listed
            ? [{ name: a.name, listed, total: a.total }]
            : [];
    });

/** Every check and cloud key the report lists, development places included. */
export function reportItemKeys(report: Report): Set<string> {
    return new Set([
        ...repositoryChecks(report.sources as never).map((i) => i.key),
        ...fixQueue({ cloud: cloudOf(report) }).map((i) => i.key),
    ]);
}

/**
 * The page's own address with the tab and the row, so a link opens at that
 * row (the page reads ?view= and ?item= on load). Other parameters, such as
 * the repository, stay; a finding sheet is not carried over.
 */
export function itemUrl(
    href: string,
    link: NonNullable<QueueItem["link"]>,
    key: string,
): string {
    const url = new URL(href);
    url.searchParams.set("view", link.view);
    url.searchParams.set("item", link.item ?? key);
    if (link.peek) url.searchParams.set("peek", link.peek);
    else url.searchParams.delete("peek");
    return url.toString();
}

/** Checks, images and cloud rows are keyed by a prefix the report can list. */
const LISTED = /^(secret|agent|container|terraform|image|sensitive|cloud):/;

/**
 * Whether a row a link names is gone from the latest scan. Only keys the
 * report can list are judged; anything else is never called missing.
 */
export function itemMissing(focus: string, keys: ReadonlySet<string>): boolean {
    return LISTED.test(focus) && !keys.has(focus);
}

export const ITEM_MISSING_TEXT = "This item is no longer in the latest scan.";
