"use client";

import { useState } from "react";
import { ChevronRight, History } from "lucide-react";
import {
    Area,
    AreaChart,
    CartesianGrid,
    Line,
    LineChart,
    ReferenceLine,
    ResponsiveContainer,
    Tooltip,
    XAxis,
    YAxis,
} from "recharts";

import { CockpitNoDataPlaceholder } from "../../_components/no-data-placeholder";
import { COCKPIT_REVIEW_PARAM } from "../../_constants";
import { useShallowParam } from "../../_helpers/use-shallow-param";
import type {
    ImplementationRateWeeklyRow,
    TimelineMarker,
} from "../../_services/analytics/review/fetch";
import { SEVERITY_COLORS, SEVERITY_ORDER } from "./chart-constants";
import { ChartTooltip } from "./chart-tooltip";
import {
    collapseMarkersByWeek,
    MARKER_STYLES,
    summarizeWeekForTooltip,
    type WeekMarkers,
} from "./timeline-markers";
import { TimelineMarkersSheet } from "./timeline-markers-sheet";
import { TogglePills } from "./toggle-pills";

type Mode = "overall" | "severity";

const MAX_INLINE_DETAIL_LINES = 2;

const axisProps = {
    stroke: "transparent",
    tick: { fill: "#f3f3f780", fontSize: 11 },
    tickLine: false,
} as const;

const formatMarkerDate = (date: string) =>
    new Date(date).toLocaleDateString("en-US", {
        month: "short",
        day: "numeric",
        timeZone: "UTC",
    });

const notImplementedOf = (w: ImplementationRateWeeklyRow) =>
    Math.max(0, w.sent - w.implemented);

/** Per-week lines under the series: the 👎 cut and a bounded summary of that week's changes. */
const WeekDetails = ({
    week,
    marked,
}: {
    week?: ImplementationRateWeeklyRow;
    marked?: WeekMarkers;
}) => {
    if (!week && !marked) return null;
    const notImplemented = week ? notImplementedOf(week) : 0;
    const thumbsDown = week?.notImplementedThumbsDown;
    const summary = marked ? summarizeWeekForTooltip(marked) : null;

    return (
        <div className="border-card-lv3 mt-1.5 flex w-72 flex-col gap-1.5 border-t pt-1.5 text-xs">
            {week && (
                <span className="text-text-secondary">
                    {notImplemented} not implemented
                    {typeof thumbsDown === "number" && (
                        <>
                            , of which{" "}
                            <span className="text-danger font-semibold">
                                {thumbsDown} with 👎
                            </span>
                        </>
                    )}
                </span>
            )}
            {summary && (
                <div className="border-card-lv3/70 flex flex-col gap-1.5 border-t pt-1.5">
                    <div className="flex items-center justify-between gap-2 text-[11px]">
                        <span className="text-text-secondary font-medium">
                            {summary.totalCount === 1
                                ? "1 change"
                                : `${summary.totalCount} changes`}
                        </span>
                        <span className="text-text-tertiary">
                            Click week for details
                        </span>
                    </div>

                    {summary.visible.map((group) => {
                        const accent = MARKER_STYLES[group.kind].stroke;
                        const singleEntry =
                            group.count === 1 ? group.markers[0] : null;
                        const details =
                            summary.showInlineDetails && singleEntry
                                ? singleEntry.details.slice(
                                      0,
                                      MAX_INLINE_DETAIL_LINES,
                                  )
                                : [];
                        const hiddenDetails =
                            summary.showInlineDetails && singleEntry
                                ? Math.max(
                                      0,
                                      singleEntry.details.length -
                                          details.length,
                                  )
                                : 0;

                        return (
                            <div
                                key={`${group.kind}\0${group.title}`}
                                className="flex items-start gap-2">
                                <span
                                    className="mt-1 h-3 w-0.5 shrink-0 rounded-full"
                                    style={{ backgroundColor: accent }}
                                />
                                <div className="min-w-0 flex-1">
                                    <div className="flex items-start justify-between gap-2">
                                        <span className="text-text-primary line-clamp-2 leading-snug font-medium">
                                            {group.count === 1
                                                ? `${formatMarkerDate(group.firstDate)} · ${group.title}`
                                                : group.title}
                                        </span>
                                        {group.count > 1 && (
                                            <span className="bg-card-lv2 text-text-secondary shrink-0 rounded px-1.5 py-0.5 font-mono text-[10px] font-medium">
                                                ×{group.count}
                                            </span>
                                        )}
                                    </div>
                                    {details.map((line, idx) => (
                                        <span
                                            key={idx}
                                            className="text-text-tertiary line-clamp-2 block leading-snug">
                                            {line}
                                        </span>
                                    ))}
                                    {hiddenDetails > 0 && (
                                        <span className="text-text-tertiary block text-[11px]">
                                            +{hiddenDetails} more
                                        </span>
                                    )}
                                </div>
                            </div>
                        );
                    })}

                    {summary.hiddenEvents > 0 && (
                        <span className="text-text-tertiary pl-2.5 text-[11px]">
                            +{summary.hiddenEvents} more{" "}
                            {summary.hiddenEvents === 1 ? "change" : "changes"}
                            {summary.hiddenGroups > 1
                                ? ` across ${summary.hiddenGroups} types`
                                : ""}
                        </span>
                    )}
                </div>
            )}
        </div>
    );
};

