"use client";

import type { ComponentProps, ReactNode } from "react";
import NextLink from "next/link";
import { Badge } from "@components/ui/badge";
import { Button, buttonVariants } from "@components/ui/button";
import { toast } from "@components/ui/toaster/use-toast";
import {
    Tooltip,
    TooltipContent,
    TooltipTrigger,
} from "@components/ui/tooltip";
import { usePermissionOnEvery } from "@services/permissions/hooks";
import { Action, ResourceType } from "@services/permissions/types";
import {
    durationBetween,
    formatDurationMs,
    shortRepositoryName,
} from "@services/runtime/format";
import {
    isUnreachableOnly,
    runStateLabel,
    type Tone,
} from "@services/runtime/labels";
import { runtimeErrorMessage } from "@services/runtime/model/errors";
import {
    failureWords,
    otherEnvironmentsOf,
    otherEnvironmentWords,
    queuedRunCount,
    regressionSentence,
    runCell,
    runHref,
    type PrRuntime,
    type PrRunView,
} from "@services/runtime/model/pull-request-runs";
import { useRequestPullRequestRun } from "@services/runtime/pull-request-runs";
import { PlayIcon } from "lucide-react";
import { cn } from "src/core/utils/components";

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/**
 * "Run on this PR": a Run on the PR's current head. Hidden (`fallback`
 * instead) for whoever may not start Runs on every repository of the
 * environments that would run (`repositoryIds`, requestRunRepositoryIds):
 * the machine holds all their code. The screen stays where it is: the row
 * (or the card) turns into the live Run once the list refreshes.
 */
export const RequestRunButton = ({
    repositoryId,
    prNumber,
    repositoryIds,
    fallback = null,
    label = "Run on this PR",
    size = "xs",
    iconOnly = false,
}: {
    repositoryId: string;
    prNumber: number;
    /** Every repository the Run would hold; the PR's own when absent. */
    repositoryIds?: readonly string[];
    fallback?: ReactNode;
    label?: string;
    size?: ComponentProps<typeof Button>["size"];
    /** A play icon with the label as its name: for a list where every row could offer it. */
    iconOnly?: boolean;
}) => {
    const request = useRequestPullRequestRun();
    const allowed = usePermissionOnEvery(
        Action.Create,
        ResourceType.RuntimeRun,
        repositoryIds?.length ? repositoryIds : [repositoryId],
    );
    if (!allowed) return <>{fallback}</>;
    return (
        <Button
            size={iconOnly ? "icon-xs" : size}
            variant="helper"
            aria-label={iconOnly ? label : undefined}
            title={iconOnly ? label : undefined}
            leftIcon={iconOnly ? undefined : <PlayIcon />}
            loading={request.isPending}
            onClick={(e) => {
                e.stopPropagation();
                // No environment named: the API starts one Run per
                // environment that runs this repository's pull requests.
                request.mutate(
                    { repositoryId, prNumber },
                    {
                        onSuccess: (answer) => {
                            const n = queuedRunCount(answer);
                            toast({
                                variant: "success",
                                title:
                                    n > 1 ? `${n} runs queued` : "Run queued",
                                description:
                                    n > 1
                                        ? `One in each environment that runs this repository's pull requests, on the latest commit.`
                                        : "Kody Runtime runs it on the latest commit of this pull request.",
                            });
                        },
                        onError: (error) =>
                            toast({
                                variant: "danger",
                                title: "Couldn't start a run",
                                description: runtimeErrorMessage(error, {
                                    fallback: "Try again in a moment.",
                                    403: "Only people allowed to start Runs on every repository of this environment can start one.",
                                }),
                            }),
                    },
                );
            }}>
            {iconOnly ? <PlayIcon /> : label}
        </Button>
    );
};

const envName = (name: string) => shortRepositoryName(name) ?? name;

/**
 * "+N environments": the other systems the PR's repository is part of, each
 * with its own latest verdict, on hover or focus. Nothing for one
 * environment.
 */
