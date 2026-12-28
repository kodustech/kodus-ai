"use client";

// Suggestions explorer table — DataTable + side Sheet for the code diff.
import { useState } from "react";
import Link from "next/link";
import { IssueSeverityLevelBadge } from "@components/system/issue-severity-level-badge";
import { Button } from "@components/ui/button";
import { DataTable } from "@components/ui/data-table";
import {
    Sheet,
    SheetContent,
    SheetDescription,
    SheetFooter,
    SheetHeader,
    SheetTitle,
} from "@components/ui/sheet";
// Shared with the PR-list count link — one deep-link contract, not two.
// Imported from the module, not the barrel: the barrel also drags the
// PR-list fetch/hooks layer into this cockpit chunk for one pure function.
import { buildReviewDeepLinkUrl } from "@services/pull-requests/utils";
import { ExternalLink } from "lucide-react";

import type { SuggestionsExplorerItem } from "../../_services/analytics/review/explorer-fetch";
import { columns } from "./columns";

const statusLabel = (item: SuggestionsExplorerItem) => {
    if (item.implementationStatus === "implemented") return "✓ implemented";
    if (item.implementationStatus === "partially_implemented")
        return "◐ partially implemented";
    if (item.notMeasured) return "? not measured";
    return "○ not implemented";
};

export const SuggestionsTable = ({
    items,
}: {
    items: SuggestionsExplorerItem[];
}) => {
    const [selected, setSelected] = useState<SuggestionsExplorerItem | null>(
        null,
    );

    return (
        <>
            <div className="border-card-lv3 w-full overflow-x-auto rounded-lg border">
                <DataTable
                    columns={columns}
                    data={items}
                    getRowId={(row) => row.suggestionId}
                    EmptyComponent="No suggestions match these filters."
                    meta={{ peek: selected?.suggestionId }}
                    onRowClick={(row: SuggestionsExplorerItem) =>
                        setSelected(row)
                    }
                />
            </div>

            <Sheet
                open={!!selected}
                onOpenChange={(open) => !open && setSelected(null)}>
                <SheetContent className="flex w-[560px] flex-col gap-0 sm:max-w-[560px]">
                    {selected && (
                        <>
                            <SheetHeader>
                                <div className="mb-2 flex flex-wrap items-center gap-2">
                                    {selected.severity && (
                                        <IssueSeverityLevelBadge
                                            severity={selected.severity}
                                        />
                                    )}
                                    {selected.category && (
                                        <span className="bg-card-lv3 text-text-secondary rounded-full px-2.5 py-0.5 text-[11px] font-semibold">
                                            {selected.category}
                                        </span>
                                    )}
                                    {selected.customAgentName && (
                                        <span className="bg-card-lv3 text-text-secondary rounded-full px-2.5 py-0.5 text-[11px] font-semibold">
                                            agent: {selected.customAgentName}
                                        </span>
                                    )}
                                    <span className="text-text-tertiary text-[11px] font-semibold">
                                        {statusLabel(selected)}
                                    </span>
                                </div>
                                <SheetTitle className="text-base leading-snug">
                                    {selected.summary ?? "(no summary)"}
                                </SheetTitle>
                                <SheetDescription className="font-mono text-[11px]">
                                    {selected.repository}
                                    {selected.filePath
                                        ? ` · ${selected.filePath}`
                                        : ""}
                                    {selected.prNumber
                                        ? ` · PR #${selected.prNumber}`
                                        : ""}
                                </SheetDescription>
                            </SheetHeader>

                            <div className="flex flex-1 flex-col gap-3 overflow-y-auto py-4">
                                {selected.existingCode && (
                                    <div className="border-card-lv3 overflow-hidden rounded-md border">
                                        <div className="bg-danger/10 text-danger px-3 py-1.5 text-[10px] font-bold uppercase">
                                            Existing code
                                        </div>
                                        <pre className="bg-card-lv1 text-text-secondary overflow-x-auto p-3 font-mono text-[11px] leading-relaxed">
                                            {selected.existingCode}
                                        </pre>
                                    </div>
                                )}
                                {selected.improvedCode && (
                                    <div className="border-card-lv3 overflow-hidden rounded-md border">
                                        <div className="bg-success/10 text-success px-3 py-1.5 text-[10px] font-bold uppercase">
                                            Suggested code
                                        </div>
                                        <pre className="bg-card-lv1 text-text-secondary overflow-x-auto p-3 font-mono text-[11px] leading-relaxed">
                                            {selected.improvedCode}
                                        </pre>
                                    </div>
                                )}
                                {!selected.existingCode &&
                                    !selected.improvedCode && (
                                        <p className="text-text-tertiary text-sm">
                                            No code diff available for this
                                            suggestion.
                                        </p>
                                    )}
                            </div>

                            {selected.repositoryId && selected.prNumber && (
                                <SheetFooter>
                                    <Button
                                        size="md"
                                        variant="primary"
                                        leftIcon={<ExternalLink />}
                                        asChild>
                                        <Link
                                            href={buildReviewDeepLinkUrl(
                                                selected.repositoryId,
                                                selected.prNumber,
                                                // A single-comment finding has no card of
                                                // its own: open the comment that carries it.
                                                selected.singleCommentId
                                                    ? {
                                                          id: selected.singleCommentId,
                                                      }
                                                    : {
                                                          id: selected.suggestionId,
                                                          filePath:
                                                              selected.filePath,
                                                      },
                                            )}>
                                            Open in PR review
                                        </Link>
                                    </Button>
                                </SheetFooter>
                            )}
                        </>
                    )}
                </SheetContent>
            </Sheet>
        </>
    );
};
