"use client";

import { usePermission } from "@services/permissions/hooks";
import { Action, ResourceType } from "@services/permissions/types";
import { getSecurityScan } from "@services/security-scans/fetch";
import {
    READ_GAP_AREAS,
    READ_GAP_TEXT,
} from "@services/security-scans/read-gaps";
import {
    isSecurityScanActive,
    type Analysis,
    type SecurityScan,
} from "@services/security-scans/types";
import { useQuery } from "@tanstack/react-query";
import { formatDistanceToNow } from "date-fns";
import { Boxes, ChevronRight, Cloud, Layers3, ShieldCheck } from "lucide-react";

import { SCAN_STATUS_LABEL } from "../../issues/_components/security-scan/format";
import { CloudAccountRows } from "./cloud-account-rows";

const areas = [
    ["code", "Code security", ShieldCheck, "findings"],
    ["supply", "Dependencies", Boxes, "dependencies"],
    ["infrastructure", "Infrastructure as code", Layers3, "infrastructure"],
    ["cloud", "Cloud environments", Cloud, "cloud"],
] as const;

function includesArea(scan: SecurityScan, area: Analysis) {
    if (scan.analyses) return scan.analyses.includes(area);
    return (
        area === "code" ||
        (!!scan.contextProfile &&
            (area !== "cloud" || scan.contextProfile !== "repository"))
    );
}

/**
 * What this area's run could not read, in a developer's words. The list
 * leaves the report out, so this reads the gaps stored beside it.
 */
function gapsFor(scan: SecurityScan, area: Analysis) {
    if (area === "code") return [];
    return (scan.readGaps ?? [])
        .filter((g) => READ_GAP_AREAS[g]?.includes(area))
        .map((g) => READ_GAP_TEXT[g]);
}

function statusFor(scan: SecurityScan, area: Analysis) {
    if (scan.status !== "completed") return SCAN_STATUS_LABEL[scan.status];
    const coverage = scan.coverage;
    const partial =
        area === "code"
            ? coverage?.unitsFailed ||
              coverage?.unitsSkippedByBudget ||
              coverage?.filesBeyondPlan ||
              coverage?.mapFailedLanguages?.length
            : gapsFor(scan, area).length || scan.applicationReport?.partial;
    return partial ? "Partial" : "Completed";
}

/**
 * One row per cloud account of the latest cloud scan. Names and causes are
 * account data: plugin managers read them, everyone else only learns that an
 * account was not read.
 */
function CloudRows({ scan }: { scan: SecurityScan }) {
    const manage = usePermission(Action.Update, ResourceType.PluginSettings);
    const detail = useQuery({
        queryKey: ["security-scan", scan.uuid],
        queryFn: () => getSecurityScan(scan.uuid),
        enabled: manage && scan.status === "completed",
    });
    if (scan.status !== "completed") return null;
    if (!manage)
        return gapsFor(scan, "cloud").length ? (
            <p className="text-warning text-xs">
                A cloud account was not read.
            </p>
        ) : null;
    return (
        <CloudAccountRows accounts={detail.data?.applicationReport?.accounts} />
    );
}

export function SecurityOverview({
    scans,
    navigate,
}: {
    scans: SecurityScan[];
    navigate: (view: string) => void;
}) {
    const cloudScan = scans.find((s) => includesArea(s, "cloud"));
    return (
        <section className="flex flex-col gap-3">
            <h2 className="text-base font-semibold">Latest scan by area</h2>
            <div className="bg-card-lv1 border-card-lv3/60 divide-card-lv3/60 divide-y overflow-hidden rounded-xl border">
                {areas.map(([area, label, Icon, target]) => {
                    const scan = scans.find((s) => includesArea(s, area));
                    const status = scan
                        ? statusFor(scan, area)
                        : "No recent scan";
                    const date = scan?.startedAt ?? scan?.createdAt;
                    const gaps =
                        scan?.status === "completed" ? gapsFor(scan, area) : [];
                    // Scans ran, none reviewed the code: say how to get it.
                    const hint =
                        !scan && area === "code" && scans.length
                            ? "Select Code Security when you run a scan: it reviews the code and fills the threat model."
                            : gaps.length
                              ? `${gaps.join("; ").replace(/^./, (c) => c.toUpperCase())}. Not reading something is not the same as clean.`
                              : undefined;
                    return (
                        <button
                            key={area}
                            type="button"
                            onClick={() =>
                                navigate(
                                    scan &&
                                        (isSecurityScanActive(scan) ||
                                            scan.status === "failed" ||
                                            scan.status === "cancelled")
                                        ? "scans"
                                        : target,
                                )
                            }
                            className="hover:bg-card-lv2 focus-visible:ring-primary-light grid w-full grid-cols-[auto_minmax(0,1fr)_auto_auto] items-center gap-x-3 gap-y-1 px-4 py-4 text-left text-sm transition-colors focus-visible:ring-2 focus-visible:ring-inset md:grid-cols-[auto_minmax(12rem,1fr)_minmax(0,1.5fr)_9rem_9rem_auto]">
                            <Icon
                                aria-hidden
                                className="text-text-secondary size-4"
                            />
                            <span className="font-medium">{label}</span>
                            <span className="text-text-secondary col-start-2 row-start-2 truncate text-xs md:col-auto md:row-auto md:text-sm">
                                {scan?.repository.fullName}
                            </span>
                            <span className="text-text-secondary flex items-center gap-2 text-xs">
                                {scan && (
                                    <span
                                        aria-hidden
                                        className={`size-1.5 shrink-0 rounded-full ${status === "Completed" ? "bg-success" : scan.status === "failed" ? "bg-danger" : isSecurityScanActive(scan) ? "bg-info" : "bg-warning"}`}
                                    />
                                )}
                                {status}
                            </span>
                            <span className="text-text-tertiary col-start-3 row-start-2 text-xs md:col-auto md:row-auto">
                                {date && (
                                    <time dateTime={date}>
                                        {formatDistanceToNow(new Date(date), {
                                            addSuffix: true,
                                        })}
                                    </time>
                                )}
                            </span>
                            <ChevronRight
                                aria-hidden
                                className="text-text-tertiary col-start-4 row-span-2 row-start-1 size-4 md:col-auto md:row-auto"
                            />
                            {hint && (
                                <span
                                    className={`col-span-full text-xs ${gaps.length ? "text-warning" : "text-text-secondary"}`}>
                                    {hint}
                                </span>
                            )}
                        </button>
                    );
                })}
            </div>
            {cloudScan && <CloudRows scan={cloudScan} />}
        </section>
    );
}
