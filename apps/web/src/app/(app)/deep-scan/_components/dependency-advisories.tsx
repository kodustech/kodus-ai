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
import { ChevronRight, Copy } from "lucide-react";
import { IssueSeverityLevelBadge } from "src/core/components/system/issue-severity-level-badge";
import { ClipboardHelpers } from "src/core/utils/clipboard";

import { AlertsHelp } from "./alerts-recheck";

export function DependencyAdvisories({
    scan,
    initial,
    onChange,
    embedded = false,
    focus,
}: {
    scan: SecurityScan;
    initial: AdvisoryMonitoring;
    /** Told of every fresh answer, the switch turned off included. */
    onChange?: (monitoring: AdvisoryMonitoring) => void;
    /** Beside the lines that already say when and what was checked. */
    embedded?: boolean;
    /** The package (name@version) a link opened. */
    focus?: string;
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
            onChange?.(next);
        } catch {
            setError(true);
        } finally {
            setBusy(false);
        }
    }
    if (!manage && !state.enabled) return null;
    return (
        <div className="flex flex-col gap-4 text-sm">
            <div className="flex flex-col gap-1">
                <div className="flex items-center justify-between gap-3">
                    <h4 className="font-semibold">Dependency alerts</h4>
                    <div className="flex items-center gap-3">
                        {embedded && state.enabled && (
                            <Button
                                size="xs"
                                variant="cancel"
                                disabled={busy}
                                onClick={() => update()}>
                                Refresh
                            </Button>
                        )}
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
                </div>
                <AlertsHelp />
            </div>
            {error && (
                <p role="alert">
                    Couldn’t update monitoring. Reload to check the current
                    setting.
                </p>
            )}
            {state.enabled && (
                <>
                    {!embedded && state.failed && (
                        <p role="status">
                            Check failed. Results may be outdated. Retrying
                            automatically.
                        </p>
                    )}
                    {!embedded && (
                        <div className="flex items-center justify-between gap-2 text-xs">
                            <span>
                                {state.otherScan
                                    ? "Open the latest completed Dependencies scan for results."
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
                    )}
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
                    {!embedded && state.partial && (
                        <p>
                            Partial inventory. Some dependencies couldn’t be
                            checked.
                        </p>
                    )}
                    {state.tracked === 0
                        ? !embedded && (
                              <p>No supported package versions found.</p>
                          )
                        : !!state.tracked &&
                          !state.packages?.length &&
                          !state.failed && (
                              <p>
                                  No known vulnerabilities published for the
                                  versions checked.
                              </p>
                          )}
                    {!!(state.packages?.length || state.runtimes?.length) && (
                        <AdvisoryList
                            packages={state.packages ?? []}
                            runtimes={state.runtimes ?? []}
                            prompt={state.prompt}
                            exploitedUnread={state.exploitedUnread}
                            focus={focus}
                        />
                    )}
                </>
            )}
        </div>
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
    runtimes,
    prompt,
    exploitedUnread,
    focus: linked,
}: {
    packages: PackageAlert[];
    runtimes: RuntimeAlert[];
    prompt?: string;
    exploitedUnread?: boolean;
    focus?: string;
}) {
    const isLinked = (p: PackageAlert) =>
        !!linked && p.name + "@" + p.version === linked;
    const [all, setAll] = useState(false);
    const urgent = packages.filter((p) => p.urgency !== "later" || isLinked(p));
    const shown = all || !urgent.length ? packages : urgent;
    const total = packages.length + runtimes.length;
    return (
        <section aria-label="To upgrade" className="flex flex-col gap-2">
            <div className="flex min-h-8 flex-wrap items-center justify-between gap-2">
                <h4 className="font-semibold">
                    {total} to upgrade
                    <span className="text-text-secondary font-normal">
                        {" "}
                        · most urgent first
                    </span>
                </h4>
                {!!prompt && (
                    <Button
                        size="xs"
                        variant="helper"
                        leftIcon={<Copy />}
                        onClick={() =>
                            ClipboardHelpers.copyTextToClipboard(prompt)
                        }>
                        Copy prompt
                    </Button>
                )}
            </div>
            {exploitedUnread && (
                <p role="status" className="text-text-secondary text-xs">
                    Couldn’t read CISA’s list of vulnerabilities used in real
                    attacks, so new ones may not be marked here.
                </p>
            )}
            <ul className="divide-card-lv3/60 border-card-lv3/60 divide-y overflow-hidden rounded-xl border">
                {runtimes.map((r) => (
                    <UpgradeRow
                        key={r.version + r.path}
                        severity="high"
                        name={`Node.js ${r.version}`}
                        note="Act now">
                        <p>
                            {r.endOfLife
                                ? `This Node.js line stopped getting security fixes on ${r.endOfLife}. Move to a supported LTS line.`
                                : `${r.securityReleases} security ${r.securityReleases === 1 ? "release" : "releases"} came out after this version. Upgrade to ${r.upgradeTo}, the latest of its line.`}
                        </p>
                        <p className="text-text-secondary break-all">
                            {r.path}
                            {r.line ? ":" + r.line : ""}
                        </p>
                    </UpgradeRow>
                ))}
                {shown.map((p) => (
                    <UpgradeRow
                        key={(p.ecosystem ?? "npm") + p.name + "@" + p.version}
                        severity={p.advisories[0].severity}
                        name={
                            p.name === "stdlib" && p.ecosystem === "Go"
                                ? "Go " + p.version
                                : p.name + "@" + p.version
                        }
                        ecosystem={p.ecosystem}
                        exploited={p.exploited}
                        open={isLinked(p)}
                        note={[
                            urgencyCopy[p.urgency],
                            p.dev && "development only",
                        ]
                            .filter(Boolean)
                            .join(" · ")}>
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
                                    {a.exploitedSince
                                        ? ` · Used in real attacks, on CISA’s list since ${a.exploitedSince}`
                                        : ""}
                                    {a.summary ? " · " + a.summary : ""}
                                </li>
                            ))}
                        </ul>
                    </UpgradeRow>
                ))}
            </ul>
            {shown.length < packages.length && (
                <Button
                    size="xs"
                    variant="cancel"
                    className="self-start"
                    onClick={() => setAll(true)}>
                    Show {packages.length - shown.length} low-priority
                </Button>
            )}
        </section>
    );
}

