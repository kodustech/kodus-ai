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
import { DataTable, type DataTableColumnDef } from "@components/ui/data-table";
import { Skeleton } from "@components/ui/skeleton";
import { TableContainer } from "@components/ui/table";
import type { QueueArea } from "@libs/security-scan/domain/fix-queue";
import type { IssueListItem, IssueStatus } from "@services/issues/types";
import {
    confidenceOf,
    confidenceText,
    type ConfidenceLevel,
} from "@services/security-scans/confidence";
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
const CONFIDENCE = [
    ["all", "All"],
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
    confidence: ConfidenceLevel | "all";
    source: QueueArea | "all";
    search: string;
};
export const DEFAULT_FILTERS: RowFilters = {
    status: "open",
    severity: "all",
    confidence: "all",
    source: "all",
    search: "",
};

const labelOf = (options: readonly (readonly [string, string])[], v: string) =>
    options.find(([key]) => key === v)?.[1] ?? v;

/** The rows the filters show, in the order they came. */
export function filterRows(
    rows: SecurityRow[],
    { status, severity, confidence, source, search }: RowFilters,
    cweOf: (row: SecurityRow) => string | undefined = () => undefined,
) {
    const words = search.toLowerCase().split(/\s+/).filter(Boolean);
    return rows.filter((row) => {
        if (status !== "all" && row.status !== status) return false;
        if (severity !== "all" && row.item.severity !== severity) return false;
        if (confidence !== "all" && confidenceOf(row.item).level !== confidence)
            return false;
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
        ...(filters.status !== "all"
            ? [
                  {
                      key: "status",
                      label: `Status · ${labelOf(STATUS, filters.status)}`,
                      clear: () => set({ status: "all" }),
                  },
              ]
            : []),
        ...(filters.severity !== "all"
            ? [
                  {
                      key: "severity",
                      label: `Severity · ${labelOf(SEVERITY, filters.severity)}`,
                      clear: () => set({ severity: "all" }),
                  },
              ]
            : []),
        ...(filters.confidence !== "all"
            ? [
                  {
                      key: "confidence",
                      label: `Confidence · ${labelOf(CONFIDENCE, filters.confidence)}`,
                      clear: () => set({ confidence: "all" }),
                  },
              ]
            : []),
        ...(filters.source !== "all"
            ? [
                  {
                      key: "source",
                      label: `Source · ${labelOf(SOURCE, filters.source)}`,
                      clear: () => set({ source: "all" }),
                  },
              ]
            : []),
    ];
    const filtered =
        filters.search.trim() !== "" ||
        filters.status !== DEFAULT_FILTERS.status ||
        filters.severity !== "all" ||
        filters.confidence !== "all" ||
        filters.source !== "all";
    const showStatus = filters.status === "all";
    const columns = useMemo(
        () => columnsFor(showRepository, showStatus),
        [showRepository, showStatus],
    );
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
                            label="Confidence"
                            options={CONFIDENCE}
                            value={filters.confidence}
                            onChange={(confidence) => set({ confidence })}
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
                clearLabel="Reset filters"
                searchActive={filters.search.trim() !== ""}
            />

            {shown.length > 0 && (
                <div className="flex min-h-7 flex-wrap items-center justify-between gap-2">
                    <p
                        role="status"
                        className="text-text-secondary text-sm tabular-nums">
                        <span>
                            {shown.length}{" "}
                            {shown.length === 1 ? "issue" : "issues"}
                        </span>{" "}
                        · Verify before acting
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
                <TableContainer className={cn(FRAME, NARROW)}>
                    <DataTable
                        data={shown}
                        columns={columns}
                        getRowId={(row) => row.id}
                        meta={{ peek: selected }}
                        onRowClick={onOpen}
                    />
                </TableContainer>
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

const FRAME =
    "border-card-lv3/60 rounded-xl border [&_tbody_tr]:focus-visible:ring-inset";

/** On a narrow list the last three columns move under the title. */
const NARROW =
    "@max-[52rem]:[&_thead]:hidden @max-[52rem]:[&_td:nth-child(n+3)]:hidden @max-[52rem]:[&_td]:px-3 @max-[52rem]:[&_td:first-child]:w-px!";

const foundText = (row: SecurityRow, showStatus: boolean) =>
    showStatus && row.status !== "open"
        ? labelOf(STATUS, row.status)
        : row.isNew
          ? "New"
          : formatDistanceToNowStrict(new Date(row.found), {
                addSuffix: true,
            });

/** No column sorts: the list comes in the order to fix things. */
const columnsFor = (
    showRepository: boolean,
    showStatus: boolean,
): DataTableColumnDef<SecurityRow>[] => [
    {
        id: "severity",
        header: "Severity",
        size: 110,
        cell: ({ row }) => (
            <IssueSeverityLevelBadge severity={row.original.item.severity} />
        ),
    },
    {
        id: "issue",
        header: "Issue",
        size: 900,
        cell: ({ row: { original: row } }) => (
            <div className="flex flex-col gap-0.5">
                <span
                    data-testid="issue-title"
                    className="text-text-primary line-clamp-2 font-medium wrap-anywhere">
                    {row.item.title}
                </span>
                <span className="text-text-tertiary line-clamp-2 text-xs wrap-anywhere @min-[52rem]:line-clamp-1">
                    {[
                        showRepository && repositoryName(row),
                        AREA_LABEL[row.item.area],
                    ]
                        .filter(Boolean)
                        .join(" · ")}
                    {row.item.where && (
                        <>
                            {" · "}
                            <span className="font-mono">{row.item.where}</span>
                        </>
                    )}
                </span>
                <span className="text-text-secondary text-xs @min-[52rem]:hidden">
                    {[
                        confidenceText(confidenceOf(row.item)),
                        row.item.owner,
                        foundText(row, showStatus),
                    ]
                        .filter(Boolean)
                        .join(" · ")}
                </span>
            </div>
        ),
    },
    {
        id: "confidence",
        header: "Confidence",
        size: 190,
        cell: ({ row }) => {
            const { level, why } = confidenceOf(row.original.item);
            return (
                <div className="flex flex-col gap-0.5">
                    <span className="text-text-secondary">
                        {labelOf(CONFIDENCE, level)}
                    </span>
                    <span className="text-text-tertiary text-xs whitespace-nowrap">
                        {why}
                    </span>
                </div>
            );
        },
    },
    {
        id: "owner",
        header: "Owner",
        size: 200,
        cell: ({ row }) =>
            row.original.item.owner ? (
                <span className="text-text-secondary line-clamp-1 wrap-anywhere">
                    {row.original.item.owner}
                </span>
            ) : (
                <span className="text-text-tertiary whitespace-nowrap">
                    No owner
                </span>
            ),
    },
    {
        id: "found",
        header: "Found",
        size: 130,
        cell: ({ row }) => (
            <span className="text-text-tertiary text-xs whitespace-nowrap">
                {foundText(row.original, showStatus)}
            </span>
        ),
    },
];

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
