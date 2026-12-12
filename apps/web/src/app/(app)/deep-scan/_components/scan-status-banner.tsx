"use client";

import type { PropsWithChildren, ReactNode } from "react";
import {
    analysisLabel,
    isSecurityScanActive,
    type SecurityScan,
} from "@services/security-scans/types";
import { formatDistanceToNow } from "date-fns";
import {
    ShieldAlertIcon,
    ShieldCheckIcon,
    ShieldIcon,
    ShieldXIcon,
} from "lucide-react";
import { cn } from "src/core/utils/components";

import {
    formatScanOutcome,
    formatScanSpend,
} from "../../issues/_components/security-scan/format";
import { CancelScanButton } from "./cancel-scan-button";

const ago = (iso?: string) =>
    iso ? formatDistanceToNow(new Date(iso), { addSuffix: true }) : "";

/**
 * Where the scanning stands: every scan running now, one line each with its
 * repository and progress, or the last one and what it found. Above
 * everything else, so a team sees at a glance whether its repositories were
 * looked at recently.
 */
export const ScanStatusBanner = ({
    scans,
    filtered = false,
}: {
    scans: SecurityScan[];
    /** `scans` holds one repository's share of the recent scans only. */
    filtered?: boolean;
}) => {
    const running = scans.filter(isSecurityScanActive);
    const last = scans[0];

    // The list holds the most recent scans only: an older scan of this
    // repository may exist, so it is not "never scanned".
    if (!last && filtered) {
        return (
            <Banner tone="neutral" icon={<ShieldIcon />}>
                <p className="text-text-primary text-sm font-medium">
                    No recent scan of this repository
                </p>
                <p className="text-text-secondary text-sm">
                    Its findings are listed below. Run a deep scan to look at it
                    again.
                </p>
            </Banner>
        );
    }

    if (!last) {
        return (
            <Banner tone="neutral" icon={<ShieldIcon />}>
                <p className="text-text-primary text-sm font-medium">
                    No repository scanned yet
                </p>
                <p className="text-text-secondary text-sm">
                    Run a deep scan to find vulnerabilities in a
                    repository&apos;s default branch. Findings are listed below
                    as the scan stores them.
                </p>
            </Banner>
        );
    }

    if (running.length > 0) {
        return (
            <Banner tone="info" icon={<ShieldIcon />}>
                {running.length > 1 && (
                    <p className="text-text-primary mb-1 text-sm font-medium">
                        {running.length} scans running
                    </p>
                )}
                <ul className="divide-info/15 flex flex-col divide-y">
                    {running.map((scan) => (
                        <RunningScan key={scan.uuid} scan={scan} />
                    ))}
                </ul>
            </Banner>
        );
    }

    // Completed, but areas failed (a provider refused a lens): not a clean
    // pass, and running it again retries them.
    const failedAreas =
        last.status === "completed" ? (last.coverage?.unitsFailed ?? 0) : 0;
    const tone =
        last.status === "failed"
            ? "danger"
            : last.status === "cancelled"
              ? "neutral"
              : last.status === "stopped_by_budget" || failedAreas > 0
                ? "warning"
                : "success";
    const icon =
        last.status === "failed" ? (
            <ShieldXIcon />
        ) : last.status === "cancelled" ? (
            <ShieldIcon />
        ) : last.status === "stopped_by_budget" || failedAreas > 0 ? (
            <ShieldAlertIcon />
        ) : (
            <ShieldCheckIcon />
        );
    const headline =
        last.status === "failed"
            ? `The last scan of ${last.repository.fullName} failed`
            : last.status === "cancelled"
              ? `The last scan of ${last.repository.fullName} was cancelled`
              : last.status === "stopped_by_budget"
                ? `The last scan of ${last.repository.fullName} stopped at its spend limit`
                : `${last.repository.fullName} was scanned ${ago(last.finishedAt ?? last.updatedAt)}`;
    const detail =
        last.status === "failed"
            ? last.error
            : last.status === "cancelled"
              ? undefined
              : [
                    last.analyses?.includes("code") !== false &&
                        formatScanOutcome(last.outcome),
                    analysisLabel(last),
                    last.analyses?.includes("code") !== false &&
                        formatScanSpend(last),
                    last.status === "stopped_by_budget" &&
                    last.coverage?.unitsSkippedByBudget
                        ? `${last.coverage.unitsSkippedByBudget} areas not reached; run it again to continue`
                        : "",
                    failedAreas > 0
                        ? `${failedAreas} ${failedAreas === 1 ? "area" : "areas"} failed; run it again to retry`
                        : "",
                ]
                    .filter(Boolean)
                    .join(" · ");

    return (
        <Banner tone={tone} icon={icon}>
            <p className="text-text-primary text-sm font-medium">{headline}</p>
            {detail && (
                <p className="text-text-secondary line-clamp-1 text-sm">
                    {detail}
                </p>
            )}
        </Banner>
    );
};

