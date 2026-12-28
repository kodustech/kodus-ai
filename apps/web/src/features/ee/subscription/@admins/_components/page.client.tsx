"use client";

import { use, useMemo } from "react";
import { DataTable } from "@components/ui/data-table";
import { rolePriority } from "@services/permissions/types";
import type { MembersSetup } from "@services/setup/types";
import { useAuth } from "src/core/providers/auth.provider";

import { ExportCsvButton } from "../../_components/export-csv-button";
import { TableFilterContext } from "../../_providers/table-filter-context";
import { columns } from "./columns";
import { memberRowsToCsv } from "./export-csv";

export const AdminsPageClient = ({ data }: { data: MembersSetup[] }) => {
    const { userId } = useAuth();
    const { query, setQuery } = use(TableFilterContext);

    const defaultSortedData = useMemo(
        () =>
            [...data].sort((a, b) => {
                if (a.userId === userId) return -1; // Current user goes to the top
                if (b.userId === userId) return 1;

                // Sort by role first
                const roleComparison =
                    rolePriority[a.role] - rolePriority[b.role];
                if (roleComparison !== 0) return roleComparison;

                // Then sort by email
                return a.email.localeCompare(b.email);
            }),
        [data, userId],
    );

    return (
        <div className="flex flex-col gap-4">
            <div className="flex justify-end">
                <ExportCsvButton
                    table="workspace_members"
                    rowCount={defaultSortedData.length}
                    buildCsv={() => memberRowsToCsv(defaultSortedData)}
                />
            </div>
            <DataTable
                data={defaultSortedData}
                columns={columns}
                state={{ globalFilter: query }}
                onGlobalFilterChange={setQuery}
                EmptyComponent="No workspace members found."
            />
        </div>
    );
};
