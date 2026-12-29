/** @jest-environment jsdom */
import { act, fireEvent, render, screen } from "@testing-library/react";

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

describe("DateRangeFilter calendar days", () => {
    beforeEach(() => {
        jest.useFakeTimers({ now: new Date(2026, 11, 16, 12) });
    });

    afterEach(() => {
        jest.useRealTimers();
    });

    it("keeps the only selected day when it is clicked again", () => {
        const onDateRangeChange = jest.fn();
        render(<DateRangeFilter onDateRangeChange={onDateRangeChange} />);
        fireEvent.click(
            screen.getByRole("button", { name: "Select date range" }),
        );

        fireEvent.click(screen.getByRole("button", { name: /December 12/ }));
        fireEvent.click(screen.getByRole("button", { name: /December 12/ }));

        const day12 = { from: "2026-12-12", to: "2026-12-12" };
        expect(onDateRangeChange.mock.calls).toEqual([[day12], [day12]]);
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

    it.each([
        [
            "is shown again",
            () => fireEvent(document, new Event("visibilitychange")),
        ],
        ["gets focus", () => fireEvent.focus(window)],
        ["stays in front", () => act(() => jest.advanceTimersByTime(60_000))],
    ])(
        "stops calling the applied range Today when the tab %s",
        (_case, happen) => {
            const onDateRangeChange = jest.fn();
            render(<DateRangeFilter onDateRangeChange={onDateRangeChange} />);
            toggle();
            pick("Today");
            toggle();
            const button = document.querySelector("[aria-haspopup=dialog]")!;
            expect(button.textContent).toBe("Today");

            jest.setSystemTime(new Date(2026, 11, 17, 9));
            happen();

            expect(button.textContent).toBe("16/Dec/2026-16/Dec/2026");
            expect(onDateRangeChange.mock.calls).toEqual([
                [{ from: "2026-12-16", to: "2026-12-16" }],
            ]);
        },
    );
});
