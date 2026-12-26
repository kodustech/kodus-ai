/** @jest-environment jsdom */
import {
    act,
    fireEvent,
    render,
    screen,
    waitFor,
} from "@testing-library/react";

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

const kodus = {
    exposure: "public",
    assets: ["payment"],
    reason: "Charges cards through Stripe",
    at: "2026-12-22T00:00:00.000Z",
};

beforeEach(() => {
    model.areas = [];
    model.mark.mockClear();
});

it("asks for nothing while empty, and opens the form only on request", () => {
    render(<ThreatModel scan={scan} />);
    expect(screen.getByText("Nothing here yet")).toBeTruthy();
    expect(screen.queryByLabelText("File or folder")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Add an area" }));
    expect(screen.getByLabelText("File or folder")).toBeTruthy();
    // The design system's select and checkbox, not native inputs.
    expect(
        screen.getByRole("combobox", { name: "Who can reach it" }),
    ).toBeTruthy();
    expect(screen.getAllByRole("checkbox")).toHaveLength(6);
    // Radix keeps a hidden native select for forms; none is visible.
    expect(document.querySelector("select:not([aria-hidden])")).toBeNull();
    expect(screen.queryByText("Nothing here yet")).toBeNull();
});

it("shows what the scan deduced with its reason, and saves a correction that starts from it", async () => {
    model.areas = [{ path: "src/payments/", kodus }];
    render(<ThreatModel scan={scan} />);
    expect(screen.getByText("Payment data · Public")).toBeTruthy();
    expect(screen.getByText("Charges cards through Stripe")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Edit src/payments/" }));
    // Nothing of the team's to undo yet.
    expect(screen.queryByText("Use Kodus’s version")).toBeNull();
    fireEvent.click(screen.getByRole("checkbox", { name: "Personal data" }));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
        expect(model.mark).toHaveBeenCalledWith("src/payments/", {
            exposure: "public",
            assets: ["payment", "personal"],
        }),
    );
});

it("shows the team's version alone, and can go back to Kodus's", async () => {
    model.areas = [
        {
            path: "src/payments/",
            kodus,
            team: { exposure: "internal", note: "Behind the VPN", at: "" },
        },
    ];
    render(<ThreatModel scan={scan} />);
    expect(screen.getByText("Internal use")).toBeTruthy();
    expect(
        screen.getByText("Behind the VPN · Edited by your team"),
    ).toBeTruthy();
    expect(screen.queryByText(/Stripe/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Edit src/payments/" }));
    fireEvent.click(
        screen.getByRole("button", { name: "Use Kodus’s version" }),
    );
    await waitFor(() =>
        expect(model.mark).toHaveBeenCalledWith("src/payments/"),
    );
});

it("remembers a removed area so a scan does not bring it back, and restores it", async () => {
    model.areas = [
        { path: "src/a/", kodus },
        { path: "src/b/", kodus, team: { removed: true, at: "" } },
    ];
    render(<ThreatModel scan={scan} />);
    expect(screen.queryByRole("button", { name: "Edit src/b/" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Edit src/a/" }));
    fireEvent.click(screen.getByRole("button", { name: "Remove area" }));
    await waitFor(() =>
        expect(model.mark).toHaveBeenCalledWith("src/a/", { removed: true }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Restore src/b/" }));
    expect(model.mark).toHaveBeenLastCalledWith("src/b/");
});

describe("an answer that arrives late", () => {
    let answer!: (ok: boolean) => void;
    const note = () => screen.getByLabelText<HTMLInputElement>(/^Note for/);
    beforeEach(() => {
        model.areas = [{ path: "src/a/", kodus }];
        model.mark.mockImplementationOnce(
            () => new Promise<boolean>((resolve) => (answer = resolve)),
        );
        render(<ThreatModel scan={scan} />);
        fireEvent.click(screen.getByRole("button", { name: "Edit src/a/" }));
        fireEvent.click(screen.getByRole("button", { name: "Save" }));
    });

    it("closes the form it was sent from", async () => {
        await act(async () => answer(true));
        expect(screen.queryByLabelText(/^Note for/)).toBeNull();
    });

    it("keeps what was typed after it was sent", async () => {
        fireEvent.change(note(), { target: { value: "more" } });
        await act(async () => answer(true));
        expect(note().value).toBe("more");
    });

    it("keeps a form opened again meanwhile", async () => {
        fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
        fireEvent.click(screen.getByRole("button", { name: "Edit src/a/" }));
        await act(async () => answer(true));
        expect(note()).toBeTruthy();
    });
});
