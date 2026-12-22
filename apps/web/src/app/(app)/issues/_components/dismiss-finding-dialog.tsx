"use client";

import { useState } from "react";
import { Button } from "@components/ui/button";
import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
} from "@components/ui/dialog";
import { FormControl } from "@components/ui/form-control";
import { Input } from "@components/ui/input";
import {
    Select,
    SelectContent,
    SelectItem,
    SelectTrigger,
    SelectValue,
} from "@components/ui/select";
import { Textarea } from "@components/ui/textarea";
import {
    DECISION_CATEGORIES,
    MIN_DISMISS_REASON,
    type DecisionCategory,
} from "@services/security-scans/decisions";

export type Dismissal = {
    category: DecisionCategory;
    reason: string;
    reviewOn?: string;
};

const iso = (days: number) =>
    new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);

/** Whether a dismissal can be sent: a category, and a reason of at least 10 characters. */
export const validDismissal = (category: string, reason: string) =>
    DECISION_CATEGORIES.some((c) => c.value === category) &&
    reason.trim().length >= MIN_DISMISS_REASON;

/**
 * Dismissing a code finding of a deep scan: why (a category and a reason a
 * reviewer will read) and, optionally, the day it reopens.
 */
export function DismissFindingDialog({
    open,
    withCategory = true,
    loading,
    onCancel,
    onConfirm,
}: {
    open: boolean;
    /** False for a repository check: its decision keeps a reason only. */
    withCategory?: boolean;
    loading?: boolean;
    onCancel: () => void;
    onConfirm: (input: Dismissal) => void;
}) {
    const [category, setCategory] = useState("");
    const [reason, setReason] = useState("");
    const [reviewOn, setReviewOn] = useState("");
    const ok = withCategory
        ? validDismissal(category, reason)
        : reason.trim().length >= MIN_DISMISS_REASON;
    return (
        <Dialog open={open} onOpenChange={(o) => !o && onCancel()}>
            <DialogContent className="max-w-md">
                <DialogHeader>
                    <DialogTitle>Dismiss this finding</DialogTitle>
                    <DialogDescription>
                        Why is this finding dismissed?
                    </DialogDescription>
                </DialogHeader>
                <div className="flex flex-col gap-4">
                    {withCategory && (
                        <Select value={category} onValueChange={setCategory}>
                            <SelectTrigger
                                size="md"
                                aria-label="Why is this finding dismissed?">
                                <SelectValue placeholder="Why is this finding dismissed?" />
                            </SelectTrigger>
                            <SelectContent>
                                {DECISION_CATEGORIES.map((c) => (
                                    <SelectItem key={c.value} value={c.value}>
                                        {c.label}
                                    </SelectItem>
                                ))}
                            </SelectContent>
                        </Select>
                    )}
                    <FormControl.Root>
                        <FormControl.Label htmlFor="dismiss-reason">
                            Reason (required)
                        </FormControl.Label>
                        <Textarea
                            id="dismiss-reason"
                            maxLength={300}
                            value={reason}
                            placeholder="Say in a few words why. Reviewers will read this."
                            onChange={(e) => setReason(e.target.value)}
                        />
                        {reason.length > 0 &&
                            reason.trim().length < MIN_DISMISS_REASON && (
                                <FormControl.Error>
                                    Say why in at least 10 characters.
                                </FormControl.Error>
                            )}
                    </FormControl.Root>
                    <FormControl.Root>
                        <FormControl.Label htmlFor="dismiss-review">
                            Look at it again on (optional)
                        </FormControl.Label>
                        <Input
                            id="dismiss-review"
                            type="date"
                            min={iso(1)}
                            max={iso(365)}
                            value={reviewOn}
                            onChange={(e) => setReviewOn(e.target.value)}
                        />
                        <FormControl.Helper>
                            After this date the finding reopens the next time a
                            scan sees it.
                        </FormControl.Helper>
                    </FormControl.Root>
                </div>
                <DialogFooter>
                    <Button
                        size="md"
                        variant="cancel"
                        disabled={loading}
                        onClick={onCancel}>
                        Cancel
                    </Button>
                    <Button
                        size="md"
                        variant="primary"
                        loading={loading}
                        disabled={!ok || loading}
                        onClick={() =>
                            onConfirm({
                                category: category as DecisionCategory,
                                reason: reason.trim(),
                                ...(reviewOn ? { reviewOn } : {}),
                            })
                        }>
                        Dismiss
                    </Button>
                </DialogFooter>
            </DialogContent>
        </Dialog>
    );
}
