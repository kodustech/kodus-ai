"use client";

import type { ReactNode } from "react";
import { IssueSeverityLevelBadge } from "@components/system/issue-severity-level-badge";
import type { IssueListItem, IssueStatus } from "@services/issues/types";
import { formatDistanceToNow } from "date-fns";
import { useQueryState } from "nuqs";
import { SeverityLevel } from "src/core/types";
import { cn } from "src/core/utils/components";

import { CopyFixPromptButton } from "../../issues/_components/copy-fix-prompt-button";
import { FindingTierBadge } from "../../issues/_components/security-scan/finding-tier-badge";
import {
    formatOwner,
    listItemReadiness,
} from "../../issues/_components/security-scan/format";
import { StatusBadge } from "../../issues/_components/status-badge";
import { repositoryKey } from "./repository-filter";

const SEVERITY_RANK: Record<SeverityLevel, number> = {
    critical: 0,
    high: 1,
    medium: 2,
    low: 3,
};

export type FindingsStatusFilter = IssueStatus | "all";

const STATUS_TABS: { value: FindingsStatusFilter; label: string }[] = [
    { value: "open", label: "Open" },
    { value: "resolved", label: "Resolved" },
    { value: "dismissed", label: "Dismissed" },
    { value: "all", label: "All" },
];

/**
 * The findings a status tab and a severity show, worst first, newest first
 * within a severity: the order of the list, and of next/previous in the
 * issue sheet beside it.
 */
export const selectShownFindings = (
    findings: IssueListItem[],
    status: FindingsStatusFilter,
    severity: SeverityLevel | null,
): IssueListItem[] =>
    findings
        .filter((f) => status === "all" || f.status === status)
        .filter((f) => !severity || f.severity === severity)
        .sort(
            (a, b) =>
                SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] ||
                new Date(b.createdAt).getTime() -
                    new Date(a.createdAt).getTime(),
        );

/**
 * What the scans found, worst first. A row is one vulnerability: its title on
 * one line, then where it is (file, CWE) and who owns it, so the list reads
 * without opening every finding. A click opens the issue beside the list.
 */
export const FindingsList = ({
    filters,
    findings,
    shown,
    loading,
    status,
    onStatusChange,
    severity,
}: {
    filters?: ReactNode;
    findings: IssueListItem[];
    /** `findings` under `status` and `severity`, from `selectShownFindings`. */
    shown: IssueListItem[];
    loading: boolean;
    status: FindingsStatusFilter;
    onStatusChange: (status: FindingsStatusFilter) => void;
    severity: SeverityLevel | null;
}) => {
    const [peek, setPeek] = useQueryState("peek");
    // An id is unique only on its platform and instance (a GitHub repository
    // and a GitLab project can share one); the name is not stable, a renamed
    // repository keeps its old name on findings stored before.
    const shownRepositories = new Set(
        shown.map((f) => repositoryKey(f.repository)),
    ).size;

    // Counted under the same severity filter the list shows.
    const countOf = (value: FindingsStatusFilter) =>
        findings
            .filter((f) => !severity || f.severity === severity)
            .filter((f) => value === "all" || f.status === value).length;

    return (
        <section className="flex flex-col gap-3">
            <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex max-w-full min-w-0 flex-wrap items-center gap-3">
                    <h2 className="text-base font-semibold">Code findings</h2>
                    {filters}
                </div>

                <div className="flex flex-wrap items-center gap-3">
                    {shown.length > 0 &&
                        (shownRepositories > 1 ? (
                            // A coding agent fixes one checkout: a prompt
                            // spanning repositories would send it to files
                            // it does not have.
                            <span className="text-text-tertiary text-xs">
                                Pick a repository to copy a fix prompt
                            </span>
                        ) : (
                            <CopyFixPromptButton
                                size="sm"
                                ids={shown.map((f) => f.uuid)}
                                label={
                                    shown.length === 1
                                        ? "Copy fix prompt"
                                        : `Copy fix prompt for ${shown.length}`
                                }
                            />
                        ))}

                    <div
                        role="tablist"
                        className="bg-card-lv1 border-card-lv3/60 flex flex-wrap rounded-lg border p-0.5 text-xs">
                        {STATUS_TABS.map((tab) => (
                            <button
                                key={tab.value}
                                type="button"
                                role="tab"
                                aria-selected={status === tab.value}
                                onClick={() => onStatusChange(tab.value)}
                                className={cn(
                                    "text-text-secondary rounded-md px-3 py-1.5 transition-colors",
                                    status === tab.value &&
                                        "bg-card-lv3 text-text-primary",
                                )}>
                                {tab.label}
                                <span className="text-text-tertiary ml-1.5 tabular-nums">
                                    {countOf(tab.value)}
                                </span>
                            </button>
                        ))}
                    </div>
                </div>
            </div>

            <div className="border-card-lv3/60 bg-card-lv1 overflow-hidden rounded-xl border">
                {loading ? (
                    <p className="text-text-secondary px-4 py-6 text-sm">
                        Loading findings…
                    </p>
                ) : shown.length === 0 ? (
                    <p className="text-text-secondary px-4 py-6 text-sm">
                        {findings.length === 0
                            ? "No code findings in this selection."
                            : "No finding matches this filter."}
                    </p>
                ) : (
                    <ul className="divide-card-lv3/60 divide-y">
                        {shown.map((finding) => (
                            <FindingRow
                                key={finding.uuid}
                                finding={finding}
                                active={peek === finding.uuid}
                                onOpen={() =>
                                    setPeek(
                                        peek === finding.uuid
                                            ? null
                                            : finding.uuid,
                                    )
                                }
                            />
                        ))}
                    </ul>
                )}
            </div>
        </section>
    );
};

