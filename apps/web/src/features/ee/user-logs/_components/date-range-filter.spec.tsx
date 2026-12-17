/** @jest-environment jsdom */
import { fireEvent, render, screen } from "@testing-library/react";

import { DateRangeFilter } from "./date-range-filter";

describe("DateRangeFilter calendar", () => {
    beforeEach(() => {
        jest.useFakeTimers({ now: new Date(2026, 11, 16, 12) });
    });

    afterEach(() => {
        jest.useRealTimers();
    });

    it("shows the month and weekday names in English", () => {
        render(<DateRangeFilter onDateRangeChange={jest.fn()} />);
        fireEvent.click(
            screen.getByRole("button", { name: "Select date range" }),
        );

        expect(screen.getByText("December 2026")).toBeTruthy();
        expect(
            screen
                .getAllByRole("columnheader", { hidden: true })
                .map((header) => header.getAttribute("aria-label")),
        ).toEqual([
            "Sunday",
            "Monday",
            "Tuesday",
            "Wednesday",
            "Thursday",
            "Friday",
            "Saturday",
        ]);
    });
});

describe("DateRangeFilter in a tab left open past midnight", () => {
    beforeEach(() => {
        jest.useFakeTimers({ now: new Date(2026, 11, 16, 12) });
    });

    afterEach(() => {
        jest.useRealTimers();
    });

    const toggle = () =>
        fireEvent.click(document.querySelector("[aria-haspopup=dialog]")!);
    const pick = (name: string) =>
        fireEvent.click(screen.getByRole("button", { name }));

    it.each([
        ["Today", "2026-12-17"],
        ["Last week", "2026-12-10"],
        ["Last 2 weeks", "2026-12-03"],
        ["Last month", "2026-11-17"],
        ["Last 3 months", "2026-09-17"],
    ])("ends %s on the new day", (name, from) => {
        const onDateRangeChange = jest.fn();
        render(<DateRangeFilter onDateRangeChange={onDateRangeChange} />);
        toggle();

        // The picker stays open over midnight: nothing renders it again.
        jest.setSystemTime(new Date(2026, 11, 17, 9));
        pick(name);

        expect(onDateRangeChange.mock.calls).toEqual([
            [{ from, to: "2026-12-17" }],
        ]);
    });

    it("lets the new day be picked and stops calling the old one Today", () => {
        const onDateRangeChange = jest.fn();
        render(<DateRangeFilter onDateRangeChange={onDateRangeChange} />);
        toggle();
        pick("Today");
        toggle();

        jest.setSystemTime(new Date(2026, 11, 17, 9));
        toggle();

        expect(
            document.querySelector("[aria-haspopup=dialog]")?.textContent,
        ).toBe("16/Dec/2026-16/Dec/2026");
        const day = (label: RegExp) =>
            screen.getByRole<HTMLButtonElement>("button", { name: label });
        expect(day(/December 17/).disabled).toBe(false);
        expect(day(/December 18/).disabled).toBe(true);
    });
});
