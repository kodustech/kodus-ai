"use client";

import { useSecurityScans } from "@services/security-scans/hooks";
import {
    forecastFromLast,
    forecastLines,
} from "@services/security-scans/plan-forecast";
import type { SecurityScan } from "@services/security-scans/types";

const PLANNED = ["completed", "stopped_by_budget"];

/**
 * The last finished full scan of a repository that kept a forecast: the one
 * source of the plan's size for both lines below. `modelId` narrows to scans
 * of that model (null: the Deep scan routing); left out, any model.
 */
export function lastPlanScan(
    scans: SecurityScan[],
    repositoryId: string,
    modelId?: string | null,
) {
    return scans.find(
        (scan) =>
            scan.repository.id === repositoryId &&
            (modelId === undefined ||
                (scan.modelId ?? null) === (modelId ?? null)) &&
            (scan.mode ?? "full") === "full" &&
            PLANNED.includes(scan.status) &&
            scan.coverage?.forecast,
    );
}

/**
 * How many of the repository's files the plan holds, from the forecast of its
 * last scan (no second plan is made). A repository never scanned has no plan
 * before the scan maps it, and the line says so instead of guessing.
 */
export const ScanPlanLine = ({
    repositoryId,
    mode,
}: {
    repositoryId: string;
    mode?: "incremental" | "full";
}) => {
    const { data: scans } = useSecurityScans({ id: repositoryId });
    if (!scans.some((scan) => scan.repository.id === repositoryId))
        return (
            <p className="text-text-secondary text-xs" data-testid="scan-plan">
                The plan is made when the scan starts. Its size appears in the
                banner within a minute.
            </p>
        );
    const last = lastPlanScan(scans, repositoryId);
    if (mode === "incremental" || !last?.coverage?.forecast) return null;
    const plan = last.coverage.forecast.plan;
    const beyond = last.coverage.filesBeyondPlan ?? 0;
    const n = (v: number) => v.toLocaleString("en-US");

    return (
        <p className="text-text-secondary text-xs" data-testid="scan-plan">
            Plan: {n(plan)} of {n(plan + beyond)} files in this repository.
            {beyond > 0 &&
                ` ${n(beyond)} ${beyond === 1 ? "is" : "are"} past the plan's limit and ${beyond === 1 ? "is" : "are"} never read.`}
        </p>
    );
};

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
    const { data: scans } = useSecurityScans({ id: repositoryId });
    const last = lastPlanScan(scans, repositoryId, modelId ?? null);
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
