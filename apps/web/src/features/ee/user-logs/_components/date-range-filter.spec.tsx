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
