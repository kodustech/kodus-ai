"use client";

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
    type WeekMarkers,
} from "./timeline-markers";
import { TogglePills } from "./toggle-pills";

type Mode = "overall" | "severity";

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

/** Per-week lines under the series: the 👎 cut and the changes that week. */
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

    return (
        <div className="border-card-lv3 mt-1.5 flex max-w-72 flex-col gap-1.5 border-t pt-1.5 text-xs">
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
            {marked?.markers.map((m, i) => (
                <div key={i} className="flex gap-2">
                    <span
                        className="mt-0.5 h-3 w-0.5 shrink-0 rounded-full"
                        style={{
                            backgroundColor: MARKER_STYLES[m.kind].stroke,
                        }}
                    />
                    <div className="flex flex-col">
                        <span className="text-text-primary font-semibold">
                            {formatMarkerDate(m.date)} · {m.title}
                        </span>
                        {m.details.map((d, j) => (
                            <span key={j} className="text-text-tertiary">
                                {d}
                            </span>
                        ))}
                    </div>
                </div>
            ))}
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
                    <AreaChart data={chartData} margin={margin}>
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
                    <LineChart data={chartData} margin={margin}>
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
                <div className="text-text-secondary flex flex-col gap-1.5 text-xs">
                    <div className="flex flex-wrap justify-center gap-4">
                        {markerKinds.map((kind) => (
                            <span
                                key={kind}
                                className="flex items-center gap-1.5">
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
                    </div>
                    <ul className="text-text-tertiary flex flex-wrap justify-center gap-x-4 gap-y-1">
                        {[...markers]
                            .sort((a, b) => a.date.localeCompare(b.date))
                            .map((m, i) => (
                                <li
                                    key={i}
                                    title={m.details.join("\n") || undefined}>
                                    <span
                                        style={{
                                            color: MARKER_STYLES[m.kind].stroke,
                                        }}>
                                        {formatMarkerDate(m.date)}
                                    </span>{" "}
                                    {m.title}
                                </li>
                            ))}
                    </ul>
                </div>
            )}

            {mode === "severity" && (
                <div className="text-text-secondary flex justify-center gap-4 text-xs">
                    {severities.map((severity) => (
                        <span
                            key={severity}
                            className="flex items-center gap-1.5 capitalize">
                            <span
                                className="size-2 rounded-xs"
                                style={{
                                    backgroundColor: SEVERITY_COLORS[severity],
                                }}
                            />
                            {severity}
                        </span>
                    ))}
                </div>
            )}
        </div>
    );
};
