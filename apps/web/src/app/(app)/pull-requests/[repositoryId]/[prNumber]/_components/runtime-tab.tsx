"use client";

import { useMemo, useState } from "react";
import NextLink from "next/link";
import { ConnectedFindings } from "@components/runtime/connected-findings";
import { RuntimeErrorState } from "@components/runtime/empty-state";
import { RecipeChangedNotice } from "@components/runtime/recipe-changed-notice";
import { ApproveRunButton, RerunButton } from "@components/runtime/run-actions";
import { RunCostTotal } from "@components/runtime/run-cost";
import { RunSuiteTab } from "@components/runtime/run-suite";
import { StatusChip } from "@components/runtime/status-chip";
import { TestedPaths, testedSummary } from "@components/runtime/tested-paths";
import { Button } from "@components/ui/button";
import { Skeleton } from "@components/ui/skeleton";
import type { RuntimeRun } from "@services/runtime/contracts";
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
    useRunSuite,
    useRuntimeRun,
    useRuntimeRuns,
} from "@services/runtime/queries";
import { ArrowUpRight, ChevronRightIcon } from "lucide-react";

function PrRunSuite({ run }: { run: RuntimeRun }) {
    const { data: suite } = useRunSuite(
        run.runId,
        !isTerminalRunState(run.state),
    );
    if (!suite) return null;

    return (
        <section aria-label="E2E suite" className="flex min-w-0 flex-col gap-3">
            <h2 className="text-text-primary text-base font-semibold">
                E2E suite
            </h2>
            <RunSuiteTab run={run} suite={suite} />
        </section>
    );
}

/**
 * The Proof tab of a PR (screen 8): the latest Run of this PR, leading with
 * clear side-by-side evidence and tested paths without duplicating the right rail.
 */
