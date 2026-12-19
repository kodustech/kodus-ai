"use client";

import { type ReactNode } from "react";
import {
    Sheet,
    SheetContent,
    SheetDescription,
    SheetHeader,
    SheetTitle,
} from "@components/ui/sheet";
import { getSecurityScan } from "@services/security-scans/fetch";
import {
    analysisLabel,
    type SecurityScan,
    type SecurityScanStatus,
} from "@services/security-scans/types";
import { useQuery } from "@tanstack/react-query";
import { formatDistanceToNow } from "date-fns";
import {
    CheckCircle2Icon,
    CircleDashedIcon,
    CircleSlashIcon,
    LoaderCircleIcon,
    XCircleIcon,
} from "lucide-react";
import { useQueryState } from "nuqs";

import {
    formatScanCoverage,
    formatScanOutcome,
    formatScanSpend,
    SCAN_STATUS_LABEL,
} from "../../issues/_components/security-scan/format";
import { ScanReport } from "./application-context";
import { CancelScanButton } from "./cancel-scan-button";
import { DependencyAdvisories } from "./dependency-advisories";
import { InstructionReview } from "./instruction-review";
import { ClassCoverage } from "./class-coverage";
import { NotExaminedAreas } from "./not-examined-areas";
import { RefutedFindings } from "./refuted-findings";
import { SchedulesButton } from "./schedules-dialog";

const STATUS_ICON: Record<SecurityScanStatus, ReactNode> = {
    queued: <CircleDashedIcon className="text-info" />,
    running: <LoaderCircleIcon className="text-info animate-spin" />,
    completed: <CheckCircle2Icon className="text-success" />,
    stopped_by_budget: <CircleSlashIcon className="text-warning" />,
    failed: <XCircleIcon className="text-danger" />,
    cancelled: <CircleSlashIcon className="text-text-tertiary" />,
};

export function ScanHistory({ scans }: { scans: SecurityScan[] }) {
    return (
        <section className="flex flex-col gap-3">
            <div className="flex items-center justify-between gap-2">
                <h2 className="text-base font-semibold">Recent scans</h2>
                <SchedulesButton />
            </div>
            {scans.length ? (
                <ul className="divide-card-lv3/60 border-card-lv3/60 bg-card-lv1 divide-y rounded-xl border">
                    {scans.map((scan) => (
                        <ScanRow key={scan.uuid} scan={scan} />
                    ))}
                </ul>
            ) : (
                <p className="text-text-secondary py-6 text-sm">
                    No recent scans in this selection.
                </p>
            )}
        </section>
    );
}

// Email links may refer to scans outside the recent history window.
export const LinkedScanSheet = () => {
    const [scanId, setScanId] = useQueryState("scan");
    const linked = useQuery({
        queryKey: ["deep-scan-history", scanId],
        enabled: !!scanId && /^[a-f0-9]{24}$/i.test(scanId),
        queryFn: () => getSecurityScan(scanId!),
        retry: false,
        gcTime: 0,
    });
    if (!scanId) return null;

    return (
        <Sheet
            open
            onOpenChange={(next) => {
                if (!next) setScanId(null);
            }}>
            <SheetContent className="w-full gap-0 py-0 sm:max-w-lg">
                <SheetHeader className="border-card-lv3/60 border-b px-6 pt-5 pb-4">
                    <SheetTitle>Scan details</SheetTitle>
                    <SheetDescription>
                        Status, coverage and usage for this scan.
                    </SheetDescription>
                </SheetHeader>

                <ul className="divide-card-lv3/60 min-h-0 flex-1 divide-y overflow-y-auto">
                    {linked.data ? (
                        <>
                            <ScanRow
                                key={scanId}
                                scan={linked.data}
                                showReport={false}
                            />
                            {linked.data.applicationReport?.monitoring
                                ?.enabled && (
                                <li className="p-3">
                                    <DependencyAdvisories
                                        scan={linked.data}
                                        initial={
                                            linked.data.applicationReport
                                                .monitoring
                                        }
                                    />
                                </li>
                            )}
                        </>
                    ) : (
                        <li
                            role="status"
                            className="text-text-secondary px-6 py-3 text-sm">
                            {linked.isFetching
                                ? "Loading scan…"
                                : "This scan is unavailable or you no longer have access."}
                        </li>
                    )}
                </ul>
            </SheetContent>
        </Sheet>
    );
};

const ScanRow = ({
    scan,
    showReport = true,
}: {
    scan: SecurityScan;
    showReport?: boolean;
}) => (
    <li className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-start gap-x-3 px-6 py-3">
        <span
            className="mt-0.5 [&_svg]:size-4"
            aria-label={SCAN_STATUS_LABEL[scan.status]}>
            {STATUS_ICON[scan.status]}
        </span>
        <span className="flex min-w-0 flex-col gap-0.5">
            <span className="text-text-primary truncate text-sm">
                {scan.repository.fullName}
                <span className="text-text-tertiary">
                    {" "}
                    · {SCAN_STATUS_LABEL[scan.status]}
                </span>
            </span>
            <span
                className="text-text-tertiary text-xs"
                title={scan.error ?? undefined}>
                {scan.status === "failed" && scan.error
                    ? scan.error
                    : [
                          analysisLabel(scan),
                          formatScanSpend(scan),
                          formatScanCoverage(scan.coverage),
                          scan.analyses?.includes("code") !== false &&
                              formatScanOutcome(scan.outcome),
                          scan.includeLinkedRepositories &&
                              `Linked repositories${scan.contractReport?.partial ? " (partial coverage)" : ""}`,
                      ]
                          .filter(Boolean)
                          .join(" · ")}
            </span>
        </span>
        <span className="flex flex-col items-end gap-1">
            <span className="text-text-tertiary text-xs whitespace-nowrap">
                {formatDistanceToNow(
                    new Date(scan.startedAt ?? scan.createdAt),
                    { addSuffix: true },
                )}
            </span>
            <CancelScanButton scan={scan} size="xs" />
        </span>
        <NotExaminedAreas scan={scan} />
        <ClassCoverage scan={scan} />
        <RefutedFindings scan={scan} />
        <InstructionReview scan={scan} />
        {showReport &&
            scan.contextProfile &&
            ["completed", "stopped_by_budget", "failed"].includes(
                scan.status,
            ) && (
                <div className="col-span-full min-w-0 text-sm">
                    <ScanReport scan={scan} view="overview" compact />
                </div>
            )}
    </li>
);
