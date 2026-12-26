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

/** The answers of a thumbs down: the first two say the scan was wrong. */
export const DISMISS_REASONS: { value: DecisionCategory; label: string }[] = [
    { value: "false-positive", label: "It’s not a real issue" },
    {
        value: "mitigated-elsewhere",
        label: "It’s already handled somewhere else",
    },
    { value: "accepted-risk", label: "It’s real, but we accept the risk" },
    { value: "will-not-fix", label: "It’s real, but we won’t fix it" },
];

const CATEGORY_LABEL: Record<DecisionCategory, string> = {
    "false-positive": "Not a real issue",
    "mitigated-elsewhere": "Handled somewhere else",
    "accepted-risk": "Risk accepted",
    "will-not-fix": "Won’t fix",
};

export const categoryLabel = (value?: string) =>
    CATEGORY_LABEL[value as DecisionCategory] as string | undefined;

/** An accepted risk says why, for whoever reviews it later. */
export const MIN_ACCEPT_REASON = 10;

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

/** A thumbs up on a code finding, or taking it back. It stays open. */
export const agreeWithIssue = (issueId: string, on: boolean) =>
    issueRequest({ issueId, operation: on ? "agree" : "withdraw" });

/** Dismisses a code finding with why, and optionally the date it reopens. */
export const dismissIssue = (input: {
    issueId: string;
    category: DecisionCategory;
    reason?: string;
    reviewOn?: string;
}) => issueRequest({ ...input, operation: "dismiss" });

export const reopenIssue = (issueId: string) =>
    issueRequest({ issueId, operation: "reopen" });

/** What happened to a code finding, newest first. */
export const issueHistory = (issueId: string) =>
    issueRequest<DecisionEntry[]>({ issueId, operation: "list" });
