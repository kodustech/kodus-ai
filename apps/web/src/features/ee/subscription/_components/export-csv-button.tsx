"use client";

import { Button } from "@components/ui/button";
import { toast } from "@components/ui/toaster/use-toast";
import { format } from "date-fns";
import { DownloadIcon } from "lucide-react";
import { useSelectedTeamId } from "src/core/providers/selected-team-context";
import { downloadFile } from "src/core/utils/download-file";

import {
    captureSubscriptionTableExport,
    type SubscriptionExportTable,
} from "../_actions/capture-table-export";

const FILE_NAMES: Record<SubscriptionExportTable, string> = {
    pr_licenses: "pr-licenses",
    workspace_members: "workspace-members",
};

/**
 * Downloads the whole table as CSV, whatever the search box holds: a file
 * meant for reconciling must not silently drop rows.
 */
export const ExportCsvButton = ({
    table,
    rowCount,
    buildCsv,
    membersComplete,
}: {
    table: SubscriptionExportTable;
    rowCount: number;
    buildCsv: () => string;
    membersComplete?: boolean;
}) => {
    const { teamId } = useSelectedTeamId();

    const handleExport = () => {
        try {
            downloadFile(
                `kodus-${FILE_NAMES[table]}-${format(new Date(), "yyyy-MM-dd")}.csv`,
                buildCsv(),
                "text/csv;charset=utf-8",
            );
        } catch (error) {
            console.error("[subscription] CSV export failed", {
                table,
                teamId,
                rowCount,
                error,
            });
            toast({ variant: "danger", title: "Couldn't export the CSV" });
            return;
        }

        if (membersComplete === false) {
            toast({
                variant: "warning",
                title: "This file may be missing people",
                description:
                    "Your code platform didn't answer, so the member list is incomplete.",
            });
        }

        captureSubscriptionTableExport({
            table,
            teamId,
            rowCount,
            membersComplete,
        }).catch(() => undefined);
    };

    return (
        <Button
            size="sm"
            variant="helper"
            leftIcon={<DownloadIcon />}
            disabled={rowCount === 0}
            onClick={handleExport}>
            Export CSV
        </Button>
    );
};
