"use client";

import { useState } from "react";
import {
    usePullRequestDecision,
    type PullRequestDecision,
    type PullRequestExecution,
} from "@services/pull-requests";
import { formatDistanceToNow } from "date-fns";
import { useSelectedTeamId } from "src/core/providers/selected-team-context";

const NEUTRAL = "bg-[var(--bg-3)] text-[var(--text-muted)]";
const GREEN = "bg-[var(--green)]/12 text-[var(--green)]";
const YELLOW = "bg-[var(--yellow)]/12 text-[var(--yellow)]";
const RED = "bg-[var(--red)]/12 text-[var(--red)]";

export function decisionBadge(
    decision: Pick<
        NonNullable<PullRequestDecision["decision"]>,
        "kind" | "heldBy"
    >,
) {
    switch (decision.kind) {
        case "approve":
            return { label: "Approved", tone: GREEN };
        case "hold":
            return decision.heldBy === "risk"
                ? { label: "Held by risk", tone: YELLOW }
                : { label: "Held", tone: YELLOW };
        case "out-of-scope":
            return { label: "No policy matched", tone: NEUTRAL };
        default:
            return { label: "Off", tone: NEUTRAL };
    }
}

/** The decision in one line: the policy that approved, else the reason's first line. */
export function decisionSummary(
    decision: Pick<
        NonNullable<PullRequestDecision["decision"]>,
        "kind" | "reason" | "matchedPolicy"
    >,
): string {
    return decision.kind === "approve" && decision.matchedPolicy
        ? `Approved by policy ${decision.matchedPolicy.name}.`
        : decision.reason.split("\n")[0];
}

const POLICY_TONE: Record<string, { label: string; tone: string }> = {
    "matched": { label: "Matched", tone: GREEN },
    "not-matched": { label: "Not matched", tone: NEUTRAL },
    "unavailable": { label: "Could not check", tone: YELLOW },
    "disabled": { label: "Off", tone: NEUTRAL },
    "not-evaluated": { label: "Not evaluated", tone: NEUTRAL },
};

/** Reasons that come from a model verdict, so a justification is expected. */
const MODEL_VERDICT_REASONS = new Set([
    "instruction-mismatch",
    "instruction-insufficient-context",
]);

function riskBadge(risk: NonNullable<PullRequestDecision["risk"]>) {
    if (risk.status === "assessed")
        return risk.riskIdentified
            ? { label: "Risk found", tone: RED }
            : { label: "No risk found", tone: GREEN };
    if (risk.status === "unavailable")
        return { label: "Unavailable", tone: YELLOW };
    return { label: "Off", tone: NEUTRAL };
}

/** What the failed condition found, in the PR's own words (paths, counts). */
function detailText(
    detail: PullRequestDecision["policies"][number]["detail"],
): string | undefined {
    if (!detail) return undefined;
    if (detail.changedLines !== undefined)
        return `${detail.changedLines} changed lines, over the limit of ${detail.maxChangedLines}.`;
    if (detail.files?.length)
        return `${detail.files.join(", ")}${detail.moreFiles ? ` and ${detail.moreFiles} more` : ""}`;
    return undefined;
}

/**
 * Why Kody decided what it did on this PR (#2955): the approval decision, the
 * result of each policy and the risk assessment, read from what the latest run
 * stored. The model's justifications are shown here and never in the PR comment
 * (#2400); they render as plain text, not markup. Nothing shows for a PR whose
 * run recorded no decision and no risk.
 */
