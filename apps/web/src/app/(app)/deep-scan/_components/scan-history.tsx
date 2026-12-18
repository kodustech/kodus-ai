"use client";

import { useState, type ReactNode } from "react";
import { Button } from "@components/ui/button";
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
    HistoryIcon,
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
import { CancelScanButton } from "./cancel-scan-button";
import { DependencyAdvisories } from "./dependency-advisories";
import { InstructionReview } from "./instruction-review";
import { NotExaminedAreas } from "./not-examined-areas";
import { RefutedFindings } from "./refuted-findings";

const STATUS_ICON: Record<SecurityScanStatus, ReactNode> = {
    queued: <CircleDashedIcon className="text-info" />,
    running: <LoaderCircleIcon className="text-info animate-spin" />,
    completed: <CheckCircle2Icon className="text-success" />,
    stopped_by_budget: <CircleSlashIcon className="text-warning" />,
    failed: <XCircleIcon className="text-danger" />,
    cancelled: <CircleSlashIcon className="text-text-tertiary" />,
};

/**
 * Every scan, newest first, one line each: what was scanned and how it ended,
 * then what it spent, covered and found. Opened from the header in a side
 * panel: the status banner already says what the latest one did.
 */
export const ScanHistoryButton = ({ scans }: { scans: SecurityScan[] }) => {
    const [open, setOpen] = useState(false);
    const [scanId, setScanId] = useQueryState("scan");
    const linked = useQuery({
        queryKey: ["deep-scan-history", scanId],
        enabled: !!scanId && /^[a-f0-9]{24}$/i.test(scanId),
        queryFn: () => getSecurityScan(scanId!),
        retry: false,
        gcTime: 0,
    });
    if (!scans.length && !scanId) return null;

    return (
        <>
            <Button
                size="sm"
                variant="helper"
                leftIcon={<HistoryIcon />}
                onClick={() => setOpen(true)}>
                Scan history
                <span className="text-text-tertiary tabular-nums">
                    {scans.length}
                </span>
            </Button>

            <Sheet
                open={open || !!scanId}
                onOpenChange={(next) => {
                    setOpen(next);
                    if (!next && scanId) setScanId(null);
                }}>
                <SheetContent className="w-full gap-0 py-0 sm:max-w-lg">
                    <SheetHeader className="border-card-lv3/60 border-b px-6 pt-5 pb-4">
                        <SheetTitle>Scan history</SheetTitle>
                        <SheetDescription>
                            {scanId
                                ? "The requested scan appears first, followed by recent scans."
                                : "Recent scans for repositories you can access, newest first."}
                        </SheetDescription>
                    </SheetHeader>

                    <ul className="divide-card-lv3/60 min-h-0 flex-1 divide-y overflow-y-auto">
                        {scanId &&
                            (linked.data ? (
                                <>
                                    <ScanRow key={scanId} scan={linked.data} />
                                    {linked.data.applicationReport?.monitoring
                                        ?.enabled && (
                                        <li className="p-3">
                                            <DependencyAdvisories
                                                scan={linked.data}
                                                initial={
                                                    linked.data
                                                        .applicationReport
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
                            ))}
                        {scans
                            .filter((scan) => scan.uuid !== scanId)
                            .map((scan) => (
                                <ScanRow key={scan.uuid} scan={scan} />
                            ))}
                    </ul>
                </SheetContent>
            </Sheet>
        </>
    );
};

const ScanRow = ({ scan }: { scan: SecurityScan }) => (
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
                          scan.contractReport &&
                              `${scan.contractReport.findings.length} linked contract findings${scan.contractReport.partial ? " (partial coverage)" : ""}`,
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
        <RefutedFindings scan={scan} />
        <InstructionReview scan={scan} />
    </li>
);
