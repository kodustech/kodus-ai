"use client";

import { Card } from "@components/ui/card";
import { Link } from "@components/ui/link";
import type {
    IntentBucket,
    NotCheckedReason,
} from "@services/business-logic/types";

import { REASON_LABEL } from "./intent-labels";

const NOT_CHECKED: Array<{
    reason: NotCheckedReason;
    label: string;
    whose: string;
    action: string;
    href: string;
}> = [
    {
        reason: "no_task",
        label: "No task referenced",
        whose: "Team process: the PR names no task",
        action: "Require a task on PRs",
        href: "/settings/code-review/global/business-logic",
    },
    {
        reason: "couldnt_read",
        label: "Task couldn't be read",
        whose: "Setup: the task source didn't give Kody the task",
        action: "Check task sources",
        href: "/settings/code-review/global/business-logic",
    },
    {
        reason: "too_thin",
        label: "Task too thin to judge",
        whose: "Ticket quality: no acceptance criteria to check",
        action: "Tell Kody where criteria live",
        href: "/settings/code-review/global/business-logic",
    },
    {
        reason: "couldnt_judge",
        label: "Couldn't judge",
        whose: "The model: it failed, ran out of time, or the PR didn't fit",
        action: "Business Rules model in Routing",
        href: "/settings/code-review/global/routing",
    },
];

const reasonsOf = (
    reason: NotCheckedReason,
    byReason: Record<string, number>,
    reasonsIn: Record<NotCheckedReason, string[]>,
) =>
    reasonsIn[reason]
        .filter((r) => byReason[r])
        .map((r) => `${byReason[r]} ${REASON_LABEL[r] ?? r}`)
        .join(" · ");

const REASONS_IN: Record<NotCheckedReason, string[]> = {
    no_task: ["no_reference", "task_required", "too_many_references"],
    couldnt_read: [
        "task_not_found",
        "task_missing",
        "no_tracker",
        "no_capable_tracker",
        "tracker_unavailable",
    ],
    too_thin: ["task_too_thin"],
    couldnt_judge: [
        "judge_timeout",
        "judge_failed",
        "too_large_for_model",
        "diff_unavailable",
    ],
};

/**
 * Why the PRs Business Logic ran on weren't checked against a task, in the
 * four reasons a lead acts on, each with where to fix it (UC-42).
 */
export const NotCheckedCard = ({
    notChecked,
    byReason,
    onOpen,
}: {
    notChecked: Record<NotCheckedReason, number>;
    byReason: Record<string, number>;
    onOpen: (bucket: IntentBucket, title: string) => void;
}) => {
    const total = Object.values(notChecked).reduce((a, b) => a + b, 0);
    if (!total) {
        return null;
    }
    const widest = Math.max(1, ...Object.values(notChecked));
    return (
                <Card color="lv1" className="flex flex-col gap-3 px-5 py-4">
                    <span className="text-text-primary text-sm font-medium">
                        Why {total} PRs weren&apos;t checked
                    </span>
                    <ul className="flex flex-col">
                        {NOT_CHECKED.filter(
                            (row) => notChecked[row.reason],
                        ).map((row) => {
                            const count = notChecked[row.reason];
                            const why = reasonsOf(
                                row.reason,
                                byReason,
                                REASONS_IN,
                            );
                            return (
                                <li
                                    key={row.reason}
                                    className="border-card-lv3/60 grid grid-cols-1 items-center gap-2 border-t py-3 text-sm sm:grid-cols-[minmax(0,16rem)_minmax(0,1fr)_4.5rem_minmax(0,14rem)] sm:gap-4">
                                    <button
                                        type="button"
                                        onClick={() =>
                                            onOpen(row.reason, row.label)
                                        }
                                        className="flex flex-col items-start gap-0.5 text-left">
                                        <span className="text-text-primary font-medium hover:underline">
                                            {row.label}
                                        </span>
                                        <span className="text-text-tertiary text-xs">
                                            {why || row.whose}
                                        </span>
                                    </button>
                                    <span className="bg-card-lv3 relative hidden h-2 overflow-hidden rounded-full sm:block">
                                        <span
                                            className="bg-primary-light absolute inset-y-0 left-0 rounded-full"
                                            style={{
                                                width: `${Math.max(2, Math.round((count / widest) * 100))}%`,
                                            }}
                                        />
                                    </span>
                                    <span className="text-text-primary tabular-nums sm:text-right">
                                        {count} PRs
                                    </span>
                                    <Link href={row.href} className="text-xs">
                                        {row.action}
                                    </Link>
                                </li>
                            );
                        })}
                    </ul>
                </Card>
    );
};