/** One thing to upgrade: how bad and what on the line, the rest on a click. */
function UpgradeRow({
    severity,
    name,
    ecosystem,
    note,
    exploited,
    open,
    children,
}: {
    severity: string;
    name: string;
    ecosystem?: string;
    note: string;
    exploited?: boolean;
    open?: boolean;
    children: React.ReactNode;
}) {
    return (
        <li>
            <details open={open} className="group/upgrade">
                <summary className="hover:bg-card-lv2/60 flex cursor-pointer list-none flex-wrap items-center gap-2 px-3 py-2 sm:flex-nowrap [&::-webkit-details-marker]:hidden">
                    <ChevronRight
                        aria-hidden
                        className="text-text-secondary size-3.5 shrink-0 transition-transform group-open/upgrade:rotate-90"
                    />
                    <span className="flex w-20 shrink-0">
                        {severity === "unknown" ? (
                            // The badge reads an unknown level as low.
                            <Badge variant="helper">Not rated</Badge>
                        ) : (
                            <IssueSeverityLevelBadge severity={severity} />
                        )}
                    </span>
                    <span className="flex min-w-0 basis-full items-center gap-2 font-medium sm:flex-1 sm:basis-0">
                        <span className="wrap-anywhere">{name}</span>
                        {ecosystem && (
                            <Badge variant="helper">{ecosystem}</Badge>
                        )}
                        {exploited && (
                            <Badge variant="error">Used in real attacks</Badge>
                        )}
                    </span>
                    <span className="text-text-secondary shrink-0 text-xs">
                        {note}
                    </span>
                </summary>
                <div className="space-y-2 px-3 pt-1 pb-3 pl-9 text-xs leading-5">
                    {children}
                </div>
            </details>
        </li>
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
