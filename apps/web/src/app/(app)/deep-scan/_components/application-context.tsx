"use client";

import { useState } from "react";
import { getSecurityScan } from "@services/security-scans/fetch";
import type { SecurityScan } from "@services/security-scans/types";

type Report = NonNullable<SecurityScan["applicationReport"]>;
export function ContextOptions({
    value,
    change,
    disabled,
}: {
    value: string;
    change: (s: string) => void;
    disabled: boolean;
}) {
    return (
        <fieldset disabled={disabled} className="flex flex-col gap-2 text-sm">
            <label>
                <input
                    type="checkbox"
                    checked={!!value}
                    onChange={(e) =>
                        change(e.target.checked ? "repository" : "")
                    }
                />{" "}
                Include dependencies and infrastructure
            </label>
            {value && (
                <label>
                    AWS environment (optional)
                    <input
                        className="mt-1 w-full rounded-md border p-2"
                        placeholder="Leave blank for repository only"
                        value={value === "repository" ? "" : value}
                        maxLength={48}
                        onChange={(e) =>
                            change(e.target.value.trim() || "repository")
                        }
                    />
                    <span className="text-xs">
                        Use the environment name configured by your
                        administrator. Reads S3 versioning only.
                    </span>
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
function Result({ scan }: { scan: SecurityScan }) {
    const [report, set] = useState<Report>();
    const [message, status] = useState("");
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
                {scan.repository.fullName} · {scan.contextProfile} ·{" "}
                {new Date(scan.createdAt).toLocaleString()}
                {scan.status === "failed" && " · Security scan failed"}
                {scan.status === "stopped_by_budget" && " · Budget reached"}
            </summary>
            {message}
            {report && (
                <div className="max-h-96 space-y-3 overflow-auto p-2 break-all">
                    {scan.status === "failed" && (
                        <p role="status">
                            Only the inventory is available. The security scan
                            failed.
                        </p>
                    )}
                    {report.partial && (
                        <p>
                            Partial coverage. Some files or comparisons could
                            not be verified.
                        </p>
                    )}
                    <p>
                        {report.catalog
                            ? "Advisories from the configured exact-version catalog only."
                            : "No advisory catalog configured."}
                    </p>
                    {report.sources.length > 1 && (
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
                    {report.buckets.map((b) => (
                        <p key={b.name}>
                            S3 · {b.name} · versioning {b.observed} · {b.status}
                            {report.sources.flatMap((s) =>
                                s.resources
                                    .filter(
                                        (r) =>
                                            r.name === b.name && r.versioning,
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
                    {report.sources.map((s) => (
                        <section key={s.repository.fullName}>
                            <strong>
                                {s.repository.fullName} ·{" "}
                                {s.repository.revision.slice(0, 8)}
                            </strong>
                            <button
                                type="button"
                                className="ml-3 underline"
                                onClick={() => {
                                    const a = document.createElement("a");
                                    a.href = URL.createObjectURL(
                                        new Blob(
                                            [
                                                JSON.stringify(
                                                    cyclone(s),
                                                    null,
                                                    2,
                                                ),
                                            ],
                                            { type: "application/json" },
                                        ),
                                    );
                                    a.download = "bom.json";
                                    a.click();
                                    setTimeout(
                                        () => URL.revokeObjectURL(a.href),
                                        1000,
                                    );
                                }}>
                                Download CycloneDX
                            </button>
                            {s.resources.map((r, i) => (
                                <p key={i}>
                                    {r.path} → {r.kind} · {r.name}{" "}
                                    {r.versioning}
                                </p>
                            ))}
                            <details>
                                <summary className="cursor-pointer">
                                    {s.packages.length} dependency links ·{" "}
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
                                            {p.path} · {p.parent} → {p.name}@
                                            {p.version}{" "}
                                            {p.advisories.join(", ")}
                                        </p>
                                    ))}
                            </details>
                        </section>
                    ))}
                </div>
            )}
        </details>
    );
}
export function ApplicationResults({ scans }: { scans: SecurityScan[] }) {
    const reports = scans.filter(
        (s) =>
            s.contextProfile &&
            ["completed", "stopped_by_budget", "failed"].includes(s.status),
    );
    if (!reports.length) return null;
    return (
        <section className="rounded-lg border p-4 text-sm">
            <h3 className="font-medium">Application context</h3>
            {reports.map((scan) => (
                <Result key={scan.uuid} scan={scan} />
            ))}
        </section>
    );
}
