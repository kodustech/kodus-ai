"use client";

import { useState } from "react";
import { usePullRequestBusinessLogic } from "@services/business-logic/hooks";
import type { PullRequestBusinessLogic } from "@services/business-logic/types";

const RECHECK = "@kody -v business-logic";

const STATE: Record<string, { label: string; className: string }> = {
    met: {
        label: "Met",
        className: "bg-[var(--green)]/12 text-[var(--green)]",
    },
    partial: {
        label: "Partial",
        className: "bg-[var(--yellow)]/12 text-[var(--yellow)]",
    },
    missing: {
        label: "Missing",
        className: "bg-[var(--red)]/12 text-[var(--red)]",
    },
    check_manually: {
        label: "Check manually",
        className: "bg-[var(--bg-3)] text-[var(--text-muted)]",
    },
};

/** Why it wasn't checked, in words that say what to do. */
const NOT_CHECKED: Record<
    string,
    { label: string; text: string; tone: string }
> = {
    no_task: {
        label: "No task",
        text: "No task found in this PR. Mention one in the title, branch or description (KOD-123, #45 or a link) to check it.",
        tone: "bg-[var(--bg-3)] text-[var(--text-muted)]",
    },
    couldnt_read: {
        label: "Task not read",
        text: "Kody couldn't read the task this PR names. Check the task sources in the Business Logic settings, then check again.",
        tone: "bg-[var(--bg-3)] text-[var(--text-muted)]",
    },
    too_thin: {
        label: "Task too thin",
        text: 'The task says too little to check the PR against. Add what "done" means (acceptance criteria) and check again.',
        tone: "bg-[var(--yellow)]/12 text-[var(--yellow)]",
    },
    couldnt_judge: {
        label: "Not checked",
        text: "The model couldn't judge this PR. If it ran out of time, pick a faster Business Rules model in Routing, then check again.",
        tone: "bg-[var(--bg-3)] text-[var(--text-muted)]",
    },
};

const ago = (iso: string) => {
    const minutes = Math.floor((Date.now() - new Date(iso).getTime()) / 60_000);
    if (minutes < 60) return minutes <= 1 ? "just now" : `${minutes} min ago`;
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return `${hours} h ago`;
    const days = Math.floor(hours / 24);
    return days === 1 ? "1 day ago" : `${days} days ago`;
};

const CopyRecheck = () => {
    const [copied, setCopied] = useState(false);
    return (
        <button
            type="button"
            onClick={async () => {
                try {
                    await navigator.clipboard?.writeText(RECHECK);
                    setCopied(true);
                    setTimeout(() => setCopied(false), 1500);
                } catch {
                    // No clipboard access: the button just doesn't confirm.
                }
            }}
            className="min-h-8 rounded-md border border-[var(--border)] bg-[var(--bg-3)] px-3 text-xs text-[var(--text)] transition-colors hover:bg-[var(--bg-2)]">
            {copied ? "Copied" : "Copy re-check command"}
        </button>
    );
};

const Requirements = ({
    tasks,
}: {
    tasks: PullRequestBusinessLogic["tasks"];
}) => (
    <ul className="flex flex-col gap-2.5">
        {tasks.flatMap((task) =>
            task.requirements.map((r, index) => {
                const state = r.acceptedBy
                    ? {
                          label: "Accepted",
                          className:
                              "bg-[var(--bg-3)] text-[var(--text-muted)]",
                      }
                    : STATE[r.state];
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
                            className={`mt-0.5 shrink-0 rounded-full px-2 py-0.5 text-[11px] font-bold ${state?.className ?? ""}`}>
                            {state?.label ?? r.state}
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
    const open = expanded ?? result.status === "gaps";
    const notChecked = result.notChecked
        ? NOT_CHECKED[result.notChecked]
        : undefined;
    const status =
        result.status === "met"
            ? {
                  label: "Met",
                  className: "bg-[var(--green)]/12 text-[var(--green)]",
              }
            : result.status === "gaps"
              ? {
                    label: "Gaps to fix",
                    className: "bg-[var(--red)]/12 text-[var(--red)]",
                }
              : {
                    label: notChecked?.label ?? "Not checked",
                    className:
                        notChecked?.tone ??
                        "bg-[var(--bg-3)] text-[var(--text-muted)]",
                };

    return (
        <section
            aria-labelledby="business-logic-title"
            className="mb-4 flex flex-col gap-3 rounded-lg border border-[var(--border)] bg-[var(--bg-2)] p-4">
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
                        {ago(result.checkedAt)}
                    </span>
                </div>
            )}

            {result.status === "not_checked" ? (
                <p className="text-sm text-[var(--text)]">
                    {notChecked?.text ??
                        "This PR wasn't checked against its task."}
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
                <CopyRecheck />
            </div>
        </section>
    );
}
