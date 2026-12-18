"use client";

import { useState } from "react";
import { Switch } from "@components/ui/switch";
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
                including private ones, to OSV.dev. Kodus refreshes this
                repository’s inventory after Supply Chain scans and verified
                lockfile merges. Alerts start after the first check.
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
                        <p>No supported npm versions found.</p>
                    ) : (
                        !!state.tracked &&
                        !state.packages?.length &&
                        !state.failed && (
                            <p>No advisories for the versions checked.</p>
                        )
                    )}
                    {!!state.packages?.length && (
                        <ul className="max-h-60 space-y-2 overflow-auto text-xs">
                            {state.packages.map((p) => (
                                <li
                                    key={p.name + "@" + p.version}
                                    className="flex flex-wrap gap-2">
                                    <code className="break-all">
                                        {p.name}@{p.version}
                                    </code>
                                    {p.ids.map((id) => (
                                        <a
                                            key={id}
                                            className="text-primary-light underline"
                                            target="_blank"
                                            rel="noreferrer"
                                            href={`https://osv.dev/vulnerability/${encodeURIComponent(id)}`}>
                                            {id}
                                        </a>
                                    ))}
                                </li>
                            ))}
                        </ul>
                    )}
                </>
            )}
        </section>
    );
}
