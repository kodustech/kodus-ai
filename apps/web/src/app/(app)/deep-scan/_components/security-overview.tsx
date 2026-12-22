"use client";

import { isCloudTarget } from "@libs/security-scan/domain/cloud-target";
import { usePermission } from "@services/permissions/hooks";
import { Action, ResourceType } from "@services/permissions/types";
import { imageIssues } from "@services/security-scans/image-issues";
import {
    areaReadLine,
    cloudAreaState,
    codeCoverageText,
    codeReadGap,
    READ_GAP_AREAS,
    READ_GAP_TEXT,
} from "@services/security-scans/read-gaps";
import { securityScanReportQuery } from "@services/security-scans/report-query";
import {
    isSecurityScanActive,
    type Analysis,
    type SecurityScan,
} from "@services/security-scans/types";
import { useQuery } from "@tanstack/react-query";
import { formatDistanceToNow } from "date-fns";
import { Boxes, ChevronRight, Cloud, Layers3, ShieldCheck } from "lucide-react";

import { SCAN_STATUS_LABEL } from "../../issues/_components/security-scan/format";
import { accountCut, CloudAccountRows } from "./cloud-account-rows";
import { CONTAINER_FILE } from "./infrastructure-lines";
import { repositoryKey } from "./repository-filter";

const areas = [
    ["code", "Code", ShieldCheck, "issues"],
    ["supply", "Dependencies", Boxes, "dependencies"],
    ["infrastructure", "Infrastructure", Layers3, "infrastructure"],
    ["cloud", "Cloud", Cloud, "cloud"],
] as const;

export function includesArea(scan: SecurityScan, area: Analysis) {
    if (scan.analyses) return scan.analyses.includes(area);
    return (
        area === "code" ||
        (!!scan.contextProfile &&
            (area !== "cloud" || scan.contextProfile !== "repository"))
    );
}

/** A scan that ended: it may carry a report even when it did not complete. */
export const ENDED = ["completed", "stopped_by_budget", "failed"];

/**
 * Whether the scan wrote an application report. The list leaves the report
 * out and marks it with `hasReport`; rows saved before that field count a
 * completed scan, or one with stored gaps, as having one.
 */
export function reportPresent(scan: SecurityScan) {
    if (!ENDED.includes(scan.status)) return false;
    if (scan.hasReport !== undefined) return scan.hasReport;
    return scan.status === "completed" || !!scan.readGaps?.length;
}

/**
 * What this area's run could not read, in a developer's words. The list
 * leaves the report out, so this reads the gaps stored beside it; the code
 * gap is worked out from the scan's coverage, never stored.
 */
export function gapsFor(scan: SecurityScan, area: Analysis) {
    if (area === "code")
        return codeReadGap(scan.coverage) ? [READ_GAP_TEXT.code] : [];
    const gaps = (scan.readGaps ?? []).filter((g) =>
        READ_GAP_AREAS[g]?.includes(area),
    );
    return (
        gaps
            // "Some files were not read" adds nothing to a gap that says which.
            .filter((g) => g !== "files" || gaps.length === 1)
            .map((g) => READ_GAP_TEXT[g])
    );
}

/**
 * The packages were listed and none was looked up: the one thing the area is
 * for did not happen, so it is not partly checked.
 */
const notLookedUp = (scan: SecurityScan, area: Analysis) =>
    area === "supply" &&
    !!scan.readGaps?.some((g) => g === "alerts-off" || g === "advisories");

