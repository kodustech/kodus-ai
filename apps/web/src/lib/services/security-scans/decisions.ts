import { axiosAuthorized } from "src/core/utils/axios";

import { securityScansPath } from "./fetch";

/** One line of a decision log: what happened to an accepted check, cloud issue or code finding. */
export type DecisionEntry = {
    action: "accepted" | "renewed" | "revoked" | "expired";
    by?: { userId?: string; email?: string } | "system";
    at: string;
    category?: DecisionCategory;
    reason?: string;
    until?: string;
    previousUntil?: string;
    /** Stored before the history existed. */
    legacy?: true;
};

export type DecisionCategory =
    "false-positive" | "accepted-risk" | "will-not-fix" | "mitigated-elsewhere";

export const DECISION_CATEGORIES: { value: DecisionCategory; label: string }[] =
    [
        { value: "false-positive", label: "False positive" },
        { value: "accepted-risk", label: "Accepted risk" },
        { value: "will-not-fix", label: "Will not fix" },
        { value: "mitigated-elsewhere", label: "Mitigated elsewhere" },
    ];

export const categoryLabel = (value?: string) =>
    DECISION_CATEGORIES.find((c) => c.value === value)?.label;

export const MIN_DISMISS_REASON = 10;

/** The name a line shows: the email, else the user id, else Kodus. */
export const whoOf = (by: DecisionEntry["by"]) =>
    by === "system" ? "Kodus" : (by?.email ?? by?.userId);

async function issueRequest<T>(payload: Record<string, unknown>) {
    const res = await axiosAuthorized.post<{ data: T }>(
        securityScansPath() + "/issue-decisions",
        payload,
    );
    return res.data;
}

/** Dismisses a code finding with why, and optionally the date it reopens. */
export const dismissIssue = (input: {
    issueId: string;
    category: DecisionCategory;
    reason: string;
    reviewOn?: string;
}) => issueRequest({ ...input, operation: "dismiss" });

export const reopenIssue = (issueId: string) =>
    issueRequest({ issueId, operation: "reopen" });

/** What happened to a code finding, newest first. */
export const issueHistory = (issueId: string) =>
    issueRequest<DecisionEntry[]>({ issueId, operation: "list" });
