"use client";

import { useState } from "react";
import { getSecurityScan } from "@services/security-scans/fetch";
import {
    analysisLabel,
    analysisNames,
    type Analysis,
    type SecurityScan,
} from "@services/security-scans/types";

type Report = NonNullable<SecurityScan["applicationReport"]>;
const descriptions: Record<Analysis, string> = {
    code: "Analyze code with your AI provider.",
    supply: "Review dependency evidence and advisories. Export an SBOM.",
    infrastructure: "Read Terraform, Docker, Kubernetes and Helm.",
    cloud: "Interpret S3 versioning. Add Infrastructure to compare declarations.",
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
                (/^[a-zA-Z0-9_-]{1,48}$/.test(environment) &&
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
    disabled,
}: {
    choice: ReturnType<typeof useAnalysisSelection>;
    disabled: boolean;
}) {
    const { analyses, setAnalyses, cloud, environment, setEnvironment } =
        choice;
    return (
        <fieldset disabled={disabled} className="space-y-2 text-sm">
            <legend className="text-text-primary font-medium">
                What do you want to analyze?
            </legend>
            {(Object.keys(analysisNames) as Analysis[]).map((id) => {
                const checked = analyses.includes(id);
                return (
                    <label
                        key={id}
                        className="flex cursor-pointer items-start gap-2">
                        <input
                            className="mt-1"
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
                        <span>
                            <span className="font-medium">
                                {analysisNames[id]}
                            </span>
                            <span className="text-text-secondary block text-xs">
                                {descriptions[id]}
                            </span>
                        </span>
                    </label>
                );
            })}
            {!analyses.length && (
                <p role="alert">Select at least one analysis.</p>
            )}
            {cloud && (
                <label className="block">
                    AWS environment
                    <input
                        required
                        className="mt-1 w-full rounded-md border p-2"
                        placeholder="Environment name from your administrator"
                        value={environment}
                        maxLength={48}
                        onChange={(e) => setEnvironment(e.target.value.trim())}
                    />
                    {environment && !choice.valid && (
                        <span role="alert">
                            Use a configured name with letters, numbers,
                            underscores or hyphens. The name repository is
                            reserved.
                        </span>
                    )}
                </label>
            )}
        </fieldset>
    );
}

