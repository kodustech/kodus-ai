/** @jest-environment jsdom */
import { fireEvent, render, screen } from "@testing-library/react";

import { ThreatModel } from "./threat-model";

// The design system's checkbox measures itself; jsdom has no observer.
global.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
} as never;

const model = {
    areas: [] as unknown[],
    loading: false,
    failed: false,
    mark: jest.fn(async () => true),
};
jest.mock("@services/security-scans/threat-model", () => ({
    useThreatModel: () => model,
}));

const scan = {
    teamId: "t1",
    repository: { id: "r1", name: "api" },
} as never;

it("explains an empty map and opens the mark form only on request", () => {
    render(<ThreatModel scan={scan} />);
    expect(screen.getByText("Nothing mapped yet")).toBeTruthy();
    expect(screen.queryByLabelText("File or folder")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Mark an area" }));
    expect(screen.getByLabelText("File or folder")).toBeTruthy();
    // The design system's select and checkbox, not native inputs.
    expect(screen.getByRole("combobox", { name: "Exposure" })).toBeTruthy();
    expect(screen.getAllByRole("checkbox")).toHaveLength(6);
    // Radix keeps a hidden native select for forms; none is visible.
    expect(document.querySelector("select:not([aria-hidden])")).toBeNull();
    expect(screen.queryByText("Nothing mapped yet")).toBeNull();
});
