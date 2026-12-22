"use client";

import { useMemo } from "react";
import { EmptyState } from "@components/system/empty-state";
import {
    FilterOptions,
    FilterSearch,
    FilterToolbar,
    type AppliedFilter,
} from "@components/system/filter-menu";
import { IssueSeverityLevelBadge } from "@components/system/issue-severity-level-badge";
import { Skeleton } from "@components/ui/skeleton";
import type { QueueArea } from "@libs/security-scan/domain/fix-queue";
import type { IssueListItem, IssueStatus } from "@services/issues/types";
import { formatDistanceToNowStrict } from "date-fns";
import type { SeverityLevel } from "src/core/types";
import { cn } from "src/core/utils/components";

import { CopyFixPromptButton } from "../../issues/_components/copy-fix-prompt-button";
import { repositoryKey } from "./repository-filter";
import type { SecurityRow } from "./security-rows";

export const AREA_LABEL: Record<QueueArea, string> = {
    code: "Code",
    dependency: "Dependencies",
    repository: "Infrastructure",
    cloud: "Cloud",
};

/** How sure the scan is, in plain words: one answer per row. */
export function confidenceText({ item }: Pick<SecurityRow, "item">): string {
    if (item.readiness)
        return {
            proven: "Confirmed",
            assumes: "Check 1 thing",
            blocked: "Open question",
            recheck: "Check again",
        }[item.readiness.tier];
    return item.sure === "reported" ? "Published advisory" : "Found by a check";
}

const STATUS = [
    ["open", "Open"],
    ["resolved", "Resolved"],
    ["dismissed", "Dismissed"],
    ["all", "All"],
] as const;
const SEVERITY = [
    ["all", "All"],
    ["critical", "Critical"],
    ["high", "High"],
    ["medium", "Medium"],
    ["low", "Low"],
] as const;
const SOURCE = [
    ["all", "All"],
    ["code", "Code"],
    ["dependency", "Dependencies"],
    ["repository", "Infrastructure"],
    ["cloud", "Cloud"],
] as const;

export type RowFilters = {
    status: IssueStatus | "all";
    severity: SeverityLevel | "all";
    source: QueueArea | "all";
    search: string;
};
export const DEFAULT_FILTERS: RowFilters = {
    status: "open",
    severity: "all",
    source: "all",
    search: "",
};

const labelOf = (options: readonly (readonly [string, string])[], v: string) =>
    options.find(([key]) => key === v)?.[1] ?? v;

/** The rows the filters show, in the order they came. */
export function filterRows(
    rows: SecurityRow[],
    { status, severity, source, search }: RowFilters,
    cweOf: (row: SecurityRow) => string | undefined = () => undefined,
) {
    const words = search.toLowerCase().split(/\s+/).filter(Boolean);
    return rows.filter((row) => {
        if (status !== "all" && row.status !== status) return false;
        if (severity !== "all" && row.item.severity !== severity) return false;
        if (source !== "all" && row.item.area !== source) return false;
        if (!words.length) return true;
        // Only what the row shows, and its CWE: a finding whose report is
        // not shown is never found by the words of that report.
        const text = [
            row.item.title,
            row.item.where,
            row.item.owner,
            ...(row.item.places ?? []),
            cweOf(row),
            repositoryName(row),
        ]
            .filter(Boolean)
            .join(" ")
            .toLowerCase();
        return words.every((word) => text.includes(word));
    });
}

const repositoryName = ({ repository }: SecurityRow) =>
    repository &&
    ("fullName" in repository && repository.fullName
        ? repository.fullName.split("/").pop()
        : (repository as { name?: string }).name);

/**
 * One list of everything to fix, whatever found it. A row answers how bad,
 * what and where, how sure, whose and since when; a click opens the rest.
 */
