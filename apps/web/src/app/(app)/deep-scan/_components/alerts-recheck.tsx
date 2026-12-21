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
 * Beside a scan whose packages were not checked for vulnerabilities: turns on
 * Dependency alerts and refreshes the monitoring list now. The stored scan is
 * not changed, and nothing is sent before the click.
 */
export function AlertsRecheck(props: {
    scan: SecurityScan;
    report: Report;
    onEnabled?: (monitoring: AdvisoryMonitoring) => void;
}) {
    return advisoriesUnchecked(props.report) ? (
        <AlertsRecheckView {...props} />
    ) : null;
}

function AlertsRecheckView({
    scan,
    onEnabled,
}: {
    scan: SecurityScan;
    report: Report;
    onEnabled?: (monitoring: AdvisoryMonitoring) => void;
}) {
    const manage = usePermission(
        Action.Create,
        ResourceType.SecurityScan,
        scan.repository.id,
    );
    const queryClient = useQueryClient();
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState(false);
    const [done, setDone] = useState(false);
    if (!manage)
        return (
            <p className="text-warning text-xs">
                Ask someone who manages this repository to turn on Dependency
                alerts.
            </p>
        );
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
            onEnabled?.(fresh ?? monitoring);
            setDone(true);
        } catch {
            setError(true);
        } finally {
            setBusy(false);
        }
    }
    return (
        <div className="bg-card-lv2 flex flex-col gap-2 rounded-xl p-4 text-xs">
            <p className="text-warning">
                Packages were not checked for vulnerabilities. Turn on
                Dependency alerts to check them.
            </p>
            {done ? (
                <p role="status">
                    Dependency alerts are on. This scan’s own list is checked on
                    the next Supply Chain scan.
                </p>
            ) : (
                <>
                    <div>
                        <Button
                            size="xs"
                            variant="helper"
                            disabled={busy}
                            onClick={enable}>
                            Turn on alerts and re-check
                        </Button>
                    </div>
                    <p className="text-text-secondary">
                        Dependency alerts send package names and versions to
                        OSV.dev. Nothing is sent until you turn them on.
                    </p>
                </>
            )}
            {error && (
                <p role="alert">
                    Couldn’t turn on Dependency alerts. Reload to check the
                    current setting.
                </p>
            )}
        </div>
    );
}
