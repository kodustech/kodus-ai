"use client";

import { useMemo, useState } from "react";
import type { IssueListItem } from "@services/issues/types";
import {
    codeReadGap,
    coverageHeadline,
} from "@services/security-scans/read-gaps";
import type { SecurityScan } from "@services/security-scans/types";
import { useQueryState } from "nuqs";

import { IssueDetailsRightSheet } from "../../issues/_components/issue-details-right-sheet";
import {
    DEFAULT_FILTERS,
    filterRows,
    IssueList,
    type RowFilters,
} from "./issue-list";
import { ItemPanel } from "./item-panel";
import { repositoryKey } from "./repository-filter";
import { gapsFor } from "./security-overview";
import {
    MAX_REPOSITORIES,
    useSecurityRows,
    type SecurityRow,
} from "./security-rows";

const shortDate = (at: string) =>
    new Date(at).toLocaleDateString("en-US", {
        month: "short",
        day: "numeric",
    });

/** The newest scan of each repository that ended, whatever became of it. */
function lastEnded(scans: SecurityScan[]) {
    const seen = new Set<string>();
    return scans.filter((scan) => {
        const key = repositoryKey(scan.repository);
        if (
            !["completed", "stopped_by_budget", "failed"].includes(
                scan.status,
            ) ||
            seen.has(key)
        )
            return false;
        seen.add(key);
        return true;
    });
}

/**
 * One sentence on what the list cannot speak for: a scan that failed, ran
 * out of money or read only part. Nothing when all of it was read.
 */
export function unreadNote(scans: SecurityScan[]): string | undefined {
    const last = lastEnded(scans);
    const incomplete = last.filter(
        (scan) =>
            scan.status !== "completed" ||
            (scan.analyses?.includes("code") !== false &&
                codeReadGap(scan.coverage)) ||
            !!scan.readGaps?.length,
    );
    if (!incomplete.length) return undefined;
    if (last.length > 1)
        return `${incomplete.length} of ${last.length} latest scans did not read everything.`;
    const [scan] = incomplete;
    const read = coverageHeadline(scan);
    if (scan.status === "failed")
        return "The last scan failed before it finished, so there may be more issues than these.";
    if (scan.status === "stopped_by_budget")
        return `The last scan stopped at its spending limit${read ? `, with ${read}` : ""}.`;
    if (read) return `The last scan read part of the code: ${read}.`;
    const [gap] = (["supply", "infrastructure", "cloud"] as const).flatMap(
        (area) => gapsFor(scan, area),
    );
    return `The last scan did not read everything${gap ? `: ${gap}` : ""}.`;
}

/** The Issues tab: the list, what it cannot speak for, and the open issue. */
export function SecurityIssues({
    scans,
    findings,
    loading,
    showRepository,
    onCoverage,
}: {
    scans: SecurityScan[];
    findings: IssueListItem[];
    loading: boolean;
    showRepository: boolean;
    /** Opens Coverage, at an area's report and an item in it when given. */
    onCoverage: (view?: string, item?: string) => void;
}) {
    const [filters, setFilters] = useState<RowFilters>(DEFAULT_FILTERS);
    const [peek, setPeek] = useQueryState("peek");
    const [item, setItem] = useQueryState("item", {
        defaultValue: "",
        clearOnDefault: true,
    });
    const {
        rows,
        loading: reading,
        unreadable,
        cut,
        notRead,
        capped,
    } = useSecurityRows({ scans, findings });
    const cwes = useMemo(
        () => new Map(findings.map((f) => [f.uuid, f.cwe])),
        [findings],
    );
    const shown = filterRows(rows, filters, (row) =>
        cwes.get(row.item.issueId ?? ""),
    );

    const isOpen = (row: SecurityRow) =>
        row.item.issueId ? row.item.issueId === peek : row.id === item;
    const openRow = (row: SecurityRow) => {
        setPeek(row.item.issueId ?? null);
        setItem(row.item.issueId ? null : row.id);
    };
    const at = shown.findIndex(isOpen);
    const step = (row?: SecurityRow) => (row ? () => openRow(row) : undefined);
    const navigation = {
        onPrevious: at > 0 ? step(shown[at - 1]) : undefined,
        onNext: at >= 0 ? step(shown[at + 1]) : undefined,
    };
    // A link names the row by its key alone; with several repositories the
    // first that has it opens.
    const opened = item
        ? (rows.find((row) => row.id === item) ??
          rows.find((row) => !row.item.issueId && row.item.key === item))
        : undefined;

    const unread = unreadNote(scans);
    const ended = lastEnded(scans).length > 0;
    const busy = loading || reading;
    const notes = [
        unread,
        unreadable.length > 0 &&
            "Part of the last scan's report could not be loaded, so some issues are missing here.",
        ...notRead.map(
            (a) =>
                `The last scan ${a.skipped ? "did" : "could"} not read the cloud account ${a.name}, so its issues are from the scan of ${shortDate(a.at)}.`,
        ),
        ...cut.map(
            (a) =>
                `Showing ${a.listed.toLocaleString("en-US")} of ${a.total.toLocaleString("en-US")} cloud findings in ${a.name}. Coverage, Cloud has them all.`,
        ),
        capped &&
            `Dependencies and infrastructure are listed for the ${MAX_REPOSITORIES} repositories scanned last. Pick a repository to see its own.`,
    ].filter((note): note is string => !!note);

    return (
        <>
            {ended && notes.length > 0 && (
                <p className="text-text-secondary text-sm">
                    {notes.join(" ")}{" "}
                    <button
                        type="button"
                        className="text-text-primary focus-visible:ring-ring cursor-pointer rounded font-medium underline underline-offset-4 focus-visible:ring-2"
                        onClick={() => onCoverage()}>
                        See coverage
                    </button>
                </p>
            )}
            <IssueList
                rows={rows}
                shown={shown}
                filters={filters}
                onFilters={setFilters}
                loading={busy}
                selected={shown[at]?.id}
                onOpen={(row) =>
                    isOpen(row) ? (setPeek(null), setItem(null)) : openRow(row)
                }
                showRepository={showRepository}
                empty={
                    !ended
                        ? {
                              clean: false,
                              title: "No scan has finished yet",
                              description:
                                  "Issues show up here as the scan finds them.",
                          }
                        : notes.length
                          ? {
                                clean: false,
                                title: "No open issues in what was read",
                            }
                          : { clean: true, title: "No open issues" }
                }
            />
            {!peek && opened && (
                <ItemPanel
                    key={opened.id}
                    row={opened}
                    onClose={() => setItem(null)}
                    onReport={
                        opened.item.link
                            ? () =>
                                  onCoverage(
                                      opened.item.area === "cloud"
                                          ? "cloud"
                                          : opened.item.link!.view,
                                      // Not in the latest report: open the
                                      // account, not a row that is not there.
                                      opened.lastRead
                                          ? undefined
                                          : opened.item.link!.item,
                                  )
                            : undefined
                    }
                    {...navigation}
                />
            )}
            <IssueDetailsRightSheet issues={findings} navigation={navigation} />
        </>
    );
}
