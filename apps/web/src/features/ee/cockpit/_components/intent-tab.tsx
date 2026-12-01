"use client";

import { useMemo, useState, type ReactNode } from "react";
import { useSearchParams } from "next/navigation";
import { Card } from "@components/ui/card";
import { Link } from "@components/ui/link";
import { Skeleton } from "@components/ui/skeleton";
import { useIntentCockpit } from "@services/business-logic/hooks";
import type {
    IntentBucket,
    NotCheckedReason,
} from "@services/business-logic/types";
import { formatDate, subDays } from "date-fns";
import { useQueryState } from "nuqs";
import { useAllTeams } from "src/core/providers/all-teams-context";
import { useSelectedTeamId } from "src/core/providers/selected-team-context";

import { COCKPIT_PARAM } from "../_constants";
import { REASON_LABEL, TOPICS } from "./intent-labels";
import { IntentPullRequestsSheet } from "./intent-pull-requests-sheet";

const percent = (value?: number) =>
    value === undefined ? "—" : `${Math.round(value * 100)}%`;

const rangeFrom = (
    searchParams: URLSearchParams,
    cookieValue: string | undefined,
) => {
    const from = searchParams.get(COCKPIT_PARAM.start);
    const to = searchParams.get(COCKPIT_PARAM.end);
    if (from && to) return { startDate: from, endDate: to };
    try {
        const parsed = cookieValue ? JSON.parse(cookieValue) : undefined;
        if (parsed?.from && parsed?.to) {
            return { startDate: parsed.from, endDate: parsed.to };
        }
    } catch {
        // fall through to the default window
    }
    const today = new Date();
    return {
        startDate: formatDate(subDays(today, 30), "yyyy-MM-dd"),
        endDate: formatDate(today, "yyyy-MM-dd"),
    };
};

/** A number that opens the pull requests it counts. */
const Metric = ({
    label,
    value,
    hint,
    detail,
    onOpen,
}: {
    label: string;
    value: string;
    hint: ReactNode;
    detail?: ReactNode;
    onOpen?: () => void;
}) => {
    const body = (
        <>
            <span className="text-text-secondary text-xs">{label}</span>
            <span className="text-text-primary text-2xl font-semibold">
                {value}
            </span>
            <span className="text-text-secondary text-xs">{hint}</span>
            {detail && (
                <span className="text-text-tertiary text-xs">{detail}</span>
            )}
        </>
    );
    return (
        <Card color="lv1" className="p-0">
            {onOpen ? (
                <button
                    type="button"
                    onClick={onOpen}
                    className="hover:bg-card-lv2 flex h-full w-full flex-col gap-1 rounded-xl px-5 py-4 text-left transition-colors">
                    {body}
                </button>
            ) : (
                <div className="flex flex-col gap-1 px-5 py-4">{body}</div>
            )}
        </Card>
    );
};

/**
 * The repository the picker chose, as the other tabs read it: the URL (an
 * empty value means every repository), then the cookie.
 */
const repositoryFrom = (
    param: string | null,
    cookieValue: string | undefined,
) => {
    if (param !== null) {
        return param || undefined;
    }
    try {
        return cookieValue ? (JSON.parse(cookieValue) as string) : undefined;
    } catch {
        return undefined;
    }
};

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
 * Delivered as asked: pull requests checked against their task, by who
 * wrote the code and by team (UC-42). Every number opens the pull requests
 * it counts. Read from Business Logic runs.
 */
