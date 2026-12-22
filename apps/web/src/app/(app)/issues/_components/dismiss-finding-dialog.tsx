"use client";

import { useId, useState } from "react";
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
import { Label } from "@components/ui/label";
import { RadioGroup } from "@components/ui/radio-group";
import { Textarea } from "@components/ui/textarea";
import {
    DISMISS_REASONS,
    MIN_ACCEPT_REASON,
    type DecisionCategory,
} from "@services/security-scans/decisions";

export type Dismissal = {
    category: DecisionCategory;
    reason?: string;
    reviewOn?: string;
};

const iso = (days: number) =>
    new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);

/** Whether a dismissal can be sent: only an accepted risk has to be explained. */
export const validDismissal = (category: string, reason: string) =>
    DISMISS_REASONS.some((c) => c.value === category) &&
    (category !== "accepted-risk" || reason.trim().length >= MIN_ACCEPT_REASON);

/** The two answers that say the issue is real: only those can come back on a date. */
const isReal = (category: string) =>
    category === "accepted-risk" || category === "will-not-fix";

type DialogProps = {
    /** False for a repository check: dismissing one accepts its risk. */
    withCategory?: boolean;
    loading?: boolean;
    onCancel: () => void;
    onConfirm: (input: Dismissal) => void;
};

/**
 * Why an issue leaves the list. The first two answers say the scan was
 * wrong, the last two that the team lives with a real issue.
 */
export function DismissFindingDialog({
    open,
    ...props
}: DialogProps & { open: boolean }) {
    return (
        <Dialog open={open} onOpenChange={(o) => !o && props.onCancel()}>
            <DialogContent className="max-w-md">
                {/* Its own component: closing the dialog clears the answers. */}
                <DismissForm {...props} />
            </DialogContent>
        </Dialog>
    );
}

function DismissForm({
    withCategory = true,
    loading,
    onCancel,
    onConfirm,
}: DialogProps) {
    const id = useId();
    const [category, setCategory] = useState(
        withCategory ? "" : "accepted-risk",
    );
    const [reason, setReason] = useState("");
    const [reviewOn, setReviewOn] = useState("");
    const mustExplain = category === "accepted-risk";
    const tooShort =
        mustExplain &&
        reason.length > 0 &&
        reason.trim().length < MIN_ACCEPT_REASON;
    const ok = validDismissal(category, reason);

    return (
        <form
            className="flex flex-col gap-5"
            onSubmit={(e) => {
                e.preventDefault();
                // The form sits inside the panel's React tree.
                e.stopPropagation();
                if (!ok || loading) return;
                onConfirm({
                    category: category as DecisionCategory,
                    ...(reason.trim() ? { reason: reason.trim() } : {}),
                    ...(isReal(category) && reviewOn ? { reviewOn } : {}),
                });
            }}>
            <DialogHeader>
                <DialogTitle>
                    {withCategory
                        ? "Why are you dismissing this issue?"
                        : "Dismiss this issue?"}
                </DialogTitle>
                <DialogDescription>
                    It leaves the open list. You can reopen it later.
                </DialogDescription>
            </DialogHeader>
            {withCategory && (
                <RadioGroup.Root
                    aria-label="Why are you dismissing this issue?"
                    className="gap-1"
                    value={category}
                    onValueChange={setCategory}>
                    {DISMISS_REASONS.map((c) => (
                        <Label
                            key={c.value}
                            className="hover:bg-card-lv2 -mx-2 flex min-h-11 cursor-pointer items-center gap-3 rounded-lg px-2 text-sm">
                            <RadioGroup.Item value={c.value} />
                            {c.label}
                        </Label>
                    ))}
                </RadioGroup.Root>
            )}
            {category && (
                <FormControl.Root>
                    <FormControl.Label htmlFor={`${id}-reason`}>
                        {mustExplain
                            ? "Why is the risk acceptable?"
                            : "Comment (optional)"}
                    </FormControl.Label>
                    <Textarea
                        id={`${id}-reason`}
                        maxLength={300}
                        value={reason}
                        required={mustExplain}
                        aria-invalid={tooShort}
                        aria-describedby={
                            tooShort ? `${id}-reason-error` : undefined
                        }
                        onChange={(e) => setReason(e.target.value)}
                    />
                    {tooShort && (
                        <FormControl.Error id={`${id}-reason-error`}>
                            Use at least {MIN_ACCEPT_REASON} characters.
                        </FormControl.Error>
                    )}
                </FormControl.Root>
            )}
            {isReal(category) && (
                <FormControl.Root>
                    <FormControl.Label htmlFor={`${id}-review`}>
                        Look at it again on (optional)
                    </FormControl.Label>
                    <Input
                        id={`${id}-review`}
                        type="date"
                        min={iso(1)}
                        max={iso(365)}
                        value={reviewOn}
                        aria-describedby={`${id}-review-help`}
                        onChange={(e) => setReviewOn(e.target.value)}
                    />
                    <FormControl.Helper id={`${id}-review-help`}>
                        After this date it reopens if a scan still finds it.
                    </FormControl.Helper>
                </FormControl.Root>
            )}
            <DialogFooter className="mt-0">
                <Button
                    type="button"
                    size="md"
                    variant="cancel"
                    disabled={loading}
                    onClick={onCancel}>
                    Cancel
                </Button>
                <Button
                    type="submit"
                    size="md"
                    variant="primary"
                    loading={loading}
                    disabled={!ok || loading}>
                    Dismiss issue
                </Button>
            </DialogFooter>
        </form>
    );
}
