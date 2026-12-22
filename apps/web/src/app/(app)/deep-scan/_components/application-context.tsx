"use client";

import { useEffect, useRef, useState } from "react";
import { Input } from "@components/ui/input";
import {
    AGENT_KIND_LABEL,
    agentCoverageText,
    agentDetails,
    agentUnreadPaths,
    agentUnreadSummary,
} from "@services/security-scans/agent-inventory";
import { providers, useCloudConnections } from "@services/security-scans/cloud";
import {
    cloudRequestedOf,
    liveCheckOf,
} from "@services/security-scans/container-issues";
import { getSecurityScan } from "@services/security-scans/fetch";
import {
    isDirect,
    negativeAnswerText,
    packageAnswer,
    packageId,
    packageMatches,
    packagesCutText,
    reachText,
    unreadLockfilesText,
} from "@services/security-scans/package-answer";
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
    type AdvisoryMonitoring,
    type Analysis,
    type SecurityScan,
} from "@services/security-scans/types";
import {
    BookMarked,
    Boxes,
    Check,
    ChevronDown,
    CircleAlert,
    CircleCheck,
    Cloud,
    Download,
    FileSearch,
    GitCommitHorizontal,
    Layers3,
    ShieldCheck,
    Sparkles,
} from "lucide-react";

import { AgentChanges } from "./agent-changes";
import { AlertsRecheck } from "./alerts-recheck";
import { AttackChains } from "./attack-chains";
import { DataManifest } from "./data-manifest";
import { DependencyAdvisories } from "./dependency-advisories";
import {
    AcceptedChecksProvider,
    AgentChecks,
    ContainerChecks,
    ImageChecks,
    SecretChecks,
    SensitiveChecks,
    TerraformChecks,
} from "./image-checks";
import { ITEM_MISSING_TEXT, itemMissing, reportItemKeys } from "./item-link";
import { ReportChanges } from "./report-changes";
import { repositoryKey } from "./repository-filter";

type Report = NonNullable<SecurityScan["applicationReport"]>;
const icons = {
    code: ShieldCheck,
    supply: Boxes,
    infrastructure: Layers3,
    cloud: Cloud,
};
const descriptions: Record<Analysis, string> = {
    code: "Vulnerabilities in source code",
    supply: "Packages with known vulnerabilities",
    infrastructure: "Terraform, Docker, K8s, Helm",
    cloud: "S3 buckets, IAM access, and alerts from Security Hub and GuardDuty",
};
const pluginSelection = /^c_[a-f0-9]{32}(,c_[a-f0-9]{32}){0,2}$/;

