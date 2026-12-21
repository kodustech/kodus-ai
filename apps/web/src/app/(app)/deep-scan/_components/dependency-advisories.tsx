"use client";

import { useState } from "react";
import { Badge } from "@components/ui/badge";
import { Button } from "@components/ui/button";
import { Switch } from "@components/ui/switch";
import type {
    PackageAlert,
    PackageReach,
} from "@libs/security-scan/domain/advisory-details";
import type { RuntimeAlert } from "@libs/security-scan/domain/node-releases";
import { usePermission } from "@services/permissions/hooks";
import { Action, ResourceType } from "@services/permissions/types";
import { configureAdvisories } from "@services/security-scans/fetch";
import { securityScanReportQuery } from "@services/security-scans/report-query";
import type {
    AdvisoryMonitoring,
    SecurityScan,
} from "@services/security-scans/types";
import { useQueryClient } from "@tanstack/react-query";
import { Copy } from "lucide-react";
import { IssueSeverityLevelBadge } from "src/core/components/system/issue-severity-level-badge";
import { ClipboardHelpers } from "src/core/utils/clipboard";

export function DependencyAdvisories({
    scan,
    initial,
}: {
    scan: SecurityScan;
    initial: AdvisoryMonitoring;
}) {
    const manage = usePermission(
        Action.Create,
        ResourceType.SecurityScan,
        scan.repository.id,
    );
    const queryClient = useQueryClient();
    const [state, setState] = useState(initial);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState(false);
    async function update(enabled?: boolean) {
        setBusy(true);
        setError(false);
        try {
            const next =
                enabled === undefined
                    ? // Fresh, into the cache every report view reads.
                      (
                          await queryClient.fetchQuery({
                              ...securityScanReportQuery(scan.uuid),
                              staleTime: 0,
                          })
                      ).applicationReport?.monitoring
                    : await configureAdvisories(scan.uuid, enabled);
            if (!next) throw new Error();
            setState(next);
        } catch {
            setError(true);
        } finally {
            setBusy(false);
        }
    }
    if (!manage && !state.enabled) return null;
    return (
        <section className="bg-card-lv2 flex flex-col gap-2 rounded-xl p-4 text-sm">
            <div className="flex items-center justify-between gap-3">
                <h4 className="font-medium">Dependency alerts</h4>
                {manage && (
                    <Switch
                        size="sm"
                        aria-label="Dependency alerts"
                        checked={state.enabled}
                        disabled={busy}
                        onCheckedChange={update}
                    />
                )}
            </div>
            <p className="text-text-secondary text-xs">
                Every 15 minutes, Kodus sends to OSV.dev the names and versions
                of the packages this repository’s latest Supply Chain scan
                pinned (npm, PyPI, Go, crates.io, RubyGems and Packagist), and
                the Go version it pins. npm names go as the lockfile has them,
                private ones included. For the other ecosystems Kodus sends only
                packages from the public registry: never your own Go modules,
                workspace, path or git entries, or packages from another index.
                It then reads each advisory by its ID for its severity and fixed
                version, and reads Node.js’s public release list to see if a
                pinned Node version missed a security release. Alerts start
                after the first check and go out only for what needs action now:
                critical, high or malicious in code that ships, or a missed
                Node.js security release. The rest stays here. Kodus refreshes
                the list after Supply Chain scans and after merges that change a
                lockfile. While it is on, this repository’s Supply Chain scans
                check the same list on OSV.dev too.
            </p>
            {error && (
                <p role="alert">
                    Couldn’t update monitoring. Reload to check the current
                    setting.
                </p>
            )}
            {state.enabled && (
                <>
                    {state.failed && (
                        <p role="status">
                            Check failed. Results may be outdated. Retrying
                            automatically.
                        </p>
                    )}
                    <div className="flex items-center justify-between gap-2 text-xs">
                        <span>
                            {state.otherScan
                                ? "Open the latest completed Supply Chain scan for results."
                                : state.checkedAt
                                  ? `Last checked ${new Date(state.checkedAt).toLocaleString()} · ${state.tracked} package versions`
                                  : "Waiting for the first successful check."}
                        </span>
                        <button
                            type="button"
                            className="text-primary-light"
                            disabled={busy}
                            onClick={() => update()}>
                            Refresh
                        </button>
                    </div>
                    {!!state.fixes?.length && (
                        <details>
                            <summary className="cursor-pointer">
                                Past dependency fixes
                            </summary>
                            {state.fixes.map((fix) => (
                                <p key={fix.sha}>
                                    <a
                                        href={fix.url}
                                        target="_blank"
                                        rel="noreferrer"
                                        className="text-primary-light underline">
                                        PR #{fix.number}
                                    </a>{" "}
                                    · {fix.ids.join(", ")}
                                </p>
                            ))}
                        </details>
                    )}
                    {state.partial && (
                        <p>
                            Partial inventory. Some dependencies couldn’t be
                            checked.
                        </p>
                    )}
                    {state.tracked === 0 ? (
                        <p>No supported package versions found.</p>
                    ) : (
                        !!state.tracked &&
                        !state.packages?.length &&
                        !state.failed && (
                            <p>
                                No known vulnerabilities published for the
                                versions checked.
                            </p>
                        )
                    )}
                    {!!state.runtimes?.length && (
                        <RuntimeList runtimes={state.runtimes} />
                    )}
                    {!!state.packages?.length && (
                        <AdvisoryList
                            packages={state.packages}
                            prompt={state.prompt}
                        />
                    )}
                    {!state.packages?.length &&
                        !!state.runtimes?.length &&
                        !!state.prompt && <CopyPrompt prompt={state.prompt} />}
                </>
            )}
        </section>
    );
}

