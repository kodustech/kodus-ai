"use client";

import { Button } from "@components/ui/button";
import { repositoryChecks } from "@libs/security-scan/domain/repository-checks";
import type { IssueListItem } from "@services/issues/types";
import type { SecurityScan } from "@services/security-scans/types";
import { ArrowLeftIcon } from "lucide-react";

import { CloudAccounts } from "./cloud-accounts";
import { LinkedServices } from "./linked-services";
import { OutcomeSummary } from "./outcome-summary";
import { repositoryKey } from "./repository-filter";
import { RepositoryReports } from "./repository-reports";
import { ScanHistory } from "./scan-history";
import { ScanStatusBanner } from "./scan-status-banner";
import { SecurityOverview } from "./security-overview";
import { SecurityReportButton } from "./security-report-dialog";
import { useQueueComparison } from "./security-rows";

/** The areas with a report of their own, by the `?view=` that opens each. */
export const COVERAGE_AREAS = {
    dependencies: { area: "supply", title: "Dependencies" },
    infrastructure: { area: "infrastructure", title: "Infrastructure" },
    cloud: { area: "cloud", title: "Cloud" },
} as const;
export type CoverageArea = keyof typeof COVERAGE_AREAS;

/**
 * The Coverage tab: what the scans read, what they did not, and what became
 * of earlier findings. An area opens its whole report in place.
 */
export function SecurityCoverage({
    scans,
    allScans,
    findings,
    repository,
    area,
    focus,
    navigate,
}: {
    scans: SecurityScan[];
    /** Every repository's: a service link names the other side. */
    allScans: SecurityScan[];
    findings: IssueListItem[];
    /** The picked repository's key; empty for all. */
    repository: string;
    area?: CoverageArea;
    /** The row of the area's report a link opened. */
    focus?: string;
    navigate: (view: string, tier?: null, item?: string) => void;
}) {
    if (area) {
        const { area: view, title } = COVERAGE_AREAS[area];
        return (
            <>
                <div className="flex items-center gap-2">
                    <Button
                        type="button"
                        size="icon-sm"
                        variant="cancel"
                        aria-label="Back to coverage"
                        onClick={() => navigate("coverage")}>
                        <ArrowLeftIcon />
                    </Button>
                    <h2 className="text-base font-semibold">{title}</h2>
                </div>
                {area === "cloud" ? (
                    <CloudAccounts scans={scans} focus={focus} />
                ) : (
                    <RepositoryReports
                        key={area}
                        scans={scans}
                        view={view as "supply" | "infrastructure"}
                        focus={focus}
                    />
                )}
            </>
        );
    }

    return (
        <>
            {/* Why it ended early, and where the next one starts: the rows
                below say the rest. */}
            {repository &&
                ["failed", "stopped_by_budget"].includes(
                    scans[0]?.status ?? "",
                ) && <ScanStatusBanner scans={scans} filtered />}
            {(repository ||
                new Set(scans.map((s) => repositoryKey(s.repository))).size ===
                    1) && (
                <SecurityReportButton scans={scans} findings={findings} />
            )}
            <SecurityOverview
                scans={scans}
                repository={repository}
                navigate={navigate}
            />
            <EarlierFindings
                scans={scans}
                findings={findings}
                navigate={navigate}
            />
            <LinkedServices scans={allScans} selection={repository} />
            <ScanHistory scans={scans} />
        </>
    );
}

function EarlierFindings({
    scans,
    findings,
    navigate,
}: {
    scans: SecurityScan[];
    findings: IssueListItem[];
    navigate: (view: string, tier?: null, item?: string) => void;
}) {
    const { comparison, latest, earlierScan } = useQueueComparison(scans);
    const notCompared = comparison?.notCompared ?? [];
    return (
        <>
            <OutcomeSummary
                scans={scans}
                findings={findings}
                alsoFixed={comparison?.fixed ?? []}
                checkTitles={
                    latest
                        ? new Map(
                              repositoryChecks(latest.sources as never).map(
                                  (c) => [c.key, c.title],
                              ),
                          )
                        : undefined
                }
                navigate={navigate}
            />
            {notCompared.length > 0 && earlierScan && (
                <p className="text-text-secondary text-xs">
                    Not compared with the scan of{" "}
                    {new Date(earlierScan.createdAt).toLocaleDateString(
                        undefined,
                        { month: "short", day: "numeric" },
                    )}
                    : {notCompared.join(", ")}.
                </p>
            )}
        </>
    );
}