export const IntentTab = ({
    cookieValue,
    repositoryCookieValue,
}: {
    cookieValue?: string;
    repositoryCookieValue?: string;
}) => {
    const searchParams = useSearchParams();
    const { teamId } = useSelectedTeamId();
    const range = useMemo(
        () => rangeFrom(searchParams, cookieValue),
        [searchParams, cookieValue],
    );
    const [repositoryParam] = useQueryState(COCKPIT_PARAM.repository);
    const repository = repositoryFrom(repositoryParam, repositoryCookieValue);
    const filters = {
        ...range,
        teamId,
        ...(repository ? { repository } : {}),
    };
    const { data, isLoading, isError } = useIntentCockpit(filters);
    const { teams } = useAllTeams();
    const [open, setOpen] = useState<{
        bucket: IntentBucket;
        title: string;
    }>();
    const teamName = (id: string) =>
        teams?.find((t) => t.uuid === id)?.name ?? "Team";

    if (isLoading) {
        return <Skeleton className="h-64 w-full rounded-xl" />;
    }

    if (isError || !data) {
        return (
            <Card color="lv1" className="px-5 py-4 text-sm">
                Couldn&apos;t load the intent view. Try again in a moment.
            </Card>
        );
    }

    if (!data.ranOn && !data.pullRequests) {
        return (
            <Card color="lv1" className="flex flex-col gap-2 px-5 py-4 text-sm">
                <span className="text-text-primary font-medium">
                    No pull request was checked against its task in this period.
                </span>
                <span className="text-text-secondary">
                    Turn on Business Logic and connect a task tracker to see
                    whether pull requests deliver what their task asked.{" "}
                    <Link href="/settings/code-review/global/business-logic">
                        Set up Business Logic
                    </Link>
                </span>
            </Card>
        );
    }

    const delta =
        data.metRate !== undefined && data.previousMetRate !== undefined
            ? Math.round((data.metRate - data.previousMetRate) * 100)
            : undefined;
    const notCheckedTotal = Object.values(data.notChecked ?? {}).reduce(
        (a, b) => a + b,
        0,
    );
    const widest = Math.max(1, ...Object.values(data.notChecked ?? {}));
    const gaps = data.gaps ?? { flagged: 0, fixed: 0, open: 0, waived: 0 };
    const show = (bucket: IntentBucket, title: string) =>
        setOpen({ bucket, title });

    return (
        <div className="flex flex-col gap-4">
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-4">
                <Metric
                    label="Met their task"
                    value={percent(data.metRate)}
                    hint={`${Math.round((data.metRate ?? 0) * data.pullRequests)} of ${data.pullRequests} PRs checked`}
                    detail={
                        delta === undefined
                            ? undefined
                            : `${delta >= 0 ? "+" : ""}${delta} pts vs the previous period`
                    }
                    onOpen={
                        data.pullRequests
                            ? () =>
                                  show(
                                      "not_met",
                                      "PRs that didn't meet their task",
                                  )
                            : undefined
                    }
                />
                <Metric
                    label="Gaps fixed after Kody flagged"
                    value={
                        gaps.flagged ? percent(gaps.fixed / gaps.flagged) : "—"
                    }
                    hint={`${gaps.fixed} of ${gaps.flagged} gaps`}
                    detail={`${gaps.open} still open · ${gaps.waived} waived`}
                    onOpen={
                        gaps.flagged
                            ? () => show("gaps_open", "Gaps Kody flagged")
                            : undefined
                    }
                />
                <Metric
                    label="Changes not in the task"
                    value={percent(data.notInTaskRate)}
                    hint={`${data.notInTask?.pullRequests ?? 0} of ${data.pullRequests} PRs had one`}
                    detail={
                        data.notInTask?.accepted
                            ? `${data.notInTask.accepted} accepted by a reviewer`
                            : undefined
                    }
                    onOpen={
                        data.notInTask?.pullRequests
                            ? () =>
                                  show("not_in_task", "Changes not in the task")
                            : undefined
                    }
                />
                <Metric
                    label="Checked against a task"
                    value={
                        data.ranOn
                            ? percent(data.pullRequests / data.ranOn)
                            : "—"
                    }
                    hint={`${data.pullRequests} of ${data.ranOn} PRs`}
                    detail={
                        notCheckedTotal
                            ? "Why the rest weren't: below"
                            : undefined
                    }
                />
            </div>

            {notCheckedTotal > 0 && (
                <Card color="lv1" className="flex flex-col gap-3 px-5 py-4">
                    <span className="text-text-primary text-sm font-medium">
                        Why {notCheckedTotal} PRs weren&apos;t checked
                    </span>
                    <ul className="flex flex-col">
                        {NOT_CHECKED.filter(
                            (row) => data.notChecked[row.reason],
                        ).map((row) => {
                            const count = data.notChecked[row.reason];
                            const why = reasonsOf(
                                row.reason,
                                data.notCheckedByReason ?? {},
                                REASONS_IN,
                            );
                            return (
                                <li
                                    key={row.reason}
                                    className="border-card-lv3/60 grid grid-cols-1 items-center gap-2 border-t py-3 text-sm sm:grid-cols-[minmax(0,16rem)_minmax(0,1fr)_4.5rem_minmax(0,14rem)] sm:gap-4">
                                    <button
                                        type="button"
                                        onClick={() =>
                                            show(row.reason, row.label)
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
            )}

            <div className="grid grid-cols-1 gap-2 lg:grid-cols-2">
                <Card color="lv1" className="flex flex-col gap-3 px-5 py-4">
                    <span className="text-text-primary text-sm font-medium">
                        By who wrote the code
                    </span>
                    <ul className="flex flex-col gap-1">
                        {data.byAuthor.map((row) => (
                            <li key={row.author}>
                                <button
                                    type="button"
                                    onClick={() =>
                                        show(
                                            `author:${row.author}`,
                                            `PRs by ${row.author}`,
                                        )
                                    }
                                    className="hover:bg-card-lv2 flex w-full items-center gap-3 rounded-md py-1.5 text-left text-sm">
                                    <span className="text-text-secondary w-36 shrink-0 truncate">
                                        {row.author}
                                    </span>
                                    <span className="bg-card-lv3 relative h-2 flex-1 overflow-hidden rounded-full">
                                        <span
                                            className="bg-primary-light absolute inset-y-0 left-0 rounded-full"
                                            style={{
                                                width: `${Math.round(row.metRate * 100)}%`,
                                            }}
                                        />
                                    </span>
                                    <span className="text-text-primary w-12 text-right tabular-nums">
                                        {percent(row.metRate)}
                                    </span>
                                    <span className="text-text-tertiary w-16 text-right text-xs tabular-nums">
                                        {row.pullRequests} PRs
                                    </span>
                                </button>
                            </li>
                        ))}
                    </ul>
                    <span className="text-text-tertiary text-xs">
                        Share of PRs that met their task. Who wrote it comes
                        from commit authors, Co-Authored-By trailers, the line
                        an agent adds to the PR description and its branch
                        prefix
                        {data.unidentifiedRate
                            ? `; ${percent(data.unidentifiedRate)} of PRs carry none of these`
                            : ""}
                        .
                    </span>
                </Card>

                <Card color="lv1" className="flex flex-col gap-3 px-5 py-4">
                    <span className="text-text-primary text-sm font-medium">
                        Most often missed
                    </span>
                    {data.mostMissed.length ? (
                        <ul className="flex flex-col">
                            {data.mostMissed.map((row) => (
                                <li key={row.topic}>
                                    <button
                                        type="button"
                                        onClick={() =>
                                            show(
                                                `topic:${row.topic}`,
                                                TOPICS[row.topic],
                                            )
                                        }
                                        className="hover:bg-card-lv2 flex w-full justify-between gap-4 rounded-md py-1.5 text-left text-sm">
                                        <span className="text-text-primary">
                                            {TOPICS[row.topic]}
                                        </span>
                                        <span className="text-text-secondary tabular-nums">
                                            {row.pullRequests} PRs ›
                                        </span>
                                    </button>
                                </li>
                            ))}
                        </ul>
                    ) : (
                        <span className="text-text-secondary text-sm">
                            Nothing missed more than once.
                        </span>
                    )}
                    <span className="text-text-tertiary text-xs">
                        Good candidates for a team Kody Rule or a ticket
                        template. Open a topic to see what was missed.
                    </span>
                </Card>
            </div>

            {data.byTeam.length > 1 && (
                <Card color="lv1" className="overflow-x-auto px-5 py-4">
                    <table className="w-full min-w-[480px] text-sm">
                        <thead>
                            <tr className="text-text-secondary text-left text-xs">
                                <th className="py-2 font-medium">Team</th>
                                <th className="py-2 text-right font-medium">
                                    PRs
                                </th>
                                <th className="py-2 text-right font-medium">
                                    Met task
                                </th>
                                <th className="py-2 text-right font-medium">
                                    Not in task
                                </th>
                                <th className="py-2 text-right font-medium">
                                    Without task
                                </th>
                            </tr>
                        </thead>
                        <tbody>
                            {data.byTeam.map((row) => (
                                <tr
                                    key={row.teamId}
                                    className="border-card-lv3/60 border-t">
                                    <td className="text-text-primary py-2">
                                        {teamName(row.teamId)}
                                    </td>
                                    <td className="py-2 text-right tabular-nums">
                                        {row.pullRequests}
                                    </td>
                                    <td className="py-2 text-right tabular-nums">
                                        {percent(row.metRate)}
                                    </td>
                                    <td className="py-2 text-right tabular-nums">
                                        {percent(row.notInTaskRate)}
                                    </td>
                                    <td className="py-2 text-right tabular-nums">
                                        {percent(row.withoutTaskRate)}
                                    </td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                </Card>
            )}

            <IntentPullRequestsSheet
                filters={filters}
                open={open}
                gaps={gaps}
                onBucket={(bucket) =>
                    setOpen((current) =>
                        current ? { ...current, bucket } : current,
                    )
                }
                onClose={() => setOpen(undefined)}
            />
        </div>
    );
};
