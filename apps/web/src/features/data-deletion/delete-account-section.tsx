"use client";

import { useState } from "react";
import NextLink from "next/link";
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
import { Heading } from "@components/ui/heading";
import { Input } from "@components/ui/input";
import {
    deleteOwnAccount,
    deletionRefusalOf,
} from "@services/data-deletion/fetch";
import type { DeletionRefusalCode } from "@services/data-deletion/types";

import { DeleteWorkspaceDialog } from "./delete-workspace-dialog";
import { useDeletionPreview } from "./use-deletion-preview";

/**
 * Deleting one's own account. Alone in the workspace, the account goes with
 * the workspace (the same confirmation as deleting it). Otherwise the
 * account goes and the workspace stays; the only active owner is asked to
 * promote someone first.
 */
export const DeleteAccountSection = ({ email }: { email: string }) => {
    const router = useRouter();
    const { data: preview, isLoading } = useDeletionPreview();
    const [open, setOpen] = useState(false);
    const [typedEmail, setTypedEmail] = useState("");
    const [submitting, setSubmitting] = useState(false);
    const [refusal, setRefusal] = useState<{
        code?: DeletionRefusalCode;
        message: string;
    } | null>(null);

    const alone = !!preview && preview.counts.activeMembers <= 1;
    const confirmed =
        typedEmail.trim().toLowerCase() === email.trim().toLowerCase();

    const submit = async () => {
        setSubmitting(true);
        setRefusal(null);
        try {
            await deleteOwnAccount(typedEmail);
            router.replace("/sign-out?reason=account-deleted");
        } catch (e) {
            setRefusal(deletionRefusalOf(e));
            setSubmitting(false);
        }
    };

    // The heading depends on the preview; the API still refuses a wrong case.
    if (isLoading) return null;

    return (
        <section className="flex flex-col gap-3">
            <div className="flex flex-col gap-1">
                <Heading variant="h3">
                    {alone ? "Delete account and workspace" : "Delete account"}
                </Heading>
                <p className="text-text-secondary text-sm">
                    {alone
                        ? "You are the only member of this workspace, so your account goes with it, together with all of its data."
                        : "Your account and personal data go. The workspace and its data stay with the other members."}{" "}
                    This cannot be undone.
                </p>
            </div>
            <div className="border-tertiary-dark bg-card-lv2 flex items-center justify-between gap-6 rounded-xl border p-5">
                <p className="text-text-secondary text-sm">
                    Signed in as <strong>{email}</strong>.
                </p>
                <Button
                    type="button"
                    size="md"
                    variant="tertiary"
                    disabled={alone && !preview?.canDelete}
                    onClick={() => setOpen(true)}>
                    {alone ? "Delete account and workspace" : "Delete account"}
                </Button>
            </div>

            {alone && preview ? (
                <DeleteWorkspaceDialog
                    preview={preview}
                    open={open}
                    onOpenChange={setOpen}
                    title="Delete account and workspace"
                />
            ) : (
                <Dialog
                    open={open}
                    onOpenChange={(next) => {
                        if (submitting) return;
                        if (!next) {
                            setTypedEmail("");
                            setRefusal(null);
                        }
                        setOpen(next);
                    }}>
                    <DialogContent className="max-w-md">
                        <DialogHeader>
                            <DialogTitle>Delete account</DialogTitle>
                            <DialogDescription>
                                Your sign-in, sessions, CLI logins and personal
                                data are deleted. Records the workspace keeps
                                (its activity log, reviews) stay, without your
                                email.
                            </DialogDescription>
                        </DialogHeader>
                        <label className="flex flex-col gap-1.5 text-sm">
                            <span className="text-text-primary">
                                Type <strong>{email}</strong> to confirm
                            </span>
                            <Input
                                value={typedEmail}
                                type="email"
                                autoComplete="off"
                                onChange={(e) => setTypedEmail(e.target.value)}
                                disabled={submitting}
                            />
                        </label>
                        {refusal && (
                            <Alert variant="danger">
                                <AlertDescription>
                                    {refusal.message}
                                    {refusal.code === "SOLE_OWNER" && (
                                        <>
                                            {" "}
                                            <NextLink
                                                href="/settings/subscription"
                                                className="underline">
                                                Manage members
                                            </NextLink>
                                        </>
                                    )}
                                    {refusal.code === "LAST_MEMBER" && (
                                        <>
                                            {" "}
                                            <NextLink
                                                href="/organization/general"
                                                className="underline">
                                                Delete workspace
                                            </NextLink>
                                        </>
                                    )}
                                </AlertDescription>
                            </Alert>
                        )}
                        <DialogFooter>
                            <Button
                                type="button"
                                size="md"
                                variant="cancel"
                                onClick={() => setOpen(false)}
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
                                Delete account
                            </Button>
                        </DialogFooter>
                    </DialogContent>
                </Dialog>
            )}
        </section>
    );
};
