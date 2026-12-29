import type { TimelineMarker } from "../../_services/analytics/review/fetch";
import {
    collapseMarkersByWeek,
    groupMarkers,
    groupMarkersByDay,
    isoUtcDay,
    isoWeekStart,
    summarizeWeekForTooltip,
} from "./timeline-markers";

const marker = (
    date: string,
    kind: TimelineMarker["kind"],
    title = `${kind} at ${date}`,
    details: string[] = [],
): TimelineMarker => ({ date, kind, title, details });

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

describe("isoUtcDay", () => {
    it("extracts UTC calendar day or returns null for invalid input", () => {
        expect(isoUtcDay("2026-12-08T23:59:59.000Z")).toBe("2026-12-08");
        expect(isoUtcDay("not a date")).toBeNull();
    });
});

describe("groupMarkers", () => {
    it("collapses repeated (kind, title) pairs and puts method changes first", () => {
        const groups = groupMarkers([
            marker(
                "2026-12-08T12:00:00.000Z",
                "config",
                "Kody Rule Created (kodus-ai)",
                ['Created "Rule B"'],
            ),
            marker(
                "2026-12-08T10:00:00.000Z",
                "config",
                "Kody Rule Created (kodus-ai)",
                ['Created "Rule A"'],
            ),
            marker(
                "2026-12-09T08:00:00.000Z",
                "config",
                "BYOK Fallback Configuration Added",
            ),
            marker(
                "2026-12-10T09:00:00.000Z",
                "method",
                "Implementation check v2",
            ),
        ]);

        expect(groups.map((g) => [g.kind, g.title, g.count])).toEqual([
            ["method", "Implementation check v2", 1],
            ["config", "Kody Rule Created (kodus-ai)", 2],
            ["config", "BYOK Fallback Configuration Added", 1],
        ]);
        expect(groups[1].firstDate).toBe("2026-12-08T10:00:00.000Z");
        expect(groups[1].lastDate).toBe("2026-12-08T12:00:00.000Z");
        expect(groups[1].markers.map((m) => m.details[0])).toEqual([
            'Created "Rule A"',
            'Created "Rule B"',
        ]);
    });
});

describe("summarizeWeekForTooltip", () => {
    it("bounds a 56-marker week to maxGroups, preserves method changes, and disables inline details", () => {
        const weekMarkers = [
            ...Array.from({ length: 20 }, (_, i) =>
                marker(
                    `2026-12-08T10:${String(i).padStart(2, "0")}:00.000Z`,
                    "config",
                    "Kody Rule Created (kodus-ai)",
                    [`Created "Rule ${i}"`],
                ),
            ),
            ...Array.from({ length: 15 }, (_, i) =>
                marker(
                    `2026-12-09T10:${String(i).padStart(2, "0")}:00.000Z`,
                    "config",
                    "Kody Rule Created (corretorgo)",
                ),
            ),
            ...Array.from({ length: 10 }, (_, i) =>
                marker(
                    `2026-12-10T10:${String(i).padStart(2, "0")}:00.000Z`,
                    "config",
                    "Kody Rule Created (kodus-installer)",
                ),
            ),
            ...Array.from({ length: 8 }, (_, i) =>
                marker(
                    `2026-12-11T10:${String(i).padStart(2, "0")}:00.000Z`,
                    "config",
                    "Kody Rule Created (kodus-service-billing)",
                ),
            ),
            marker("2026-12-08T08:00:00.000Z", "config", "Repository Added"),
            marker(
                "2026-12-08T09:00:00.000Z",
                "config",
                "BYOK Fallback Configuration Added",
            ),
            marker(
                "2026-12-12T00:00:00.000Z",
                "method",
                "Implementation check v2",
            ),
        ];

        const summary = summarizeWeekForTooltip({
            week: "2026-12-07",
            kind: "mixed",
            markers: weekMarkers,
        });

        expect(summary.totalCount).toBe(56);
        expect(summary.showInlineDetails).toBe(false);
        expect(summary.visible.map((g) => [g.kind, g.title, g.count])).toEqual([
            ["method", "Implementation check v2", 1],
            ["config", "Kody Rule Created (kodus-ai)", 20],
            ["config", "Kody Rule Created (corretorgo)", 15],
            ["config", "Kody Rule Created (kodus-installer)", 10],
        ]);
        expect(summary.hiddenGroups).toBe(3);
        expect(summary.hiddenEvents).toBe(10);
    });

    it("enables inline details on a quiet week with up to 3 markers", () => {
        const summary = summarizeWeekForTooltip({
            week: "2026-12-07",
            kind: "config",
            markers: [
                marker(
                    "2026-12-08T09:00:00.000Z",
                    "config",
                    "BYOK Fallback Configuration Added",
                    ["Added fallback provider"],
                ),
            ],
        });

        expect(summary.showInlineDetails).toBe(true);
        expect(summary.hiddenEvents).toBe(0);
        expect(summary.visible).toHaveLength(1);
    });
});

describe("groupMarkersByDay", () => {
    it("sorts newest day first and collapses repeated events within each day", () => {
        const buckets = groupMarkersByDay([
            marker(
                "2026-12-08T08:00:00.000Z",
                "config",
                "Kody Rule Created (kodus-ai)",
            ),
            marker(
                "2026-12-08T09:00:00.000Z",
                "config",
                "Kody Rule Created (kodus-ai)",
            ),
            marker(
                "2026-12-15T10:00:00.000Z",
                "method",
                "Implementation check v2",
            ),
        ]);

        expect(buckets.map((b) => [b.day, b.totalCount])).toEqual([
            ["2026-12-15", 1],
            ["2026-12-08", 2],
        ]);
        expect(buckets[1].groups).toHaveLength(1);
        expect(buckets[1].groups[0].count).toBe(2);
    });
});
