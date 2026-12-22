"use client";

import { useState } from "react";
import { Button } from "@components/ui/button";
import { ConfirmModal } from "@components/ui/confirm-modal";
import {
    Select,
    SelectContent,
    SelectItem,
    SelectTrigger,
} from "@components/ui/select";
import { toast } from "@components/ui/toaster/use-toast";
import { useAsyncAction } from "@hooks/use-async-action";
import { changeIssueParameter } from "@services/issues/fetch";
import type {
    IssueItem,
    IssueListItem,
    IssueSource,
    IssueStatus,
} from "@services/issues/types";
import { usePermission } from "@services/permissions/hooks";
import { Action, ResourceType } from "@services/permissions/types";
import { dismissIssue } from "@services/security-scans/decisions";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { apiErrorMessage } from "src/core/utils/api-error";
import { apiProxyPath } from "src/core/utils/api-proxy";
import { cn } from "src/core/utils/components";
import { generateQueryKey } from "src/core/utils/reactQuery";

import { DismissFindingDialog, type Dismissal } from "./dismiss-finding-dialog";
import { issueStatusClassnames } from "./status-badge";

const STATUS_OPTIONS = [
    "open",
    "dismissed",
    "resolved",
] satisfies Array<IssueStatus>;

/** Puts a new status in every cached copy of the issue. */
const applyStatus = (
    queryClient: QueryClient,
    issueId: string,
    status: IssueStatus,
) => {
    queryClient.setQueryData<IssueItem>(
        generateQueryKey(apiProxyPath(`/issues/${issueId}`)),
        (old) => (!old ? old : { ...old, status }),
    );

    queryClient.setQueriesData<IssueListItem[]>(
        {
            exact: false,
            queryKey: generateQueryKey(apiProxyPath("/issues")),
        },
        (old = []) =>
            old.map((d) => (d.uuid === issueId ? { ...d, status } : d)),
    );

    queryClient.invalidateQueries({
        queryKey: generateQueryKey(apiProxyPath("/issues/count")),
    });
    // A decision was recorded or taken back: its history and dismissal read again.
    queryClient.invalidateQueries({ queryKey: ["issue-decisions", issueId] });
    queryClient.invalidateQueries({
        queryKey: generateQueryKey(apiProxyPath(`/issues/${issueId}`)),
    });
};

/** One status change and the cached copies it makes stale. */
export const useIssueStatusChange = (issueId: string) => {
    const queryClient = useQueryClient();

    return useAsyncAction(async (status: IssueStatus) => {
        try {
            await changeIssueParameter({
                id: issueId,
                field: "status",
                value: status,
            });
            applyStatus(queryClient, issueId, status);
        } catch {
            toast({
                variant: "warning",
                title: "Failed to change status",
            });
        }
    });
};

/** Dismisses a scan finding with why: the dialog's state and its request. */
const useDismissFinding = (issueId: string, onDone: () => void) => {
    const queryClient = useQueryClient();
    const [saving, setSaving] = useState(false);
    const dismiss = async (input: Dismissal) => {
        setSaving(true);
        try {
            await dismissIssue({ issueId, ...input });
            applyStatus(queryClient, issueId, "dismissed");
            onDone();
        } catch (err) {
            toast({
                variant: "warning",
                title: apiErrorMessage(err) ?? "Failed to dismiss the finding",
            });
        } finally {
            setSaving(false);
        }
    };
    return { dismiss, saving };
};

/** Dismiss as a button; nothing for a person who cannot change the issue. */
export const DismissButton = ({
    issueId,
    repoId,
    label = "Dismiss",
}: {
    issueId: string;
    repoId: string;
    label?: string;
}) => {
    const canEdit = usePermission(Action.Update, ResourceType.Issues, repoId);
    const [open, setOpen] = useState(false);
    const { dismiss, saving } = useDismissFinding(issueId, () =>
        setOpen(false),
    );
    if (!canEdit) return null;

    return (
        <>
            <Button
                type="button"
                size="sm"
                variant="helper"
                onClick={() => setOpen(true)}>
                {label}
            </Button>
            <DismissFindingDialog
                open={open}
                loading={saving}
                onCancel={() => setOpen(false)}
                onConfirm={dismiss}
            />
        </>
    );
};

export const StatusSelect = ({
    issueId,
    status,
    repoId,
    source,
}: {
    issueId: string;
    status: IssueStatus;
    repoId: string;
    /** A finding of a deep scan is dismissed with a category and a reason. */
    source?: IssueSource;
}) => {
    const canEdit = usePermission(Action.Update, ResourceType.Issues, repoId);
    const [changeIssueParameterAction, { loading }] =
        useIssueStatusChange(issueId);
    const [dialog, setDialog] = useState<"dismiss" | "reopen" | null>(null);
    const scan = source === "security_scan";
    const { dismiss, saving } = useDismissFinding(issueId, () =>
        setDialog(null),
    );

    return (
        <>
            <Select
                value={status}
                disabled={!canEdit || loading}
                onValueChange={(v) => {
                    if (scan && v === "dismissed" && status !== "dismissed")
                        return setDialog("dismiss");
                    if (scan && v === "open" && status === "dismissed")
                        return setDialog("reopen");
                    changeIssueParameterAction(v as IssueStatus);
                }}>
                <SelectTrigger
                    size="xs"
                    loading={loading}
                    className={cn(
                        "w-fit gap-4 capitalize",
                        issueStatusClassnames[status],
                    )}>
                    {status}
                </SelectTrigger>

                <SelectContent align="end" className="w-36">
                    {STATUS_OPTIONS.map((s) => (
                        <SelectItem
                            key={s}
                            value={s}
                            className="min-h-auto gap-1.5 px-4 py-2 capitalize [--icon-size:calc(var(--spacing)*4)]">
                            {s}
                        </SelectItem>
                    ))}
                </SelectContent>
            </Select>

            <DismissFindingDialog
                open={dialog === "dismiss"}
                loading={saving}
                onCancel={() => setDialog(null)}
                onConfirm={dismiss}
            />
            <ConfirmModal
                open={dialog === "reopen"}
                title="Reopen this finding"
                description="It goes back to open. The dismissal stays in the history."
                confirmText="Reopen"
                variant="primary"
                loading={loading}
                onCancel={() => setDialog(null)}
                onConfirm={() => {
                    changeIssueParameterAction("open");
                    setDialog(null);
                }}
            />
        </>
    );
};
