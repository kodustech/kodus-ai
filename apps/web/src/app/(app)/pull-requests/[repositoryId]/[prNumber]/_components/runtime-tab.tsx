"use client";

import { useMemo, useState } from "react";
import NextLink from "next/link";
import { ConnectedFindings } from "@components/runtime/connected-findings";
import { RuntimeErrorState } from "@components/runtime/empty-state";
import { RecipeChangedNotice } from "@components/runtime/recipe-changed-notice";
import { ApproveRunButton, RerunButton } from "@components/runtime/run-actions";
import { StatusChip } from "@components/runtime/status-chip";
import { RunCostTotal } from "@components/runtime/run-cost";
import { TestedPaths, testedSummary } from "@components/runtime/tested-paths";
import { Button } from "@components/ui/button";
import { Skeleton } from "@components/ui/skeleton";
import { formatDurationMs, shortSha } from "@services/runtime/format";
import {
    cellOwnerLabel,
    isTerminalRunState,
    runStateLabel,
    runStateTone,
} from "@services/runtime/labels";
import { hasBrowserEvidence } from "@services/runtime/model/browser-evidence";
import { findingHeadline } from "@services/runtime/model/finding-headline";
import { buildFindings } from "@services/runtime/model/findings";
import { buildRunPaths } from "@services/runtime/model/run-paths";
import {
    useRunStream,
    useRuntimeRun,
    useRuntimeRuns,
} from "@services/runtime/queries";

/**
 * The Kody Runtime tab of a PR (screen 8): the latest Run of this PR, one row
 * per tested path. The Run page keeps the full log and the states.
 *
 * Only the latest Run is asked for (limit 1, newest first); its detail and
 * its stream then load side by side.
 */