export function useAnalysisSelection(initial?: {
    analyses?: Analysis[];
    contextProfile?: string;
}) {
    const profile = initial?.contextProfile;
    const [environment, setEnvironment] = useState(
        profile && profile !== "repository" ? profile : "",
    );
    const [analyses, setAnalyses] = useState<Analysis[]>(
        initial?.analyses ??
            (profile
                ? profile === "repository"
                    ? ["code", "supply", "infrastructure"]
                    : ["code", "supply", "infrastructure", "cloud"]
                : ["code"]),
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
export function ContextOptions({
    choice,
    teamId,
    repositoryId,
    disabled,
}: {
    teamId?: string;
    repositoryId?: string;
    choice: ReturnType<typeof useAnalysisSelection>;
    disabled: boolean;
}) {
    const { analyses, setAnalyses, cloud, environment, setEnvironment } =
        choice;
    return (
        <fieldset disabled={disabled} className="space-y-2 text-sm">
            <legend className="text-text-primary font-medium">Analyses</legend>
            <div className="grid gap-2.5 sm:grid-cols-2">
                {(Object.keys(analysisNames) as Analysis[]).map((id) => {
                    const checked = analyses.includes(id);
                    const Icon = icons[id];
                    return (
                        <label
                            key={id}
                            className="group border-card-lv3 hover:bg-card-lv2 has-checked:border-primary-light/70 has-checked:bg-primary-light/5 has-focus-visible:ring-primary-light relative grid cursor-pointer grid-cols-[1fr_auto] content-start items-center gap-x-2 gap-y-1.5 rounded-xl border p-3.5 has-focus-visible:ring-2">
                            <input
                                className="peer sr-only"
                                type="checkbox"
                                aria-label={analysisNames[id]}
                                checked={checked}
                                onChange={() =>
                                    setAnalyses(
                                        checked
                                            ? analyses.filter((a) => a !== id)
                                            : [...analyses, id],
                                    )
                                }
                            />
                            <span className="flex items-center gap-2 font-medium">
                                <Icon
                                    aria-hidden
                                    className={
                                        checked
                                            ? "text-primary-light size-[18px] shrink-0"
                                            : "text-text-secondary size-[18px] shrink-0"
                                    }
                                />
                                {analysisNames[id]}
                            </span>
                            <span
                                aria-hidden
                                className="border-card-lv3 peer-checked:bg-primary-light peer-checked:border-primary-light text-background grid size-3.5 place-items-center rounded-[4px] border">
                                {checked && (
                                    <Check
                                        className="size-2.5"
                                        strokeWidth={3}
                                    />
                                )}
                            </span>
                            <span className="text-text-secondary col-span-2 text-xs">
                                {descriptions[id]}
                            </span>
                        </label>
                    );
                })}
            </div>
            {!analyses.length && (
                <p role="alert">Select at least one analysis.</p>
            )}
            {cloud && (
                <EnvironmentPicker
                    teamId={teamId}
                    repositoryId={repositoryId}
                    value={environment}
                    change={setEnvironment}
                />
            )}
        </fieldset>
    );
}

function EnvironmentPicker({
    teamId,
    repositoryId,
    value,
    change,
}: {
    teamId?: string;
    repositoryId?: string;
    value: string;
    change: (value: string) => void;
}) {
    const {
        data: connections = [],
        isLoading,
        isError,
    } = useCloudConnections(teamId, repositoryId);
    const data = connections.filter((c) => c.verified !== false);
    const selected = pluginSelection.test(value) ? value.split(",") : [];
    return (
        <div className="bg-card-lv2 space-y-2 rounded-lg p-3">
            <div className="flex justify-between gap-2">
                <span>Cloud environments · up to 3</span>
                <a
                    className="text-primary-light"
                    href="/settings/plugins#cloud"
                    target="_blank"
                    rel="noopener noreferrer">
                    Manage plugins
                </a>
            </div>
            {!repositoryId ? (
                <p>Choose a repository first.</p>
            ) : isLoading ? (
                <p>Loading environments…</p>
            ) : isError ? (
                <p role="alert">Could not load connections.</p>
            ) : !data.length ? (
                <p>
                    {connections.length
                        ? "Verify access in Plugins to enable these environments."
                        : "No cloud plugins connected."}
                </p>
            ) : null}
            {data.map((c) => (
                <label className="flex items-center gap-2" key={c.id}>
                    <input
                        type="checkbox"
                        checked={selected.includes(c.id)}
                        disabled={
                            selected.length >= 3 && !selected.includes(c.id)
                        }
                        onChange={(e) =>
                            change(
                                (e.target.checked
                                    ? [...selected, c.id]
                                    : selected.filter((id) => id !== c.id)
                                ).join(","),
                            )
                        }
                    />
                    {providers[c.provider]} · {c.name}
                </label>
            ))}
            {!isLoading &&
                !!value &&
                (!selected.length ||
                    selected.some((id) => !data.some((c) => c.id === id))) && (
                    <button
                        type="button"
                        className="text-warning"
                        onClick={() => change("")}>
                        {selected.length
                            ? "Unavailable selection"
                            : "Saved environment"}{" "}
                        · Clear
                    </button>
                )}
        </div>
    );
}
/** Lockfiles not opened, plus those the read budget stopped inside. */
const unreadLockfiles = (source: Report["sources"][number]) => [
    ...new Set([
        ...(source.lockfilesNotRead ?? []),
        ...(source.packagesCut?.lockfilesCut ?? []),
    ]),
];

export function cyclone(
    source: Report["sources"][number],
    /** A catalog answers for the lookup: the scan did not need OSV. */
    catalog = false,
) {
    const components = new Map<
        string,
        { "type": string; "name": string; "version": string; "bom-ref": string }
    >();
    const dependencies = new Map<string, Set<string>>();
    for (const { parent, name, version } of source.packages) {
        const ref = name + "@" + version;
        components.set(ref, {
            "type": "library",
            name,
            version,
            "bom-ref": ref,
        });
        // A partial inventory may include a package as a parent only.
        // Split at the last @ so scoped npm names retain their namespace.
        if (parent !== "root" && !components.has(parent)) {
            const at = parent.lastIndexOf("@");
            if (at > 0 && at < parent.length - 1) {
                components.set(parent, {
                    "type": "library",
                    "name": parent.slice(0, at),
                    "version": parent.slice(at + 1),
                    "bom-ref": parent,
                });
            }
        }
        const children = dependencies.get(parent) ?? new Set<string>();
        children.add(ref);
        dependencies.set(parent, children);
    }
    return {
        bomFormat: "CycloneDX",
        specVersion: "1.5",
        version: 1,
        metadata: {
            component: {
                "type": "application",
                "name": source.repository.fullName,
                "version": source.repository.revision,
                "bom-ref": "root",
            },
            // What the list did not cover, so a reader of the file sees it.
            properties: [
                {
                    name: "kodus:advisoriesChecked",
                    value: String(catalog || !!source.advisoriesChecked),
                },
                ...(source.packagesCut?.notListed
                    ? [
                          {
                              name: "kodus:packagesNotListed",
                              value: String(source.packagesCut.notListed),
                          },
                      ]
                    : []),
                ...(unreadLockfiles(source).length
                    ? [
                          {
                              name: "kodus:lockfilesNotRead",
                              value: unreadLockfiles(source).join(";"),
                          },
                      ]
                    : []),
            ],
        },
        components: [...components.values()],
        dependencies: [...dependencies]
            .filter(([ref]) => ref === "root" || components.has(ref))
            .map(([ref, children]) => ({ ref, dependsOn: [...children] })),
    };
}
function sourceKey(repo: Report["sources"][number]["repository"]) {
    return JSON.stringify([repo.platform, repo.host, repo.id || repo.fullName]);
}
export function sharedPackages(report: Report) {
    const names = new Map<string, string>();
    const duplicates = new Set<string>();
    for (const { repository: r } of report.sources) {
        const key = sourceKey(r);
        if (names.has(r.fullName) && names.get(r.fullName) !== key)
            duplicates.add(r.fullName);
        names.set(r.fullName, key);
    }
    const labels = new Map(
        report.sources.map(({ repository: r }) => [
            sourceKey(r),
            duplicates.has(r.fullName)
                ? r.fullName +
                  " (" +
                  [r.platform, r.host, r.id].filter(Boolean).join(" / ") +
                  ")"
                : r.fullName,
        ]),
    );

    const users = new Map<string, Set<string>>();
    for (const source of report.sources)
        for (const pkg of source.packages) {
            const id = pkg.name + "@" + pkg.version;
            const repos = users.get(id) ?? new Set<string>();
            repos.add(sourceKey(source.repository));
            users.set(id, repos);
        }
    return [...users]
        .filter(([, repos]) => repos.size > 1)
        .map(
            ([id, keys]) =>
                [
                    id,
                    new Set([...keys].map((key) => labels.get(key)!)),
                ] as const,
        );
}
export function ScanReport({
    scan,
    view,
    compact,
    focus,
    open,
}: {
    scan: SecurityScan;
    view: ReportView;
    compact?: boolean;
    /** A row a link opened: a package (name@version) or a check key. */
    focus?: string;
    /** The only report on the page: read from the start. */
    open?: boolean;
}) {
    const [report, set] = useState<Report>();
    // Packages: the search box, opened on the package a link named.
    const [query, setQuery] = useState(
        view === "supply" && focus?.includes("@") ? focus : "",
    );
    useEffect(() => {
        if (view === "supply" && focus?.includes("@")) setQuery(focus);
    }, [view, focus]);
    // The scan's data record, once its detail is loaded (the list leaves it out).
    const [record, setRecord] = useState<{
        manifest?: SecurityScan["dataManifest"];
    }>();
    const [message, status] = useState("");
    // Set once Dependency alerts are turned on from the notice below.
    const [enabledNow, setEnabledNow] = useState<AdvisoryMonitoring>();
    const supply =
        (view === "overview" || view === "supply") &&
        (!scan.analyses || scan.analyses.includes("supply"));
    const infrastructure =
        (view === "overview" || view === "infrastructure") &&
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
        if (open) void load();
        // Once: closing and opening it again is the reader's.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);
    return (
        <details
            className="group/report"
            open={open}
            onToggle={(e) => {
                if (e.currentTarget.open && !report) load();
            }}>
            <summary className="hover:bg-card-lv2/60 flex cursor-pointer list-none flex-wrap items-center gap-3 px-4 py-3 [&::-webkit-details-marker]:hidden">
                {compact ? (
                    <span className="text-primary-light text-xs font-medium">
                        View report
                    </span>
                ) : (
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
                                {scan.repository.fullName}
                            </div>
                            <div className="text-text-secondary mt-0.5 flex flex-wrap items-center gap-1 text-xs">
                                {analysisLabel(scan) || "Scan report"}{" "}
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
                            {[
                                "completed",
                                "stopped_by_budget",
                                "failed",
                            ].includes(scan.status) &&
                                gaps.length > 0 && (
                                    <div className="text-text-secondary mt-0.5 text-xs">
                                        Partly read:{" "}
                                        {gaps
                                            .map((g) =>
                                                g === "agents"
                                                    ? agentGapText(report)
                                                    : READ_GAP_TEXT[g],
                                            )
                                            .join(", ")}
                                        . There may be issues in what was not
                                        read.
                                    </div>
                                )}
                        </div>
                        <time
                            className="text-text-secondary text-xs tabular-nums"
                            dateTime={scan.createdAt}>
                            {new Date(scan.createdAt).toLocaleString(
                                undefined,
                                {
                                    dateStyle: "medium",
                                    timeStyle: "short",
                                },
                            )}
                        </time>
                    </>
                )}
                <ChevronDown
                    aria-hidden
                    className="text-text-secondary size-4 transition-transform group-open/report:rotate-180 motion-reduce:transition-none"
                />
            </summary>
            {message && (
                <p role="status" className="text-text-secondary px-4 pb-4">
                    {message}
                </p>
            )}
            {record && (
                <div className="px-4 pb-4">
                    <DataManifest
                        scanId={scan.uuid}
                        manifest={record.manifest}
                    />
                </div>
            )}
            {report && (
                <div className="space-y-4 border-t p-4 [overflow-wrap:anywhere]">
                    <ReportChanges since={report.since} />
                    {(view === "infrastructure" || view === "cloud") &&
                        focus &&
                        itemMissing(focus, reportItemKeys(report)) && (
                            <p role="status" className="text-text-secondary">
                                {ITEM_MISSING_TEXT}
                            </p>
                        )}
                    <AttackChains chains={report.attackChains ?? []} />
                    {report.review &&
                        (
                            Object.keys(report.review) as Array<
                                Exclude<Analysis, "code">
                            >
                        )
                            .filter((k) => view === "overview" || view === k)
                            .map((k) => (
                                <section
                                    key={k}
                                    className="bg-card-lv2/70 space-y-2 rounded-xl p-4">
                                    <h4 className="text-primary-light flex items-center gap-2 text-xs font-semibold">
                                        <Sparkles
                                            aria-hidden
                                            className="size-4"
                                        />
                                        {analysisNames[k]} · AI analysis
                                    </h4>
                                    <p className="leading-6 whitespace-pre-wrap">
                                        {report.review?.[k]}
                                    </p>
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
                    {supply && scan.status === "completed" && (
                        <AlertsRecheck
                            scan={scan}
                            report={report}
                            onEnabled={setEnabledNow}
                        />
                    )}
                    {supply &&
                    report.monitoring &&
                    scan.status === "completed" ? (
                        <DependencyAdvisories
                            key={enabledNow ? "on" : "initial"}
                            scan={scan}
                            initial={enabledNow ?? report.monitoring}
                        />
                    ) : (
                        supply && (
                            <p className="text-text-secondary text-xs">
                                {report.catalog
                                    ? "Advisories from the configured exact-version catalog only."
                                    : "No advisory catalog configured."}
                            </p>
                        )
                    )}
                    {supply && report.sources.length > 1 && (
                        <details>
                            <summary className="cursor-pointer">
                                Shared package versions
                            </summary>
                            {sharedPackages(report).map(([id, repos]) => (
                                <p key={id}>
                                    {id} → {[...repos].join(", ")}
                                </p>
                            ))}
                        </details>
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
                            title={buckets.length + " storage resources"}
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
                                b.observed,
                                b.status,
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
                        <AcceptedChecksProvider
                            teamId={scan.teamId}
                            repositoryId={scan.repository?.id}>
                            <SecretChecks
                                sources={report.sources}
                                live={liveCheckOf(
                                    report.accounts,
                                    cloudRequestedOf(scan.analyses),
                                )}
                                focus={focus}
                            />
                            <SensitiveChecks
                                sources={report.sources}
                                focus={focus}
                            />
                            <AgentChecks
                                sources={report.sources}
                                focus={focus}
                            />
                            <ContainerChecks
                                sources={report.sources}
                                focus={focus}
                            />
                            <TerraformChecks
                                sources={report.sources}
                                focus={focus}
                            />
                            <ImageChecks
                                sources={report.sources}
                                focus={focus}
                            />
                        </AcceptedChecksProvider>
                    )}
                    {supply && (
                        <PackageSearch
                            report={report}
                            query={query}
                            onQuery={setQuery}
                        />
                    )}
                    {view !== "cloud" &&
                        report.sources.map((s) => (
                            <section
                                className="space-y-3"
                                key={sourceKey(s.repository)}>
                                <div className="flex flex-wrap items-center gap-2">
                                    <BookMarked
                                        className="text-text-secondary size-4"
                                        aria-hidden
                                    />
                                    <strong className="font-medium">
                                        {s.repository.fullName}
                                    </strong>
                                    <code className="text-text-secondary bg-card-lv2 inline-flex items-center gap-1 rounded px-2 py-1 text-xs">
                                        <GitCommitHorizontal
                                            className="size-3.5"
                                            aria-hidden
                                        />
                                        {s.repository.revision.slice(0, 8)}
                                    </code>
                                    {supply && (
                                        <button
                                            type="button"
                                            className="bg-card-lv2 hover:bg-card-lv3 ml-auto inline-flex items-center gap-2 rounded-lg px-3 py-2 text-xs font-medium"
                                            onClick={() => {
                                                const a =
                                                    document.createElement("a");
                                                a.href = URL.createObjectURL(
                                                    new Blob(
                                                        [
                                                            JSON.stringify(
                                                                cyclone(
                                                                    s,
                                                                    report.catalog,
                                                                ),
                                                                null,
                                                                2,
                                                            ),
                                                        ],
                                                        {
                                                            type: "application/json",
                                                        },
                                                    ),
                                                );
                                                a.download = "bom.json";
                                                a.click();
                                                setTimeout(
                                                    () =>
                                                        URL.revokeObjectURL(
                                                            a.href,
                                                        ),
                                                    1000,
                                                );
                                            }}>
                                            <Download
                                                className="size-3.5"
                                                aria-hidden
                                            />
                                            Download CycloneDX
                                        </button>
                                    )}
                                </div>
                                {infrastructure && (
                                    <EvidenceTable
                                        title={
                                            s.resources.length +
                                            " infrastructure resources"
                                        }
                                        headers={[
                                            "Resource",
                                            "Type",
                                            "Source",
                                            "Versioning",
                                        ]}
                                        rows={s.resources.map((r) => [
                                            r.name,
                                            r.kind,
                                            r.path,
                                            r.versioning || "—",
                                        ])}
                                    />
                                )}
                                {infrastructure && s.agents && (
                                    <>
                                        <AgentChanges
                                            source={s}
                                            baseline={report.since}
                                        />
                                        {/* One repository: the checks above said it. */}
                                        {report.sources.length > 1 && (
                                            <p className="text-text-secondary text-xs">
                                                {agentCoverageText([s]).line}
                                            </p>
                                        )}
                                        {s.agentUnread?.map((u, i) => (
                                            <details
                                                key={i}
                                                className="text-xs">
                                                <summary className="text-text-secondary cursor-pointer">
                                                    {agentUnreadSummary(u)}
                                                </summary>
                                                <p className="text-text-secondary mt-1 break-all">
                                                    {agentUnreadPaths(u)}
                                                </p>
                                            </details>
                                        ))}
                                        {(s.agents.length > 0 ||
                                            s.agentsMore) && (
                                            <EvidenceTable
                                                title={
                                                    s.agents.length +
                                                    (s.agentsMore ? "+" : "") +
                                                    " AI agents, skills and MCP servers"
                                                }
                                                headers={[
                                                    "Name",
                                                    "Type",
                                                    "File",
                                                    "Declares",
                                                ]}
                                                rows={s.agents.map((a) => [
                                                    a.name ?? "—",
                                                    AGENT_KIND_LABEL[a.kind],
                                                    a.path,
                                                    agentDetails(a),
                                                ])}
                                            />
                                        )}
                                    </>
                                )}
                                {supply && !!unreadLockfiles(s).length && (
                                    <p className="text-warning text-xs">
                                        {unreadLockfilesText(
                                            unreadLockfiles(s),
                                        )}
                                    </p>
                                )}
                                {supply && !!s.packagesCut?.notListed && (
                                    <p className="text-warning text-xs">
                                        {packagesCutText({
                                            listed: s.packages.length,
                                            notListed: s.packagesCut.notListed,
                                        })}
                                    </p>
                                )}
                                {supply && (
                                    <EvidenceTable
                                        title={
                                            s.packages.length +
                                            " dependency links"
                                        }
                                        headers={[
                                            "Dependency",
                                            "Kind",
                                            "Manifest",
                                            "Reach",
                                            "Advisories",
                                        ]}
                                        rows={[...s.packages]
                                            .filter((p) =>
                                                packageMatches(query, p),
                                            )
                                            .sort(
                                                (a, b) =>
                                                    b.advisories.length -
                                                    a.advisories.length,
                                            )
                                            .map((p) => [
                                                (p.ecosystem &&
                                                p.ecosystem !== "npm"
                                                    ? p.ecosystem + " · "
                                                    : "") + packageId(p),
                                                isDirect(p)
                                                    ? "Direct"
                                                    : p.parent === "lockfile"
                                                      ? "Transitive"
                                                      : "Transitive via " +
                                                        p.parent,
                                                p.path,
                                                reachText(p.reach),
                                                p.advisories.join(", ") ||
                                                    (report.catalog ||
                                                    s.advisoriesChecked
                                                        ? "—"
                                                        : "Advisories not checked"),
                                            ])}
                                        advisories={
                                            report.catalog ||
                                            s.advisoriesChecked
                                                ? s.packages.filter(
                                                      (p) =>
                                                          p.advisories.length,
                                                  ).length
                                                : "unchecked"
                                        }
                                    />
                                )}
                            </section>
                        ))}
                </div>
            )}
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
export function ApplicationResults({
    scans,
    view = "overview",
    hideEmpty = false,
    focus,
}: {
    scans: SecurityScan[];
    view?: ReportView;
    /** A row a link opened; see ScanReport. */
    focus?: string;
    /** Render nothing, not the empty state, when there are no reports. */
    hideEmpty?: boolean;
}) {
    const seen = new Set<string>();
    const reports = scans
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
            if (seen.has(key)) return false;
            seen.add(key);
            return true;
        });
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
                        open={reports.length === 1}
                    />
                ))}
            </div>
        </section>
    );
}

/**
 * Is lodash@4.17.20 here? One answer per package across every source: the
 * manifest, direct or transitive, whether the code imports it, and the
 * fixed version. Reach is a literal search, never a proof of safety.
 */
function PackageSearch({
    report,
    query,
    onQuery,
}: {
    report: Report;
    query: string;
    onQuery: (value: string) => void;
}) {
    const fixedIn = new Map(
        (report.monitoring?.packages ?? []).flatMap((p) =>
            p.upgradeTo
                ? [[(p.ecosystem ?? "npm") + ":" + packageId(p), p.upgradeTo]]
                : [],
        ),
    );
    const found = query.trim()
        ? report.sources.flatMap((s) =>
              s.packages
                  .filter((p) => packageMatches(query, p))
                  .map((p) => ({ s, p })),
          )
        : [];
    return (
        <div className="space-y-2">
            <Input
                size="md"
                type="search"
                value={query}
                aria-label="Search packages or name@version"
                placeholder="Search packages or name@version"
                onChange={(e) => onQuery(e.target.value)}
            />
            {query.trim() !== "" && (
                <div role="status" className="space-y-1 text-xs">
                    {found.length === 0 ? (
                        <p>
                            {negativeAnswerText({
                                listed: report.sources.reduce(
                                    (n, s) => n + s.packages.length,
                                    0,
                                ),
                                // Unknown on a scan from before the count.
                                notListed: report.sources.some(
                                    (s) => s.packagesCut,
                                )
                                    ? report.sources.reduce(
                                          (n, s) =>
                                              n +
                                              (s.packagesCut?.notListed ?? 0),
                                          0,
                                      )
                                    : undefined,
                                directNotListed: report.sources.reduce(
                                    (n, s) =>
                                        n +
                                        (s.packagesCut?.directNotListed ?? 0),
                                    0,
                                ),
                                lockfilesNotRead: [
                                    ...new Set(
                                        report.sources.flatMap(unreadLockfiles),
                                    ),
                                ],
                                catalogOnly: report.catalog,
                            })}
                        </p>
                    ) : (
                        found.slice(0, 20).map(({ s, p }) => (
                            <p
                                key={
                                    sourceKey(s.repository) +
                                    p.path +
                                    packageId(p)
                                }
                                className="break-all">
                                {report.sources.length > 1
                                    ? s.repository.fullName + " · "
                                    : ""}
                                {packageAnswer(p, {
                                    advisoriesChecked:
                                        report.catalog || !!s.advisoriesChecked,
                                    fixedIn: fixedIn.get(
                                        (p.ecosystem ?? "npm") +
                                            ":" +
                                            packageId(p),
                                    ),
                                })}
                            </p>
                        ))
                    )}
                    {found.length > 20 && (
                        <p className="text-text-secondary">
                            And {found.length - 20} more: narrow the search.
                        </p>
                    )}
                </div>
            )}
        </div>
    );
}
function EvidenceTable({
    title,
    headers,
    rows,
    advisories,
}: {
    title: string;
    headers: string[];
    rows: string[][];
    /** How many have advisories, or "unchecked" when none were looked up. */
    advisories?: number | "unchecked";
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
                {advisories === "unchecked" ? (
                    <>
                        <span className="text-warning">
                            Not checked for vulnerabilities
                        </span>
                        <span className="text-text-secondary font-normal">
                            Turn on Dependency alerts to check them.
                        </span>
                    </>
                ) : (
                    advisories !== undefined && (
                        <span
                            className={
                                advisories
                                    ? "text-primary-light"
                                    : "text-text-secondary"
                            }>
                            {advisories} with advisories
                        </span>
                    )
                )}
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
                                            <span
                                                className={
                                                    advisories !== undefined &&
                                                    i === 3 &&
                                                    value !== "—"
                                                        ? "text-primary-light"
                                                        : ""
                                                }>
                                                {value}
                                            </span>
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