export function statusFor(scan: SecurityScan, area: Analysis) {
    if (scan.status === "stopped_by_budget" || scan.status === "failed") {
        // Only code spends the model budget: the other areas say their own state.
        if (area === "code")
            return scan.status === "failed"
                ? "Failed"
                : "Stopped at the spending limit";
        if (!reportPresent(scan)) return "Not checked";
        // The scan did not finish: no stored gap is not proof the area was
        // read, so it never says "Checked".
        if (notLookedUp(scan, area)) return "Not checked";
        return gapsFor(scan, area).length ? "Partly checked" : "Not confirmed";
    }
    if (scan.status !== "completed") return SCAN_STATUS_LABEL[scan.status];
    if (notLookedUp(scan, area)) return "Not checked";
    const partial =
        area === "code"
            ? codeReadGap(scan.coverage)
            : gapsFor(scan, area).length || scan.applicationReport?.partial;
    return partial ? "Partly checked" : "Checked";
}

/**
 * One row per cloud account of the latest cloud scan. Names and causes are
 * account data: plugin managers read them, everyone else only learns that an
 * account was not read.
 */
function CloudRows({ scan }: { scan: SecurityScan }) {
    const manage = usePermission(Action.Update, ResourceType.PluginSettings);
    const ended = ENDED.includes(scan.status);
    const hasReport = reportPresent(scan);
    const detail = useQuery({
        ...securityScanReportQuery(scan.uuid),
        enabled: manage && ended && hasReport,
    });
    if (!ended) return null;
    if (!hasReport)
        return scan.status === "completed" ? null : (
            <p className="text-text-secondary text-xs">
                No cloud account was read: the scan ended before it reached the
                cloud.
            </p>
        );
    if (!manage)
        return gapsFor(scan, "cloud").length ? (
            <p className="text-text-secondary text-xs">
                A cloud account was not read.
            </p>
        ) : null;
    return (
        <CloudAccountRows accounts={detail.data?.applicationReport?.accounts} />
    );
}

/** The files counted in `containerFiles`: Dockerfiles and compose files. */

type Sources = NonNullable<SecurityScan["applicationReport"]>["sources"];

/**
 * What an area read and found clean, in the coverage vocabulary: 'Read 312
 * Terraform files: no issues' only with nothing missing and nothing found.
 * Counts come from the report; an older scan that lacks one says nothing.
 */
export function readLines(
    area: Analysis,
    sources: Sources | undefined,
    gap: boolean,
): string[] {
    if (!sources?.length) return [];
    const sum = (pick: (s: Sources[number]) => number) =>
        sources.reduce((total, s) => total + pick(s), 0);
    const lines: (string | undefined)[] = [];
    if (area === "supply") {
        // Only a lookup that ran can say "no advisories".
        if (sources.some((s) => s.packages.length && !s.advisoriesChecked))
            return [];
        const read = sum((s) => s.packages.length);
        lines.push(
            areaReadLine({
                unit: read === 1 ? "package" : "packages",
                read,
                total: read + sum((s) => s.uncheckedDeps ?? 0),
                issues: sum((s) =>
                    s.packages.reduce(
                        (n, p) => n + (p.advisories.length ? 1 : 0),
                        0,
                    ),
                ),
                gap,
                noun: ["advisory", "advisories"],
            }),
        );
    }
    if (area === "infrastructure") {
        // A Dockerfile or compose file that did not parse was found, not read.
        const unreadContainers = sources.flatMap((s) =>
            (s.containerUnread ?? []).filter((p) => CONTAINER_FILE.test(p)),
        );
        const containerFiles = sum((s) => s.containerFiles ?? 0);
        const terraformFiles = sum((s) => s.terraformFiles ?? 0);
        lines.push(
            areaReadLine({
                unit:
                    terraformFiles === 1 ? "Terraform file" : "Terraform files",
                read: terraformFiles,
                issues: sum((s) => s.terraformRisks?.length ?? 0),
                gap: gap || sources.some((s) => s.terraformIncomplete),
            }),
            areaReadLine({
                unit: containerFiles === 1 ? "Docker file" : "Docker files",
                read: Math.max(containerFiles - unreadContainers.length, 0),
                total: containerFiles,
                // An image not pinned is an issue of the file that names it.
                issues:
                    sum((s) => s.containerRisks?.length ?? 0) +
                    imageIssues(
                        sources.filter((s) => s.resources) as never,
                    ).filter((i) => !i.group).length,
                gap,
                unreadPaths: unreadContainers,
            }),
            // Silent at 0 today: say the search ran and found none.
            !gap &&
                !terraformFiles &&
                sources.some((s) => s.containerFiles !== undefined) &&
                !sources.some((s) => s.terraformIncomplete)
                ? "No Terraform files found."
                : undefined,
        );
        const agents = (key: "found" | "read") =>
            sum((s) =>
                Object.values(s.agentCoverage ?? {}).reduce(
                    (n, c) => n + (c?.[key] ?? 0),
                    0,
                ),
            );
        lines.push(
            areaReadLine({
                unit: "workflow and agent files",
                read: agents("read"),
                total: agents("found"),
                issues: sum((s) => s.agentRisks?.length ?? 0),
                gap:
                    gap ||
                    sources.some((s) => s.agentsIncomplete || s.agentsMore),
            }),
        );
    }
    return lines.filter((l): l is string => !!l);
}

