"use client";

import { useState } from "react";
import { usePullRequestBusinessLogic } from "@services/business-logic/hooks";
import {
    NOT_CHECKED_GROUP_LABEL,
    NOT_CHECKED_REASON_LABEL,
    REQUIREMENT_STATE_LABEL,
} from "@services/business-logic/labels";
import type {
    BusinessLogicTimeout,
    PullRequestBusinessLogic,
} from "@services/business-logic/types";
import { formatDistanceToNow } from "date-fns";

import { CopyButton } from "./try-port/CopyButton";

const RECHECK = "@kody -v business-logic";

/** How each state reads on the PR page; the words are shared. */
const STATE_TONE: Record<string, string> = {
    met: "bg-[var(--green)]/12 text-[var(--green)]",
    partial: "bg-[var(--yellow)]/12 text-[var(--yellow)]",
    missing: "bg-[var(--red)]/12 text-[var(--red)]",
    check_manually: "bg-[var(--bg-3)] text-[var(--text-muted)]",
    accepted: "bg-[var(--bg-3)] text-[var(--text-muted)]",
};

/** Why it wasn't checked, in words that say what to do. */
const NOT_CHECKED: Record<string, { text: string; tone: string }> = {
    no_task: {
        text: "No task found in this PR. Mention one in the title, branch or description (KOD-123, #45 or a link) to check it.",
        tone: "bg-[var(--bg-3)] text-[var(--text-muted)]",
    },
    couldnt_read: {
        text: "Kody couldn't read the task this PR names. Check the task sources in the Business Logic settings, then check again.",
        tone: "bg-[var(--bg-3)] text-[var(--text-muted)]",
    },
    too_thin: {
        text: 'The task says too little to check the PR against. Add what "done" means (acceptance criteria) and check again.',
        tone: "bg-[var(--yellow)]/12 text-[var(--yellow)]",
    },
    couldnt_judge: {
        text: "The model couldn't judge this PR. If it ran out of time, pick a faster Business Rules model in Routing (or in the repository's code review settings, when it sets its own model), then check again.",
        tone: "bg-[var(--bg-3)] text-[var(--text-muted)]",
    },
};

/** Advice for a reason the group's text would get wrong; checked first. */
const NOT_CHECKED_BY_REASON: Record<string, string> = {
    task_not_found:
        "No connected tracker found the task this PR names. Check the task id in the title, branch or description, and that the tracker it lives in is connected and Kody can see it, then check again.",
    task_missing:
        "The task id this PR names looks like a typo: the project exists but not that task. Fix the id, then check again.",
    tracker_unavailable:
        "The tracker didn't answer when Kody tried to read the task. This is usually temporary: check again in a moment.",
    task_required:
        "This repository requires a task Kody can read on every PR, and Kody couldn't read one here. If the PR names none, mention it in the title, branch or description (KOD-123, #45 or a link). If it does, check the id and that the tracker it lives in is connected, then check again.",
    too_many_references: `This PR names more than 3 tasks, which reads like a release, so nothing was checked. Comment "${RECHECK} KOD-123" with the one task id to check it against that task.`,
    too_large_for_model:
        "This PR is too large for the Business Rules model to read at once. Split it, or pick a model with a larger context window in Routing (or in the repository's code review settings, when it sets its own model), then check again.",
    diff_unavailable:
        "Kody couldn't read this PR's changes from the Git provider. Check again in a moment.",
    // For a run saved before the timeout carried its model and limit.
    judge_timeout:
        "The Business Rules model didn't answer in time, so this PR wasn't checked against its task. If it happens again, pick a faster Business Rules model in Routing, then check again.",
};

/** A judge that ran out of time, naming the model and the limit (#2747). */
const timeoutAdvice = (
    { model, seconds, overridden }: BusinessLogicTimeout,
    /** What went unchecked: the PR, a re-check under a result that stands, or one task. */
    unchecked = "this PR wasn't checked against its task",
) => {
    const who = !model
        ? "The model that checks business logic"
        : overridden
          ? `${model}, the model this repository's (or directory's) code review settings use,`
          : `${model}, the Business Rules model,`;
    const next = !model
        ? "This is usually temporary: check again."
        : overridden
          ? "That model wins over Routing: pick a faster one in the repository's (or directory's) code review settings, then check again."
          : "The same model will likely run out of time again: pick a faster Business Rules model in Routing, then check again.";
    return `${who} didn't answer within ${seconds} seconds, so ${unchecked}. ${next}`;
};

