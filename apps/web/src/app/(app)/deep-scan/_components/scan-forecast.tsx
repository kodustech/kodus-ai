"use client";

import { useSecurityScans } from "@services/security-scans/hooks";
import {
    forecastFromLast,
    forecastLines,
} from "@services/security-scans/plan-forecast";

/**
 * What the usage limit reaches on a repository scanned before: the last
 * scan's plan and what it really spent per lens run. Shown for repeat scans
 * only, and always as a range with its basis: it is an estimate, never what
 * it takes to reach the end.
 */
export const ScanForecast = ({
    repositoryId,
    maxUsd,
    modelId,
    mode,
}: {
    repositoryId: string;
    /** The limit typed, when it is in USD. */
    maxUsd?: number;
    /** The model picked for the new run; unset is the Deep scan routing. */
    modelId?: string;
    /** The new run's mode: only a full run has the last scan's plan. */
    mode?: "incremental" | "full";
}) => {
    const { data: scans } = useSecurityScans();
    const last = scans.find(
        (scan) =>
            scan.repository.id === repositoryId &&
            (scan.modelId ?? undefined) === (modelId ?? undefined) &&
            (scan.mode ?? "full") === "full" &&
            ["completed", "stopped_by_budget"].includes(scan.status) &&
            scan.coverage?.forecast,
    );
    if (mode === "incremental" || !last?.coverage?.forecast) return null;

    const lines = forecastLines(
        forecastFromLast(last.coverage.forecast),
        maxUsd,
    );

    return (
        <p className="text-text-secondary text-xs" data-testid="scan-forecast">
            {lines.join(" ")}
        </p>
    );
};
