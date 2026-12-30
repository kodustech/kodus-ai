/** @jest-environment jsdom */
import type { SecurityScan } from "@services/security-scans/types";
import { fireEvent, render, screen } from "@testing-library/react";

import {
    BusinessPolicies,
    policyError,
    policyLines,
} from "./custom-instructions";
import { InstructionReview } from "./instruction-review";

it("keeps instructions optional and allows clearing saved text", () => {
    const onChange = jest.fn();
    const { rerender } = render(
        <BusinessPolicies
            linked={false}
            value=""
            disabled={false}
            onChange={onChange}
        />,
    );
    expect(screen.queryByRole("textbox")).toBeNull();
    fireEvent.click(screen.getByRole("button"));
    expect(screen.getAllByRole("textbox")).toHaveLength(1);
    expect(screen.queryByText(/report focus/i)).toBeNull();
    rerender(
        <BusinessPolicies
            linked={false}
            value="My policy"
            disabled={false}
            onChange={onChange}
        />,
    );
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "" } });
    expect(onChange).toHaveBeenCalledWith("");
});
it("renders model output as plain text with limitations and explains budget skips", () => {
    const scan = {
        repository: { fullName: "demo" },
        customInstructions: "Policy",
        instructionReview: { summary: "<b>Sample</b>", limitations: "Partial" },
    } as SecurityScan;
    const { rerender } = render(<InstructionReview scan={scan} />);
    expect(screen.getByText("<b>Sample</b>")).toBeTruthy();
    expect(screen.getByText("Partial")).toBeTruthy();
    rerender(
        <InstructionReview
            scan={{ ...scan, instructionReview: { skipped: "budget" } }}
        />,
    );
    expect(screen.getByText(/spending limit/)).toBeTruthy();
});

it("shows the evidence and distinguishes missing policy coverage", () => {
    const scan = {
        repository: { fullName: "demo" },
        businessPolicies: ["Runtime version", "Retention"],
        instructionReview: {
            summary: "Two versions",
            limitations: "Partial",
            policies: [
                {
                    index: 0,
                    summary: "Different",
                    limitations: "Only declarations",
                    evidence: [
                        {
                            label: "image node:22",
                            source: "app · Dockerfile:1",
                        },
                    ],
                },
                {
                    index: 1,
                    summary: "",
                    limitations: "No backup records",
                    evidence: [],
                },
            ],
        },
    } as SecurityScan;
    render(<InstructionReview scan={scan} />);
    expect(screen.getByText("app · Dockerfile:1")).toBeTruthy();
    expect(screen.getByText(/Inconclusive/)).toBeTruthy();
    expect(screen.getByText("No backup records")).toBeTruthy();
});

it("keeps separate rules and rejects duplicates before submission", () => {
    expect(policyLines("  First  \n\nSecond")).toEqual(["First", "Second"]);
    expect(policyError(["First", "first"])).toBeTruthy();
    expect(policyError(["a", "b", "c", "d"])).toBeTruthy();
    expect(policyError(["a", "b", "c"])).toBeUndefined();
});