export function SecurityOverview({
    scans,
    repository = "",
    navigate,
}: {
    scans: SecurityScan[];
    /** The picked repository's key; empty for all. */
    repository?: string;
    navigate: (view: string) => void;
}) {
    const cloudScan = scans.find((s) => includesArea(s, "cloud"));
    const severalRepositories =
        new Set(scans.map((s) => repositoryKey(s.repository))).size > 1;
    // The team's cloud accounts on their own have no code to have read.
    const cloudOnly =
        scans.length > 0 && scans.every((s) => isCloudTarget(s.repository));
    return (
        <section className="flex flex-col gap-3">
            <h2 className="text-base font-semibold">Latest scan by area</h2>
            <div className="bg-card-lv1 border-card-lv3/60 divide-card-lv3/60 divide-y overflow-hidden rounded-xl border">
                {areas
                    // The accounts are the team's, scanned on their own: a
                    // repository that never read them does not miss them.
                    .filter(([area]) =>
                        area === "cloud"
                            ? !repository || !!cloudScan
                            : !cloudOnly,
                    )
                    .map(([area, label, Icon, target]) => (
                        <AreaRow
                            key={area}
                            area={area}
                            label={label}
                            Icon={Icon}
                            target={target}
                            scan={scans.find((s) => includesArea(s, area))}
                            hasAnyScan={scans.length > 0}
                            showRepository={severalRepositories}
                            navigate={navigate}
                        />
                    ))}
            </div>
            {cloudScan && <CloudRows scan={cloudScan} />}
        </section>
    );
}

type AreaRowProps = {
    area: Analysis;
    label: string;
    Icon: (typeof areas)[number][2];
    target: string;
    scan?: SecurityScan;
    hasAnyScan: boolean;
    showRepository: boolean;
    navigate: (view: string) => void;
};

/**
 * One area row. The list leaves the report out, so the areas whose line says
 * what was read (and the cloud one, whose accounts only managers see) read it
 * with the query the cloud rows share; the others need no request.
 */
function AreaRow(props: AreaRowProps) {
    const { area, scan } = props;
    if (scan && area !== "code" && reportPresent(scan))
        return <AreaRowLoaded {...props} />;
    return <AreaRowView {...props} manage={false} />;
}

function AreaRowLoaded(props: AreaRowProps) {
    const { area, scan } = props;
    const manage = usePermission(Action.Update, ResourceType.PluginSettings);
    const detail = useQuery({
        ...securityScanReportQuery(scan?.uuid ?? ""),
        enabled: !!scan && (area !== "cloud" || manage),
    });
    return (
        <AreaRowView
            {...props}
            manage={manage}
            report={detail.data?.applicationReport}
        />
    );
}

