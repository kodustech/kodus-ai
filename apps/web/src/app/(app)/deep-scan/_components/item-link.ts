import {
    findingIds,
    fixQueue,
    type QueueItem,
} from "@libs/security-scan/domain/fix-queue";
import { repositoryChecks } from "@libs/security-scan/domain/repository-checks";
import type { SecurityScan } from "@services/security-scans/types";

type Report = NonNullable<SecurityScan["applicationReport"]>;

/** The cloud priorities as the queue takes them. */
export const cloudOf = (report: Report) =>
    report.cloudPriorities?.map((p) => ({
        title: p.title,
        fix: p.fix,
        findings: p.findings.flatMap((f) =>
            findingIds(f.account, f).map((id) => ({
                severity: f.severity,
                id,
            })),
        ),
    }));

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
