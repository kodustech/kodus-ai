"use client";

import { useState } from "react";
import { Button } from "@components/ui/button";
import { usePermission } from "@services/permissions/hooks";
import { Action, ResourceType } from "@services/permissions/types";
import { configureAdvisories } from "@services/security-scans/fetch";
import { securityScanReportQuery } from "@services/security-scans/report-query";
import type {
    AdvisoryMonitoring,
    SecurityScan,
} from "@services/security-scans/types";
import { useQueryClient } from "@tanstack/react-query";

type Report = NonNullable<SecurityScan["applicationReport"]>;

/** True when the scan listed packages and nothing looked them up. */
export const advisoriesUnchecked = (report: Report) =>
    !report.catalog &&
    report.sources.some((s) => s.packages.length && !s.advisoriesChecked);

/**
 * The one place that says the packages were not checked for vulnerabilities:
 * why, what leaves for the check, and the button that turns it on. Nothing is
 * sent before the click.
 */
export function AlertsRecheck({
    scan,
    packages,
    onEnabled,
}: {
    scan: SecurityScan;
    /** How many packages the scan listed. */
    packages: number;
    onEnabled: (monitoring: AdvisoryMonitoring) => void;
}) {
    const manage = usePermission(
        Action.Create,
        ResourceType.SecurityScan,
        scan.repository.id,
    );
    const queryClient = useQueryClient();
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState(false);
    async function enable() {
        setBusy(true);
        setError(false);
        try {
            const monitoring = await configureAdvisories(scan.uuid, true);
            // Fresh, into the cache every report view reads.
            const fresh = (
                await queryClient.fetchQuery({
                    ...securityScanReportQuery(scan.uuid),
                    staleTime: 0,
                })
            ).applicationReport?.monitoring;
            onEnabled(fresh ?? monitoring);
        } catch {
            setError(true);
            setBusy(false);
        }
    }
    return (
        <section
            aria-label="Not checked for vulnerabilities"
            className="border-warning/40 bg-warning/5 flex flex-col gap-3 rounded-xl border p-4 text-sm">
            <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="min-w-0 flex-1 basis-72 space-y-1">
                    <h4 className="font-semibold">
                        {packages === 1
                            ? "1 package found, not checked for vulnerabilities"
                            : `${packages.toLocaleString("en-US")} packages found, not checked for vulnerabilities`}
                    </h4>
                    <p className="text-text-secondary text-xs leading-5">
                        To check them, Kodus sends their names and versions,
                        private npm names included, to OSV.dev, a public
                        vulnerability database. Nothing is sent until you turn
                        this on.
                    </p>
                </div>
                {manage && scan.status === "completed" && (
                    <Button
                        size="sm"
                        variant="helper"
                        loading={busy}
                        onClick={enable}>
                        Turn on alerts and check
                    </Button>
                )}
            </div>
            {!manage ? (
                <p className="text-text-secondary text-xs">
                    Ask someone who manages this repository to turn on
                    Dependency alerts.
                </p>
            ) : (
                scan.status !== "completed" && (
                    <p className="text-text-secondary text-xs">
                        This scan did not finish. Run the scan again to turn
                        this on.
                    </p>
                )
            )}
            {error && (
                <p role="alert" className="text-xs">
                    Couldn’t turn on Dependency alerts. Reload to check the
                    current setting.
                </p>
            )}
            <AlertsHelp />
        </section>
    );
}

/** What Dependency alerts send and when they notify, for who asks. */
export const AlertsHelp = () => (
    <details className="text-text-secondary text-xs leading-5">
        <summary className="hover:text-text-primary w-fit cursor-pointer font-medium">
            How it works
        </summary>
        <ul className="mt-1 list-disc space-y-1 pl-5">
            <li>
                Every 15 minutes, Kodus sends to OSV.dev the names and versions
                of the packages this repository’s latest Dependencies scan
                pinned (npm, PyPI, Go, crates.io, RubyGems and Packagist), and
                the Go version it pins.
            </li>
            <li>
                npm names go as the lockfile has them, private ones included.
                For the others, only packages from the public registry: never
                your own Go modules, workspace, path or git entries, or packages
                from another index.
            </li>
            <li>
                It reads each advisory for its severity and fixed version, and
                Node.js’s public release list to see if a pinned Node version
                missed a security release.
            </li>
            <li>
                It also reads CISA’s public list of vulnerabilities used in real
                attacks and puts those first. Nothing about your code is sent.
                The list does not have every attack, so a package without the
                mark is not proven safe.
            </li>
            <li>
                You are alerted only on what needs action now: critical, high,
                malicious or used in real attacks in code that ships, or a
                missed Node.js security release. The rest stays here.
            </li>
            <li>
                The list is refreshed after Dependencies scans and after merges
                that change a lockfile. While this is on, those scans check the
                same list on OSV.dev too.
            </li>
        </ul>
    </details>
);
