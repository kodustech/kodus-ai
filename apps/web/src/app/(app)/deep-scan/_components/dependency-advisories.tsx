"use client";

import { useState } from "react";
import { Badge } from "@components/ui/badge";
import { Button } from "@components/ui/button";
import { Switch } from "@components/ui/switch";
import {
    upgradePrompt,
    type PackageAlert,
} from "@libs/security-scan/domain/advisory-details";
import { usePermission } from "@services/permissions/hooks";
import { Action, ResourceType } from "@services/permissions/types";
import {
    configureAdvisories,
    getSecurityScan,
} from "@services/security-scans/fetch";
import type {
    AdvisoryMonitoring,
    SecurityScan,
} from "@services/security-scans/types";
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
    const [state, setState] = useState(initial);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState(false);
    async function update(enabled?: boolean) {
        setBusy(true);
        setError(false);
        try {
            const next =
                enabled === undefined
                    ? (await getSecurityScan(scan.uuid)).applicationReport
                          ?.monitoring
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
                Every 15 minutes, Kodus sends npm package names and versions,
                including private ones, from this repository’s latest Supply
                Chain scan to OSV.dev, then reads each advisory by its ID for
                its severity and fixed version. Alerts start after the first
                check and go out only for what needs action now: critical, high
                or malicious in code that ships. The rest stays here.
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
                    {state.partial && (
                        <p>
                            Partial inventory. Some dependencies couldn’t be
                            checked.
                        </p>
                    )}
                    {state.tracked === 0 ? (
                        <p>No supported npm versions found.</p>
                    ) : (
                        !!state.tracked &&
                        !state.packages?.length &&
                        !state.failed && (
                            <p>No advisories for the versions checked.</p>
                        )
                    )}
                    {!!state.packages?.length && (
                        <AdvisoryList packages={state.packages} />
                    )}
                </>
            )}
        </section>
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
function AdvisoryList({ packages }: { packages: PackageAlert[] }) {
    const [all, setAll] = useState(false);
    const focus = packages.filter((p) => p.urgency !== "later");
    const shown = all || !focus.length ? packages : focus;
    const fixable = packages.filter((p) => p.urgency !== "later");
    return (
        <div className="flex flex-col gap-2">
            {!!fixable.length && (
                <div className="flex justify-end">
                    <Button
                        size="xs"
                        variant="helper"
                        leftIcon={<Copy />}
                        onClick={() =>
                            ClipboardHelpers.copyTextToClipboard(
                                upgradePrompt(fixable),
                            )
                        }>
                        Copy prompt
                    </Button>
                </div>
            )}
            <ul className="max-h-80 space-y-3 overflow-auto text-xs">
                {shown.map((p) => (
                    <li
                        key={p.name + "@" + p.version}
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
                                {p.name}@{p.version}
                            </code>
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
                                  : "No fixed version yet."}
                        </p>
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
