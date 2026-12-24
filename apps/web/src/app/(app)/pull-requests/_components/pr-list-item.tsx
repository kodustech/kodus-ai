"use client";

import { useState } from "react";
import NextLink from "next/link";
import { Badge } from "@components/ui/badge";
import { Button } from "@components/ui/button";
import {
    Tooltip,
    TooltipContent,
    TooltipTrigger,
} from "@components/ui/tooltip";
import { useGetTimezone } from "@services/organizationParameters/hooks";
import {
    buildPullRequestUrl,
    buildReviewDeepLinkUrl,
    usePrefetchPullRequestReview,
} from "@services/pull-requests";
import type {
    PrRuntime,
    PrRuntimeCell,
} from "@services/runtime/model/pull-request-runs";
import {
    ArrowRightIcon,
    CheckIcon,
    ChevronDownIcon,
    ClockIcon,
    ExternalLinkIcon,
    FilterIcon,
    FolderIcon,
    GitBranchIcon,
    GitPullRequestIcon,
    MessageSquareIcon,
    UserIcon,
} from "lucide-react";
import { cn } from "src/core/utils/components";

import { PrCommitTimeline } from "./pr-commit-timeline";
import { RuntimeExecutionStep } from "./pr-runtime";
import { latestReviewMode, ReviewModeTag } from "./review-mode-tag";
import {
    getStatusBadge,
    ReviewExecutionDetail,
    TimeAgoDisplay,
} from "./review-run-detail";
import type { PullRequestExecutionGroup } from "./types";

export { ReviewNotices } from "./review-run-detail";

/** The Runtime state of one row: what the viewer may read, and the page's answer for this PR. */
export interface PrRowRuntime {
    /** The viewer may read Runtime Runs of this PR's repository. */
    canRead: boolean;
    data?: PrRuntime;
    /** Absent while the page's Runtime state loads. */
    cell?: PrRuntimeCell;
    /** Asks again for the Runtime state that could not be read. */
    retry?: () => void;
}

interface PrListItemProps {
    group: PullRequestExecutionGroup;
    runtime?: PrRowRuntime;
}

// Shared column template for the collapsed row AND the table header in
// pr-data-table.tsx, so the two stay aligned. Fixed trailing columns are
// deterministic across every virtualized row (same container width → same
// widths), and the identity column flexes + truncates. Columns:
// chevron | pull request (identity, grows) | reviews | suggestions | status.
// Identity takes all free space so the three metric columns sit flush at the
// right edge and the grid always fits its container (no trailing slack track,
// which on wide viewports left a large dead zone on the right). Rows and the
// header share this template, so they stay aligned.
export const PR_ROW_GRID =
    "grid grid-cols-[1.25rem_minmax(0,1fr)_8rem_6.5rem_8.5rem] items-center gap-x-4";

