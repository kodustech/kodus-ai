import type { TimelineMarker } from "../../_services/analytics/review/fetch";

export type WeekMarkers = {
    /** The chart's `weekStart` category the line is drawn at. */
    week: string;
    /** `mixed` when the week holds both a method and a config change. */
    kind: TimelineMarker["kind"] | "mixed";
    markers: TimelineMarker[];
};

export type MarkerGroup = {
    kind: TimelineMarker["kind"];
    title: string;
    count: number;
    /** Earliest ISO timestamp in this group. */
    firstDate: string;
    /** Latest ISO timestamp in this group. */
    lastDate: string;
    /** Original markers in chronological order. */
    markers: TimelineMarker[];
};

export type TooltipMarkerSummary = {
    totalCount: number;
    visible: MarkerGroup[];
    hiddenEvents: number;
    hiddenGroups: number;
    /** Inline details only appear on quiet weeks so the hover card stays bounded. */
    showInlineDetails: boolean;
};

export type DayMarkerBucket = {
    /** UTC day as `YYYY-MM-DD`, or `"unknown"` if unparseable. */
    day: string;
    totalCount: number;
    groups: MarkerGroup[];
};

const DAY_MS = 24 * 60 * 60 * 1000;
const QUIET_WEEK_MARKER_LIMIT = 3;
const DEFAULT_TOOLTIP_MAX_GROUPS = 4;

/** Monday (UTC) of the week a date falls in, as `YYYY-MM-DD` — the API's `date_trunc('week')`. */
export const isoWeekStart = (date: string): string | null => {
    const time = Date.parse(date);
    if (Number.isNaN(time)) return null;
    const day = new Date(time);
    const sinceMonday = (day.getUTCDay() + 6) % 7;
    return new Date(time - sinceMonday * DAY_MS).toISOString().slice(0, 10);
};

/** UTC calendar day as `YYYY-MM-DD`, or `null` if unparseable. */
export const isoUtcDay = (date: string): string | null => {
    const time = Date.parse(date);
    if (Number.isNaN(time)) return null;
    return new Date(time).toISOString().slice(0, 10);
};

/**
 * Groups repeated markers with the same `(kind, title)` so a burst of identical
 * events (e.g. dozens of `Kody Rule Created (repo)`) reads as one counted line.
 *
 * `method` changes always sort first (chronologically) because they change what
 * the rate itself measures; `config` groups sort by count descending, then
 * earliest date, then title.
 */
export const groupMarkers = (markers: TimelineMarker[]): MarkerGroup[] => {
    const byKey = new Map<string, TimelineMarker[]>();
    for (const marker of markers) {
        const key = `${marker.kind}\0${marker.title}`;
        const list = byKey.get(key);
        if (list) {
            list.push(marker);
        } else {
            byKey.set(key, [marker]);
        }
    }

    const groups: MarkerGroup[] = [];
    for (const list of byKey.values()) {
        const sorted = [...list].sort((a, b) => a.date.localeCompare(b.date));
        groups.push({
            kind: sorted[0].kind,
            title: sorted[0].title,
            count: sorted.length,
            firstDate: sorted[0].date,
            lastDate: sorted[sorted.length - 1].date,
            markers: sorted,
        });
    }

    return groups.sort((a, b) => {
        if (a.kind !== b.kind) return a.kind === "method" ? -1 : 1;
        if (a.kind === "config" && a.count !== b.count) {
            return b.count - a.count;
        }
        const byDate = a.firstDate.localeCompare(b.firstDate);
        if (byDate !== 0) return byDate;
        return a.title.localeCompare(b.title);
    });
};

/**
 * Produces a compact, viewport-safe summary of a week's markers for the hover
 * tooltip. Always keeps all `method` changes visible, fills remaining slots
 * with the highest-volume `config` groups, and rolls the rest into a single
 * overflow count.
 */
export const summarizeWeekForTooltip = (
    marked: WeekMarkers,
    maxGroups = DEFAULT_TOOLTIP_MAX_GROUPS,
): TooltipMarkerSummary => {
    const groups = groupMarkers(marked.markers);
    const methodGroups = groups.filter((g) => g.kind === "method");
    const configGroups = groups.filter((g) => g.kind === "config");

    const configSlots = Math.max(0, maxGroups - methodGroups.length);
    const visible = [...methodGroups, ...configGroups.slice(0, configSlots)];
    const hidden = configGroups.slice(configSlots);

    return {
        totalCount: marked.markers.length,
        visible,
        hiddenEvents: hidden.reduce((sum, g) => sum + g.count, 0),
        hiddenGroups: hidden.length,
        showInlineDetails: marked.markers.length <= QUIET_WEEK_MARKER_LIMIT,
    };
};

/**
 * Groups markers into UTC day buckets (newest day first) and collapses repeated
 * `(kind, title)` events within each day — used by the changes side sheet.
 */
export const groupMarkersByDay = (
    markers: TimelineMarker[],
): DayMarkerBucket[] => {
    const byDay = new Map<string, TimelineMarker[]>();
    for (const marker of markers) {
        const day = isoUtcDay(marker.date) ?? "unknown";
        const list = byDay.get(day);
        if (list) {
            list.push(marker);
        } else {
            byDay.set(day, [marker]);
        }
    }

    return [...byDay.entries()]
        .sort(([a], [b]) => {
            if (a === "unknown") return 1;
            if (b === "unknown") return -1;
            return b.localeCompare(a);
        })
        .map(([day, list]) => ({
            day,
            totalCount: list.length,
            groups: groupMarkers(list),
        }));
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
