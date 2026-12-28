"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { getSecurityScan } from "@services/security-scans/fetch";
import {
    agentGapText,
    codeReadGap,
    READ_GAP_AREAS,
    READ_GAP_TEXT,
    readGaps,
    type ViewGap,
} from "@services/security-scans/read-gaps";
import {
    analysisLabel,
    analysisNames,
    type Analysis,
    type SecurityScan,
} from "@services/security-scans/types";
import {
    ChevronDown,
    CircleAlert,
    CircleCheck,
    FileSearch,
} from "lucide-react";

import { AttackChains } from "./attack-chains";
import { DataManifest } from "./data-manifest";
import { DependencyDetails } from "./dependency-details";
import { InfrastructureDetails } from "./infrastructure-details";
import { ITEM_MISSING_TEXT, itemMissing, reportItemKeys } from "./item-link";
import { ReportChanges } from "./report-changes";
import { repositoryKey } from "./repository-filter";

type Report = NonNullable<SecurityScan["applicationReport"]>;
type Bucket = Report["buckets"][number];

const BUCKET_RESULT: Record<Bucket["status"], string> = {
    match: "Same as Terraform",
    drift: "Differs from Terraform",
    unknown: "Not compared",
    observed: "Not compared",
};

/** Says in the closed row what differs, so nobody has to open it to know. */
function storageTitle(buckets: Bucket[]) {
    const differ = buckets.filter((b) => b.status === "drift").length;
    const total = `${buckets.length} storage ${buckets.length === 1 ? "resource" : "resources"}`;
    return differ
        ? `${total} · ${differ} ${differ === 1 ? "differs" : "differ"} from Terraform`
        : total;
}
const pluginSelection = /^c_[a-f0-9]{32}(,c_[a-f0-9]{32}){0,2}$/;

/** The connections a selection names; none for a legacy environment's name. */
export const cloudSelection = (value: string) =>
    pluginSelection.test(value) ? value.split(",") : [];

/** What a new scan starts with: all a repository can be checked for. */
const REPOSITORY_ANALYSES: Analysis[] = ["code", "supply", "infrastructure"];

/**
 * What a new scan starts with. Dependencies send package names out, so they
 * join from the repository's saved choice: see useDependenciesChoice.
 */
export const NEW_SCAN: { analyses: Analysis[] } = {
    analyses: ["code", "infrastructure"],
};