export const PrListItem = ({ group, runtime }: PrListItemProps) => {
    const { latest, executions, reviewCount } = group;
    // What the PR stands on, from the server: its newest finished run that
    // decided, the same the PR page's card reads. A review still running has
    // not decided; a failed lookup leaves this row's own run.
    const reviewRunning =
        latest.automationExecution?.status === "in_progress" ||
        latest.automationExecution?.status === "pending";
    const approval = reviewRunning
        ? undefined
        : (latest.prApprovalDecision ?? latest.approvalDecision);
    const grid = PR_ROW_GRID;
    const timezone = useGetTimezone();
    const prefetchReview = usePrefetchPullRequestReview();
    // Warm the review screen's blocking query on intent (hover/focus of a link
    // into it). Idempotent and deduped by a staleTime, so wiring it to several
    // entry points costs nothing extra.
    const prefetchThisReview = () =>
        prefetchReview(latest.repositoryId, latest.prNumber);

    // Status cue on the row's leading edge so a failed review is caught on the
    // first downward scan, not last (it lives in the far-right STATUS column).
    // Saturated color is reserved for actionable failures — every other state
    // (success / merged / skipped / pending) keeps a transparent edge so the
    // list stays quiet and the red/amber bars are the only things that pop.
    const rowStatus = latest.merged
        ? "merged"
        : latest.automationExecution?.status || "pending";
    const rowAccent =
        latest.approvalReasonDeliveryFailure || rowStatus === "error"
            ? "border-l-danger/70"
            : rowStatus === "partial_error"
              ? "border-l-warning/70"
              : "border-l-transparent";
    const [isOpen, setIsOpen] = useState(false);
    const prUrl = buildPullRequestUrl(latest);
    // The review screen already deep-links to a finding via
    // `?file=<path>&suggestion=<id>` (scrolls to it and lights it up). The list
    // only knows counts, so the backend tags each row with the delivered
    // finding that most wants attention; pass it through so the count click
    // lands on that comment instead of the top of a large diff.
    const reviewHref = buildReviewDeepLinkUrl(
        latest.repositoryId,
        latest.prNumber,
        latest.firstSentSuggestion,
    );

    return (
        <div
            className={cn("border-card-lv3/30 border-b border-l-2", rowAccent)}>
            <div
                role="button"
                tabIndex={0}
                className={cn(
                    "cursor-pointer px-5 py-3",
                    grid,
                    isOpen
                        ? "bg-card-lv2/40 hover:bg-card-lv2/50"
                        : "hover:bg-card-lv1/70",
                )}
                onClick={() => setIsOpen(!isOpen)}>
                <ChevronDownIcon
                    className={cn(
                        "text-text-tertiary size-4 shrink-0 transition-transform duration-200",
                        isOpen && "text-text-secondary rotate-180",
                    )}
                />

                {/* Identity column: PR# + title (links out to the provider) with
                    a metadata subline (repo · branch · opened · author). Keeps
                    the card richness inside a single aligned table column. */}
                <div className="min-w-0">
                    <div className="flex min-w-0 items-center gap-2">
                        <Tooltip>
                            <TooltipTrigger asChild>
                                <span className="text-text-secondary flex shrink-0 items-center gap-1 font-mono text-xs tabular-nums">
                                    <GitPullRequestIcon className="size-3.5 shrink-0" />
                                    #{latest.prNumber}
                                </span>
                            </TooltipTrigger>
                            <TooltipContent className="text-xs">
                                Pull request number
                            </TooltipContent>
                        </Tooltip>
                        {/* Title is the row's primary action: it routes to the
                            internal review-detail view and prefetches it on
                            intent. White at rest, the accent only under the
                            pointer: a list of amber titles spends the one
                            accent on every row. stopPropagation
                            keeps a title click a navigation, not a row-expand.
                            The native title attribute surfaces the full text
                            only when it's truncated. */}
                        <NextLink
                            href={`/pull-requests/${latest.repositoryId}/${latest.prNumber}`}
                            title={latest.title}
                            onClick={(e) => e.stopPropagation()}
                            onMouseEnter={prefetchThisReview}
                            onFocus={prefetchThisReview}
                            className="text-primary-light hover:text-primary-light min-w-0 truncate text-sm font-semibold transition-colors hover:underline">
                            {latest.title}
                        </NextLink>
                        {/* Secondary escape hatch: open the PR on its Git
                            provider. Muted at rest so it reads as secondary to
                            the internal title link; labeled for screen readers
                            and hover. */}
                        <Tooltip>
                            <TooltipTrigger asChild>
                                <a
                                    href={prUrl}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    aria-label="Open on Git provider"
                                    onClick={(e) => e.stopPropagation()}
                                    className="text-text-tertiary hover:text-primary-light shrink-0 transition-colors">
                                    <ExternalLinkIcon className="size-3.5" />
                                </a>
                            </TooltipTrigger>
                            <TooltipContent className="text-xs">
                                Open on Git provider
                            </TooltipContent>
                        </Tooltip>
                    </div>

                    <div className="text-text-secondary mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
                        {/* Field-name tooltips on the icon-only metadata. The
                            shared TooltipContent now portals to <body>, so these
                            no longer clip against the scroll container / sticky
                            header. */}
                        <Tooltip>
                            <TooltipTrigger asChild>
                                <span className="flex max-w-[16rem] min-w-0 items-center gap-1">
                                    <FolderIcon className="size-3 shrink-0" />
                                    <span className="truncate">
                                        {latest.repositoryName}
                                    </span>
                                </span>
                            </TooltipTrigger>
                            <TooltipContent className="text-xs">
                                Repository
                            </TooltipContent>
                        </Tooltip>
                        <Tooltip>
                            <TooltipTrigger asChild>
                                {/* A ceiling, not a width: `min-w-0` lets this
                                    shrink and truncate exactly as before when
                                    the row is tight, so the wider cap only
                                    cashes out on screens that have the room.
                                    14rem cut most branch names in half while
                                    the column beside them sat empty. */}
                                <span className="flex max-w-[26rem] min-w-0 items-center gap-1">
                                    <GitBranchIcon className="size-3 shrink-0" />
                                    <span className="truncate font-mono">
                                        {latest.headBranchRef}
                                    </span>
                                </span>
                            </TooltipTrigger>
                            <TooltipContent className="text-xs">
                                Source branch
                            </TooltipContent>
                        </Tooltip>
                        <ReviewModeTag mode={latestReviewMode(executions)} />
                        {/* "opened" already carries its own label + the
                            TimeAgoDisplay tooltip shows the exact date. */}
                        <span className="flex items-center gap-1 tabular-nums">
                            <ClockIcon className="size-3 shrink-0" />
                            <span>
                                opened{" "}
                                <TimeAgoDisplay
                                    dateString={latest.createdAt}
                                    timezone={timezone}
                                />
                            </span>
                        </span>
                        {latest.author?.name && (
                            <Tooltip>
                                <TooltipTrigger asChild>
                                    <span className="flex min-w-0 items-center gap-1">
                                        <UserIcon className="size-3 shrink-0" />
                                        <span className="max-w-[12rem] truncate">
                                            {latest.author.name}
                                        </span>
                                    </span>
                                </TooltipTrigger>
                                <TooltipContent className="text-xs">
                                    Author
                                </TooltipContent>
                            </Tooltip>
                        )}
                    </div>
                </div>

                {/* Reviews column: how many times Kody reviewed this PR and how
                    recently — the core "is the review keeping up?" signal.
                    Labeled by the table header. */}
                <div className="text-text-secondary flex min-w-0 flex-col gap-0.5 text-xs tabular-nums">
                    <Tooltip>
                        <TooltipTrigger asChild>
                            <span className="text-text-primary flex w-fit items-center gap-1 font-medium">
                                <MessageSquareIcon className="text-text-tertiary size-3.5 shrink-0" />
                                {reviewCount}
                            </span>
                        </TooltipTrigger>
                        <TooltipContent className="text-xs">
                            {reviewCount === 1
                                ? "1 Kody review on this PR"
                                : `${reviewCount} Kody reviews on this PR`}
                        </TooltipContent>
                    </Tooltip>
                    {latest.automationExecution?.createdAt && (
                        <span className="text-text-secondary truncate">
                            <TimeAgoDisplay
                                dateString={
                                    latest.automationExecution.createdAt
                                }
                                timezone={timezone}
                            />
                        </span>
                    )}
                </div>

                {/* Suggestions column: delivered (green) / filtered (red),
                    straight from the code_review_execution counts. Both always
                    shown so "0 / 0" reads as "reviewed, nothing to send" — not
                    as missing data. */}
                <NextLink
                    href={reviewHref}
                    // Icons and bare numbers give this link no accessible name
                    // of its own; spell out where it goes.
                    aria-label="Open review at the delivered suggestions"
                    onClick={(e) => e.stopPropagation()}
                    onMouseEnter={prefetchThisReview}
                    onFocus={prefetchThisReview}
                    className="hover:bg-card-lv3/40 flex w-fit items-center gap-1.5 rounded-md px-1 py-1 transition-colors">
                    {/* Delivered — check icon disambiguates it from the
                        held-back chip beside it. Green only when there's
                        something to celebrate; a 0 is neutral grey, not green. */}
                    <Tooltip>
                        <TooltipTrigger asChild>
                            <span
                                className={cn(
                                    "inline-flex min-w-7 items-center justify-center gap-1 rounded-md px-2 py-0.5 text-xs font-medium tabular-nums",
                                    latest.suggestionsCount.sent > 0
                                        ? "bg-success/10 text-success"
                                        : "text-text-tertiary",
                                )}>
                                <CheckIcon className="size-3 shrink-0" />
                                {latest.suggestionsCount.sent}
                            </span>
                        </TooltipTrigger>
                        <TooltipContent className="text-xs">
                            Delivered on this PR
                        </TooltipContent>
                    </Tooltip>
                    {/* Held back by config — filter icon. Muted red only when
                        non-zero; a 0 is neutral grey. */}
                    <Tooltip>
                        <TooltipTrigger asChild>
                            <span
                                className={cn(
                                    "inline-flex min-w-7 items-center justify-center gap-1 rounded-md px-2 py-0.5 text-xs font-medium tabular-nums",
                                    latest.suggestionsCount.filtered > 0
                                        ? "bg-danger/10 text-danger"
                                        : "text-text-tertiary",
                                )}>
                                <FilterIcon className="size-3 shrink-0" />
                                {latest.suggestionsCount.filtered}
                            </span>
                        </TooltipTrigger>
                        <TooltipContent className="text-xs">
                            Held back by your review configuration
                        </TooltipContent>
                    </Tooltip>
                </NextLink>

                {/* The approval notice is separate from review execution status.
                    Keep it visible even if the PR has since been merged. */}
                <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                    {latest.approvalReasonDeliveryFailure && (
                        <Tooltip>
                            <TooltipTrigger asChild>
                                <Badge
                                    tabIndex={0}
                                    variant="helper"
                                    className="bg-danger/10 text-danger ring-danger/40 whitespace-nowrap ring-1">
                                    Approval note unverified
                                </Badge>
                            </TooltipTrigger>
                            <TooltipContent className="max-w-sm text-xs break-words normal-case">
                                Kody could not confirm the{" "}
                                {latest.approvalReasonDeliveryFailure
                                    .decision === "hold"
                                    ? "hold"
                                    : "approval"}{" "}
                                reason appeared on the PR. Kody's reason:{" "}
                                {latest.approvalReasonDeliveryFailure.reason}
                                {
                                    " Check the repository integration permissions and the PR comments."
                                }
                            </TooltipContent>
                        </Tooltip>
                    )}
                    {(approval?.kind === "approve" ||
                        approval?.kind === "hold") && (
                        <Tooltip>
                            <TooltipTrigger asChild>
                                <Badge
                                    tabIndex={0}
                                    variant="helper"
                                    className="whitespace-nowrap">
                                    {approval.kind === "approve"
                                        ? "Auto-approved"
                                        : approval.heldBy === "risk"
                                          ? "Held by risk"
                                          : "Approval held"}
                                </Badge>
                            </TooltipTrigger>
                            <TooltipContent className="max-w-sm text-xs break-words normal-case">
                                {approval.kind === "approve" &&
                                approval.matchedPolicy
                                    ? `Approved by policy ${approval.matchedPolicy.name}.`
                                    : approval.reason}
                            </TooltipContent>
                        </Tooltip>
                    )}
                    {latest.merged ? (
                        <Badge variant="primary" className="whitespace-nowrap">
                            Merged
                        </Badge>
                    ) : (
                        getStatusBadge(
                            latest.automationExecution?.status || "pending",
                            latest.automationExecution?.errorMessage,
                        )
                    )}
                </div>
            </div>

            {isOpen && (
                <div className="bg-card-lv2/20 px-4 pt-2 pb-6">
                    <div className="mt-1 mb-3 flex justify-end">
                        <NextLink
                            href={`/pull-requests/${latest.repositoryId}/${latest.prNumber}`}
                            onClick={(e) => e.stopPropagation()}
                            onMouseEnter={prefetchThisReview}
                            onFocus={prefetchThisReview}
                            className="text-text-tertiary hover:text-primary-light inline-flex items-center gap-1 text-xs font-medium transition-colors">
                            Open full review
                            <ArrowRightIcon className="size-3.5" />
                        </NextLink>
                    </div>
                    {runtime?.canRead &&
                        runtime.cell?.kind === "unavailable" && (
                            <div className="text-text-secondary mb-3 flex items-center gap-2 text-xs">
                                Runtime status unavailable
                                {runtime.retry && (
                                    <Button
                                        size="xs"
                                        variant="helper"
                                        onClick={runtime.retry}>
                                        Retry
                                    </Button>
                                )}
                            </div>
                        )}
                    <PrCommitTimeline
                        group={group}
                        runtime={runtime?.canRead ? runtime.data : undefined}
                        timezone={timezone}
                        renderReview={({
                            execution,
                            number,
                            openByDefault,
                            run,
                        }) => (
                            <ReviewExecutionDetail
                                execution={execution}
                                number={number}
                                openByDefault={openByDefault}
                                runtimeStep={
                                    run && (
                                        <RuntimeExecutionStep
                                            run={run}
                                            repositoryId={latest.repositoryId}
                                            prNumber={latest.prNumber}
                                            timezone={timezone}
                                        />
                                    )
                                }
                            />
                        )}
                    />
                </div>
            )}
        </div>
    );
};
