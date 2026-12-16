"use client";

import { Fragment, type ReactNode } from "react";
import type { PullRequestExecution } from "@services/pull-requests";
import { shortSha } from "@services/runtime/format";
import {
    canRequestRun,
    requestRunRepositoryIds,
    type PrRuntime,
    type PrRunView,
} from "@services/runtime/model/pull-request-runs";

import { RequestRunButton, RuntimeExecutionStep } from "./pr-runtime";
import type { PullRequestExecutionGroup } from "./types";

const reviewKeyOf = (execution: PullRequestExecution, index: number) =>
    execution.executionId ||
    execution.automationExecution?.uuid ||
    `${execution.prId}-${execution.automationExecution?.createdAt ?? execution.updatedAt ?? execution.createdAt}-${index}`;

/** A review skipped after a failed stage shows the execution error. */
export const reviewStatus = (execution: PullRequestExecution) => {
    const status = execution.automationExecution?.status ?? "pending";
    return status === "skipped" &&
        execution.codeReviewTimeline?.some((item) => item.status === "error")
        ? "error"
        : status;
};

/** A plain sentence for a step error whose cause is known, else null. */
export const knownStageErrorHint = (message: string | undefined) => {
    const m = message ?? "";
    if (/installation-access-token/i.test(m) && /not found/i.test(m))
        return "GitHub can't find the Kodus app on this repository: reinstall the app or give it access to the repository, then review again.";
    return null;
};

/** Pair each Run with the newest review of its exact commit. */
export const PrCommitTimeline = ({
    group,
    runtime,
    timezone,
    renderReview,
}: {
    group: PullRequestExecutionGroup;
    runtime?: PrRuntime;
    timezone?: string | null;
    renderReview: (input: {
        execution: PullRequestExecution;
        number: number;
        openByDefault: boolean;
        run?: PrRunView;
    }) => ReactNode;
}) => {
    const { latest, executions, reviewCount } = group;
    const runsByCommit = new Map(
        runtime?.commits.map((run) => [run.headSha.toLowerCase(), run]),
    );
    const latestCommit = latest.reviewedCommitSha?.toLowerCase();
    const hasRunOnLatestReview =
        latestCommit !== undefined && runsByCommit.has(latestCommit);
    return (
        <div className="space-y-3">
            {executions.map((execution, index) => {
                const sha = execution.reviewedCommitSha?.toLowerCase();
                const run = sha ? runsByCommit.get(sha) : undefined;
                if (sha) runsByCommit.delete(sha);
                return (
                    <Fragment key={reviewKeyOf(execution, index)}>
                        {renderReview({
                            execution,
                            number: reviewCount - index,
                            openByDefault: index === 0,
                            run,
                        })}
                    </Fragment>
                );
            })}
            {[...runsByCommit.values()].map((run) => (
                <section
                    key={run.runId}
                    aria-label={`Runtime on commit ${shortSha(run.headSha)}`}
                    className="border-card-lv3/50 bg-card-lv1/60 space-y-2 rounded-xl border p-4">
                    <p className="text-text-tertiary font-mono text-xs">
                        {shortSha(run.headSha)}
                    </p>
                    <ol>
                        <RuntimeExecutionStep
                            run={run}
                            timezone={timezone}
                            repositoryId={latest.repositoryId}
                            prNumber={latest.prNumber}
                        />
                    </ol>
                </section>
            ))}
            {runtime && canRequestRun(runtime) && !hasRunOnLatestReview && (
                <RequestRunButton
                    repositoryId={latest.repositoryId}
                    prNumber={latest.prNumber}
                    repositoryIds={requestRunRepositoryIds(runtime)}
                />
            )}
        </div>
    );
};
