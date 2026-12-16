"use client";

import { Fragment, useMemo, useState } from "react";
import Link from "next/link";
import { Button } from "@components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@components/ui/card";
import { Input } from "@components/ui/input";
import {
    Table,
    TableBody,
    TableCell,
    TableContainer,
    TableHead,
    TableHeader,
    TableRow,
} from "@components/ui/table";
import type { RuntimeUsageReport } from "@services/runtime/contracts";
import {
    formatUnitMinutes,
    formatUsageUsd,
    pullRequestMachineUsage,
    type MachineUsageMetric,
    type PullRequestMachineUsage,
} from "@services/runtime/model/usage-report";
import {
    Bar,
    BarChart,
    CartesianGrid,
    ResponsiveContainer,
    Tooltip,
    XAxis,
    YAxis,
} from "recharts";
import {
    CHART_COLORS,
    rechartsAxisProps,
    rechartsGridProps,
    RechartsTooltip,
} from "src/features/ee/cockpit/_components/charts/recharts-shared";

const METRICS = {
    usd: { label: "Cost", color: CHART_COLORS.primary, format: formatUsageUsd },
    gbMinutes: {
        label: "Memory",
        color: CHART_COLORS.info,
        format: (value: number | null) => formatUnitMinutes(value, "GB·min"),
    },
    vcpuMinutes: {
        label: "CPU",
        color: CHART_COLORS.purple,
        format: (value: number | null) => formatUnitMinutes(value, "vCPU·min"),
    },
} satisfies Record<
    MachineUsageMetric,
    { label: string; color: string; format: (value: number | null) => string }
>;
const MAX_BARS = 16;
const ROWS_PER_PAGE = 12;
const METRIC_KEYS = Object.keys(METRICS) as MachineUsageMetric[];
const prLabel = (row: PullRequestMachineUsage) =>
    `#${row.prNumber} · ${row.repositoryName}`;
const display = (metric: MachineUsageMetric, row: PullRequestMachineUsage) =>
    `${row[metric] !== null && row.partial[metric] ? "≥ " : ""}${METRICS[metric].format(row[metric])}`;