function CopyPrompt({ prompt }: { prompt: string }) {
    return (
        <div className="flex justify-end">
            <Button
                size="xs"
                variant="helper"
                leftIcon={<Copy />}
                onClick={() => ClipboardHelpers.copyTextToClipboard(prompt)}>
                Copy prompt
            </Button>
        </div>
    );
}

/** The Node.js versions the repository pins that need an upgrade. */
function RuntimeList({ runtimes }: { runtimes: RuntimeAlert[] }) {
    return (
        <ul className="space-y-2 text-xs">
            {runtimes.map((r) => (
                <li key={r.version + r.path} className="flex flex-col gap-1">
                    <div className="flex flex-wrap items-center gap-2">
                        <IssueSeverityLevelBadge severity="high" />
                        <code>Node.js {r.version}</code>
                        <span className="text-text-secondary">
                            Act now · {r.path}
                            {r.line ? ":" + r.line : ""}
                        </span>
                    </div>
                    <p>
                        {r.endOfLife
                            ? `This Node.js line stopped getting security fixes on ${r.endOfLife}. Move to a supported LTS line.`
                            : `${r.securityReleases} security ${r.securityReleases === 1 ? "release" : "releases"} came out after this version. Upgrade to ${r.upgradeTo}, the latest of its line.`}
                    </p>
                </li>
            ))}
        </ul>
    );
}

const urgencyCopy: Record<PackageAlert["urgency"], string> = {
    now: "Act now",
    soon: "Plan it",
    later: "Low priority",
};

/**
 * Most urgent first: critical, high and malicious in code that ships; the
 * low-priority ones (low severity, or only in tests and build tools) fold
 * away, so the list is what to fix, not everything OSV lists.
 */
function AdvisoryList({
    packages,
    prompt,
}: {
    packages: PackageAlert[];
    prompt?: string;
}) {
    const [all, setAll] = useState(false);
    const focus = packages.filter((p) => p.urgency !== "later");
    const shown = all || !focus.length ? packages : focus;
    return (
        <div className="flex flex-col gap-2">
            {!!prompt && (
                <div className="flex justify-end">
                    <Button
                        size="xs"
                        variant="helper"
                        leftIcon={<Copy />}
                        onClick={() =>
                            ClipboardHelpers.copyTextToClipboard(prompt)
                        }>
                        Copy prompt
                    </Button>
                </div>
            )}
            <ul className="max-h-80 space-y-3 overflow-auto text-xs">
                {shown.map((p) => (
                    <li
                        key={(p.ecosystem ?? "npm") + p.name + "@" + p.version}
                        className="flex flex-col gap-1">
                        <div className="flex flex-wrap items-center gap-2">
                            {p.advisories[0].severity === "unknown" ? (
                                // The badge reads an unknown level as low.
                                <Badge variant="helper">Not rated</Badge>
                            ) : (
                                <IssueSeverityLevelBadge
                                    severity={p.advisories[0].severity}
                                />
                            )}
                            <code className="break-all">
                                {p.name === "stdlib" && p.ecosystem === "Go"
                                    ? "Go " + p.version
                                    : p.name + "@" + p.version}
                            </code>
                            {p.ecosystem && (
                                <Badge variant="helper">{p.ecosystem}</Badge>
                            )}
                            <span className="text-text-secondary">
                                {urgencyCopy[p.urgency]}
                                {p.dev ? " · development only" : ""}
                                {!p.direct && p.via?.length
                                    ? " · via " + p.via.join(", ")
                                    : ""}
                            </span>
                        </div>
                        <p>
                            {p.advisories.some((a) => a.malicious)
                                ? "Malicious release: remove it and check what it ran."
                                : p.upgradeTo
                                  ? `Upgrade to ${p.upgradeTo} or later${!p.direct && p.via?.length ? ", through " + p.via.join(", ") : ""}.`
                                  : p.ecosystem &&
                                      !["Go", "crates.io"].includes(p.ecosystem)
                                    ? "Upgrade to the fixed version each security notice names."
                                    : "No fixed version yet."}
                        </p>
                        {p.reach && (
                            <p className="text-text-secondary break-all">
                                {reachCopy(p.reach)}
                            </p>
                        )}
                        <ul className="text-text-secondary space-y-0.5">
                            {p.advisories.map((a) => (
                                <li key={a.id}>
                                    <a
                                        className="text-primary-light underline"
                                        target="_blank"
                                        rel="noreferrer"
                                        href={`https://osv.dev/vulnerability/${encodeURIComponent(a.id)}`}>
                                        {a.cve ?? a.id}
                                    </a>
                                    {a.summary ? " · " + a.summary : ""}
                                </li>
                            ))}
                        </ul>
                    </li>
                ))}
            </ul>
            {!all && focus.length > 0 && focus.length < packages.length && (
                <button
                    type="button"
                    className="text-primary-light self-start text-xs"
                    onClick={() => setAll(true)}>
                    Show {packages.length - focus.length} low-priority
                </button>
            )}
        </div>
    );
}

/** Where the scan found the code uses the package: a lead from a text search. */
export function reachCopy(reach: PackageReach) {
    if (reach.status === "called")
        return reach.functions.length
            ? `Your code calls ${reach.functions.join(", ")}, which the advisory lists, in ${reach.file}:${reach.line}.`
            : `Your code calls a function the advisory lists, in ${reach.file}:${reach.line}.`;
    if (reach.status === "imported")
        return reach.affectedNotImported
            ? `The module is imported in ${reach.file}:${reach.line}, but not the package the advisory names.`
            : reach.functionsNotSeen
              ? `Imported in ${reach.file}:${reach.line}. None of the functions the advisory lists was found by name.`
              : `Imported in ${reach.file}:${reach.line}.`;
    return "Not imported by your code. It may still run as a tool or a build step.";
}
