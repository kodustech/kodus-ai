"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Alert, AlertDescription } from "@components/ui/alert";
import { Button } from "@components/ui/button";
import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
} from "@components/ui/dialog";
import { Input } from "@components/ui/input";
import {
    deletionRefusalOf,
    requestOrganizationDeletion,
} from "@services/data-deletion/fetch";
import type {
    ConnectionDeletionAction,
    OrganizationDeletionPreview,
} from "@services/data-deletion/types";

const PLATFORM_NAMES: Record<string, string> = {
    GITHUB: "GitHub",
    GITLAB: "GitLab",
    BITBUCKET: "Bitbucket",
    AZURE_REPOS: "Azure Repos",
    FORGEJO: "Forgejo",
};

const CONNECTION_ACTIONS: Record<ConnectionDeletionAction, string> = {
    uninstall_app: "the Kodus GitHub App is uninstalled",
    kept_shared_installation:
        "the Kodus GitHub App stays installed: another workspace uses it",
    remove_webhooks:
        "Kodus webhooks are removed from its repositories, except where another workspace still reviews the repository",
};

const plural = (count: number, word: string) =>
    `${count} ${word}${count === 1 ? "" : "s"}`;

/**
 * Deleting the workspace, built from the deletion preview: what goes, what
 * happens on each Git connection and to billing, and what is kept. Typing
 * the workspace's name confirms it. On success the user is signed out.
 */
export const DeleteWorkspaceDialog = ({
    preview,
    open,
    onOpenChange,
    title = "Delete workspace",
}: {
    preview: OrganizationDeletionPreview;
    open: boolean;
    onOpenChange: (open: boolean) => void;
    title?: string;
}) => {
    const router = useRouter();
    const [typedName, setTypedName] = useState("");
    const [submitting, setSubmitting] = useState(false);
    const [error, setError] = useState<string | null>(null);

    const confirmed = typedName.trim() === preview.organizationName.trim();
    const { counts, billing } = preview;
    const credits = billing.creditBalanceUsd;
    const activeSubscriptions = billing.subscriptions.filter(
        (s) => s.status !== "canceled",
    );

    const submit = async () => {
        setSubmitting(true);
        setError(null);
        try {
            const result = await requestOrganizationDeletion(typedName);
            router.replace(
                `/sign-out?reason=${
                    result.status === "requested"
                        ? "workspace-deletion-requested"
                        : "workspace-deleted"
                }`,
            );
        } catch (e) {
            setError(deletionRefusalOf(e).message);
            setSubmitting(false);
        }
    };

    return (
        <Dialog
            open={open}
            onOpenChange={(next) => {
                if (submitting) return;
                if (!next) {
                    setTypedName("");
                    setError(null);
                }
                onOpenChange(next);
            }}>
            <DialogContent className="max-w-xl">
                <DialogHeader>
                    <DialogTitle>{title}</DialogTitle>
                    <DialogDescription>
                        This permanently deletes{" "}
                        <strong>{preview.organizationName}</strong> and its
                        data. It cannot be undone.
                    </DialogDescription>
                </DialogHeader>

                <div className="flex flex-col gap-4 text-sm">
                    <section className="flex flex-col gap-1">
                        <h4 className="text-text-primary font-semibold">
                            What goes
                        </h4>
                        <ul className="text-text-secondary list-disc pl-5">
                            <li>
                                {plural(counts.activeMembers, "member")}{" "}
                                {counts.activeMembers === 1
                                    ? "loses access and is signed out"
                                    : "lose access and are signed out"}
                                {counts.pendingInvites > 0 &&
                                    `; ${plural(counts.pendingInvites, "pending invite")} ${
                                        counts.pendingInvites === 1
                                            ? "stops"
                                            : "stop"
                                    } working`}
                                .
                            </li>
                            <li>
                                {counts.reviewedPullRequests > 0 &&
                                    `Reviews of ${plural(counts.reviewedPullRequests, "pull request")}, `}
                                Kody Rules, settings, logs and every other piece
                                of the workspace&apos;s data.
                            </li>
                        </ul>
                    </section>

                    {preview.connections.length > 0 && (
                        <section className="flex flex-col gap-1">
                            <h4 className="text-text-primary font-semibold">
                                Git connections
                            </h4>
                            <ul className="text-text-secondary list-disc pl-5">
                                {preview.connections.map((connection) => (
                                    <li key={connection.id}>
                                        {PLATFORM_NAMES[connection.platform] ??
                                            connection.platform}
                                        :{" "}
                                        {CONNECTION_ACTIONS[connection.action]}.
                                    </li>
                                ))}
                            </ul>
                        </section>
                    )}

                    {billing.applicable && (
                        <section className="flex flex-col gap-1">
                            <h4 className="text-text-primary font-semibold">
                                Billing
                            </h4>
                            <ul className="text-text-secondary list-disc pl-5">
                                {activeSubscriptions.length > 0 ? (
                                    <li>
                                        {plural(
                                            activeSubscriptions.length,
                                            "subscription",
                                        )}{" "}
                                        cancelled now, with no refund for the
                                        current period.
                                    </li>
                                ) : (
                                    billing.trialEndsAt && (
                                        <li>Your trial ends now.</li>
                                    )
                                )}
                                {credits > 0 && (
                                    <li>
                                        ${credits.toFixed(2)} of unused credits
                                        are forfeited.
                                    </li>
                                )}
                                <li>
                                    An automatic top-up charged after you
                                    confirm is refunded.
                                </li>
                            </ul>
                        </section>
                    )}

                    <section className="flex flex-col gap-1">
                        <h4 className="text-text-primary font-semibold">
                            What we keep
                        </h4>
                        <ul className="text-text-secondary list-disc pl-5">
                            {preview.retention.map((item) => (
                                <li key={item.what}>
                                    {item.what}: {item.window}.
                                </li>
                            ))}
                        </ul>
                    </section>

                    <label className="flex flex-col gap-1.5">
                        <span className="text-text-primary">
                            Type <strong>{preview.organizationName}</strong> to
                            confirm
                        </span>
                        <Input
                            value={typedName}
                            autoComplete="off"
                            onChange={(e) => setTypedName(e.target.value)}
                            disabled={submitting}
                        />
                    </label>

                    {error && (
                        <Alert variant="danger">
                            <AlertDescription>{error}</AlertDescription>
                        </Alert>
                    )}
                </div>

                <DialogFooter>
                    <Button
                        type="button"
                        size="md"
                        variant="cancel"
                        onClick={() => onOpenChange(false)}
                        disabled={submitting}>
                        Cancel
                    </Button>
                    <Button
                        type="button"
                        size="md"
                        variant="tertiary"
                        loading={submitting}
                        disabled={!confirmed || submitting}
                        onClick={submit}>
                        Delete permanently
                    </Button>
                </DialogFooter>
            </DialogContent>
        </Dialog>
    );
};