export const OtherEnvironmentsHint = ({
    runtime,
}: {
    runtime: PrRuntime | undefined;
}) => {
    const others = runtime ? otherEnvironmentsOf(runtime) : [];
    if (!others.length) return null;
    const lines = others.map(
        (o) => `${envName(o.name)}: ${otherEnvironmentWords(o)}`,
    );
    const text = `+${others.length} environment${others.length === 1 ? "" : "s"}`;
    return (
        <Tooltip>
            <TooltipTrigger
                type="button"
                onClick={(e) => e.stopPropagation()}
                aria-label={`${text}. ${lines.join(". ")}.`}
                className="text-text-tertiary hover:text-text-secondary focus-visible:ring-ring w-fit rounded text-xs underline decoration-dotted underline-offset-2 focus-visible:ring-2 focus-visible:outline-none">
                {text}
            </TooltipTrigger>
            <TooltipContent>
                <ul className="flex flex-col gap-0.5">
                    {others.map((o, i) => (
                        <li key={o.environmentId}>
                            {o.run ? (
                                <NextLink
                                    href={runHref(o.run.runId)}
                                    className="hover:underline">
                                    {lines[i]}
                                </NextLink>
                            ) : (
                                lines[i]
                            )}
                        </li>
                    ))}
                </ul>
            </TooltipContent>
        </Tooltip>
    );
};

const runtimeExecutionFailed = (state: PrRunView["state"]) =>
    state === "errored" || state === "halted";

/** Execution status is separate from the verdict about the code under test. */
export const RuntimeExecutionStep = ({
    run,
    repositoryId,
    prNumber,
    timezone,
}: {
    run: PrRunView;
    repositoryId: string;
    prNumber: number;
    timezone?: string | null;
}) => {
    const outcome = runCell(run);
    const failed = runtimeExecutionFailed(run.state);
    const completed =
        run.state === "regression" || run.state === "no_regressions";
    // "Review as code" is neutral, as its check is: nothing waits for a rerun.
    const partial =
        (run.state === "partly_tested" && !isUnreachableOnly(run)) ||
        run.state === "could_not_boot" ||
        run.state === "timed_out";
    const started = run.startedAt ?? run.requestedAt;
    const duration = durationBetween(started, run.finishedAt);
    const detailHref = `/pull-requests/${encodeURIComponent(repositoryId)}/${prNumber}?tab=runtime&run=${encodeURIComponent(run.runId)}`;
    return (
        <li className="flex items-start gap-3 text-sm">
            <span
                aria-hidden
                className={cn(
                    "mt-1.5 size-2.5 shrink-0 rounded-full",
                    failed
                        ? "bg-danger"
                        : completed
                          ? "bg-success"
                          : partial
                            ? "bg-warning"
                            : outcome.kind === "running"
                              ? "bg-info"
                              : "bg-card-lv3",
                )}
            />
            <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                    <span className="text-text-primary font-medium">
                        Kody Runtime
                    </span>
                    <Badge
                        variant={
                            failed
                                ? "error"
                                : completed
                                  ? "success"
                                  : outcome.kind === "running"
                                    ? "in-progress"
                                    : "helper"
                        }
                        className={
                            partial ? "bg-warning/10 text-warning" : undefined
                        }>
                        {failed
                            ? "Run failed"
                            : completed
                              ? "Completed"
                              : outcome.kind === "running" ||
                                  outcome.kind === "other"
                                ? outcome.label
                                : runStateLabel(run.state)}
                    </Badge>
                </div>
                {outcome.kind === "regression" && (
                    <p className="text-text-secondary text-xs">
                        {failureWords(outcome)}
                        {run.firstRegression && (
                            <>
                                {" "}
                                ·{" "}
                                {regressionSentence(
                                    run.firstRegression,
                                    run.baseBranch,
                                )}
                            </>
                        )}
                    </p>
                )}
                {outcome.kind === "clean" && (
                    <p className="text-text-secondary text-xs">
                        No regressions found
                    </p>
                )}
                {duration !== undefined && (
                    <p className="text-text-tertiary text-xs tabular-nums">
                        Duration: {formatDurationMs(duration)}
                    </p>
                )}
                {Number.isFinite(Date.parse(started)) && (
                    <p className="text-text-tertiary text-xs tabular-nums">
                        Started:{" "}
                        {new Intl.DateTimeFormat("en-CA", {
                            dateStyle: "short",
                            timeStyle: "short",
                            timeZone: timezone ?? "UTC",
                        }).format(new Date(started))}
                    </p>
                )}
                <NextLink
                    href={detailHref}
                    className={cn(
                        buttonVariants({ variant: "helper", size: "xs" }),
                        "mt-1.5",
                    )}>
                    {failed ? "View Run details" : "View Runtime result"}
                </NextLink>
            </div>
        </li>
    );
};
