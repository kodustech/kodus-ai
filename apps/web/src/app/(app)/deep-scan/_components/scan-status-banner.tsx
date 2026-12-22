"use client";

import {
    useEffect,
    useState,
    type PropsWithChildren,
    type ReactNode,
} from "react";
import { signInText } from "@services/security-scans/cloud-sign-in";
import {
    coverageSummaryLines,
    forecastOneLine,
} from "@services/security-scans/plan-forecast";
import {
    accountState,
    codeCoverageText,
    codeReadGap,
    coverageHeadline,
} from "@services/security-scans/read-gaps";
import {
    analysisLabel,
    isSecurityScanActive,
    type SecurityScan,
} from "@services/security-scans/types";
import { formatDistance, formatDistanceToNow } from "date-fns";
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
import { RerunCloudAccount } from "./rerun-cloud-account";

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
    /** `scans` holds one repository's scans only. */
    filtered?: boolean;
}) => {
    const running = scans.filter(isSecurityScanActive);
    const last = scans[0];

    if (!last && filtered) {
        return (
            <Banner tone="neutral" icon={<ShieldIcon />}>
                <p className="text-text-primary text-sm font-medium">
                    No scan of this repository yet
                </p>
                <p className="text-text-secondary text-sm">
                    Run a deep scan to look for vulnerabilities in it.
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
            <Banner tone="info" icon={<ScanRadar />}>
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
    const ended = ["completed", "stopped_by_budget", "failed"].includes(
        last.status,
    );
    const failedAreas = ended ? (last.coverage?.unitsFailed ?? 0) : 0;
    // A scan that read only part of the code is not a clean pass, whatever
    // its status: the headline says how much was read.
    const readGap = ended && codeReadGap(last.coverage);
    const readHeadline =
        last.status === "completed" ? coverageHeadline(last) : undefined;
    // A scan the limit stopped says how far it read in its own lines.
    const stoppedLines = last.status === "stopped_by_budget" && !!last.coverage;
    // What the plan itself could not hold: a clean pass over the rest is
    // still not full coverage.
    const planGaps =
        last.coverage && ended
            ? [
                  last.coverage?.filesBeyondPlan && !stoppedLines
                      ? `${last.coverage.filesBeyondPlan} ${last.coverage.filesBeyondPlan === 1 ? "file" : "files"} past the plan's limit not read`
                      : "",
                  last.coverage?.mapFailedLanguages?.length
                      ? `could not map ${last.coverage.mapFailedLanguages.join(", ")} files`
                      : "",
              ].filter(Boolean)
            : [];
    // A scan the limit stopped: how far it read comes first, in files, and
    // the files the plan never held are shown beside it.
    const coverageLines =
        last.status === "stopped_by_budget" && last.coverage
            ? coverageSummaryLines(
                  last.coverage,
                  last.budget?.maxUsd,
                  last.status,
              )
            : [];
    const partial = failedAreas > 0 || planGaps.length > 0 || readGap;
    const tone =
        last.status === "failed"
            ? "danger"
            : last.status === "cancelled"
              ? "neutral"
              : last.status === "stopped_by_budget" || partial
                ? "warning"
                : "success";
    const icon =
        last.status === "failed" ? (
            <ShieldXIcon />
        ) : last.status === "cancelled" ? (
            <ShieldIcon />
        ) : last.status === "stopped_by_budget" || partial ? (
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
                : readHeadline
                  ? `${last.repository.fullName}: ${readHeadline} ${ago(last.finishedAt ?? last.updatedAt)}`
                  : `${last.repository.fullName} was scanned ${ago(last.finishedAt ?? last.updatedAt)}`;
    const detail =
        last.status === "failed"
            ? [last.error, ...planGaps].filter(Boolean).join(" · ")
            : last.status === "cancelled"
              ? undefined
              : [
                    last.analyses?.includes("code") !== false &&
                        formatScanOutcome(last.outcome),
                    analysisLabel(last),
                    formatScanSpend(last),
                    last.status !== "completed" &&
                        !coverageLines.length &&
                        codeCoverageText(last.status, last.coverage),
                    failedAreas > 0
                        ? `${failedAreas} ${failedAreas === 1 ? "file was" : "files were"} not read to the end; run it again to retry`
                        : "",
                    ...planGaps,
                ]
                    .filter(Boolean)
                    .join(" · ");

    return (
        <Banner tone={tone} icon={icon}>
            <p className="text-text-primary text-sm font-medium wrap-anywhere">
                {headline}
            </p>
            {coverageLines.map((line, i) => (
                <p
                    key={line}
                    className={cn(
                        "text-sm",
                        i === 0 ? "text-text-primary" : "text-text-secondary",
                    )}>
                    {line}
                </p>
            ))}
            {detail && <ClampedText text={detail} />}
        </Banner>
    );
};

/** Long values wrap and stop at three lines; the whole text is one click or hover away. */
const ClampedText = ({ text }: { text: string }) => {
    const [open, setOpen] = useState(false);
    const long = text.length > 160;

    return (
        <>
            <p
                title={text}
                className={cn(
                    "text-text-secondary min-w-0 text-sm wrap-anywhere",
                    !open && "line-clamp-3",
                )}>
                {text}
            </p>
            {long && (
                <button
                    type="button"
                    aria-expanded={open}
                    className="text-primary-light text-xs font-medium hover:underline"
                    onClick={() => setOpen((v) => !v)}>
                    {open ? "Show less" : "Show more"}
                </button>
            )}
        </>
    );
};

const RunningScan = ({ scan }: { scan: SecurityScan }) => {
    const total = scan.coverage?.unitsTotal ?? 0;
    const done =
        (scan.coverage?.unitsDone ?? 0) + (scan.coverage?.unitsFailed ?? 0);
    // A file ends only after all its checks, and the first take minutes:
    // the checks done so far say the scan is moving.
    const forecast = scan.coverage?.forecast;
    const checks = Math.min(
        forecast?.refinedAfter ?? 0,
        forecast?.lensRuns ?? 0,
    );
    const progress = Math.max(
        total ? done / total : 0,
        forecast?.lensRuns ? checks / forecast.lensRuns : 0,
    );
    // The scan's data may not change for minutes: the elapsed time still does.
    // The time is a value the text is made from: the React compiler keeps a
    // text whose inputs did not change, whatever else renders again.
    const [now, setNow] = useState(() => Date.now());
    useEffect(() => {
        const timer = setInterval(() => setNow(Date.now()), 30_000);
        return () => clearInterval(timer);
    }, []);

    return (
        <li className="flex items-start gap-3 py-2 first:pt-0 last:pb-0">
            <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                    <p className="text-text-primary text-sm font-medium wrap-anywhere">
                        {/* Queued again between two jobs: already started. */}
                        {scan.status === "queued" && !scan.startedAt
                            ? `Starting a scan of ${scan.repository.fullName}`
                            : `Scanning ${scan.repository.fullName}`}
                    </p>
                    <span className="text-text-secondary text-xs">
                        {[
                            scan.analyses?.includes("code") === false
                                ? "Analyzing inventory"
                                : total
                                  ? `${done} of ${total} ${total === 1 ? "file" : "files"} finished${
                                        !done && checks
                                            ? `, at least ${checks} of ${forecast!.lensRuns} checks done`
                                            : ""
                                    }`
                                  : "mapping the repository",
                            analysisLabel(scan),
                            formatScanSpend(scan),
                            scan.analyses?.includes("code") !== false &&
                                formatScanOutcome(scan.outcome),
                            `started ${formatDistance(
                                new Date(scan.startedAt ?? scan.createdAt),
                                now,
                                { addSuffix: true },
                            )}`,
                        ]
                            .filter(Boolean)
                            .join(" · ")}
                    </span>
                </div>
                <ScanProgressBar
                    percent={
                        total
                            ? Math.min(100, Math.round(progress * 100))
                            : undefined
                    }
                />
                {scan.coverage?.forecast && total > 0 && (
                    <p className="text-text-tertiary mt-1.5 text-xs">
                        {forecastOneLine(
                            scan.coverage.forecast,
                            scan.budget?.maxUsd,
                        )}
                    </p>
                )}
                <FailedAccounts scan={scan} />
            </div>
            <CancelScanButton scan={scan} />
        </li>
    );
};

/**
 * The cloud accounts the read has already given up on, from the moment it
 * records them: the cause is known long before the scan ends.
 */
const FailedAccounts = ({ scan }: { scan: SecurityScan }) => {
    const failed = (scan.cloudProgress ?? []).filter(
        (a) => accountState(a) === "failed",
    );
    if (!failed.length) return null;

    return (
        <ul aria-label="Cloud accounts not read" className="mt-2 space-y-2">
            {failed.map((a) => (
                <li
                    key={a.connectionId}
                    className="text-warning min-w-0 text-xs wrap-anywhere">
                    {a.name} was not read:{" "}
                    {signInText(a.cause ?? "unknown", a.error, a.stage)}
                    <RerunCloudAccount
                        scan={scan}
                        connectionId={a.connectionId}
                    />
                </li>
            ))}
        </ul>
    );
};

const ScanRadar = () => (
    <span
        aria-hidden="true"
        className="border-info/40 bg-info/5 relative block size-10 rounded-full border sm:size-12">
        <span className="border-info/30 absolute inset-[16%] rounded-full border" />
        <span className="border-info/30 absolute inset-[32%] rounded-full border" />
        <span className="bg-info/20 absolute inset-x-0 top-1/2 h-px" />
        <span className="bg-info/20 absolute inset-y-0 left-1/2 w-px" />
        <span
            className="absolute inset-0 rounded-full motion-safe:animate-[spin_3s_linear_infinite]"
            style={{
                background:
                    "conic-gradient(from 0deg, transparent 72%, color-mix(in srgb, currentColor 45%, transparent) 100%)",
            }}>
            <span className="bg-info absolute bottom-1/2 left-1/2 h-1/2 w-px" />
        </span>
        <span className="absolute inset-[46%] rounded-full bg-current shadow-[0_0_6px_currentColor]" />
        <span className="absolute top-[26%] left-[68%] size-1 rounded-full bg-current shadow-[0_0_5px_currentColor]" />
        <span className="absolute top-[62%] left-[21%] size-1 rounded-full bg-current opacity-60" />
    </span>
);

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
const ScanProgressBar = ({ percent }: { percent?: number }) => (
    <div
        role="progressbar"
        aria-label="Scan progress"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent}
        className="bg-card-lv3 mt-2.5 h-1 w-full overflow-hidden rounded-full">
        <div
            className={cn(
                "bg-info h-full rounded-full duration-500 motion-safe:transition-[width]",
                percent === undefined && "opacity-40 motion-safe:animate-pulse",
            )}
            style={{ width: `${percent ?? 100}%` }}
        />
    </div>
);
