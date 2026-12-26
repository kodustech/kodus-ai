"use client";

import { useState } from "react";
import { Button } from "@components/ui/button";
import { toast } from "@components/ui/toaster/use-toast";
import {
    Tooltip,
    TooltipContent,
    TooltipTrigger,
} from "@components/ui/tooltip";
import type { IssueItem } from "@services/issues/types";
import { usePermission } from "@services/permissions/hooks";
import { Action, ResourceType } from "@services/permissions/types";
import { agreeWithIssue } from "@services/security-scans/decisions";
import { useQueryClient } from "@tanstack/react-query";
import { ThumbsDownIcon, ThumbsUpIcon } from "lucide-react";
import { apiErrorMessage } from "src/core/utils/api-error";
import { apiProxyPath } from "src/core/utils/api-proxy";
import { cn } from "src/core/utils/components";
import { generateQueryKey } from "src/core/utils/reactQuery";

import { DismissFindingDialog } from "./dismiss-finding-dialog";
import { useDismissFinding } from "./status-select";

/**
 * Thumbs up and down on an open scan finding, as on a review comment. Up is
 * one click and the finding stays open; down asks why and takes it off the
 * list. Nothing for a person who cannot change the issue.
 */
export function FindingFeedback({
    issueId,
    repoId,
    agreement,
}: {
    issueId: string;
    repoId: string;
    agreement?: { mine: boolean; by: string[] };
}) {
    const canEdit = usePermission(Action.Update, ResourceType.Issues, repoId);
    const queryClient = useQueryClient();
    const [saving, setSaving] = useState(false);
    const [asking, setAsking] = useState(false);
    const { dismiss, saving: dismissing } = useDismissFinding(issueId, () =>
        setAsking(false),
    );
    if (!canEdit) return null;

    const mine = !!agreement?.mine;
    const agree = async () => {
        setSaving(true);
        const queryKey = generateQueryKey(apiProxyPath(`/issues/${issueId}`));
        try {
            await agreeWithIssue(issueId, !mine);
            await queryClient.invalidateQueries({ queryKey });
        } catch (err) {
            toast({
                variant: "warning",
                title: apiErrorMessage(err) ?? "Couldn’t save your feedback",
            });
        } finally {
            setSaving(false);
        }
    };

    return (
        <>
            <div
                role="group"
                aria-label="Does this issue make sense?"
                className="flex items-center gap-1">
                <Tooltip>
                    <TooltipTrigger asChild>
                        <Button
                            type="button"
                            size="icon-sm"
                            variant="helper"
                            aria-label="Makes sense"
                            aria-pressed={mine}
                            disabled={saving}
                            onClick={agree}>
                            <ThumbsUpIcon
                                className={cn(
                                    mine && "text-success fill-current",
                                )}
                            />
                        </Button>
                    </TooltipTrigger>
                    <TooltipContent>
                        {agreement?.by.length
                            ? `Makes sense to ${agreement.by.join(", ")}`
                            : "Makes sense"}
                    </TooltipContent>
                </Tooltip>
                <Tooltip>
                    <TooltipTrigger asChild>
                        <Button
                            type="button"
                            size="icon-sm"
                            variant="helper"
                            aria-label="Doesn’t make sense"
                            onClick={() => setAsking(true)}>
                            <ThumbsDownIcon />
                        </Button>
                    </TooltipTrigger>
                    <TooltipContent>Doesn’t make sense</TooltipContent>
                </Tooltip>
            </div>
            <DismissFindingDialog
                open={asking}
                loading={dismissing}
                onCancel={() => setAsking(false)}
                onConfirm={dismiss}
            />
        </>
    );
}
