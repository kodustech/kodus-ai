"use client";

import Link from "next/link";
import { ErrorCard } from "@components/ui/error-card";
import { usePermission } from "@services/permissions/hooks";
import { Action, ResourceType } from "@services/permissions/types";
import { providers, useCloudConnections } from "@services/security-scans/cloud";
import { securityScanReportQuery } from "@services/security-scans/report-query";
import type { SecurityScan } from "@services/security-scans/types";
import { useQuery } from "@tanstack/react-query";
import { Cloud } from "lucide-react";
import { useSelectedTeamId } from "src/core/providers/selected-team-context";

import { AccountCheckPanel } from "../../settings/plugins/_components/cloud-account-check";
import { ApplicationResults } from "./application-context";
import { latestCloudAccountScan } from "./latest-cloud-scan";

const ENDED_AS: Partial<Record<SecurityScan["status"], string>> = {
    stopped_by_budget: "stopped at its spending limit",
    failed: "failed",
};

/**
 * The Cloud report: each connected account as the last deep scan read it,
 * with what was checked and everything it found, once. Seeing it needs the
 * same permission as managing the connections; without it, the scan's own
 * report says what that person may know.
 */
export function CloudAccounts({
    scans,
    focus,
}: {
    scans: SecurityScan[];
    /** The row a link opened. */
    focus?: string;
}) {
    const { teamId } = useSelectedTeamId();
    const manage = usePermission(Action.Update, ResourceType.PluginSettings);
    const { data, isLoading, isError, refetch } = useCloudConnections(
        manage ? teamId : undefined,
    );
    const scan = latestCloudAccountScan(scans);
    const detail = useQuery({
        ...securityScanReportQuery(scan?.uuid ?? ""),
        enabled: manage && !!scan,
    });
    const application = detail.data?.applicationReport;
    // What only the scan's report shows: storage outside AWS, attacks that
    // combine code and cloud, and a row a link named. Never folded away.
    const reportFirst =
        !!focus ||
        !!application?.attackChains?.length ||
        !!application?.uncheckedChains?.length ||
        !!application?.chainsSkipped ||
        !!application?.buckets?.some((b) => b.provider !== "aws");
    const verified = (data ?? []).filter((c) => c.verified);
    const report = (
        <ApplicationResults
            scans={scans}
            view="cloud"
            focus={focus}
            hideEmpty={manage}
            // Without an account on screen, only the report shows what was found.
            folded={manage && !reportFirst && verified.length > 0}
        />
    );
    if (!manage) return report;
    if (!teamId || isLoading) return null;
    // Not read is not "none connected": say so, and keep the scan's own report.
    if (isError && !data)
        return (
            <div className="space-y-4">
                <ErrorCard
                    role="alert"
                    message="We couldn’t load your cloud accounts."
                    onRetry={() => void refetch()}
                />
                {report}
            </div>
        );
    if (!verified.length)
        return (
            <div className="space-y-4">
                <div className="text-text-secondary flex flex-col items-center gap-2 rounded-xl border border-dashed p-10 text-center text-sm">
                    <Cloud className="size-6" aria-hidden />
                    {data?.length
                        ? "Finish connecting your cloud account to check it here."
                        : "No cloud account connected."}
                    <Link
                        href="/settings/plugins#cloud"
                        className="text-primary-light font-medium hover:underline">
                        {data?.length
                            ? "Open the connection"
                            : "Connect a cloud account"}
                    </Link>
                </div>
                {report}
            </div>
        );
    return (
        <div className="space-y-4">
            {scan && ENDED_AS[scan.status] && (
                <p className="text-text-secondary text-xs">
                    The last scan {ENDED_AS[scan.status]}.
                </p>
            )}
            {reportFirst && report}
            {verified.map((c) => (
                <section
                    key={c.id}
                    aria-label={c.name}
                    className="bg-card-lv1 border-card-lv3/60 space-y-4 rounded-xl border p-5 text-sm">
                    <header className="flex flex-wrap items-baseline justify-between gap-2">
                        <h3 className="text-base font-semibold">
                            {c.name}{" "}
                            <span className="text-text-secondary text-xs font-normal">
                                {providers[c.provider] ?? c.provider}
                                {c.target ? " · " + c.target : ""}
                            </span>
                        </h3>
                        <Link
                            href="/settings/plugins#cloud"
                            className="text-text-secondary hover:text-text-primary text-xs font-medium hover:underline">
                            Manage connection
                        </Link>
                    </header>
                    <AccountCheckPanel teamId={teamId} connection={c} />
                </section>
            ))}
            {!reportFirst && report}
        </div>
    );
}