export function cyclone(source: Report["sources"][number]) {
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
        },
        components: [...components.values()],
        dependencies: [...dependencies]
            .filter(([ref]) => ref === "root" || components.has(ref))
            .map(([ref, children]) => ({ ref, dependsOn: [...children] })),
    };
}
export function sharedPackages(report: Report) {
    const users = new Map<string, Set<string>>();
    for (const source of report.sources)
        for (const pkg of source.packages) {
            const id = pkg.name + "@" + pkg.version;
            const repos = users.get(id) ?? new Set<string>();
            repos.add(source.repository.fullName);
            users.set(id, repos);
        }
    return [...users].filter(([, repos]) => repos.size > 1);
}
function Result({ scan, view }: { scan: SecurityScan; view: ReportView }) {
    const [report, set] = useState<Report>();
    const [message, status] = useState("");
    const supply =
        (view === "overview" || view === "supply") &&
        (!scan.analyses || scan.analyses.includes("supply"));
    const infrastructure =
        (view === "overview" || view === "infrastructure") &&
        (!scan.analyses || scan.analyses.includes("infrastructure"));
    const code = !scan.analyses || scan.analyses.includes("code");
    async function load() {
        status("Loading…");
        try {
            const data = await getSecurityScan(scan.uuid);
            set(data.applicationReport);
            status(
                data.applicationReport
                    ? ""
                    : "No report available for this scan or your current permissions.",
            );
        } catch {
            status("Could not load this report. Reopen to retry.");
        }
    }
    return (
        <details
            onToggle={(e) => {
                if (e.currentTarget.open && !report) void load();
            }}>
            <summary className="cursor-pointer py-2">
                {scan.repository.fullName} ·{" "}
                {analysisLabel(scan) || "Application context"}{" "}
                {scan.contextProfile !== "repository" && scan.contextProfile} ·{" "}
                {new Date(scan.createdAt).toLocaleString()}
                {scan.status === "failed" &&
                    (code ? " · Security scan failed" : " · Scan failed")}
                {scan.status === "stopped_by_budget" && " · Budget reached"}
            </summary>
            {message}
            {report && (
                <div className="max-h-96 space-y-3 overflow-auto p-2 break-all">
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
                                    className="bg-card-lv2 space-y-1 rounded-md p-3 break-words">
                                    <h4 className="font-medium">
                                        {analysisNames[k]} · AI analysis
                                    </h4>
                                    <p className="whitespace-pre-wrap">
                                        {report.review?.[k]}
                                    </p>
                                </section>
                            ))}
                    {!report.review && scan.status === "failed" && (
                        <p role="status">
                            Only the inventory is available. AI analysis failed.
                        </p>
                    )}
                    {report.partial && (
                        <p>
                            Partial coverage. Some files or comparisons could
                            not be verified.
                        </p>
                    )}
                    {supply && (
                        <p>
                            {report.catalog
                                ? "Advisories from the configured exact-version catalog only."
                                : "No advisory catalog configured."}
                        </p>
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
                    {view !== "supply" &&
                        report.buckets.map((b) => (
                            <p key={b.name}>
                                S3 · {b.name} · versioning {b.observed} ·{" "}
                                {b.status}
                                {report.sources.flatMap((s) =>
                                    s.resources
                                        .filter(
                                            (r) =>
                                                r.name === b.name &&
                                                r.versioning,
                                        )
                                        .map(
                                            (r) =>
                                                " ← " +
                                                s.repository.fullName +
                                                "/" +
                                                r.path +
                                                " (" +
                                                r.versioning +
                                                ")",
                                        ),
                                )}
                            </p>
                        ))}
                    {view !== "cloud" &&
                        report.sources.map((s) => (
                            <section key={s.repository.fullName}>
                                <strong>
                                    {s.repository.fullName} ·{" "}
                                    {s.repository.revision.slice(0, 8)}
                                </strong>
                                {supply && (
                                    <button
                                        type="button"
                                        className="ml-3 underline"
                                        onClick={() => {
                                            const a =
                                                document.createElement("a");
                                            a.href = URL.createObjectURL(
                                                new Blob(
                                                    [
                                                        JSON.stringify(
                                                            cyclone(s),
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
                                                    URL.revokeObjectURL(a.href),
                                                1000,
                                            );
                                        }}>
                                        Download CycloneDX
                                    </button>
                                )}
                                {infrastructure && (
                                    <p>
                                        {s.resources.length} infrastructure
                                        resources
                                    </p>
                                )}
                                {infrastructure &&
                                    s.resources.map((r, i) => (
                                        <p key={i}>
                                            {r.path} → {r.kind} · {r.name}{" "}
                                            {r.versioning}
                                        </p>
                                    ))}
                                {supply && (
                                    <details>
                                        <summary className="cursor-pointer">
                                            {s.packages.length} dependency links
                                            ·{" "}
                                            {
                                                s.packages.filter(
                                                    (p) => p.advisories.length,
                                                ).length
                                            }{" "}
                                            with advisories
                                        </summary>
                                        {[...s.packages]
                                            .sort(
                                                (a, b) =>
                                                    b.advisories.length -
                                                    a.advisories.length,
                                            )
                                            .map((p, i) => (
                                                <p key={i}>
                                                    {p.path} · {p.parent} →{" "}
                                                    {p.name}@{p.version}{" "}
                                                    {p.advisories.join(", ")}
                                                </p>
                                            ))}
                                    </details>
                                )}
                            </section>
                        ))}
                </div>
            )}
        </details>
    );
}
type ReportView = "overview" | Exclude<Analysis, "code">;
export function ApplicationResults({
    scans,
    view = "overview",
}: {
    scans: SecurityScan[];
    view?: ReportView;
}) {
    const reports = scans.filter(
        (s) =>
            s.contextProfile &&
            (view === "overview" ||
                (s.analyses?.includes(view) ??
                    (view !== "cloud" || s.contextProfile !== "repository"))) &&
            ["completed", "stopped_by_budget", "failed"].includes(s.status),
    );
    if (!reports.length)
        return view === "overview" ? null : (
            <p>No {analysisNames[view]} reports yet.</p>
        );
    return (
        <section className="rounded-lg border p-4 text-sm">
            <h3 className="font-medium">
                {view === "overview"
                    ? "Application context"
                    : analysisNames[view]}
            </h3>
            {reports.map((scan) => (
                <Result view={view} key={scan.uuid} scan={scan} />
            ))}
        </section>
    );
}