const RunningScan = ({ scan }: { scan: SecurityScan }) => {
    const total = scan.coverage?.unitsTotal ?? 0;
    const done =
        (scan.coverage?.unitsDone ?? 0) + (scan.coverage?.unitsFailed ?? 0);

    return (
        <li className="flex items-start gap-3 py-2 first:pt-0 last:pb-0">
            <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                    <p className="text-text-primary text-sm font-medium">
                        {/* Queued again between two jobs: already started. */}
                        {scan.status === "queued" && !scan.startedAt
                            ? `Starting a scan of ${scan.repository.fullName}`
                            : `Scanning ${scan.repository.fullName}`}
                    </p>
                    <span className="text-text-secondary text-xs">
                        {[
                            scan.analyses?.includes("code") === false
                                ? "Collecting inventory"
                                : total
                                  ? `${done} of ${total} areas`
                                  : "mapping the repository",
                            analysisLabel(scan),
                            scan.analyses?.includes("code") !== false &&
                                formatScanSpend(scan),
                            scan.analyses?.includes("code") !== false &&
                                formatScanOutcome(scan.outcome),
                            `started ${ago(scan.startedAt ?? scan.createdAt)}`,
                        ]
                            .filter(Boolean)
                            .join(" · ")}
                    </span>
                </div>
                <ScanProgressBar
                    percent={total ? Math.round((done / total) * 100) : 0}
                />
            </div>
            <CancelScanButton scan={scan} />
        </li>
    );
};

const toneClassnames = {
    neutral: "border-card-lv3/60 [--tone:var(--color-text-secondary)]",
    info: "border-info/30 bg-info/5 [--tone:var(--color-info)]",
    success: "border-success/30 bg-success/5 [--tone:var(--color-success)]",
    warning: "border-warning/30 bg-warning/5 [--tone:var(--color-warning)]",
    danger: "border-danger/30 bg-danger/5 [--tone:var(--color-danger)]",
} as const;

const Banner = ({
    tone,
    icon,
    children,
}: PropsWithChildren<{
    tone: keyof typeof toneClassnames;
    icon: ReactNode;
}>) => (
    <div
        className={cn(
            "bg-card-lv1 flex items-start gap-3 rounded-xl border px-4 py-3.5",
            toneClassnames[tone],
        )}>
        <span className="mt-0.5 shrink-0 text-(--tone) [&_svg]:size-5">
            {icon}
        </span>
        <div className="min-w-0 flex-1">{children}</div>
    </div>
);

/** Thin and calm: the scan runs for minutes, the bar only says how far. */
const ScanProgressBar = ({ percent }: { percent: number }) => (
    <div
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent}
        className="bg-card-lv3 mt-2.5 h-1 w-full max-w-md overflow-hidden rounded-full">
        <div
            className="bg-info h-full rounded-full transition-[width] duration-500"
            style={{ width: `${Math.max(percent, 2)}%` }}
        />
    </div>
);
