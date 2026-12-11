import type { TimelineMarker } from "../../_services/analytics/review/fetch";

export type WeekMarkers = {
    /** The chart's `weekStart` category the line is drawn at. */
    week: string;
    /** `mixed` when the week holds both a method and a config change. */
    kind: TimelineMarker["kind"] | "mixed";
    markers: TimelineMarker[];
};

const DAY_MS = 24 * 60 * 60 * 1000;

/** Monday (UTC) of the week a date falls in, as `YYYY-MM-DD` — the API's `date_trunc('week')`. */
export const isoWeekStart = (date: string): string | null => {
    const time = Date.parse(date);
    if (Number.isNaN(time)) return null;
    const day = new Date(time);
    const sinceMonday = (day.getUTCDay() + 6) % 7;
    return new Date(time - sinceMonday * DAY_MS).toISOString().slice(0, 10);
};

/**
 * Groups markers into one entry per chart week, so several changes in the
 * same week draw a single line with a combined tooltip.
 *
 * The weekly series only has weeks with data, so a marker whose own week is
 * missing goes to the next week on the chart: the first one measured after
 * the change. A marker before the first week or after the last one has no
 * line (it is still listed under the chart).
 */
export const collapseMarkersByWeek = (
    markers: TimelineMarker[],
    weekStarts: string[],
): WeekMarkers[] => {
    const weeks = [...new Set(weekStarts)].sort();
    if (!weeks.length) return [];

    const byWeek = new Map<string, TimelineMarker[]>();
    for (const marker of markers) {
        const own = isoWeekStart(marker.date);
        if (!own || own < weeks[0]) continue;
        const week = weeks.find((w) => w >= own);
        if (!week) continue;
        byWeek.set(week, [...(byWeek.get(week) ?? []), marker]);
    }

    return [...byWeek.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([week, list]) => {
            const sorted = [...list].sort((a, b) =>
                a.date.localeCompare(b.date),
            );
            const kinds = new Set(sorted.map((m) => m.kind));
            return {
                week,
                kind: kinds.size > 1 ? "mixed" : sorted[0].kind,
                markers: sorted,
            };
        });
};

export const MARKER_STYLES: Record<
    WeekMarkers["kind"],
    { stroke: string; dash?: string; label: string }
> = {
    // A method change moves what the rate means: solid, louder line.
    method: { stroke: "#5190ff", label: "Measurement change" },
    // A config change moves what Kody sends: dashed, quieter line.
    config: { stroke: "#cdcddf", dash: "4 4", label: "Config change" },
    mixed: { stroke: "#5190ff", dash: "8 3", label: "Both" },
};
