import type { TimelineMarker } from "../../_services/analytics/review/fetch";
import { collapseMarkersByWeek, isoWeekStart } from "./timeline-markers";

const marker = (
    date: string,
    kind: TimelineMarker["kind"],
    title = `${kind} at ${date}`,
): TimelineMarker => ({ date, kind, title, details: [] });

// Mondays, as the weekly series returns them (date_trunc('week')).
const WEEKS = ["2026-11-02", "2026-11-09", "2026-11-16", "2026-11-30"];

describe("isoWeekStart", () => {
    it("returns the Monday (UTC) of the week", () => {
        expect(isoWeekStart("2026-11-02T00:00:00.000Z")).toBe("2026-11-02");
        expect(isoWeekStart("2026-11-08T23:59:59.000Z")).toBe("2026-11-02");
        expect(isoWeekStart("2026-11-11T10:00:00.000Z")).toBe("2026-11-09");
    });

    it("returns null for an unparseable date", () => {
        expect(isoWeekStart("not a date")).toBeNull();
    });
});

describe("collapseMarkersByWeek", () => {
    it("draws nothing without markers or without weeks", () => {
        expect(collapseMarkersByWeek([], WEEKS)).toEqual([]);
        expect(
            collapseMarkersByWeek([marker("2026-11-03", "config")], []),
        ).toEqual([]);
    });

    it("places one marker at the week its date falls in", () => {
        const m = marker("2026-11-11T09:00:00.000Z", "method");
        expect(collapseMarkersByWeek([m], WEEKS)).toEqual([
            { week: "2026-11-09", kind: "method", markers: [m] },
        ]);
    });

    it("collapses several markers of one week into one line, in date order", () => {
        const late = marker("2026-11-14T08:00:00.000Z", "config", "late");
        const early = marker("2026-11-09T08:00:00.000Z", "config", "early");
        const other = marker("2026-11-17T08:00:00.000Z", "config", "other");

        const result = collapseMarkersByWeek([late, other, early], WEEKS);

        expect(result).toEqual([
            { week: "2026-11-09", kind: "config", markers: [early, late] },
            { week: "2026-11-16", kind: "config", markers: [other] },
        ]);
    });

    it("marks a week holding both kinds as mixed", () => {
        const result = collapseMarkersByWeek(
            [
                marker("2026-11-03T00:00:00.000Z", "method"),
                marker("2026-11-05T00:00:00.000Z", "config"),
            ],
            WEEKS,
        );
        expect(result).toHaveLength(1);
        expect(result[0].kind).toBe("mixed");
        expect(result[0].markers).toHaveLength(2);
    });

    it("moves a marker in a week without data to the next week on the chart", () => {
        // 2026-11-23 has no row: the first week measured after it is 11-30.
        const result = collapseMarkersByWeek(
            [marker("2026-11-25T00:00:00.000Z", "method")],
            WEEKS,
        );
        expect(result.map((r) => r.week)).toEqual(["2026-11-30"]);
    });

    it("drops markers before the first week and after the last one", () => {
        const result = collapseMarkersByWeek(
            [
                marker("2026-10-28T00:00:00.000Z", "config"),
                marker("2026-12-08T00:00:00.000Z", "method"),
                marker("not a date", "method"),
            ],
            WEEKS,
        );
        expect(result).toEqual([]);
    });

    it("keeps many markers readable: one entry per week, never per marker", () => {
        const many = Array.from({ length: 30 }, (_, i) =>
            marker(
                new Date(
                    Date.UTC(2026, 10, 2) + i * 6 * 3600 * 1000,
                ).toISOString(),
                i % 2 ? "config" : "method",
            ),
        );
        const result = collapseMarkersByWeek(many, WEEKS);
        expect(result).toHaveLength(2);
        expect(result.reduce((n, r) => n + r.markers.length, 0)).toBe(30);
    });
});
