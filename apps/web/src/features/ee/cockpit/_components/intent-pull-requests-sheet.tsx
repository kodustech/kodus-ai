"use client";

import { Link } from "@components/ui/link";
import {
    Sheet,
    SheetContent,
    SheetDescription,
    SheetHeader,
    SheetTitle,
} from "@components/ui/sheet";
import { Skeleton } from "@components/ui/skeleton";
import { useIntentPullRequests } from "@services/business-logic/hooks";
import type {
    IntentBucket,
    IntentCockpit,
} from "@services/business-logic/types";
import { cn } from "src/core/utils/components";

import { REASON_LABEL } from "./intent-labels";

const STATE: Record<string, { label: string; className: string }> = {
    missing: { label: "Missing", className: "text-danger bg-danger/15" },
    partial: { label: "Partial", className: "text-alert bg-alert/15" },
    met: { label: "Met", className: "text-success bg-success/15" },
    check_manually: {
        label: "Check manually",
        className: "text-text-secondary bg-card-lv3",
    },
    not_in_task: {
        label: "Not in task",
        className: "text-warning bg-warning/15",
    },
    accepted: {
        label: "Accepted",
        className: "text-text-secondary bg-card-lv3",
    },
};

const GAP_TABS: Array<{
    bucket: IntentBucket;
    label: string;
    count: keyof IntentCockpit["gaps"];
}> = [
    { bucket: "gaps_open", label: "Still open", count: "open" },
    { bucket: "gaps_fixed", label: "Fixed after the flag", count: "fixed" },
    { bucket: "gaps_waived", label: "Waived", count: "waived" },
];

const ago = (iso: string) => {
    const days = Math.floor(
        (Date.now() - new Date(iso).getTime()) / 86_400_000,
    );
    return days <= 0 ? "today" : days === 1 ? "1 day ago" : `${days} days ago`;
};

/** The pull requests behind one "Delivered as asked" number (UC-42). */
export const IntentPullRequestsSheet = ({
    filters,
    open,
    gaps,
    onBucket,
    onClose,
}: {
    filters: {
        startDate: string;
        endDate: string;
        teamId?: string;
        repository?: string;
    };
    open?: { bucket: IntentBucket; title: string };
    gaps: IntentCockpit["gaps"];
    onBucket: (bucket: IntentBucket) => void;
    onClose: () => void;
}) => {
    const { data, isLoading, isError } = useIntentPullRequests({
        ...filters,
        bucket: open?.bucket,
    });
    const onGaps = !!open?.bucket.startsWith("gaps_");

    return (
        <Sheet open={!!open} onOpenChange={(next) => !next && onClose()}>
            <SheetContent className="w-full gap-4 overflow-y-auto px-6 sm:max-w-xl">
                <SheetHeader className="gap-1 p-0">
                    <SheetTitle className="text-text-primary text-lg">
                        {open?.title}
                    </SheetTitle>
                    <SheetDescription className="text-text-secondary text-sm">
                        {isLoading
                            ? "Loading the pull requests…"
                            : `${data?.length ?? 0} pull requests in this period`}
                    </SheetDescription>
                </SheetHeader>

                {onGaps && (
                    <div
                        role="tablist"
                        aria-label="What became of the gap"
                        className="flex flex-wrap gap-2">
                        {GAP_TABS.map((tab) => (
                            <button
                                key={tab.bucket}
                                type="button"
                                role="tab"
                                aria-selected={open?.bucket === tab.bucket}
                                onClick={() => onBucket(tab.bucket)}
                                className={cn(
                                    "min-h-9 rounded-full border px-3 text-sm",
                                    open?.bucket === tab.bucket
                                        ? "bg-primary-light text-background border-transparent font-semibold"
                                        : "border-card-lv3 bg-card-lv2 text-text-primary",
                                )}>
                                {tab.label} · {gaps[tab.count]}
                            </button>
                        ))}
                    </div>
                )}

                {isLoading && <Skeleton className="h-40 w-full rounded-xl" />}
                {isError && (
                    <span className="text-text-secondary text-sm">
                        Couldn&apos;t load the pull requests. Try again in a
                        moment.
                    </span>
                )}
                {!isLoading && !isError && !data?.length && (
                    <span className="text-text-secondary text-sm">
                        No pull request here in this period.
                    </span>
                )}

                <ul className="flex flex-col gap-2">
                    {data?.map((pr) => (
                        <li
                            key={`${pr.repositoryId}#${pr.pullRequestNumber}`}
                            className="bg-card-lv2 flex flex-col gap-1.5 rounded-xl px-4 py-3">
                            <div className="flex items-baseline justify-between gap-3">
                                <Link
                                    href={`/pull-requests/${pr.repositoryId}/${pr.pullRequestNumber}`}
                                    className="text-text-primary text-sm font-semibold">
                                    {pr.repositoryName ?? "Repository"} #
                                    {pr.pullRequestNumber}
                                    {pr.pullRequestTitle
                                        ? ` · ${pr.pullRequestTitle}`
                                        : ""}
                                </Link>
                                <span className="text-text-tertiary shrink-0 text-xs">
                                    {ago(pr.checkedAt)}
                                </span>
                            </div>
                            {pr.tasks.length > 0 && (
                                <span className="text-text-secondary text-xs">
                                    {pr.tasks
                                        .map((t) =>
                                            t.title
                                                ? `${t.id} · ${t.title}`
                                                : t.id,
                                        )
                                        .join(", ")}
                                </span>
                            )}
                            {pr.details.map((detail, index) => {
                                const state = detail.state
                                    ? STATE[detail.state]
                                    : undefined;
                                return (
                                    <span
                                        key={index}
                                        className="text-text-primary text-sm">
                                        {state && (
                                            <span
                                                className={cn(
                                                    "mr-2 rounded-full px-2 py-0.5 text-[11px] font-bold",
                                                    state.className,
                                                )}>
                                                {state.label}
                                            </span>
                                        )}
                                        {state
                                            ? detail.text
                                            : (REASON_LABEL[detail.text] ??
                                              detail.text)}
                                    </span>
                                );
                            })}
                        </li>
                    ))}
                </ul>
            </SheetContent>
        </Sheet>
    );
};
