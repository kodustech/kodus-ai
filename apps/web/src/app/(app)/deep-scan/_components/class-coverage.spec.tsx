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
                            { vulnerabilityClass: "ssrf", state: "not_read", read: 0, total: 1 },
                            { vulnerabilityClass: "authz", state: "partly", read: 1, total: 2 },
                            { vulnerabilityClass: "injection", state: "read", read: 2, total: 2 },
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
