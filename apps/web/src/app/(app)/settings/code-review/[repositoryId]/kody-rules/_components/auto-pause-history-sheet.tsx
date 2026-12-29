"use client";

import NextLink from "next/link";
import { Button } from "@components/ui/button";
import {
    Sheet,
    SheetContent,
    SheetDescription,
    SheetHeader,
    SheetTitle,
} from "@components/ui/sheet";
import { Skeleton } from "@components/ui/skeleton";
import { useInfiniteAutoPauseHistory } from "@services/kodyRules/hooks";
import {
    KodyRulesStatus,
    type KodyRuleAutoPauseHistoryItem,
} from "@services/kodyRules/types";

import { useFullCodeReviewConfig } from "../../../../_components/context";
import { autoPauseReason } from "./auto-pause-notice";

const formatDate = (value: string | null) => {
    if (!value) return null;
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return null;
    return date.toLocaleDateString(undefined, {
        year: "numeric",
        month: "short",
        day: "2-digit",
    });
};

const ruleLink = (item: KodyRuleAutoPauseHistoryItem) => {
    const query = new URLSearchParams({ rule: item.ruleId });
    if (item.directoryId) query.set("directoryId", item.directoryId);
    return `/settings/code-review/${item.repositoryId}/kody-rules?${query}`;
};

/** What became of the rule after Kody paused it. */
const outcome = (item: KodyRuleAutoPauseHistoryItem): string => {
    if (item.resumedAt) {
        const date = formatDate(item.resumedAt);
        return `Resumed${date ? ` on ${date}` : ""}${item.resumedBy ? ` by ${item.resumedBy}` : ""}`;
    }
    if (!item.ruleExists) return "Rule deleted";
    switch (item.currentStatus) {
        case KodyRulesStatus.ACTIVE:
            return "Resumed";
        case KodyRulesStatus.PAUSED:
            return "Still paused";
        case KodyRulesStatus.REJECTED:
            return "Rejected";
        default:
            return "Not active";
    }
};

const HistoryRow = ({
    item,
    scopeLabel,
}: {
    item: KodyRuleAutoPauseHistoryItem;
    scopeLabel: string;
}) => (
    <li className="border-card-lv3/60 flex flex-col gap-1 border-b py-3 last:border-b-0">
        <div className="flex items-baseline justify-between gap-3">
            {item.ruleExists ? (
                <NextLink
                    href={ruleLink(item)}
                    className="text-text-primary min-w-0 text-sm font-semibold wrap-anywhere hover:underline">
                    {item.ruleTitle}
                </NextLink>
            ) : (
                <span className="text-text-primary min-w-0 text-sm font-semibold wrap-anywhere">
                    {item.ruleTitle}
                </span>
            )}
            <span className="text-text-tertiary shrink-0 text-xs">
                {formatDate(item.pausedAt)}
            </span>
        </div>
        <span className="text-text-tertiary text-xs">{scopeLabel}</span>
        <p className="text-text-secondary text-sm">{autoPauseReason(item)}</p>
        <span className="text-text-secondary text-xs font-medium">
            {outcome(item)}
        </span>
    </li>
);

/**
 * Every rule Kody paused automatically in this scope, with what happened to it
 * after: still paused, resumed (when, by whom) or deleted.
 */
export const KodyRulesAutoPauseHistorySheet = ({
    open,
    onOpenChange,
    repositoryId,
    directoryId,
}: {
    open: boolean;
    onOpenChange: (open: boolean) => void;
    repositoryId: string;
    directoryId?: string;
}) => {
    const config = useFullCodeReviewConfig();
    const history = useInfiniteAutoPauseHistory({
        repositoryId,
        directoryId,
        enabled: open,
    });

    const items = history.data?.pages.flatMap((page) => page.items) ?? [];
    const firstPage = history.data?.pages[0];
    const since = formatDate(firstPage?.firstPausedAt ?? null);

    const scopeLabel = (item: KodyRuleAutoPauseHistoryItem) => {
        if (item.repositoryId === "global") return "All repositories";
        const repository = config?.repositories?.find(
            (r) => r.id === item.repositoryId,
        );
        const directory = item.directoryId
            ? repository?.directories?.find((d) => d.id === item.directoryId)
            : undefined;
        const name = repository?.name ?? "Repository";
        return directory ? `${name} · ${directory.name}` : name;
    };

    return (
        <Sheet open={open} onOpenChange={onOpenChange}>
            <SheetContent className="w-full gap-0 py-0 sm:max-w-xl">
                <SheetHeader className="border-card-lv3/60 border-b px-6 pt-5 pb-4">
                    <SheetTitle>Automatic pause history</SheetTitle>
                    <SheetDescription>
                        {firstPage && firstPage.total > 0
                            ? `Kody paused rules ${firstPage.total} ${firstPage.total === 1 ? "time" : "times"}${since ? ` since ${since}` : ""}.`
                            : "Every rule Kody paused here, and what happened to it after."}
                    </SheetDescription>
                </SheetHeader>

                <div className="min-h-0 min-w-0 flex-1 overflow-y-auto px-6 py-2">
                    {history.isLoading && (
                        <div className="flex flex-col gap-3 py-3">
                            <Skeleton className="h-16" />
                            <Skeleton className="h-16" />
                            <Skeleton className="h-16" />
                        </div>
                    )}

                    {history.isError && (
                        <p className="text-text-secondary py-6 text-sm">
                            We couldn&apos;t load the history. Try again in a
                            moment.
                        </p>
                    )}

                    {!history.isLoading &&
                        !history.isError &&
                        items.length === 0 && (
                            <p className="text-text-secondary py-6 text-sm">
                                Kody has not paused any rule here yet.
                            </p>
                        )}

                    {items.length > 0 && (
                        <ul className="flex flex-col">
                            {items.map((item) => (
                                <HistoryRow
                                    key={item.id}
                                    item={item}
                                    scopeLabel={scopeLabel(item)}
                                />
                            ))}
                        </ul>
                    )}

                    {history.hasNextPage && (
                        <div className="flex justify-center py-4">
                            <Button
                                size="sm"
                                variant="helper"
                                loading={history.isFetchingNextPage}
                                disabled={history.isFetchingNextPage}
                                onClick={() => history.fetchNextPage()}>
                                Load more
                            </Button>
                        </div>
                    )}
                </div>
            </SheetContent>
        </Sheet>
    );
};