const FindingRow = ({
    finding,
    active,
    onOpen,
}: {
    finding: IssueListItem;
    active: boolean;
    onOpen: () => void;
}) => {
    const where = [finding.filePath, finding.cwe].filter(Boolean).join(" · ");
    const owner = finding.owner && formatOwner(finding.owner);
    // A blocked finding shows its open question, never its own claim.
    const readiness = listItemReadiness(finding);

    return (
        <li data-peek={active ? "" : undefined}>
            <button
                type="button"
                onClick={onOpen}
                className={cn(
                    "hover:bg-card-lv2 grid w-full grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-4 px-4 py-3 text-left transition-colors md:grid-cols-[auto_minmax(0,1fr)_10rem_6rem_6rem]",
                    active && "bg-card-lv2",
                )}>
                <IssueSeverityLevelBadge severity={finding.severity} />

                <span className="flex min-w-0 flex-col gap-0.5">
                    <span className="flex min-w-0 items-center gap-2">
                        <FindingTierBadge readiness={readiness} />
                        <span
                            className="text-text-primary truncate text-sm font-medium"
                            data-testid="finding-title">
                            {readiness.question ?? finding.title}
                        </span>
                    </span>
                    <span className="text-text-tertiary truncate font-mono text-xs">
                        {finding.repository.name} · {where}
                    </span>
                    {readiness.assumption && (
                        <span
                            className="text-text-secondary truncate text-xs"
                            data-testid="finding-assumption">
                            If: {readiness.assumption}
                        </span>
                    )}
                    {readiness.recheck && (
                        <span
                            className="text-text-secondary truncate text-xs"
                            data-testid="finding-recheck">
                            {readiness.recheck}
                        </span>
                    )}
                </span>

                <span className="text-text-secondary hidden truncate text-xs md:block">
                    {owner ? (
                        <>
                            {owner}
                            {finding.owner?.origin === "codeowners" && (
                                <span className="text-text-tertiary">
                                    {" "}
                                    · CODEOWNERS
                                </span>
                            )}
                        </>
                    ) : (
                        <span className="text-text-tertiary">No owner</span>
                    )}
                </span>

                <span className="hidden md:block">
                    <StatusBadge value={finding.status} />
                </span>

                <span className="text-text-tertiary text-right text-xs whitespace-nowrap">
                    {formatDistanceToNow(new Date(finding.createdAt), {
                        addSuffix: true,
                    })}
                </span>
            </button>
        </li>
    );
};