export function useAnalysisSelection(initial?: {
    analyses?: Analysis[];
    contextProfile?: string;
}) {
    const profile = initial?.contextProfile;
    const [environment, setEnvironment] = useState(
        profile && profile !== "repository" ? profile : "",
    );
    const [analyses, setAnalyses] = useState<Analysis[]>(
        !initial
            ? REPOSITORY_ANALYSES
            : (initial.analyses ??
                  (profile
                      ? profile === "repository"
                          ? REPOSITORY_ANALYSES
                          : [...REPOSITORY_ANALYSES, "cloud"]
                      : ["code"])),
    );
    const code = analyses.includes("code");
    const cloud = analyses.includes("cloud");
    return {
        analyses,
        setAnalyses,
        code,
        cloud,
        environment,
        setEnvironment,
        valid:
            analyses.length > 0 &&
            (!cloud ||
                ((/^[a-zA-Z0-9_-]{1,48}$/.test(environment) ||
                    pluginSelection.test(environment)) &&
                    environment !== "repository")),
        contextProfile: cloud
            ? environment
            : analyses.some((a) => a !== "code")
              ? "repository"
              : "",
        linked: analyses.some((a) => a !== "cloud"),
    };
}
export function ScanReport({
    scan,
    view,
    compact,
    focus,
    open,
    folded,
}: {
    scan: SecurityScan;
    view: ReportView;
    /** The body alone, read at once: what holds it is already open. */
    compact?: boolean;
    /** A row a link opened: a package (name@version) or a check key. */
    focus?: string;
    /** The only report on the page: read from the start. */
    open?: boolean;
    /** Beside a page that already shows the findings: named for what is left. */
    folded?: boolean;
}) {
    const [report, set] = useState<Report>();
    // The scan's data record, once its detail is loaded (the list leaves it out).
    const [record, setRecord] = useState<{
        manifest?: SecurityScan["dataManifest"];
    }>();
    const [message, status] = useState("");
    // Their pages show their own, above this report.
    const supply =
        view === "overview" &&
        (!scan.analyses || scan.analyses.includes("supply"));
    const infrastructure =
        view === "overview" &&
        (!scan.analyses || scan.analyses.includes("infrastructure"));
    const code = !scan.analyses || scan.analyses.includes("code");
    // The stored list is frozen when the scan is saved, so an older scan never
    // gains a gap kind added later: with the report open, add what it proves.
    // The code gap is worked out from the coverage, never stored.
    const gaps: ViewGap[] = [
        ...new Set<ViewGap>([
            ...(scan.readGaps ?? []),
            ...(report ? readGaps(report) : []),
            ...(code && codeReadGap(scan.coverage) ? (["code"] as const) : []),
        ]),
        // A tab tells what was not read of its own area.
    ].filter((g) => view === "overview" || READ_GAP_AREAS[g]?.includes(view));
    // On the Cloud tab, an AWS account the scan read in full shows its
    // buckets' versioning in the account check: not twice.
    const fullyRead = new Set(
        (report?.accounts ?? [])
            .filter((a) => a.status === "read")
            .map((a) => a.name),
    );
    const buckets = (report?.buckets ?? []).filter(
        (b) =>
            view !== "cloud" ||
            b.provider !== "aws" ||
            !fullyRead.has(b.environment ?? ""),
    );
    const asked = useRef(false);
    async function load() {
        if (asked.current) return;
        asked.current = true;
        status("Loading…");
        try {
            const data = await getSecurityScan(scan.uuid);
            set(data.applicationReport);
            setRecord({ manifest: data.dataManifest });
            status(
                data.applicationReport
                    ? ""
                    : "No report available for this scan or your current permissions.",
            );
        } catch {
            asked.current = false;
            status("Could not load this report. Reopen to retry.");
        }
    }
    useEffect(() => {
        if (open || compact) void load();
        // Once: closing and opening it again is the reader's.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);
    const several =
        view === "overview" && Object.keys(report?.review ?? {}).length > 1;
    const body = (
        <>
            {message && (
                <p
                    role="status"
                    className={
                        compact
                            ? "text-text-secondary"
                            : "text-text-secondary px-4 pb-4"
                    }>
                    {message}
                </p>
            )}
            {report && (
                <div
                    className={
                        compact
                            ? "space-y-4 [overflow-wrap:anywhere]"
                            : "space-y-4 border-t p-4 [overflow-wrap:anywhere]"
                    }>
                    <ReportChanges since={report.since} />
                    {view === "cloud" &&
                        focus &&
                        itemMissing(focus, reportItemKeys(report)) && (
                            <p role="status" className="text-text-secondary">
                                {ITEM_MISSING_TEXT}
                            </p>
                        )}
                    <AttackChains
                        chains={report.attackChains ?? []}
                        unchecked={report.uncheckedChains}
                        skipped={report.chainsSkipped}
                    />
                    {report.review &&
                        (
                            Object.keys(report.review) as Array<
                                Exclude<Analysis, "code">
                            >
                        )
                            .filter((k) => view === "overview" || view === k)
                            .map((k) => (
                                <section key={k} className="space-y-1.5">
                                    <h4 className="font-semibold">
                                        AI summary
                                        {several && ` · ${analysisNames[k]}`}
                                    </h4>
                                    <p className="text-text-secondary leading-6 whitespace-pre-wrap">
                                        {report.review?.[k]}
                                    </p>
                                    {view === "overview" && k === "cloud" && (
                                        <Link
                                            href="/deep-scan?view=cloud"
                                            className="text-primary-light text-xs font-medium hover:underline">
                                            See the issues of the latest scan in
                                            Cloud
                                        </Link>
                                    )}
                                </section>
                            ))}
                    {!report.review && scan.status === "failed" && (
                        <p role="status">
                            Only the inventory is available. AI analysis failed.
                        </p>
                    )}
                    {!report.review && report.reviewSkipped && (
                        <p role="status">
                            AI analysis not written: the AI provider gave no
                            usable answer. The rest of the scan ran without it.
                        </p>
                    )}
                    {report.partial && (
                        <p>
                            Partial coverage. Some files or comparisons could
                            not be verified.
                        </p>
                    )}
                    {supply && (
                        <DependencyDetails
                            scan={scan}
                            report={report}
                            focus={focus}
                        />
                    )}
                    {view === "cloud" &&
                        buckets.length < report.buckets.length && (
                            <p className="text-text-secondary text-xs">
                                Versioning of the buckets in{" "}
                                {[...fullyRead].join(", ")} is in the account
                                check above.
                            </p>
                        )}
                    {view !== "supply" && buckets.length > 0 && (
                        <EvidenceTable
                            title={storageTitle(buckets)}
                            headers={[
                                "Environment / resource",
                                "Versioning",
                                "Result",
                                "Declarations",
                            ]}
                            rows={buckets.map((b) => [
                                b.provider
                                    ? [b.provider, b.environment, b.name].join(
                                          " · ",
                                      )
                                    : b.name,
                                b.observed === "unknown"
                                    ? "Not read"
                                    : b.observed,
                                BUCKET_RESULT[b.status],
                                report.sources
                                    .flatMap((s) =>
                                        s.resources
                                            .filter(
                                                (r) =>
                                                    r.name === b.name &&
                                                    (!b.kind ||
                                                        b.kind === r.kind) &&
                                                    r.versioning,
                                            )
                                            .map(
                                                (r) =>
                                                    s.repository.fullName +
                                                    "/" +
                                                    r.path +
                                                    " (" +
                                                    r.versioning +
                                                    ")",
                                            ),
                                    )
                                    .join(", ") || "—",
                            ])}
                        />
                    )}
                    {infrastructure && (
                        <InfrastructureDetails
                            scan={scan}
                            report={report}
                            focus={focus}
                        />
                    )}
                </div>
            )}
            {record && (
                <div className={compact ? "pt-4" : "px-4 pb-4"}>
                    <DataManifest
                        scanId={scan.uuid}
                        manifest={record.manifest}
                        summarized={!!report?.review}
                    />
                </div>
            )}
        </>
    );
    if (compact) return <div className="text-sm">{body}</div>;
    return (
        <details
            className="group/report"
            open={open}
            onToggle={(e) => {
                if (e.currentTarget.open && !report) load();
            }}>
            <summary className="hover:bg-card-lv2/60 flex cursor-pointer list-none flex-wrap items-center gap-3 px-4 py-3 [&::-webkit-details-marker]:hidden">
                <>
                    {scan.status === "completed" && !gaps.length ? (
                        <CircleCheck
                            aria-label="Completed"
                            className="text-success size-4 shrink-0"
                        />
                    ) : scan.status === "completed" ? (
                        <CircleAlert
                            aria-label="Completed, partly read"
                            className="text-warning size-4 shrink-0"
                        />
                    ) : (
                        <CircleAlert className="text-warning size-4 shrink-0" />
                    )}
                    <div className="min-w-0 flex-1 basis-44">
                        <div className="truncate font-medium">
                            {folded ? "Scan report" : scan.repository.fullName}
                        </div>
                        <div className="text-text-secondary mt-0.5 flex flex-wrap items-center gap-1 text-xs">
                            {folded
                                ? "AI summary and what was sent to the model"
                                : analysisLabel(scan) || "Scan report"}{" "}
                            {scan.contextProfile !== "repository" &&
                                !scan.contextProfile?.startsWith("c_") &&
                                scan.contextProfile}
                            {scan.status === "failed" && (
                                <span className="text-danger">
                                    {code
                                        ? "Security scan failed"
                                        : "Scan failed"}
                                </span>
                            )}
                            {scan.status === "stopped_by_budget" &&
                                " · Stopped at the spending limit"}
                        </div>
                        {["completed", "stopped_by_budget", "failed"].includes(
                            scan.status,
                        ) &&
                            gaps.length > 0 &&
                            // The area's own page says it above.
                            !(folded && view !== "cloud") && (
                                <div className="text-text-secondary mt-0.5 text-xs">
                                    Partly read:{" "}
                                    {gaps
                                        .map((g) =>
                                            g === "agents"
                                                ? agentGapText(report)
                                                : READ_GAP_TEXT[g],
                                        )
                                        .join(", ")}
                                    . There may be issues in what was not read.
                                </div>
                            )}
                    </div>
                    <time
                        className="text-text-secondary text-xs tabular-nums"
                        dateTime={scan.createdAt}>
                        {new Date(scan.createdAt).toLocaleString(undefined, {
                            dateStyle: "medium",
                            timeStyle: "short",
                        })}
                    </time>
                </>
                <ChevronDown
                    aria-hidden
                    className="text-text-secondary size-4 transition-transform group-open/report:rotate-180 motion-reduce:transition-none"
                />
            </summary>
            {body}
        </details>
    );
}
type ReportView = "overview" | Exclude<Analysis, "code">;
/** What each report reads and how to get one, for its empty state. */
const emptyHelp: Partial<Record<ReportView, string>> = {
    supply: "Select Dependencies when running a deep scan to review packages, advisories and the SBOM.",
    infrastructure:
        "Select Infrastructure to review Terraform, Dockerfiles, Kubernetes manifests and Helm charts.",
};
/**
 * The scans whose reports a view shows: the newest per repository, and, when
 * that one ended without a report, the newest that has one too: a failed scan
 * must not hide what an earlier one found.
 */
export function latestReports(scans: SecurityScan[], view: ReportView) {
    const seen = new Map<string, boolean>();
    return scans
        .filter(
            (s) =>
                s.contextProfile &&
                (view === "overview" ||
                    (s.analyses?.includes(view) ??
                        (view !== "cloud" ||
                            s.contextProfile !== "repository"))) &&
                ["completed", "stopped_by_budget", "failed"].includes(s.status),
        )
        .filter((scan) => {
            if (view === "overview") return true;
            const key = repositoryKey(scan.repository);
            const report = !!scan.hasReport;
            if (seen.has(key) && (seen.get(key) || !report)) return false;
            seen.set(key, report);
            return true;
        });
}
export function ApplicationResults({
    scans,
    view = "overview",
    hideEmpty = false,
    folded = false,
    focus,
}: {
    scans: SecurityScan[];
    view?: ReportView;
    /** A row a link opened; see ScanReport. */
    focus?: string;
    /** Render nothing, not the empty state, when there are no reports. */
    hideEmpty?: boolean;
    /** Start closed: the page already shows what the report found. */
    folded?: boolean;
}) {
    const reports = latestReports(scans, view);
    if (!reports.length)
        return view === "overview" || hideEmpty ? null : (
            <div className="text-text-secondary flex flex-col items-center gap-2 rounded-xl border border-dashed p-10 text-sm">
                <FileSearch className="size-6" aria-hidden />
                <span className="text-text-primary font-medium">
                    No {analysisNames[view]} reports yet.
                </span>
                {emptyHelp[view] && (
                    <span className="max-w-md text-center text-xs leading-5">
                        {emptyHelp[view]}
                    </span>
                )}
            </div>
        );
    return (
        <section
            aria-label="Reports"
            className="bg-card-lv1 border-card-lv3/60 overflow-hidden rounded-xl border text-sm">
            <div className="divide-card-lv3/60 divide-y">
                {reports.map((scan) => (
                    <ScanReport
                        view={view}
                        key={scan.uuid}
                        scan={scan}
                        focus={focus}
                        folded={folded}
                        open={!folded && reports.length === 1}
                    />
                ))}
            </div>
        </section>
    );
}

function EvidenceTable({
    title,
    headers,
    rows,
}: {
    title: string;
    headers: string[];
    rows: string[][];
}) {
    const [limit, setLimit] = useState(25);
    return (
        <details className="group/evidence rounded-xl border">
            <summary className="hover:bg-card-lv2 flex cursor-pointer list-none items-center gap-2 rounded-xl px-3 py-2.5 text-xs font-medium [&::-webkit-details-marker]:hidden">
                <ChevronDown
                    aria-hidden
                    className="text-text-secondary size-4 -rotate-90 group-open/evidence:rotate-0"
                />
                {title}
            </summary>
            {rows.length > 0 && (
                <div className="max-h-80 overflow-auto rounded-b-xl border-t">
                    <table className="w-full min-w-[34rem] text-left text-xs">
                        <thead className="bg-card-lv2 text-text-secondary sticky top-0">
                            <tr>
                                {headers.map((h) => (
                                    <th
                                        scope="col"
                                        key={h}
                                        className="px-3 py-2 font-medium">
                                        {h}
                                    </th>
                                ))}
                            </tr>
                        </thead>
                        <tbody className="divide-y">
                            {rows.slice(0, limit).map((row, index) => (
                                <tr
                                    key={index}
                                    className="text-text-secondary hover:bg-card-lv2/50">
                                    {row.map((value, i) => (
                                        <td
                                            key={i}
                                            className="first:text-text-primary max-w-64 px-3 py-2.5 first:font-mono">
                                            {value}
                                        </td>
                                    ))}
                                </tr>
                            ))}
                        </tbody>
                    </table>
                    {rows.length > limit && (
                        <button
                            type="button"
                            className="text-primary-light px-3 py-2 text-xs"
                            onClick={() => setLimit((n) => n + 25)}>
                            Show more ({rows.length - limit} remaining)
                        </button>
                    )}
                </div>
            )}
        </details>
    );
}