export const MachineUsageDashboard = ({
    report,
}: {
    report: RuntimeUsageReport;
}) => {
    const groups = useMemo(
        () => pullRequestMachineUsage(report.runs),
        [report.runs],
    );
    const [prSearch, setPrSearch] = useState("");
    const prNumber = prSearch.trim().replace(/^#/, "");
    const matching = prNumber
        ? groups.filter((row) => String(row.prNumber) === prNumber)
        : groups;
    const [preferred, setPreferred] = useState<MachineUsageMetric>();
    const [visible, setVisible] = useState(ROWS_PER_PAGE);
    const [expanded, setExpanded] = useState<ReadonlySet<string>>(
        () => new Set(),
    );
    const metric =
        preferred ??
        METRIC_KEYS.find((key) => groups.some((row) => row[key] !== null)) ??
        "usd";
    const sorted = [...matching].sort(
        (a, b) => (b[metric] ?? -1) - (a[metric] ?? -1),
    );
    const measured = sorted.filter((row) => row[metric] !== null);
    const plotted = measured.slice(0, MAX_BARS);
    const byKey = new Map(plotted.map((row) => [row.key, row]));
    const total = report.machine.total;
    const tiles = [
        [
            "Estimated host cost",
            `${total.hostUsd !== null && (total.hostUnpriced || report.counts.claimsTruncated) ? "≥ " : ""}${formatUsageUsd(total.hostUsd)}`,
        ],
        ["Memory", METRICS.gbMinutes.format(total.gbMinutes)],
        ["CPU", METRICS.vcpuMinutes.format(total.vcpuMinutes)],
        ["Pull requests", report.counts.prs.toLocaleString()],
    ];

    return (
        <>
            <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
                {tiles.map(([label, value]) => (
                    <Card key={label} color="lv1" className="gap-1 p-4">
                        <CardTitle className="text-text-secondary text-xs font-medium">
                            {label}
                        </CardTitle>
                        <p className="text-xl font-semibold tabular-nums">
                            {value}
                        </p>
                    </Card>
                ))}
            </div>
            <Card color="lv1">
                <CardHeader className="flex-row flex-wrap items-center justify-between gap-3">
                    <CardTitle className="text-sm">
                        Machine usage by pull request
                    </CardTitle>
                    <div className="flex flex-wrap items-center gap-3">
                        <div className="w-28">
                            <Input
                                aria-label="Filter by PR number"
                                type="search"
                                inputMode="numeric"
                                placeholder="PR number"
                                size="md"
                                className="h-8 rounded-lg px-3 text-xs"
                                value={prSearch}
                                onChange={(event) => {
                                    setPrSearch(event.target.value);
                                    setVisible(ROWS_PER_PAGE);
                                }}
                            />
                        </div>
                        <div
                            className="bg-card-lv2 flex rounded-lg p-0.5"
                            role="group"
                            aria-label="Machine metric">
                            {METRIC_KEYS.map((key) => (
                                <Button
                                    key={key}
                                    size="xs"
                                    variant={
                                        metric === key ? "secondary" : "helper"
                                    }
                                    aria-pressed={metric === key}
                                    onClick={() => setPreferred(key)}>
                                    {METRICS[key].label}
                                </Button>
                            ))}
                        </div>
                    </div>
                </CardHeader>
                <CardContent>
                    {plotted.length > 0 ? (
                        <div
                            className="h-72 min-w-0"
                            role="img"
                            aria-label={`${METRICS[metric].label} by pull request. Values are listed in PR activity below.`}>
                            <ResponsiveContainer width="100%" height="100%">
                                <BarChart
                                    data={plotted}
                                    margin={{ top: 8, right: 8 }}>
                                    <CartesianGrid {...rechartsGridProps} />
                                    <XAxis
                                        {...rechartsAxisProps}
                                        dataKey="key"
                                        tickFormatter={(key) => {
                                            const row = byKey.get(key);
                                            return row
                                                ? `${row.repositoryName.split("/").at(-1)} #${row.prNumber}`
                                                : key;
                                        }}
                                        interval="preserveStartEnd"
                                        minTickGap={16}
                                    />
                                    <YAxis
                                        {...rechartsAxisProps}
                                        width={76}
                                        tickFormatter={(value) =>
                                            METRICS[metric].format(value)
                                        }
                                    />
                                    <Tooltip
                                        cursor={{
                                            fill: "var(--color-card-lv2)",
                                            opacity: 0.7,
                                        }}
                                        content={
                                            <RechartsTooltip
                                                labelFormatter={(label) => {
                                                    const key = String(label);
                                                    const row = byKey.get(key);
                                                    return row
                                                        ? prLabel(row)
                                                        : key;
                                                }}
                                                valueFormatter={
                                                    METRICS[metric].format
                                                }
                                            />
                                        }
                                    />
                                    <Bar
                                        dataKey={metric}
                                        name={METRICS[metric].label}
                                        fill={METRICS[metric].color}
                                        maxBarSize={46}
                                        radius={[4, 4, 0, 0]}
                                        isAnimationActive={false}
                                    />
                                </BarChart>
                            </ResponsiveContainer>
                        </div>
                    ) : (
                        <p className="text-text-secondary grid min-h-36 place-items-center text-sm">
                            {matching.length
                                ? `No ${METRICS[metric].label.toLowerCase()} data for these pull requests.`
                                : prNumber
                                  ? "No matching pull requests in this report."
                                  : "No pull requests used machines in this period."}
                        </p>
                    )}
                    {measured.length > MAX_BARS && (
                        <p className="text-text-tertiary mt-2 text-xs">
                            Top {MAX_BARS} measured pull requests. See all
                            listed PRs below.
                        </p>
                    )}
                    {(report.counts.claimsTruncated ||
                        report.counts.runs > report.counts.runsListed) && (
                        <p className="text-text-tertiary mt-2 text-xs">
                            This period exceeds the report limit. The breakdown
                            covers the runs and machines returned.
                        </p>
                    )}
                </CardContent>
            </Card>
            {matching.length > 0 && (
                <Card color="lv1">
                    <CardHeader>
                        <CardTitle className="text-sm">PR activity</CardTitle>
                    </CardHeader>
                    <CardContent>
                        <TableContainer>
                            <Table aria-label="Machine usage per pull request">
                                <TableHeader>
                                    <TableRow>
                                        <TableHead>Pull request</TableHead>
                                        <TableHead>Runs</TableHead>
                                        <TableHead className="text-right">
                                            Memory
                                        </TableHead>
                                        <TableHead className="text-right">
                                            CPU
                                        </TableHead>
                                        <TableHead className="text-right">
                                            Cost
                                        </TableHead>
                                    </TableRow>
                                </TableHeader>
                                <TableBody>
                                    {sorted.slice(0, visible).map((row) => (
                                        <Fragment key={row.key}>
                                            <TableRow>
                                                <TableCell className="font-medium">
                                                    {row.repositoryId ? (
                                                        <Link
                                                            className="hover:underline"
                                                            href={`/pull-requests/${encodeURIComponent(row.repositoryId)}/${row.prNumber}?tab=runtime`}>
                                                            {prLabel(row)}
                                                        </Link>
                                                    ) : (
                                                        prLabel(row)
                                                    )}
                                                </TableCell>
                                                <TableCell>
                                                    <Button
                                                        size="xs"
                                                        variant="helper"
                                                        aria-expanded={expanded.has(
                                                            row.key,
                                                        )}
                                                        aria-label={`View ${row.runs.length} runs for ${prLabel(row)}`}
                                                        onClick={() =>
                                                            setExpanded(
                                                                (previous) => {
                                                                    const next =
                                                                        new Set(
                                                                            previous,
                                                                        );
                                                                    if (
                                                                        !next.delete(
                                                                            row.key,
                                                                        )
                                                                    )
                                                                        next.add(
                                                                            row.key,
                                                                        );
                                                                    return next;
                                                                },
                                                            )
                                                        }>
                                                        {row.runs.length}
                                                    </Button>
                                                </TableCell>
                                                <TableCell className="text-right font-mono text-xs">
                                                    {display("gbMinutes", row)}
                                                </TableCell>
                                                <TableCell className="text-right font-mono text-xs">
                                                    {display(
                                                        "vcpuMinutes",
                                                        row,
                                                    )}
                                                </TableCell>
                                                <TableCell className="text-right font-mono text-xs">
                                                    {display("usd", row)}
                                                </TableCell>
                                            </TableRow>
                                            {expanded.has(row.key) &&
                                                row.runs.map((run) => (
                                                    <TableRow
                                                        key={run.runId}
                                                        className="bg-card-lv2/40">
                                                        <TableCell colSpan={2}>
                                                            <Link
                                                                className="text-text-secondary hover:underline"
                                                                href={`/runtime/runs/${encodeURIComponent(run.runId)}`}>
                                                                {new Date(
                                                                    run.requestedAt,
                                                                ).toLocaleString()}
                                                            </Link>
                                                        </TableCell>
                                                        {(
                                                            [
                                                                "gbMinutes",
                                                                "vcpuMinutes",
                                                                "usd",
                                                            ] as const
                                                        ).map((key) => (
                                                            <TableCell
                                                                key={key}
                                                                className="text-right font-mono text-xs">
                                                                {METRICS[
                                                                    key
                                                                ].format(
                                                                    run.machine[
                                                                        key
                                                                    ],
                                                                )}
                                                            </TableCell>
                                                        ))}
                                                    </TableRow>
                                                ))}
                                        </Fragment>
                                    ))}
                                </TableBody>
                            </Table>
                        </TableContainer>
                        {visible < sorted.length && (
                            <Button
                                className="mx-auto mt-3 flex"
                                size="xs"
                                variant="helper"
                                onClick={() =>
                                    setVisible((value) => value + ROWS_PER_PAGE)
                                }>
                                Show more PRs
                            </Button>
                        )}
                    </CardContent>
                </Card>
            )}
        </>
    );
};