/** A label for a code, from the record's own keys only (never `toString`). */
const labelOf = (
    labels: Record<string, string>,
    code: string | undefined,
): string | undefined =>
    code && Object.hasOwn(labels, code) ? labels[code] : undefined;

const Requirements = ({
    tasks,
}: {
    tasks: PullRequestBusinessLogic["tasks"];
}) => (
    <ul className="flex flex-col gap-2.5">
        {tasks.flatMap((task) =>
            task.requirements.map((r, index) => {
                const key = r.acceptedBy ? "accepted" : r.state;
                const state = {
                    label: REQUIREMENT_STATE_LABEL[key] ?? key,
                    className: STATE_TONE[key] ?? "",
                };
                const note = [
                    r.note,
                    r.where,
                    r.acceptedBy ? `accepted by ${r.acceptedBy}` : undefined,
                ]
                    .filter(Boolean)
                    .join(" · ");
                return (
                    <li
                        key={`${task.id}-${index}`}
                        className="flex items-start gap-2.5">
                        <span
                            className={`mt-0.5 shrink-0 rounded-full px-2 py-0.5 text-[11px] font-bold ${state.className}`}>
                            {state.label}
                        </span>
                        <div className="flex min-w-0 flex-col gap-0.5">
                            <span className="text-sm text-[var(--text)]">
                                {r.source ? `${r.source} · ` : ""}
                                {r.requirement}
                            </span>
                            {note && (
                                <span className="text-xs text-[var(--text-muted)]">
                                    {note}
                                </span>
                            )}
                        </div>
                    </li>
                );
            }),
        )}
    </ul>
);

/**
 * Whether this PR delivers what its task asked (#2763): the same result as
 * Kody's latest Business Logic comment on the Git provider. Nothing shows for
 * a PR Business Logic never ran on, or for a viewer who can't read it.
 */