export function IssueList({
    rows,
    shown,
    filters,
    onFilters,
    findings,
    loading,
    selected,
    onOpen,
    showRepository,
    empty,
}: {
    rows: SecurityRow[];
    /** `rows` under `filters`, from `filterRows`. */
    shown: SecurityRow[];
    filters: RowFilters;
    onFilters: (next: RowFilters) => void;
    findings: IssueListItem[];
    loading: boolean;
    selected?: string;
    onOpen: (row: SecurityRow) => void;
    /** Rows of several repositories: each says which. */
    showRepository: boolean;
    /** What an empty, unfiltered list means: only the page knows. */
    empty: { clean: boolean; title: string; description?: string };
}) {
    const set = (change: Partial<RowFilters>) =>
        onFilters({ ...filters, ...change });
    const applied: AppliedFilter[] = [
        ...(filters.status !== "open"
            ? [
                  {
                      key: "status",
                      label: `Status: ${labelOf(STATUS, filters.status)}`,
                      clear: () => set({ status: "open" }),
                  },
              ]
            : []),
        ...(filters.severity !== "all"
            ? [
                  {
                      key: "severity",
                      label: `Severity: ${labelOf(SEVERITY, filters.severity)}`,
                      clear: () => set({ severity: "all" }),
                  },
              ]
            : []),
        ...(filters.source !== "all"
            ? [
                  {
                      key: "source",
                      label: `Source: ${labelOf(SOURCE, filters.source)}`,
                      clear: () => set({ source: "all" }),
                  },
              ]
            : []),
    ];
    const filtered = applied.length > 0 || filters.search.trim() !== "";
    const code = useMemo(() => {
        const ids = new Set(
            shown.flatMap((r) => (r.item.issueId ? [r.item.issueId] : [])),
        );
        return findings.filter((f) => ids.has(f.uuid));
    }, [shown, findings]);
    // A coding agent fixes one checkout: a prompt spanning repositories
    // would send it to files it does not have.
    const oneRepository =
        new Set(code.map((f) => repositoryKey(f.repository))).size === 1;

    return (
        <section aria-label="Issues" className="@container flex flex-col gap-3">
            <FilterToolbar
                search={
                    <FilterSearch
                        aria-label="Search issues"
                        placeholder="Search issues"
                        value={filters.search}
                        onChange={(e) => set({ search: e.target.value })}
                    />
                }
                filters={
                    <>
                        <Choice
                            label="Status"
                            options={STATUS}
                            value={filters.status}
                            onChange={(status) => set({ status })}
                        />
                        <Choice
                            label="Severity"
                            options={SEVERITY}
                            value={filters.severity}
                            onChange={(severity) =>
                                set({ severity: severity as SeverityLevel })
                            }
                        />
                        <Choice
                            label="Source"
                            options={SOURCE}
                            value={filters.source}
                            onChange={(source) => set({ source })}
                        />
                    </>
                }
                applied={applied}
                onClear={
                    filtered ? () => onFilters(DEFAULT_FILTERS) : undefined
                }
                searchActive={filters.search.trim() !== ""}
            />

            {shown.length > 0 && (
                <div className="flex min-h-7 flex-wrap items-center justify-between gap-2">
                    <p
                        role="status"
                        className="text-text-secondary text-sm tabular-nums">
                        {shown.length} {shown.length === 1 ? "issue" : "issues"}
                    </p>
                    {code.length > 1 && oneRepository && (
                        <CopyFixPromptButton
                            variant="cancel"
                            ids={code.map((f) => f.uuid)}
                            label={`Copy fix prompt for ${code.length} code issues`}
                        />
                    )}
                </div>
            )}

            {shown.length > 0 ? (
                <div className="bg-card-lv1 overflow-hidden rounded-xl">
                    <div
                        aria-hidden
                        className={cn(
                            GRID,
                            "text-text-tertiary hidden py-2.5 text-xs font-medium @min-[52rem]:grid",
                        )}>
                        <span>Severity</span>
                        <span>Issue</span>
                        <span>Confidence</span>
                        <span>Owner</span>
                        <span>Found</span>
                    </div>
                    <ul className="divide-card-lv2 divide-y">
                        {shown.map((row) => (
                            <Row
                                key={row.id}
                                row={row}
                                selected={selected === row.id}
                                showRepository={showRepository}
                                showStatus={filters.status === "all"}
                                onOpen={() => onOpen(row)}
                            />
                        ))}
                    </ul>
                </div>
            ) : loading ? (
                <div
                    role="status"
                    aria-label="Loading issues"
                    className="flex flex-col gap-2">
                    {[0, 1, 2].map((n) => (
                        <Skeleton key={n} className="h-14 rounded-xl" />
                    ))}
                </div>
            ) : filtered && rows.length > 0 ? (
                <EmptyState
                    variant="no-results"
                    title="No issues match these filters"
                />
            ) : (
                <EmptyState
                    variant={empty.clean ? "no-findings" : "no-activity"}
                    title={empty.title}
                    description={empty.description}
                />
            )}
        </section>
    );
}

