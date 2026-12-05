"use client";

import { useState } from "react";
import { Button } from "@components/ui/button";
import { Heading } from "@components/ui/heading";

import { DeleteWorkspaceDialog } from "./delete-workspace-dialog";
import { useDeletionPreview } from "./use-deletion-preview";

/** The "Delete workspace" group at the bottom of the organization settings. */
export const DeleteWorkspaceSection = () => {
    const { data: preview, isLoading, isError } = useDeletionPreview();
    const [open, setOpen] = useState(false);

    if (isLoading || isError || !preview) return null;

    return (
        <section className="flex flex-col gap-3">
            <div className="flex flex-col gap-1">
                <Heading variant="h3">Delete workspace</Heading>
                <p className="text-text-secondary text-sm">
                    Permanently delete this workspace, its members&apos; access
                    and all of its data. This cannot be undone.
                </p>
            </div>
            <div className="border-tertiary-dark bg-card-lv2 flex items-center justify-between gap-6 rounded-xl border p-5">
                <p className="text-text-secondary text-sm">
                    {preview.canDelete
                        ? "Every member is signed out at once. We remove the data, then email you a confirmation."
                        : preview.reason === "NO_ACTIVE_OWNER"
                          ? "This workspace has no active owner. Contact support to restore one first."
                          : "Only an owner can delete this workspace."}
                </p>
                <Button
                    type="button"
                    size="md"
                    variant="tertiary"
                    disabled={!preview.canDelete}
                    onClick={() => setOpen(true)}>
                    Delete workspace
                </Button>
            </div>
            {preview.canDelete && (
                <DeleteWorkspaceDialog
                    preview={preview}
                    open={open}
                    onOpenChange={setOpen}
                />
            )}
        </section>
    );
};
