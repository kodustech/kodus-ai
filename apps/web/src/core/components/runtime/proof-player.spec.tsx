/** @jest-environment jsdom */
import { chaptersOf, clockOf, formatClock } from "./proof-player";

describe("ProofPlayer chapters", () => {
    it("cuts the recording in one chapter per step, the last to its end", () => {
        const marks = [
            { index: 0, at: 0, end: 1 },
            { index: 1, at: 2, end: 2.5 },
            { index: 2, at: 4, end: 4.2 },
        ];
        expect(chaptersOf(marks, 10)).toEqual([
            { index: 0, at: 0, end: 2 },
            { index: 1, at: 2, end: 4 },
            { index: 2, at: 4, end: 10 },
        ]);
        // Before the length is known, the last step ends where it ended.
        expect(chaptersOf(marks, 0)[2]).toEqual({ index: 2, at: 4, end: 4.2 });
    });

    it("reads time as m:ss", () => {
        expect(formatClock(0)).toBe("0:00");
        expect(formatClock(99.7)).toBe("1:39");
        expect(formatClock(Number.NaN)).toBe("0:00");
    });

    it("shows a dash for a step the recording has no mark for, never 0:00", () => {
        expect(clockOf(undefined)).toBe("–");
        expect(clockOf(0)).toBe("0:00");
    });
});
