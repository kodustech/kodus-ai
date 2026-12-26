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
    expect(screen.getByText("Not read: 0 of 1 file")).toBeTruthy();
    expect(screen.getByText("Read in part: 1 of 2 files")).toBeTruthy();
    expect(screen.getByText("Read: 2 of 2 files")).toBeTruthy();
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
        "Code: 8 of 1,764 files read in full. A next run that is not a full scan carries on with the files not yet read if the branch has not moved.",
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

    expect(screen.getByText("Code: 8 of 10 files read in full.")).toBeTruthy();
    expect(document.body.textContent).not.toMatch(
        /carries on with the files not yet read/,
    );
});

it("reconciles files read in full, in part, not read and the checks in one block", () => {
    render(
        <ClassCoverage
            scan={
                {
                    status: "stopped_by_budget",
                    budget: { maxUsd: 3 },
                    coverage: {
                        unitsTotal: 2028,
                        unitsDone: 4,
                        unitsPartly: 9,
                        checksDone: 36,
                        checksPlanned: 11624,
                        examinedFiles: ["a.go", "b.go", "c.go", "d.go"],
                        byClass: [
                            {
                                vulnerabilityClass: "injection",
                                state: "partly",
                                read: 8,
                                total: 1749,
                            },
                        ],
                    },
                } as any
            }
        />,
    );
    expect(
        screen.getByText(
            /^Code: 4 of 2,028 files read in full, 9 more read in part, 2,015 not read\./,
        ),
    ).toBeTruthy();
    expect(
        screen.getByText(
            "Checks: 36 of 11,624 done (one check is one file for one type of vulnerability).",
        ),
    ).toBeTruthy();
    expect(screen.getByText("Read in part: 8 of 1,749 files")).toBeTruthy();
    expect(screen.getByText("Files the findings could cite: 4.")).toBeTruthy();
});

it("tells the cost per lens run after a scan that read its whole plan", () => {
    render(
        <ClassCoverage
            scan={
                {
                    status: "completed",
                    coverage: {
                        unitsTotal: 3,
                        unitsDone: 3,
                        byClass: [],
                        forecast: {
                            plan: 3,
                            hitBearing: 0,
                            lensRuns: 12,
                            hitBearingLensRuns: 0,
                            lensCounts: "444",
                            basis: "running_mean",
                            usdPerLensRun: { low: 0.042, high: 0.058 },
                            actual: { lensRuns: 36, usd: 2.7463 },
                        },
                    },
                } as any
            }
        />,
    );
    expect(
        screen.getByText(
            "Cost: 0.0763 USD per check (36 checks, 2.75 USD). Forecast: 0.0420 to 0.0580.",
        ),
    ).toBeTruthy();
    expect(screen.getByText(/This was above the forecast/)).toBeTruthy();
});
