"use client";

import { useState, type ReactNode } from "react";
import {
    Sheet,
    SheetContent,
    SheetDescription,
    SheetHeader,
    SheetTitle,
} from "@components/ui/sheet";
import { getSecurityScan } from "@services/security-scans/fetch";
import { codeReadGap } from "@services/security-scans/read-gaps";
import {
    analysisLabel,
    type SecurityScan,
    type SecurityScanStatus,
} from "@services/security-scans/types";
import { useQuery } from "@tanstack/react-query";
import { formatDistanceToNow } from "date-fns";
import {
    CheckCircle2Icon,
    ChevronRightIcon,
    CircleAlertIcon,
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
import { PanelClose } from "../../issues/_components/security-scan/panel";
import { ScanReport } from "./application-context";
import { CancelScanButton } from "./cancel-scan-button";
import { ClassCoverage } from "./class-coverage";
import { DependencyAdvisories } from "./dependency-advisories";
import { InstructionReview } from "./instruction-review";
import { NotExaminedAreas } from "./not-examined-areas";
import { RefutedFindings } from "./refuted-findings";
import { repositoryKey } from "./repository-filter";

const STATUS_ICON: Record<SecurityScanStatus, ReactNode> = {
    queued: <CircleDashedIcon className="text-info" />,
    running: <LoaderCircleIcon className="text-info animate-spin" />,
    completed: <CheckCircle2Icon className="text-success" />,
    stopped_by_budget: <CircleSlashIcon className="text-warning" />,
    failed: <XCircleIcon className="text-danger" />,
    cancelled: <CircleSlashIcon className="text-text-tertiary" />,
};

const ENDED: SecurityScanStatus[] = [
    "completed",
    "stopped_by_budget",
    "failed",
];

export function ScanHistory({ scans }: { scans: SecurityScan[] }) {
    const severalRepositories =
        new Set(scans.map((s) => repositoryKey(s.repository))).size > 1;
    return (
        <section className="flex flex-col gap-3">
            <h2 className="text-base font-semibold">Recent scans</h2>
            {scans.length ? (
                <ul className="divide-card-lv3/60 border-card-lv3/60 bg-card-lv1 divide-y rounded-xl border">
                    {scans.map((scan) => (
                        <ScanRow
                            key={scan.uuid}
                            scan={scan}
                            showRepository={severalRepositories}
                        />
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
            <SheetContent className="w-full gap-0 py-0 md:max-w-xl">
                <SheetHeader className="border-card-lv3/60 flex-row items-center justify-between border-b py-2 pr-3 pl-6">
                    <SheetTitle>Scan details</SheetTitle>
                    <SheetDescription className="sr-only">
                        Status, coverage and usage for this scan.
                    </SheetDescription>
                    <PanelClose />
                </SheetHeader>

                <ul className="divide-card-lv3/60 min-h-0 flex-1 divide-y overflow-y-auto">
                    {linked.data ? (
                        <>
                            <ScanRow
                                key={scanId}
                                scan={linked.data}
                                showReport={false}
                                open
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

/** A completed scan that read only part of the code is not a clean one. */
const partlyRead = (scan: SecurityScan) =>
    scan.status === "completed" &&
    scan.analyses?.includes("code") !== false &&
    !!codeReadGap(scan.coverage);

const ScanRow = ({
    scan,
    showReport = true,
    showRepository = true,
    open = false,
}: {
    scan: SecurityScan;
    showReport?: boolean;
    /** Off when every row is of the same repository. */
    showRepository?: boolean;
    /** Shows the details from the start: the row is all there is to see. */
    open?: boolean;
}) => {
    const [shown, setShown] = useState(open);
    return (
        <li className="grid grid-cols-[auto_minmax(0,1fr)] items-start gap-x-3 gap-y-1 px-4 py-3 sm:grid-cols-[auto_minmax(0,1fr)_auto] sm:px-6">
            <span
                className="mt-0.5 [&_svg]:size-4"
                aria-label={
                    partlyRead(scan)
                        ? "Completed, partly read"
                        : SCAN_STATUS_LABEL[scan.status]
                }>
                {partlyRead(scan) ? (
                    <CircleAlertIcon className="text-warning" />
                ) : (
                    STATUS_ICON[scan.status]
                )}
            </span>
            <span className="flex min-w-0 flex-col gap-0.5">
                <span className="text-text-primary text-sm wrap-anywhere">
                    {showRepository && `${scan.repository.fullName} · `}
                    {SCAN_STATUS_LABEL[scan.status]}
                    {partlyRead(scan) && ", code partly read"}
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
            <span className="col-start-2 flex flex-col items-start gap-1 sm:col-start-3 sm:items-end">
                <span className="text-text-tertiary text-xs whitespace-nowrap">
                    {formatDistanceToNow(
                        new Date(scan.startedAt ?? scan.createdAt),
                        { addSuffix: true },
                    )}
                </span>
                <CancelScanButton scan={scan} size="xs" />
            </span>
            {(ENDED.includes(scan.status) || scan.instructionReview) && (
                <details
                    className="group/scan col-span-full min-w-0 pl-7"
                    open={shown}
                    onToggle={(e) => {
                        if (e.target === e.currentTarget)
                            setShown(e.currentTarget.open);
                    }}>
                    <summary className="text-text-secondary hover:text-text-primary focus-visible:ring-ring flex w-fit cursor-pointer list-none items-center gap-1 rounded py-1 text-xs font-medium focus-visible:ring-2 [&::-webkit-details-marker]:hidden">
                        <ChevronRightIcon
                            aria-hidden
                            className="size-3.5 transition-transform group-open/scan:rotate-90 motion-reduce:transition-none"
                        />
                        Details
                    </summary>
                    <div className="flex flex-col gap-3 pt-2">
                        <NotExaminedAreas scan={scan} />
                        <ClassCoverage scan={scan} />
                        <RefutedFindings scan={scan} />
                        <InstructionReview scan={scan} />
                        {shown &&
                            showReport &&
                            scan.contextProfile &&
                            ENDED.includes(scan.status) && (
                                <ScanReport
                                    scan={scan}
                                    view="overview"
                                    compact
                                />
                            )}
                    </div>
                </details>
            )}
        </li>
    );
};
