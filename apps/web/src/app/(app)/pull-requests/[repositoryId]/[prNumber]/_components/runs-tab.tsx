"use client";

import { Button } from "@components/ui/button";
import {
    usePullRequestRunDecision,
    type PullRequestExecution,
} from "@services/pull-requests";
import {
    knownStageErrorHint,
    reviewStatus,
} from "src/app/(app)/pull-requests/_components/pr-commit-timeline";
import {
    ReviewExecutionDetail,
    runFailureCause,
} from "src/app/(app)/pull-requests/_components/review-run-detail";
import { useSelectedTeamId } from "src/core/providers/selected-team-context";

import {
    decisionBadge,
    DecisionDetails,
    decisionSummary,
} from "./decision-card";

const runIdOf = (run: PullRequestExecution) =>
    run.executionId || run.automationExecution?.uuid || undefined;

/** The decision a run stored, as the list's chip shows it. "Off" is left out. */
function RunDecisionChip({ run }: { run: PullRequestExecution }) {
    const decision = run.approvalDecision;
    if (!decision || decision.kind === "disabled") return null;
    const badge = decisionBadge(decision);
    return (
        <span
            title={decisionSummary(decision)}
            className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${badge.tone}`}>
            {badge.label}
        </span>
    );
}

/**
 * The approval decision, policy results and risk one run stored. Mounted only
 * while the run is open, so each run's decision is read once it is looked at.
 */
function RunDecision({
    run,
    repositoryId,
    prNumber,
}: {
    run: PullRequestExecution;
    repositoryId: string;
    prNumber: number;
}) {
    const { teamId } = useSelectedTeamId();
    const decided =
        !!run.approvalDecision && run.approvalDecision.kind !== "disabled";
    const { data, isLoading, isError } = usePullRequestRunDecision(
        { repositoryId, prNumber, teamId, executionId: runIdOf(run) },
        decided,
    );
    if (!decided) return null;
    const view = data?.data;
    return (
        <section
            aria-label="Approval decision of this review"
            className="border-card-lv3/40 rounded-lg border px-3 py-2.5 text-xs">
            <h3 className="text-text-tertiary text-[11px] font-semibold tracking-wider uppercase">
                Approval decision
            </h3>
            {isLoading ? (
                <p className="text-text-tertiary mt-1.5">Loading…</p>
            ) : isError ? (
                <p className="text-text-tertiary mt-1.5">
                    Could not load this review&apos;s approval decision.
                </p>
            ) : view?.decision ? (
                <>
                    <p className="text-text-secondary mt-1.5">
                        {decisionSummary(view.decision)}
                    </p>
                    <DecisionDetails view={view} className="mt-2.5" />
                </>
            ) : (
                <p className="text-text-tertiary mt-1.5">
                    This review&apos;s stored decision could not be read.
                </p>
            )}
        </section>
    );
}

/** A line that says what could not be loaded, with the button to load it. */
function LoadRow({
    message,
    label,
    busy,
    onClick,
    className,
}: {
    message?: string;
    label: string;
    busy: boolean;
    onClick: () => void;
    className?: string;
}) {
    return (
        <div
            className={`flex items-center justify-center gap-3 text-xs ${className ?? ""}`}>
            {message && <span className="text-text-tertiary">{message}</span>}
            <Button
                size="xs"
                variant="helper"
                disabled={busy}
                onClick={onClick}>
                {busy ? "Loading…" : label}
            </Button>
        </div>
    );
}

/**
 * Every review run of the PR, newest first: how it went, why it failed or was
 * skipped, what it ran with less of, its stages, and the approval decision it
 * stored (#2955).
 */
export function PrRunsTab({
    runs,
    repositoryId,
    prNumber,
    loading,
    hasMore,
    canLoadMore,
    loadingMore,
    loadFailed,
    onLoadMore,
}: {
    /** Newest first. */
    runs: PullRequestExecution[];
    repositoryId: string;
    prNumber: number;
    /** The first page has not answered yet. */
    loading: boolean;
    /** Older runs exist that are not loaded. */
    hasMore: boolean;
    /** Whether the tab may load them, or has reached its cap. */
    canLoadMore: boolean;
    loadingMore: boolean;
    /** The first page, or the last older page asked for, failed. */
    loadFailed: boolean;
    /** Loads older runs, or the first page again after it failed. */
    onLoadMore: () => void;
}) {
    if (!runs.length) {
        if (loading)
            return (
                <p className="text-text-tertiary py-6 text-center text-sm">
                    Loading review runs…
                </p>
            );
        if (loadFailed)
            return (
                <LoadRow
                    className="py-6"
                    message="Review runs could not be loaded."
                    label="Try again"
                    busy={loadingMore}
                    onClick={onLoadMore}
                />
            );
        return (
            <p className="text-text-tertiary py-6 text-center text-sm">
                No review runs recorded for this PR.
            </p>
        );
    }
    return (
        <div className="space-y-3">
            {runs.map((run, index) => (
                <ReviewExecutionDetail
                    key={runIdOf(run) ?? `${run.prId}-${index}`}
                    execution={run}
                    // Counted from the oldest, so only once every run is loaded.
                    number={hasMore ? undefined : runs.length - index}
                    openByDefault={index === 0}
                    headerExtra={<RunDecisionChip run={run} />}>
                    <RunDecision
                        run={run}
                        repositoryId={repositoryId}
                        prNumber={prNumber}
                    />
                </ReviewExecutionDetail>
            ))}
            {hasMore &&
                (canLoadMore ? (
                    <LoadRow
                        className="pt-1"
                        message={
                            loadFailed
                                ? "Older runs could not be loaded."
                                : undefined
                        }
                        label={loadFailed ? "Try again" : "Load older runs"}
                        busy={loadingMore}
                        onClick={onLoadMore}
                    />
                ) : (
                    <p className="text-text-tertiary pt-1 text-center text-xs">
                        Showing the latest {runs.length} review runs.
                    </p>
                ))}
        </div>
    );
}

const NOTICE = {
    error: {
        lead: "The latest review failed",
        tone: "border-danger/30 bg-danger/5 text-danger",
    },
    partial_error: {
        lead: "The latest review finished with errors",
        tone: "border-warning/30 bg-warning/5 text-warning",
    },
    skipped: {
        lead: "The latest review was skipped",
        tone: "border-card-lv3/50 bg-card-lv1/60 text-text-secondary",
    },
} as const;

/**
 * One line above the diff when the PR's latest run did not go through: what
 * happened, why, and where to see the run. Shown even when earlier runs left
 * findings, which are then not from the latest commit.
 */
export function LatestRunNotice({
    run,
    hasFindings,
    onSeeRuns,
}: {
    run?: PullRequestExecution;
    hasFindings: boolean;
    onSeeRuns: () => void;
}) {
    if (!run) return null;
    const status = reviewStatus(run);
    if (
        status !== "error" &&
        status !== "partial_error" &&
        status !== "skipped"
    )
        return null;
    const notice = NOTICE[status];
    const cause = runFailureCause(run);
    const hint = cause ? knownStageErrorHint(cause) : null;
    return (
        <div
            role="status"
            className={`mb-3 flex flex-wrap items-center justify-between gap-x-3 gap-y-1 rounded-lg border px-4 py-2 text-xs ${notice.tone}`}>
            <p className="min-w-0 break-words">
                {notice.lead}
                {cause ? `: ${cause}` : "."}
                {hasFindings && status !== "partial_error" && (
                    <span className="text-text-tertiary">
                        {" "}
                        The findings below are from earlier reviews.
                    </span>
                )}
                {hint && (
                    <span className="text-text-secondary block">{hint}</span>
                )}
            </p>
            <button
                type="button"
                onClick={onSeeRuns}
                className="text-text-secondary hover:text-text-primary shrink-0 underline-offset-2 hover:underline">
                See runs
            </button>
        </div>
    );
}
