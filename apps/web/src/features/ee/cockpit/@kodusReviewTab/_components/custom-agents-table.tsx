"use client";

import { useRouter } from "next/navigation";
import {
    DataTable,
    DataTableColumnHeader,
    type DataTableColumnDef,
} from "@components/ui/data-table";

import { CockpitNoDataPlaceholder } from "../../_components/no-data-placeholder";
import { customAgentLabel } from "../../_helpers/custom-agent-label";
import type { ImplementationRateByCustomAgentRow } from "../../_services/analytics/review/fetch";
import { ImplRateBar } from "./impl-rate-bar";

const count = (value: number) => (
    <span className="font-mono text-xs">{value}</span>
);

const columns: DataTableColumnDef<ImplementationRateByCustomAgentRow>[] = [
    {
        id: "agentName",
        accessorFn: (r) => customAgentLabel(r.agentId, r.agentName),
        header: ({ column }) => (
            <DataTableColumnHeader column={column} title="Agent" />
        ),
        cell: ({ row }) => (
            <span className="text-text-primary text-xs">
                {customAgentLabel(row.original.agentId, row.original.agentName)}
            </span>
        ),
    },
    {
        accessorKey: "implementationRate",
        header: ({ column }) => (
            <DataTableColumnHeader column={column} title="Impl. rate" />
        ),
        cell: ({ row }) => (
            <ImplRateBar rate={row.original.implementationRate} />
        ),
    },
    {
        accessorKey: "sent",
        header: ({ column }) => (
            <DataTableColumnHeader column={column} title="Sent" />
        ),
        cell: ({ row }) => count(row.original.sent),
    },
    {
        accessorKey: "implemented",
        header: ({ column }) => (
            <DataTableColumnHeader column={column} title="Implemented" />
        ),
        cell: ({ row }) => count(row.original.implemented),
    },
    {
        accessorKey: "notMeasured",
        header: ({ column }) => (
            <DataTableColumnHeader column={column} title="Not measured" />
        ),
        cell: ({ row }) => count(row.original.notMeasured),
    },
    {
        id: "feedback",
        accessorFn: (r) => r.thumbsDown,
        header: ({ column }) => (
            <DataTableColumnHeader column={column} title="👍 / 👎" />
        ),
        cell: ({ row }) => (
            <span className="text-xs whitespace-nowrap">
                <span className="text-success">▲ {row.original.thumbsUp}</span>{" "}
                <span className="text-danger">▼ {row.original.thumbsDown}</span>
            </span>
        ),
    },
];

/** Implementation rate per custom agent; a row drills into its suggestions. */
export const CustomAgentsTable = ({
    data,
}: {
    /** null when the read failed, like the sibling charts. */
    data: ImplementationRateByCustomAgentRow[] | null;
}) => {
    const router = useRouter();

    if (!data) return <CockpitNoDataPlaceholder />;

    if (!data.length) {
        return (
            <p className="text-text-tertiary py-6 text-center text-sm">
                No custom agent sent a suggestion in this period.
            </p>
        );
    }

    return (
        <div>
            <DataTable
                columns={columns}
                data={data}
                pageSize={10}
                getRowId={(row) => row.agentId}
                onRowClick={(row: ImplementationRateByCustomAgentRow) => {
                    const params = new URLSearchParams({
                        category: "custom_agent",
                        customAgentId: row.agentId,
                        customAgentName: customAgentLabel(
                            row.agentId,
                            row.agentName,
                        ),
                    });
                    router.push(`/review-suggestions?${params.toString()}`);
                }}
            />
            <p className="text-text-tertiary mt-3 text-[11px]">
                Click a row to see that agent&apos;s suggestions.{" "}
                <strong>Not measured</strong> = delivered, but the
                implementation check could not decide them; they are left out of
                the rate.
            </p>
        </div>
    );
};