export function PrRuntimeTab({
    repositoryId,
    prNumber,
    patchFiles,
    selectedRunId,
    latestRunId,
}: {
    repositoryId: string;
    prNumber: number;
    selectedRunId?: string;
    /** Latest Run id already fetched by the PR header; skips the extra list round-trip. */
    latestRunId?: string;
    /** The files the Files view already loaded: the finding's diff hunk is cut from them. */
    patchFiles?: { filename: string; patch?: string }[];
}) {
    const patchOf = (file: string) =>
        patchFiles?.find((f) => f.filename === file)?.patch;
    const knownRunId = selectedRunId ?? latestRunId;
    const runs = useRuntimeRuns({
        repositoryId: knownRunId ? undefined : repositoryId,
        prNumber,
        limit: 1,
    });
    const latest = runs.data?.[0];
    const resolvedRunId = knownRunId ?? latest?.runId;
    const runQuery = useRuntimeRun(resolvedRunId);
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
        (!knownRunId && runs.isLoading) ||
        (resolvedRunId && runQuery.isLoading)
    ) {
        return (
            <div className="mt-6 flex flex-col gap-3" aria-busy="true">
                <span className="sr-only">Loading Proof run…</span>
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
                    what="the Proof run"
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
            <div className="border-card-lv3/60 bg-card-lv1 mt-4 flex flex-col gap-1.5 rounded-xl border px-5 py-4 text-sm">
                <p className="text-text-primary font-medium">
                    Proof has not run on this pull request yet.
                </p>
                <p className="text-text-secondary">
                    Comment{" "}
                    <code className="border-card-lv3/50 bg-card-lv2 rounded-md border px-1.5 py-0.5 font-mono text-xs">
                        @kody runtime
                    </code>{" "}
                    on the PR, or configure automatic triggers in{" "}
                    <NextLink
                        href={`/settings/code-review/${encodeURIComponent(repositoryId)}/routing`}
                        className="text-primary-light hover:underline">
                        Code Review → Routing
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
        <div className="mt-3 flex flex-col gap-4">
            <div className="border-card-lv3/60 bg-card-lv1 flex flex-wrap items-center justify-between gap-3 rounded-xl border px-4 py-3 text-sm">
                <h2 className="flex flex-wrap items-center gap-x-2 gap-y-1.5">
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
                    <span className="text-text-secondary text-xs font-medium">
                        {testedSummary(runPaths)}
                    </span>
                    <span
                        aria-hidden
                        className="text-text-tertiary/60 text-xs">
                        ·
                    </span>
                    <span className="text-text-tertiary font-mono text-xs">
                        {shortSha(run.headSha)}
                    </span>
                    {typeof elapsed === "number" &&
                        Number.isFinite(elapsed) &&
                        elapsed >= 0 && (
                            <>
                                <span
                                    aria-hidden
                                    className="text-text-tertiary/60 text-xs">
                                    ·
                                </span>
                                <span className="text-text-tertiary text-xs">
                                    {formatDurationMs(elapsed)}
                                </span>
                            </>
                        )}
                </h2>
                <div className="flex items-center gap-2">
                    <ApproveRunButton run={run} size="sm" />
                    <RerunButton run={run} size="xs" variant="secondary" />
                    <NextLink
                        href={`/runtime/runs/${encodeURIComponent(run.runId)}`}
                        className="border-card-lv3/50 bg-card-lv2/70 text-text-secondary hover:bg-card-lv2 hover:text-text-primary inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors">
                        Full run report
                        <ArrowUpRight className="size-3.5" />
                    </NextLink>
                </div>
            </div>

            <RecipeChangedNotice run={run} />

            <div
                className={
                    findings.length > 1
                        ? "grid gap-3 xl:grid-cols-[minmax(12rem,1fr)_minmax(0,3fr)]"
                        : undefined
                }>
                {findings.length > 1 && (
                    <nav
                        aria-label="Proof findings"
                        className="border-card-lv3/60 bg-card-lv1 flex min-w-0 flex-col gap-1 self-start rounded-xl border p-2">
                        {findings.map((finding) => (
                            <Button
                                key={finding.probeId}
                                size="sm"
                                variant="helper"
                                aria-pressed={finding === selectedFinding}
                                data-active={finding === selectedFinding}
                                className="h-auto min-h-10 flex-col items-start justify-center gap-0.5 rounded-lg px-3 py-2 text-left whitespace-normal"
                                onClick={() =>
                                    setSelectedProbeId(finding.probeId)
                                }>
                                <span className="text-xs font-medium">
                                    {findingHeadline(finding)}
                                </span>
                                <span className="text-text-tertiary font-mono text-[11px] font-normal">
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

            <PrRunSuite key={run.runId} run={run} />

            <details
                open={findings.length === 0 && !runPaths.compared}
                className="group border-card-lv3/60 bg-card-lv1 overflow-hidden rounded-xl border text-sm">
                <summary className="hover:bg-card-lv2/30 focus-visible:bg-card-lv2/50 focus-visible:ring-primary-light/40 flex cursor-pointer list-none flex-wrap items-center justify-between gap-3 px-4 py-3 outline-none transition-colors focus:outline-none focus-visible:ring-1 focus-visible:ring-inset [&::-webkit-details-marker]:hidden">
                    <span className="flex items-center gap-2">
                        <ChevronRightIcon
                            aria-hidden
                            className="text-text-tertiary size-4 shrink-0 transition-transform group-open:rotate-90"
                        />
                        <span className="text-text-primary font-medium">
                            What Kody tested
                        </span>
                    </span>
                    <span className="text-text-tertiary text-xs">
                        {testedSummary(runPaths)} ·{" "}
                        {cellOwnerLabel(run.cellOwner)} ·{" "}
                        <RunCostTotal cost={run.cost} />
                    </span>
                </summary>
                <div className="border-card-lv3/45 bg-background/35 border-t px-4 py-3.5">
                    <TestedPaths run={run} runPaths={runPaths} />
                </div>
            </details>
        </div>
    );
}