export function BusinessLogicCard({
    repositoryId,
    prNumber,
}: {
    repositoryId: string;
    prNumber: number;
}) {
    const { data } = usePullRequestBusinessLogic({ repositoryId, prNumber });
    const result = data?.result;
    const [expanded, setExpanded] = useState<boolean>();
    if (!result) {
        return null;
    }
    const skipLabel = labelOf(
        NOT_CHECKED_REASON_LABEL,
        result.skippedSince?.notCheckedReason,
    );

    const requirements = result.tasks.flatMap((t) => t.requirements);
    const met = requirements.filter(
        (r) => r.state === "met" || r.acceptedBy,
    ).length;
    const partial = requirements.filter(
        (r) => r.state === "partial" && !r.acceptedBy,
    ).length;
    const missing = requirements.filter(
        (r) => r.state === "missing" && !r.acceptedBy,
    ).length;
    const outOfScope = result.tasks.flatMap((t) => t.outOfScope);
    const unread = result.tasks.flatMap((t) => t.unreadDocuments ?? []);
    const notJudged = result.notJudged ?? [];
    const thinTasks = result.thinTasks ?? [];
    const open =
        expanded ?? (result.status === "gaps" || result.status === "open");
    const notChecked =
        result.notChecked && Object.hasOwn(NOT_CHECKED, result.notChecked)
            ? NOT_CHECKED[result.notChecked]
            : undefined;
    const status =
        result.status === "met"
            ? {
                  label: "Met",
                  className: "bg-[var(--green)]/12 text-[var(--green)]",
              }
            : result.status === "open"
              ? {
                    // Passes, as Kody's comment says: what's open isn't to fix.
                    // Not met because of a task Kody didn't check (#2747).
                    // Or a document it didn't read (#2724).
                    label:
                        partial || missing
                            ? "Passes, not all met"
                            : notJudged.length || thinTasks.length
                              ? "Passes, not all checked"
                              : unread.length
                                ? "Passes, partly read"
                                : "Passes, not all met",
                    className: "bg-[var(--yellow)]/12 text-[var(--yellow)]",
                }
              : result.status === "gaps"
                ? {
                      label: "Gaps to fix",
                      className: "bg-[var(--red)]/12 text-[var(--red)]",
                  }
                : {
                      label: result.notChecked
                          ? NOT_CHECKED_GROUP_LABEL[result.notChecked]
                          : "Not checked",
                      className:
                          notChecked?.tone ??
                          "bg-[var(--bg-3)] text-[var(--text-muted)]",
                  };

    if (result.status === "not_checked") {
        const message = result.timeout
            ? timeoutAdvice(result.timeout)
            : (labelOf(NOT_CHECKED_BY_REASON, result.notCheckedReason) ??
              notChecked?.text ??
              "This PR wasn't checked against its task.");
        return (
            <section
                aria-labelledby="business-logic-title"
                className="border-card-lv3/55 bg-card-lv1/80 mb-3 flex flex-wrap items-center justify-between gap-x-3 gap-y-2 rounded-xl border px-4 py-2.5 text-xs">
                <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1">
                    <h2
                        id="business-logic-title"
                        className="text-text-tertiary text-[11px] font-semibold tracking-wider uppercase">
                        Delivered as asked
                    </h2>
                    <span
                        className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${status.className}`}>
                        {status.label}
                    </span>
                    <span className="text-text-secondary truncate">
                        {message}
                    </span>
                </div>
                <div className="flex shrink-0 items-center gap-3">
                    {result.headSha && (
                        <span className="text-text-tertiary hidden font-mono text-[11px] sm:inline">
                            {result.headSha.slice(0, 7)}
                        </span>
                    )}
                    <CopyButton
                        getText={() => RECHECK}
                        label="Copy re-check command"
                    />
                </div>
            </section>
        );
    }

    return (
        <section
            aria-labelledby="business-logic-title"
            className="border-card-lv3/60 bg-card-lv1 mb-4 flex flex-col gap-3 rounded-xl border p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
                <h2
                    id="business-logic-title"
                    className="text-xs font-semibold tracking-wider text-[var(--text-dim)] uppercase">
                    Delivered as asked
                </h2>
                <span
                    className={`rounded-full px-2.5 py-0.5 text-xs font-semibold ${status.className}`}>
                    {status.label}
                </span>
            </div>

            {result.tasks.length > 0 && (
                <div className="flex flex-col gap-0.5">
                    {result.tasks.map((task) => {
                        const label = task.title
                            ? `${task.id} · ${task.title}`
                            : task.id;
                        return task.url ? (
                            <a
                                key={task.id}
                                href={task.url}
                                target="_blank"
                                rel="noreferrer"
                                className="text-sm font-semibold text-[var(--text)] hover:underline">
                                {label}
                            </a>
                        ) : (
                            <span
                                key={task.id}
                                className="text-sm font-semibold text-[var(--text)]">
                                {label}
                            </span>
                        );
                    })}
                    <span className="text-xs text-[var(--text-muted)]">
                        {result.tasks[0].tracker} · checked{" "}
                        {formatDistanceToNow(new Date(result.checkedAt), {
                            addSuffix: true,
                        })}
                    </span>
                </div>
            )}

            {result.status !== "not_checked" && unread.length > 0 && (
                <p className="rounded-md bg-[var(--yellow)]/12 px-3 py-2 text-xs text-[var(--yellow)]">
                    Coverage incomplete: not read, so not checked:{" "}
                    {unread.join("; ")}. Requirements in them may be missing
                    from this PR.
                </p>
            )}

            {result.status !== "not_checked" &&
                result.tasks
                    .filter((task) => task.partOf)
                    .map((task) => (
                        <p
                            key={`part-of:${task.tracker}:${task.id}`}
                            className="text-xs text-[var(--text-muted)]">
                            {`This PR says it is part of ${task.id}: what's missing is listed, but not as something to fix here.`}
                        </p>
                    ))}

            {notJudged.map((task) => (
                <p
                    key={`${task.tracker}:${task.id}`}
                    className="rounded-md bg-[var(--yellow)]/12 px-3 py-2 text-xs text-[var(--yellow)]">
                    {task.timeout
                        ? timeoutAdvice(
                              task.timeout,
                              `${task.id} wasn't checked`,
                          )
                        : `${task.id} wasn't checked: the model's answer couldn't be used. Check again.`}
                </p>
            ))}

            {thinTasks.map((task) => (
                <p
                    key={`${task.tracker}:${task.id}`}
                    className="rounded-md bg-[var(--yellow)]/12 px-3 py-2 text-xs text-[var(--yellow)]">
                    {`${task.id} wasn't checked: it has too little in it to check against. Add acceptance criteria, then check again.`}
                    {task.unreadDocuments?.length
                        ? ` Kody didn't read ${task.unreadDocuments.join("; ")}: if the criteria are there, move them into the task.`
                        : ""}
                </p>
            ))}

            {result.status === "not_checked" ? (
                <p className="text-sm text-[var(--text)]">
                    {result.timeout
                        ? timeoutAdvice(result.timeout)
                        : (labelOf(
                              NOT_CHECKED_BY_REASON,
                              result.notCheckedReason,
                          ) ??
                          notChecked?.text ??
                          "This PR wasn't checked against its task.")}
                </p>
            ) : (
                <>
                    <div className="flex flex-wrap items-baseline justify-between gap-2">
                        <span className="text-lg font-bold text-[var(--text)]">
                            {met} of {requirements.length} met
                        </span>
                        <div className="flex items-center gap-3">
                            {(partial > 0 || missing > 0) && (
                                <span className="text-xs text-[var(--text-muted)]">
                                    {[
                                        partial ? `${partial} partial` : "",
                                        missing ? `${missing} missing` : "",
                                    ]
                                        .filter(Boolean)
                                        .join(" · ")}
                                </span>
                            )}
                            <button
                                type="button"
                                onClick={() => setExpanded(!open)}
                                aria-expanded={open}
                                className="min-h-8 text-xs text-[var(--accent)] hover:underline">
                                {open
                                    ? "Hide requirements"
                                    : "Show requirements"}
                            </button>
                        </div>
                    </div>
                    {open && <Requirements tasks={result.tasks} />}
                    {open && outOfScope.length > 0 && (
                        <div className="flex flex-col gap-1 border-t border-[var(--border)] pt-3">
                            <span className="text-sm font-semibold text-[var(--text)]">
                                Not in the task · {outOfScope.length}
                            </span>
                            {outOfScope.map((change, index) => (
                                <span
                                    key={index}
                                    className="text-xs text-[var(--text-muted)]">
                                    {change.change}
                                    {change.where ? ` · ${change.where}` : ""}
                                    {change.acceptedBy
                                        ? ` · accepted by ${change.acceptedBy}`
                                        : ""}
                                </span>
                            ))}
                        </div>
                    )}
                </>
            )}

            {result.skippedSince && (
                <p className="text-xs text-[var(--text-muted)]">
                    A re-check{" "}
                    {formatDistanceToNow(
                        new Date(result.skippedSince.checkedAt),
                        { addSuffix: true },
                    )}{" "}
                    didn&apos;t run
                    {skipLabel ? ` (${skipLabel})` : ""}, so the result above
                    still stands.
                    {result.skippedSince.timeout
                        ? ` ${timeoutAdvice(result.skippedSince.timeout, "the re-check didn't run")}`
                        : ""}
                </p>
            )}

            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border)] pt-3">
                <span className="text-xs text-[var(--text-dim)]">
                    {result.headSha
                        ? `Checked on ${result.headSha.slice(0, 7)}`
                        : "Checked"}
                    {result.checks > 1 ? ` · check ${result.checks}` : ""}
                    {result.previous
                        ? ` · was ${result.previous.met} of ${result.previous.total}`
                        : ""}
                </span>
                <CopyButton
                    getText={() => RECHECK}
                    label="Copy re-check command"
                />
            </div>
        </section>
    );
}
