"use client";

import { useRef, useState } from "react";
import { Button } from "@components/ui/button";
import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
} from "@components/ui/dialog";
import { Textarea } from "@components/ui/textarea";
import {
    categoryLabel,
    whoOf,
    type DecisionEntry,
} from "@services/security-scans/decisions";
import { useQuery } from "@tanstack/react-query";

const ACTION = {
    accepted: "Accepted",
    renewed: "Renewed",
    revoked: "Revoked",
    expired: "Expired",
} as const;
const day = (iso: string) => iso.slice(0, 10);

/** One entry of a decision log, as a sentence a reviewer can read. */
export function DecisionLine({ entry }: { entry: DecisionEntry }) {
    const who = whoOf(entry.by);
    const category = categoryLabel(entry.category);
    return (
        <li className="space-y-0.5">
            <p className="font-medium">
                {ACTION[entry.action]}
                {who ? ` by ${who}` : ""} on {day(entry.at)}
                {category ? ` (${category})` : ""}
            </p>
            {entry.legacy && (
                <p className="text-text-secondary">
                    Recorded before the history existed
                </p>
            )}
            {entry.reason && (
                <p className="text-text-secondary">{entry.reason}</p>
            )}
            {(entry.until || entry.previousUntil) && (
                <p className="text-text-secondary">
                    {entry.until ? `Until ${day(entry.until)}.` : ""}
                    {entry.until && entry.previousUntil ? " " : ""}
                    {entry.previousUntil
                        ? `Was until ${day(entry.previousUntil)}.`
                        : ""}
                </p>
            )}
        </li>
    );
}

/**
 * What happened to an accepted check, cloud issue or code finding, newest
 * first. Read only when opened, so a list of marks makes no extra request.
 */
export function DecisionHistory({
    queryKey,
    load,
}: {
    queryKey: unknown[];
    load: () => Promise<DecisionEntry[]>;
}) {
    const [open, setOpen] = useState(false);
    const query = useQuery({
        queryKey,
        enabled: open,
        retry: false,
        queryFn: load,
    });
    return (
        <details
            className="text-xs"
            onToggle={(e) => setOpen(e.currentTarget.open)}>
            <summary className="text-text-secondary cursor-pointer">
                History
            </summary>
            {query.isError ? (
                <p className="text-text-secondary pt-1">
                    Could not read the history.
                </p>
            ) : (
                <ol className="space-y-2 pt-2">
                    {(query.data ?? []).map((entry, i) => (
                        <DecisionLine
                            key={entry.at + entry.action + i}
                            entry={entry}
                        />
                    ))}
                </ol>
            )}
        </details>
    );
}

/** "Undo accepted": asks why, then records a revoke. The entry stays in the history. */
export function RevokeAccepted({
    onRevoke,
    label = "Undo accepted",
}: {
    onRevoke: (reason: string) => Promise<boolean>;
    label?: string;
}) {
    const [open, setOpen] = useState(false);
    const [reason, setReason] = useState("");
    const [saving, setSaving] = useState(false);
    // Moves on each opening and edit: an answer closes only what it was sent from.
    const revision = useRef(0);
    return (
        <>
            <Button
                size="xs"
                variant="cancel"
                onClick={() => {
                    revision.current++;
                    setReason("");
                    setOpen(true);
                }}>
                {label}
            </Button>
            <Dialog open={open} onOpenChange={setOpen}>
                <DialogContent className="max-w-md">
                    <DialogHeader>
                        <DialogTitle>{label}</DialogTitle>
                        <DialogDescription>
                            The decision stays in the history.
                        </DialogDescription>
                    </DialogHeader>
                    <Textarea
                        aria-label="Why is this no longer accepted"
                        placeholder="Say why this is no longer accepted."
                        maxLength={300}
                        value={reason}
                        onChange={(e) => {
                            revision.current++;
                            setReason(e.target.value);
                        }}
                    />
                    <DialogFooter>
                        <Button
                            size="md"
                            variant="cancel"
                            onClick={() => setOpen(false)}>
                            Cancel
                        </Button>
                        <Button
                            size="md"
                            variant="primary"
                            loading={saving}
                            disabled={!reason.trim() || saving}
                            onClick={async () => {
                                const sent = revision.current;
                                setSaving(true);
                                const ok = await onRevoke(reason.trim());
                                setSaving(false);
                                if (ok && sent === revision.current)
                                    setOpen(false);
                            }}>
                            Revoke
                        </Button>
                    </DialogFooter>
                </DialogContent>
            </Dialog>
        </>
    );
}
