/** @jest-environment jsdom */
import type { SecurityScan } from "@services/security-scans/types";
import { fireEvent, render, screen } from "@testing-library/react";

import { CustomInstructions } from "./custom-instructions";
import { InstructionReview } from "./instruction-review";

it("keeps instructions optional and allows clearing saved text", () => {
    const onChange = jest.fn();
    const { rerender } = render(
        <CustomInstructions value="" disabled={false} onChange={onChange} />,
    );
    expect(screen.queryByRole("textbox")).toBeNull();
    fireEvent.click(screen.getByRole("button"));
    expect(screen.getByRole("textbox").getAttribute("maxlength")).toBe("2000");
    rerender(
        <CustomInstructions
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
