"use client";

import { useState } from "react";
import { ErrorCard } from "@components/ui/error-card";
import { Skeleton } from "@components/ui/skeleton";
import { READ_GAP_AREAS } from "@services/security-scans/read-gaps";
import { securityScanReportQuery } from "@services/security-scans/report-query";
import type { SecurityScan } from "@services/security-scans/types";
import { useQuery } from "@tanstack/react-query";
import { formatDistanceToNowStrict } from "date-fns";
import { ChevronDown } from "lucide-react";

import {
    ApplicationResults,
    latestReports,
    ScanReport,
} from "./application-context";
import { DependencyDetails } from "./dependency-details";
import { InfrastructureDetails } from "./infrastructure-details";

/** The areas read from a repository that have a page of their own. */
type RepositoryArea = "supply" | "infrastructure";

/** One area's page: one card per repository, its newest scan. */
export function RepositoryReports({
    scans,
    view,
    focus,
}: {
    scans: SecurityScan[];
    view: RepositoryArea;
    /** The package or the check a link opened. */
    focus?: string;
}) {
    const reports = latestReports(scans, view);
    // The empty state every report shares.
    if (!reports.length) return <ApplicationResults scans={[]} view={view} />;
    return (
        <div className="space-y-3">
            {reports.map((scan) => (
                <RepositoryCard
                    key={scan.uuid}
                    scan={scan}
                    view={view}
                    focus={focus}
                    initiallyOpen={reports.length === 1}
                />
            ))}
        </div>
    );
}

/** What a closed card must not hide: the list below it is not a clean one. */
function closedNote(scan: SecurityScan, view: RepositoryArea) {
    if (scan.status === "failed") return "The scan failed";
    if (scan.status === "stopped_by_budget")
        return "The scan stopped at its spending limit";
    const gaps = scan.readGaps ?? [];
    if (view === "infrastructure")
        return gaps.some((g) => READ_GAP_AREAS[g]?.includes(view))
            ? "Partly checked"
            : undefined;
    if (
        gaps.includes("alerts-off") ||
        gaps.includes("advisories") ||
        gaps.includes("no-lockfile")
    )
        return "Not checked for vulnerabilities";
    if (gaps.includes("packages") || gaps.includes("files"))
        return "Partly checked";
    return undefined;
}

function RepositoryCard({
    scan,
    view,
    focus,
    initiallyOpen,
}: {
    scan: SecurityScan;
    view: RepositoryArea;
    focus?: string;
    initiallyOpen: boolean;
}) {
    const [open, setOpen] = useState(initiallyOpen);
    const detail = useQuery({
        ...securityScanReportQuery(scan.uuid),
        enabled: open,
    });
    const report = detail.data?.applicationReport;
    const Details =
        view === "supply" ? DependencyDetails : InfrastructureDetails;
    const revision = report?.sources[0]?.repository.revision;
    const note = closedNote(scan, view);
    return (
        <details
            open={open}
            onToggle={(e) => setOpen(e.currentTarget.open)}
            className="group/card bg-card-lv1 border-card-lv3/60 rounded-xl border text-sm">
            <summary className="flex cursor-pointer list-none flex-wrap items-center gap-x-3 gap-y-1 px-5 py-4 [&::-webkit-details-marker]:hidden">
                <div className="min-w-0 flex-1">
                    <h3 className="text-base font-semibold wrap-anywhere">
                        {scan.repository.fullName}
                    </h3>
                    <p className="text-text-secondary text-xs">
                        Read by the deep scan{" "}
                        {formatDistanceToNowStrict(new Date(scan.createdAt), {
                            addSuffix: true,
                        })}
                        {revision ? ` · commit ${revision.slice(0, 8)}` : ""}
                    </p>
                </div>
                {note && !open && (
                    <span className="text-warning text-xs">{note}</span>
                )}
                <ChevronDown
                    aria-hidden
                    className="text-text-secondary size-4 shrink-0 transition-transform group-open/card:rotate-180 motion-reduce:transition-none"
                />
            </summary>
            {open && (
                <div className="space-y-5 px-5 pb-5">
                    {(scan.status === "failed" ||
                        scan.status === "stopped_by_budget") && (
                        <p className="text-warning text-xs">{note}.</p>
                    )}
                    {detail.isPending ? (
                        <div role="status" aria-label="Loading report">
                            <Skeleton className="h-32 rounded-xl" />
                        </div>
                    ) : detail.isError ? (
                        <ErrorCard
                            role="alert"
                            message="We couldn’t load this report."
                            onRetry={() => void detail.refetch()}
                        />
                    ) : report ? (
                        <>
                            <Details
                                scan={scan}
                                report={report}
                                focus={focus}
                            />
                            <div className="border-card-lv3/60 overflow-hidden rounded-xl border">
                                <ScanReport scan={scan} view={view} folded />
                            </div>
                        </>
                    ) : (
                        <p role="status" className="text-text-secondary">
                            No report available for this scan or your current
                            permissions.
                        </p>
                    )}
                </div>
            )}
        </details>
    );
}
