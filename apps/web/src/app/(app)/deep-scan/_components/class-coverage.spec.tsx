/** @jest-environment jsdom */
import { render, screen } from "@testing-library/react";

import { ClassCoverage } from "./class-coverage";

it("lists each planned type with how much of it was read, and says read is not safe", () => {
    render(
        <ClassCoverage
            scan={
                {
                    coverage: {
                        byClass: [
                            {
                                vulnerabilityClass: "ssrf",
                                state: "not_read",
                                read: 0,
                                total: 1,
                            },
                            {
                                vulnerabilityClass: "authz",
                                state: "partly",
                                read: 1,
                                total: 2,
                            },
                            {
                                vulnerabilityClass: "injection",
                                state: "read",
                                read: 2,
                                total: 2,
                            },
                        ],
                    },
                } as any
            }
        />,
    );
    expect(screen.getByText(/2 not read in full/)).toBeTruthy();
    expect(screen.getByText("Not read · 0 of 1 area")).toBeTruthy();
    expect(screen.getByText("Read in part · 1 of 2 areas")).toBeTruthy();
    expect(screen.getByText("Read · 2 of 2 areas")).toBeTruthy();
    expect(screen.getByText(/not that the code is safe/)).toBeTruthy();
});

it("shows nothing for a scan without a code plan", () => {
    const { container } = render(<ClassCoverage scan={{} as any} />);
    expect(container.innerHTML).toBe("");
});

it("puts how many files were read first, outside the collapsed details", () => {
    const { container } = render(
        <ClassCoverage
            scan={
                {
                    status: "stopped_by_budget",
                    budget: { maxUsd: 3 },
                    coverage: {
                        unitsTotal: 1764,
                        unitsDone: 8,
                        filesBeyondPlan: 100,
                        byClass: [
                            {
                                vulnerabilityClass: "authz",
                                state: "partly",
                                read: 1,
                                total: 2,
                            },
                        ],
                    },
                } as any
            }
        />,
    );

    const first = screen.getByText(
        "8 of 1,764 files read, 1,756 not examined; a next run that is not a full scan carries on with the files not yet read if the branch has not moved.",
    );
    expect(first.closest("details")).toBeNull();
    expect(container.firstElementChild).toBe(first.parentElement);
    expect(
        screen.getByText(
            "100 more files fall past the plan limit and are not planned.",
        ),
    ).toBeTruthy();
});

it("does not say what a running scan has not examined", () => {
    render(
        <ClassCoverage
            scan={
                {
                    status: "running",
                    coverage: { unitsTotal: 1764, unitsDone: 8, byClass: [] },
                } as any
            }
        />,
    );
    expect(screen.queryByText(/not examined/)).toBeNull();
});

it("does not say where the next run starts for a completed scan with failed areas", () => {
    render(
        <ClassCoverage
            scan={
                {
                    status: "completed",
                    coverage: { unitsTotal: 10, unitsDone: 8, byClass: [] },
                } as any
            }
        />,
    );

    expect(
        screen.getByText("8 of 10 files read, 2 not examined."),
    ).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/carries on with the files not yet read/);
});