const GRID =
    "grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 px-4 @min-[52rem]:grid-cols-[5.5rem_minmax(0,1fr)_9rem_9rem_7rem]";

function Row({
    row,
    selected,
    showRepository,
    showStatus,
    onOpen,
}: {
    row: SecurityRow;
    selected: boolean;
    showRepository: boolean;
    showStatus: boolean;
    onOpen: () => void;
}) {
    const { item } = row;
    const confidence = confidenceText(row);
    const found = formatDistanceToNowStrict(new Date(row.found), {
        addSuffix: true,
    });
    return (
        <li>
            <button
                type="button"
                onClick={onOpen}
                aria-current={selected || undefined}
                className={cn(
                    GRID,
                    "hover:bg-card-lv2 focus-visible:ring-ring min-h-14 w-full cursor-pointer items-center gap-y-1.5 py-3 text-left text-sm transition-colors focus-visible:ring-2 focus-visible:ring-inset",
                    selected && "bg-card-lv2",
                )}>
                <IssueSeverityLevelBadge severity={item.severity} />
                <span className="flex min-w-0 flex-col gap-0.5 @max-[52rem]:col-span-full @max-[52rem]:row-start-1">
                    <span
                        data-testid="issue-title"
                        className="text-text-primary line-clamp-2 font-medium wrap-anywhere">
                        {item.title}
                    </span>
                    <span className="text-text-tertiary truncate text-xs">
                        {[
                            showRepository && repositoryName(row),
                            AREA_LABEL[item.area],
                        ]
                            .filter(Boolean)
                            .join(" · ")}
                        {item.where && (
                            <>
                                {" · "}
                                <span className="font-mono">{item.where}</span>
                            </>
                        )}
                    </span>
                </span>
                {/* Beside the severity on a narrow screen, columns on a wide one. */}
                <span className="text-text-secondary flex min-w-0 flex-wrap gap-x-1.5 text-xs @min-[52rem]:contents @min-[52rem]:text-sm">
                    <span>{confidence}</span>
                    <span
                        className={cn(
                            "truncate @min-[52rem]:text-sm",
                            !item.owner &&
                                "text-text-tertiary @max-[52rem]:hidden",
                        )}>
                        <Dot />
                        {item.owner ?? "No owner"}
                    </span>
                    <span className="text-text-tertiary text-xs">
                        <Dot />
                        {showStatus && row.status !== "open"
                            ? labelOf(STATUS, row.status)
                            : row.isNew
                              ? "New"
                              : found}
                    </span>
                </span>
            </button>
        </li>
    );
}

/** Between two values on one line; the columns need none. */
const Dot = () => (
    <span aria-hidden className="mr-1.5 @min-[52rem]:hidden">
        ·
    </span>
);

function Choice<T extends string>({
    label,
    ...props
}: {
    label: string;
    options: readonly (readonly [T, string])[];
    value: T;
    onChange: (value: T) => void;
}) {
    return (
        <div className="flex flex-col gap-1.5">
            <span className="text-text-secondary text-xs font-medium">
                {label}
            </span>
            <FilterOptions label={label} {...props} />
        </div>
    );
}
