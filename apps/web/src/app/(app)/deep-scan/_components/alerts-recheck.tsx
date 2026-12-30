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

/**
 * Scans whose package list can be checked. The packages are listed before the
 * code is read, so one that stopped at its spending limit has them.
 */
const LISTED: SecurityScan["status"][] = ["completed", "stopped_by_budget"];

/** True when the scan listed packages and nothing looked them up. */
export const advisoriesUnchecked = (report: Report) =>
    !report.catalog &&
    report.sources.some((s) => s.packages.length && !s.advisoriesChecked);

/**
 * The one place that says the packages were not checked for vulnerabilities:
 * why, what leaves for the check, and the button that runs it. Nothing is
 * sent before the click, and it turns no alerts on.
 */
export function AlertsRecheck({
    scan,
    packages,
    onChecked,
}: {
    scan: SecurityScan;
    /** How many packages the scan listed. */
    packages: number;
    onChecked: (monitoring: AdvisoryMonitoring) => void;
}) {
    const manage = usePermission(
        Action.Create,
        ResourceType.SecurityScan,
        scan.repository.id,
    );
    const queryClient = useQueryClient();
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState(false);
    async function check() {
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
            onChecked(fresh ?? monitoring);
        } catch {
            setError(true);
        } finally {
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
                        vulnerability database, and the names of the GitHub
                        Actions you use, except those from the owner of this
                        repository. The next scans of this repository will check
                        them too.
                    </p>
                </div>
                {manage && LISTED.includes(scan.status) && (
                    <Button
                        size="sm"
                        variant="helper"
                        loading={busy}
                        onClick={check}>
                        Check now
                    </Button>
                )}
            </div>
            {!manage ? (
                <p className="text-text-secondary text-xs">
                    Ask someone who can scan this repository to check them.
                </p>
            ) : (
                !LISTED.includes(scan.status) && (
                    <p className="text-text-secondary text-xs">
                        This scan did not finish. Run it again to check them.
                    </p>
                )
            )}
            {error && (
                <p role="alert" className="text-xs">
                    We couldn’t check the packages. Try again.
                </p>
            )}
        </section>
    );
}

/** What the vulnerability alerts send and when they notify, for who asks. */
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
                For GitHub Actions it sends only their names, never those from
                the owner of this repository, and compares the versions here.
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
                missed Node.js security release. The rest is in Coverage,
                Dependencies.
            </li>
            <li>
                The list is refreshed after Dependencies scans and after merges
                that change a lockfile. Turning the alerts on also makes those
                scans check the same list on OSV.dev.
            </li>
        </ul>
    </details>
);