const markerLines = (marked: WeekMarkers[]) =>
    marked.map((m) => {
        const style = MARKER_STYLES[m.kind];
        return (
            <ReferenceLine
                key={m.week}
                x={m.week}
                stroke={style.stroke}
                strokeWidth={m.kind === "config" ? 1.5 : 2}
                strokeDasharray={style.dash}
                // One line per week: the count says when it holds several.
                label={
                    m.markers.length > 1
                        ? {
                              value: `${m.markers.length}`,
                              position: "top",
                              fill: style.stroke,
                              fontSize: 10,
                          }
                        : undefined
                }
            />
        );
    });

export const WeeklyImplementationChart = ({
    data,
    markers = [],
}: {
    data: ImplementationRateWeeklyRow[];
    markers?: TimelineMarker[];
}) => {
    const [mode, setMode] = useShallowParam<Mode>(
        COCKPIT_REVIEW_PARAM.weeklyMode,
        "overall",
        ["overall", "severity"],
    );
    const [sheetOpen, setSheetOpen] = useState(false);
    const [selectedWeek, setSelectedWeek] = useState<string | null>(null);

    if (!data.length) return <CockpitNoDataPlaceholder />;

    const severities = SEVERITY_ORDER.filter((severity) =>
        data.some((w) => w.bySeverity[severity]),
    );

    // Suggestions the last implementation check could not decide stay out of
    // the rate; say how many, so a gap reads as unmeasured, not as ignored.
    const notMeasured = data.reduce((n, w) => n + (w.notMeasured ?? 0), 0);

    const notImplemented = data.reduce((n, w) => n + notImplementedOf(w), 0);
    const hasThumbsDownCut = data.some(
        (w) => typeof w.notImplementedThumbsDown === "number",
    );
    const notImplementedThumbsDown = data.reduce(
        (n, w) => n + (w.notImplementedThumbsDown ?? 0),
        0,
    );

    const marked = collapseMarkersByWeek(
        markers,
        data.map((w) => w.weekStart),
    );
    const markedByWeek = new Map(marked.map((m) => [m.week, m]));
    const weekByStart = new Map(data.map((w) => [w.weekStart, w]));
    const markerKinds = (["method", "config"] as const).filter((kind) =>
        markers.some((m) => m.kind === kind),
    );
    const methodMarkers = [...markers]
        .filter((m) => m.kind === "method")
        .sort((a, b) => a.date.localeCompare(b.date));

    const openChangesSheet = (week: string | null) => {
        setSelectedWeek(week);
        setSheetOpen(true);
    };

    const handleChartClick = (state: { activeLabel?: string | number }) => {
        if (state?.activeLabel == null) return;
        const week = String(state.activeLabel);
        if (markedByWeek.has(week)) {
            openChangesSheet(week);
        }
    };

    const tooltipFooter = (week: string) => (
        <WeekDetails
            week={weekByStart.get(week)}
            marked={markedByWeek.get(week)}
        />
    );
    // Room above the plot for the count label on a collapsed marker.
    const margin = {
        top: marked.length ? 18 : 10,
        right: 12,
        left: -12,
        bottom: 0,
    };

    const chartData = data.map((w) => ({
        week: w.weekStart,
        // null leaves a gap: nothing decided that week (or at that severity)
        // is not a 0% rate.
        rate: w.rate === null ? null : Math.round(w.rate * 100),
        ...Object.fromEntries(
            severities.map((s) => [
                s,
                w.bySeverity[s] ? Math.round(w.bySeverity[s].rate * 100) : null,
            ]),
        ),
    }));

    return (
        <div className="flex flex-col gap-2">
            <div className="flex justify-end">
                <TogglePills<Mode>
                    value={mode}
                    onChange={setMode}
                    options={[
                        { value: "overall", label: "Overall" },
                        { value: "severity", label: "By severity" },
                    ]}
                />
            </div>

            <ResponsiveContainer width="100%" height={288}>
                {mode === "overall" ? (
                    <AreaChart
                        data={chartData}
                        margin={margin}
                        onClick={handleChartClick}>
                        <defs>
                            <linearGradient
                                id="fillRate"
                                x1="0"
                                y1="0"
                                x2="0"
                                y2="1">
                                <stop
                                    offset="5%"
                                    stopColor="#f8b76d"
                                    stopOpacity={0.45}
                                />
                                <stop
                                    offset="95%"
                                    stopColor="#f8b76d"
                                    stopOpacity={0.02}
                                />
                            </linearGradient>
                        </defs>
                        <CartesianGrid
                            vertical={false}
                            strokeDasharray="3 3"
                            stroke="#30304b88"
                        />
                        <XAxis dataKey="week" tickMargin={10} {...axisProps} />
                        <YAxis
                            domain={[0, 100]}
                            tickFormatter={(v) => `${v}%`}
                            {...axisProps}
                        />
                        <Tooltip
                            cursor={{
                                stroke: "#30304b",
                                strokeDasharray: "3 3",
                            }}
                            content={
                                <ChartTooltip unit="%" footer={tooltipFooter} />
                            }
                        />
                        {markerLines(marked)}
                        <Area
                            type="monotone"
                            dataKey="rate"
                            name="impl. rate"
                            stroke="#f8b76d"
                            strokeWidth={2.5}
                            fill="url(#fillRate)"
                            dot={false}
                            activeDot={{
                                r: 4,
                                fill: "#f8b76d",
                                stroke: "#181825",
                                strokeWidth: 2,
                            }}
                        />
                    </AreaChart>
                ) : (
                    <LineChart
                        data={chartData}
                        margin={margin}
                        onClick={handleChartClick}>
                        <CartesianGrid
                            vertical={false}
                            strokeDasharray="3 3"
                            stroke="#30304b88"
                        />
                        <XAxis dataKey="week" tickMargin={10} {...axisProps} />
                        <YAxis
                            domain={[0, 100]}
                            tickFormatter={(v) => `${v}%`}
                            {...axisProps}
                        />
                        <Tooltip
                            cursor={{
                                stroke: "#30304b",
                                strokeDasharray: "3 3",
                            }}
                            content={
                                <ChartTooltip unit="%" footer={tooltipFooter} />
                            }
                        />
                        {markerLines(marked)}
                        {severities.map((severity) => (
                            <Line
                                key={severity}
                                type="monotone"
                                dataKey={severity}
                                name={severity}
                                stroke={SEVERITY_COLORS[severity]}
                                strokeWidth={2}
                                dot={false}
                                activeDot={{ r: 3.5 }}
                            />
                        ))}
                    </LineChart>
                )}
            </ResponsiveContainer>

            {(mode === "severity" || markers.length > 0) && (
                <div className="text-text-secondary flex flex-wrap items-center justify-center gap-x-4 gap-y-2 pt-1 text-xs">
                    {mode === "severity" &&
                        severities.map((severity) => (
                            <span
                                key={severity}
                                className="flex items-center gap-1.5 capitalize">
                                <span
                                    className="size-2 rounded-xs"
                                    style={{
                                        backgroundColor:
                                            SEVERITY_COLORS[severity],
                                    }}
                                />
                                {severity}
                            </span>
                        ))}

                    {markerKinds.map((kind) => (
                        <span key={kind} className="flex items-center gap-1.5">
                            <svg width="14" height="10" aria-hidden>
                                <line
                                    x1="7"
                                    x2="7"
                                    y1="0"
                                    y2="10"
                                    stroke={MARKER_STYLES[kind].stroke}
                                    strokeWidth={2}
                                    strokeDasharray={
                                        MARKER_STYLES[kind].dash
                                            ? "3 2"
                                            : undefined
                                    }
                                />
                            </svg>
                            {MARKER_STYLES[kind].label}
                        </span>
                    ))}

                    {markers.length > 0 && (
                        <button
                            type="button"
                            onClick={() => openChangesSheet(null)}
                            className="bg-card-lv2 hover:bg-card-lv3 border-card-lv3 text-text-secondary hover:text-text-primary inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-medium transition-colors">
                            <History className="size-3" />
                            <span>
                                {markers.length === 1
                                    ? "1 change"
                                    : `${markers.length} changes`}
                            </span>
                            <ChevronRight className="size-3 opacity-60" />
                        </button>
                    )}
                </div>
            )}

            {methodMarkers.length > 0 && (
                <div className="text-text-tertiary flex flex-wrap items-center justify-center gap-x-4 gap-y-1 text-xs">
                    {methodMarkers.map((m, i) => (
                        <span
                            key={i}
                            className="inline-flex items-center gap-1.5">
                            <span
                                className="size-1.5 shrink-0 rounded-full"
                                style={{
                                    backgroundColor:
                                        MARKER_STYLES.method.stroke,
                                }}
                            />
                            <span
                                className="font-medium"
                                style={{ color: MARKER_STYLES.method.stroke }}>
                                {formatMarkerDate(m.date)}
                            </span>
                            <span>{m.title}</span>
                        </span>
                    ))}
                </div>
            )}

            {notMeasured > 0 && (
                <p className="text-text-tertiary text-center text-xs">
                    {notMeasured === 1
                        ? "1 delivered suggestion was not measured: the implementation check could not decide it, so it is left out of the rate."
                        : `${notMeasured} delivered suggestions were not measured: the implementation check could not decide them, so they are left out of the rate.`}
                </p>
            )}

            {hasThumbsDownCut && notImplemented > 0 && (
                <p className="text-text-tertiary text-center text-xs">
                    {notImplemented} not implemented, of which{" "}
                    {notImplementedThumbsDown} got a 👎: hover a week for its
                    cut.
                </p>
            )}

            {markers.length > 0 && (
                <TimelineMarkersSheet
                    open={sheetOpen}
                    onOpenChange={setSheetOpen}
                    allMarkers={markers}
                    selectedWeek={selectedWeek}
                    selectedWeekMarkers={
                        selectedWeek
                            ? markedByWeek.get(selectedWeek)?.markers
                            : undefined
                    }
                    onClearWeek={() => setSelectedWeek(null)}
                />
            )}
        </div>
    );
};
