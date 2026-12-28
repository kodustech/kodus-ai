"use client";

import { IssueSeverityLevelBadge } from "@components/system/issue-severity-level-badge";
import { Badge } from "@components/ui/badge";
import {
    DataTableColumnHeader,
    type DataTableColumnDef,
} from "@components/ui/data-table";

import type { SuggestionsExplorerItem } from "../../_services/analytics/review/explorer-fetch";

const isApplied = (status: string | null) =>
    status === "implemented" || status === "partially_implemented";

const statusLabel = (item: SuggestionsExplorerItem) => {
    if (item.implementationStatus === "implemented") return "✓ Implemented";
    if (item.implementationStatus === "partially_implemented")
        return "◐ Partial";
    if (item.notMeasured) return "? Not measured";
    return "○ Not implemented";
};

const statusClass = (item: SuggestionsExplorerItem) =>
    isApplied(item.implementationStatus)
        ? "text-success"
        : "text-text-tertiary";

export const columns: DataTableColumnDef<SuggestionsExplorerItem>[] = [
    {
        accessorKey: "severity",
        header: ({ column }) => (
            <DataTableColumnHeader column={column} title="Severity" />
        ),
        cell: ({ row }) =>
            row.original.severity ? (
                <IssueSeverityLevelBadge severity={row.original.severity} />
            ) : (
                <span className="text-text-tertiary">—</span>
            ),
        size: 110,
    },
    {
        accessorKey: "summary",
        header: ({ column }) => (
            <DataTableColumnHeader column={column} title="Suggestion" />
        ),
        cell: ({ row }) => (
            <span className="line-clamp-2 max-w-[420px] text-sm">
                {row.original.summary ?? "(no summary)"}
            </span>
        ),
        size: 420,
    },
    {
        accessorKey: "category",
        header: ({ column }) => (
            <DataTableColumnHeader column={column} title="Category" />
        ),
        cell: ({ row }) => (
            <span className="flex flex-col items-start gap-1">
                {row.original.category && (
                    <Badge className="bg-card-lv3 text-text-secondary pointer-events-none rounded-lg px-2 text-[11px]">
                        {row.original.category}
                    </Badge>
                )}
                {row.original.customAgentName && (
                    <span
                        title="Custom agent"
                        className="text-text-tertiary max-w-[150px] truncate text-[11px]">
                        {row.original.customAgentName}
                    </span>
                )}
            </span>
        ),
        size: 150,
    },
    {
        accessorKey: "implementationStatus",
        header: ({ column }) => (
            <DataTableColumnHeader column={column} title="Status" />
        ),
        cell: ({ row }) => (
            <span
                className={`text-xs font-semibold whitespace-nowrap ${statusClass(
                    row.original,
                )}`}>
                {statusLabel(row.original)}
            </span>
        ),
        size: 150,
    },
    {
        id: "file",
        accessorFn: (r) => r.filePath,
        header: ({ column }) => (
            <DataTableColumnHeader column={column} title="File" />
        ),
        cell: ({ row }) => (
            <span
                title={row.original.filePath ?? undefined}
                className="text-text-tertiary block max-w-[260px] truncate font-mono text-[11px]">
                {row.original.filePath ?? "—"}
            </span>
        ),
        size: 260,
    },
    {
        id: "pr",
        header: "PR",
        cell: ({ row }) =>
            row.original.prNumber ? (
                <span className="text-text-secondary font-mono text-xs whitespace-nowrap">
                    #{row.original.prNumber}
                </span>
            ) : null,
        size: 70,
    },
];