function AreaRowView({
    area,
    label,
    Icon,
    target,
    scan,
    hasAnyScan,
    showRepository,
    navigate,
    manage,
    report,
}: AreaRowProps & {
    manage: boolean;
    report?: SecurityScan["applicationReport"];
}) {
    const ended = !!scan && ENDED.includes(scan.status);
    const hasReport = !!scan && reportPresent(scan);
    const gaps =
        scan && ended && (area === "code" || hasReport)
            ? gapsFor(scan, area)
            : [];
    // One state per account: when every account failed the row says so,
    // never "Partly checked".
    const cloudState =
        area === "cloud" && manage && ended
            ? (cloudAreaState(report?.accounts) ??
              (scan.status === "completed" && report?.accounts?.some(accountCut)
                  ? "Partly checked"
                  : undefined))
            : undefined;
    const status = scan
        ? (cloudState ?? statusFor(scan, area))
        : "No recent scan";
    const date = scan?.startedAt ?? scan?.createdAt;
    const unread =
        !!scan &&
        area !== "code" &&
        scan.status !== "completed" &&
        ended &&
        !hasReport;
    const codeText =
        scan && ended && area === "code"
            ? codeCoverageText(scan.status, scan.coverage)
            : "";
    // Scans ran, none reviewed the code: say how to get it.
    const hint = unread
        ? "The scan ended before it read this area."
        : !scan && area === "code" && hasAnyScan
          ? "Select Code when you run a scan: it reviews the code and learns its sensitive areas."
          : area === "code" && codeText
            ? codeText
            : scan?.readGaps?.includes("alerts-off") && area === "supply"
              ? "Packages were not checked for known vulnerabilities. Open to check them now."
              : cloudState === "Not checked"
                ? "No cloud account could be read."
                : gaps.length
                  ? `${gaps.join("; ").replace(/^./, (c) => c.toUpperCase())}.`
                  : undefined;
    const reads = ended
        ? readLines(area, report?.sources, gaps.length > 0)
        : [];

    // One line per area: what was read, or why not.
    const summary = [hint, ...reads]
        .filter((line): line is string => !!line)
        .map((line) => (/[.!?]$/.test(line) ? line : `${line}.`))
        .join(" ");

    return (
        <button
            type="button"
            onClick={() =>
                navigate(
                    scan &&
                        (isSecurityScanActive(scan) ||
                            scan.status === "failed" ||
                            scan.status === "cancelled")
                        ? "coverage"
                        : target,
                )
            }
            className="hover:bg-card-lv2 focus-visible:ring-primary-light grid w-full grid-cols-[auto_minmax(0,1fr)_auto_auto] items-center gap-x-3 gap-y-1 px-4 py-4 text-left text-sm transition-colors focus-visible:ring-2 focus-visible:ring-inset md:grid-cols-[auto_minmax(0,1fr)_10rem_8rem_auto]">
            <Icon aria-hidden className="text-text-secondary size-4" />
            <span className="min-w-0 space-y-1">
                <span className="flex min-w-0 flex-wrap items-baseline gap-x-2">
                    <span className="font-medium">{label}</span>
                    {showRepository &&
                        scan &&
                        !isCloudTarget(scan.repository) && (
                            <span className="text-text-tertiary min-w-0 truncate text-xs">
                                {scan.repository.fullName}
                            </span>
                        )}
                </span>
                {summary && (
                    <span className="text-text-secondary block text-xs leading-5">
                        {summary}
                    </span>
                )}
            </span>
            <span className="text-text-secondary col-start-2 row-start-2 flex items-center gap-2 text-xs md:col-auto md:row-auto">
                {scan && (
                    <span
                        aria-hidden
                        className={`size-1.5 shrink-0 rounded-full ${status === "Checked" ? "bg-success" : scan.status === "failed" ? "bg-danger" : isSecurityScanActive(scan) ? "bg-info" : "bg-warning"}`}
                    />
                )}
                {status}
            </span>
            <span className="text-text-tertiary col-start-2 row-start-3 text-xs md:col-auto md:row-auto">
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
        </button>
    );
}