export function DecisionCard({
    repositoryId,
    prNumber,
    repositoryName,
    deliveryFailure,
}: {
    repositoryId: string;
    prNumber: number;
    /** Lets the server read the PR's head from the Git provider. */
    repositoryName?: string;
    /** Kody could not confirm its decision comment appeared on the PR. */
    deliveryFailure?: PullRequestExecution["approvalReasonDeliveryFailure"];
}) {
    const { teamId } = useSelectedTeamId();
    const { data } = usePullRequestDecision(
        repositoryId,
        prNumber,
        teamId,
        repositoryName,
    );
    const [expanded, setExpanded] = useState<boolean>();
    const view = data?.data;
    const currentHeadSha = view?.currentHeadSha;
    if (!view || (!view.decision && !view.risk)) return null;

    // The decision was made for another commit than the PR has now: say so,
    // whether or not a new review has started (it may not have yet).
    const staleCommit =
        view.reviewedHeadSha &&
        currentHeadSha &&
        view.reviewedHeadSha !== currentHeadSha
            ? view.reviewedHeadSha.slice(0, 7)
            : undefined;
    const badge = view.decision ? decisionBadge(view.decision) : undefined;
    const open = expanded ?? view.decision?.kind !== "approve";

    return (
        <section
            aria-labelledby="decision-title"
            className="border-card-lv3/55 bg-card-lv1/80 mb-3 rounded-xl border px-4 py-2.5 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
                <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1">
                    <h2
                        id="decision-title"
                        className="text-text-tertiary text-[11px] font-semibold tracking-wider uppercase">
                        Approval decision
                    </h2>
                    {badge && (
                        <span
                            className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${badge.tone}`}>
                            {badge.label}
                        </span>
                    )}
                    {view.decision && (
                        <span className="text-text-secondary truncate">
                            {decisionSummary(view.decision)}
                        </span>
                    )}
                </div>
                <div className="flex shrink-0 items-center gap-3">
                    {view.reviewedAt && (
                        <span className="text-text-tertiary text-[11px]">
                            {formatDistanceToNow(new Date(view.reviewedAt), {
                                addSuffix: true,
                            })}
                        </span>
                    )}
                    <button
                        type="button"
                        aria-expanded={open}
                        onClick={() => setExpanded(!open)}
                        className="text-text-secondary hover:text-text-primary text-[11px] underline-offset-2 hover:underline">
                        {open ? "Hide details" : "Show details"}
                    </button>
                </div>
            </div>

            {staleCommit && (
                <p className="text-text-tertiary mt-2">
                    This decision is for commit {staleCommit}. The PR is now at{" "}
                    {currentHeadSha?.slice(0, 7)}.{" "}
                    {view.reviewInProgress
                        ? "A new review will update it."
                        : "Run a new review to update it."}
                </p>
            )}
            {view.reviewInProgress && (
                <p className="text-text-tertiary mt-2">
                    A review is running.
                    {view.isLatestRun === false
                        ? ""
                        : " This is the decision of the previous one."}
                </p>
            )}
            {view.isLatestRun === false && (
                <p className="text-text-tertiary mt-2">
                    From an earlier review. The latest finished review stored no
                    decision.
                </p>
            )}
            {deliveryFailure && (
                <p className="mt-2 text-[var(--red)]">
                    Approval note unverified
                    {deliveryFailure.occurredAt &&
                        ` (${formatDistanceToNow(new Date(deliveryFailure.occurredAt), { addSuffix: true })})`}
                    . Kody could not confirm the{" "}
                    {deliveryFailure.decision === "hold" ? "hold" : "approval"}{" "}
                    reason appeared on the PR. Kody&apos;s reason:{" "}
                    {deliveryFailure.reason} Check the repository integration
                    permissions and the PR comments.
                </p>
            )}

            {open && <DecisionDetails view={view} className="mt-3" />}
        </section>
    );
}

/**
 * The decision's full reason, the result of each policy and the risk
 * assessment one run stored: the card's details, and a past run's in the Runs
 * tab.
 */
export function DecisionDetails({
    view,
    className,
}: {
    view: PullRequestDecision;
    className?: string;
}) {
    // A policy for other authors never applied to this PR; the PR comment
    // leaves it out, and here it stays in the list, last.
    const policies = [...view.policies].sort(
        (a, b) =>
            Number(a.reason === "author-mismatch") -
            Number(b.reason === "author-mismatch"),
    );
    // The one-line summary leaves out the rest of a longer reason, and an
    // approval's reason behind the policy name.
    const reason = view.decision?.reason.trim();
    const fullReason =
        view.decision && reason && reason !== decisionSummary(view.decision)
            ? reason
            : undefined;
    if (!fullReason && !policies.length && !view.risk) return null;
    return (
        <div className={`space-y-3 ${className ?? ""}`}>
            {fullReason && (
                <p className="text-text-secondary break-words whitespace-pre-line">
                    {fullReason}
                </p>
            )}
            {policies.length > 0 && (
                <ul className="space-y-2" aria-label="Policy results">
                    {policies.map((policy) => {
                        const tone =
                            POLICY_TONE[policy.status] ??
                            POLICY_TONE["not-evaluated"];
                        return (
                            <li
                                key={policy.id}
                                className={
                                    policy.reason === "author-mismatch"
                                        ? "opacity-60"
                                        : undefined
                                }>
                                <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                                    <span className="text-text-primary font-medium">
                                        {policy.name}
                                    </span>
                                    <span
                                        className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${tone.tone}`}>
                                        {tone.label}
                                    </span>
                                    {policy.status !== "matched" &&
                                        policy.reasonText && (
                                            <span className="text-text-secondary">
                                                {policy.reasonText}
                                            </span>
                                        )}
                                </div>
                                {detailText(policy.detail) && (
                                    <p className="text-text-secondary mt-1 pl-3">
                                        {detailText(policy.detail)}
                                    </p>
                                )}
                                {policy.rationale ? (
                                    <p className="text-text-secondary mt-1 pl-3">
                                        {policy.rationale}
                                    </p>
                                ) : (
                                    MODEL_VERDICT_REASONS.has(
                                        policy.reason,
                                    ) && (
                                        <p className="text-text-tertiary mt-1 pl-3">
                                            No justification was stored for this
                                            review.
                                        </p>
                                    )
                                )}
                            </li>
                        );
                    })}
                </ul>
            )}

            {view.risk && (
                <div>
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                        <span className="text-text-primary font-medium">
                            Risk assessment
                        </span>
                        <span
                            className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${riskBadge(view.risk).tone}`}>
                            {riskBadge(view.risk).label}
                        </span>
                        {view.risk.rules?.map(
                            (rule: { id: string; name: string }) => (
                                <span
                                    key={rule.id}
                                    className="text-text-secondary rounded-full bg-[var(--bg-3)] px-2 py-0.5 text-[11px]">
                                    {rule.name}
                                </span>
                            ),
                        )}
                    </div>
                    {view.risk.reason && (
                        <p className="text-text-secondary mt-1 pl-3">
                            {view.risk.reason}
                        </p>
                    )}
                </div>
            )}
        </div>
    );
}