export function PrRuntimeTab({
    repositoryId,
    prNumber,
    patchFiles,
    selectedRunId,
}: {
    repositoryId: string;
    prNumber: number;
    selectedRunId?: string;
    /** The files the Files view already loaded: the finding's diff hunk is cut from them. */
    patchFiles?: { filename: string; patch?: string }[];
}) {
    const patchOf = (file: string) =>
        patchFiles?.find((f) => f.filename === file)?.patch;
    const runs = useRuntimeRuns({ repositoryId, prNumber, limit: 1 });
    const latest = runs.data?.[0];
    const runQuery = useRuntimeRun(selectedRunId ?? latest?.runId);
    const candidate = runQuery.data;
    const run =
        candidate?.repositoryId === repositoryId &&
        candidate.prNumber === prNumber
            ? candidate
            : undefined;
    const [selectedProbeId, setSelectedProbeId] = useState<string>();
    const { view } = useRunStream(run?.runId, run?.state);
    const runPaths = useMemo(
        () => (run ? buildRunPaths(run, view.steps) : undefined),
        [run, view.steps],
    );
    const findings = useMemo(
        () => (run ? buildFindings(run, view.steps) : []),
        [run, view.steps],
    );

    if (
        (!selectedRunId && runs.isLoading) ||
        ((selectedRunId || latest) && runQuery.isLoading)
    ) {
        return (
            <div className="mt-6 flex flex-col gap-3" aria-busy="true">
                <span className="sr-only">Loading the Runtime run…</span>
                <Skeleton className="h-6 w-96" />
                <Skeleton className="h-32 w-full" />
            </div>
        );
    }
    if (
        (!selectedRunId && runs.isError) ||
        runQuery.isError ||
        (candidate && !run)
    ) {
        return (
            <div className="mt-6">
                <RuntimeErrorState
                    what="the Runtime run"
                    error={runs.error ?? runQuery.error}
                    onRetry={() =>
                        runs.isError ? runs.refetch() : runQuery.refetch()
                    }
                />
            </div>
        );
    }
    if (!run || !runPaths) {
        return (
            <div className="mt-6 flex flex-col gap-1 text-sm">
                <p className="text-text-primary">
                    Kody Runtime has not run on this pull request.
                </p>
                <p className="text-text-secondary">
                    Comment <code className="font-mono">@kody runtime</code> on
                    the PR, or set when it runs in the{" "}
                    <NextLink
                        href={`/settings/code-review/${encodeURIComponent(repositoryId)}/kody-runtime`}
                        className="text-primary-light hover:underline">
                        repository settings
                    </NextLink>
                    .
                </p>
            </div>
        );
    }

    const regressions = findings.filter(
        (f) => !f.intended && !f.matchesExpectation,
    ).length;
    const elapsed =
        run.finishedAt &&
        Date.parse(run.finishedAt) -
            Date.parse(run.startedAt ?? run.requestedAt);
    const selectedFinding =
        findings.find((finding) => finding.probeId === selectedProbeId) ??
        findings[0];
    return (
        <div className="mt-4 flex flex-col gap-4">
            <div className="text-text-secondary flex flex-wrap items-center gap-x-3 gap-y-2 text-sm">
                <h2 className="flex items-center gap-2">
                    <StatusChip
                        tone={
                            run.state === "regression"
                                ? "alert"
                                : runStateTone(run.state)
                        }>
                        {run.state === "regression" && regressions > 0
                            ? `${regressions} ${regressions === 1 ? "regression" : "regressions"}`
                            : runStateLabel(run.state)}
                    </StatusChip>
                    <span className="font-mono text-xs">
                        {shortSha(run.headSha)}
                    </span>
                    {typeof elapsed === "number" &&
                        Number.isFinite(elapsed) &&
                        elapsed >= 0 && (
                            <span className="text-text-tertiary text-xs">
                                {formatDurationMs(elapsed)}
                            </span>
                        )}
                </h2>
                <span className="ml-auto flex items-center gap-3">
                    <NextLink
                        href={`/runtime/runs/${encodeURIComponent(run.runId)}`}
                        className="text-text-tertiary text-xs hover:underline">
                        Full log
                    </NextLink>
                    <ApproveRunButton run={run} size="sm" />
                    <RerunButton run={run} size="sm" variant="secondary" />
                </span>
            </div>
            <RecipeChangedNotice run={run} />
            <div
                className={
                    findings.length > 1
                        ? "grid gap-3 xl:grid-cols-[minmax(10rem,1fr)_minmax(0,3fr)]"
                        : undefined
                }>
                {findings.length > 1 && (
                    <nav
                        aria-label="Runtime findings"
                        className="bg-card-lv1 flex min-w-0 flex-col gap-1 self-start rounded-xl p-2">
                        {findings.map((finding) => (
                            <Button
                                key={finding.probeId}
                                size="sm"
                                variant="helper"
                                aria-pressed={finding === selectedFinding}
                                data-active={finding === selectedFinding}
                                className="h-auto min-h-10 flex-col items-start justify-center gap-1 px-3 py-2 text-left whitespace-normal"
                                onClick={() =>
                                    setSelectedProbeId(finding.probeId)
                                }>
                                <span>{findingHeadline(finding)}</span>
                                <span className="text-text-tertiary text-xs font-normal">
                                    {finding.lanes &&
                                    hasBrowserEvidence(finding.lanes)
                                        ? "Browser evidence"
                                        : finding.route}
                                </span>
                            </Button>
                        ))}
                    </nav>
                )}
                <div className="min-w-0">
                    <ConnectedFindings
                        focused
                        run={run}
                        findings={
                            selectedFinding ? [selectedFinding] : findings
                        }
                        runPaths={runPaths}
                        live={!isTerminalRunState(run.state)}
                        patchOf={patchOf}
                    />
                </div>
            </div>
            <details className="text-sm">
                <summary className="text-text-secondary cursor-pointer">
                    What Kody tested
                </summary>
                <div className="mt-3 flex flex-col gap-3">
                    <p className="text-text-secondary">
                        {testedSummary(runPaths)} ·{" "}
                        {cellOwnerLabel(run.cellOwner)} · Cost{" "}
                        <RunCostTotal cost={run.cost} />
                    </p>
                    <TestedPaths run={run} runPaths={runPaths} />
                </div>
            </details>
        </div>
    );
}
