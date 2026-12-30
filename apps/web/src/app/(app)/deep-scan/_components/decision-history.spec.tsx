/** @jest-environment jsdom */
import type { DecisionEntry } from "@services/security-scans/decisions";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
    act,
    fireEvent,
    render,
    screen,
    waitFor,
} from "@testing-library/react";

import { DecisionHistory, RevokeAccepted } from "./decision-history";

const entries: DecisionEntry[] = [
    {
        action: "renewed",
        by: { userId: "u1", email: "ana@x.io" },
        at: "2030-03-01T10:00:00.000Z",
        reason: "Still needed for the launch",
        until: "2030-06-30T23:59:59.999Z",
        previousUntil: "2030-04-01T23:59:59.999Z",
    },
    { action: "expired", by: "system", at: "2030-02-01T00:00:00.000Z" },
    {
        action: "accepted",
        by: { email: "old@x.io" },
        at: "2030-01-01T10:00:00.000Z",
        reason: "Serves the website",
        legacy: true,
    },
    {
        action: "revoked",
        by: { userId: "u9" },
        at: "2030-04-02T10:00:00.000Z",
        reason: "Fixed",
        category: "false-positive",
    },
];

function renderHistory(load = jest.fn(async () => entries)) {
    render(
        <QueryClientProvider client={new QueryClient()}>
            <DecisionHistory queryKey={["h"]} load={load} />
        </QueryClientProvider>,
    );
    return load;
}

describe("DecisionHistory", () => {
    it("reads nothing until it is opened, then lists each entry with who, when, why and until", async () => {
        const load = renderHistory();
        expect(load).not.toHaveBeenCalled();
        fireEvent.click(screen.getByText("History"));
        fireEvent(
            screen.getByText("History").closest("details")!,
            new Event("toggle"),
        );
        // jsdom does not toggle details on click: open it the way the browser does.
        const details = screen.getByText("History").closest("details")!;
        details.open = true;
        fireEvent(details, new Event("toggle"));
        await screen.findByText("Renewed by ana@x.io on 2030-03-01");
        expect(
            screen.getByText("Until 2030-06-30. Was until 2030-04-01."),
        ).toBeTruthy();
        expect(screen.getByText("Expired by Kodus on 2030-02-01")).toBeTruthy();
        expect(
            screen.getByText("Accepted by old@x.io on 2030-01-01"),
        ).toBeTruthy();
        expect(
            screen.getByText("Recorded before the history existed"),
        ).toBeTruthy();
        expect(
            screen.getByText("Revoked by u9 on 2030-04-02 (Not a real issue)"),
        ).toBeTruthy();
        expect(screen.getByText("Fixed")).toBeTruthy();
    });
});

describe("RevokeAccepted", () => {
    it("needs a reason before it revokes", async () => {
        const onRevoke = jest.fn(async (_reason: string) => true);
        render(<RevokeAccepted onRevoke={onRevoke} />);
        fireEvent.click(screen.getByRole("button", { name: "Undo accepted" }));
        const revoke = await screen.findByRole("button", { name: "Revoke" });
        expect((revoke as HTMLButtonElement).disabled).toBe(true);
        fireEvent.change(
            screen.getByPlaceholderText("Say why this is no longer accepted."),
            { target: { value: "  Fixed in v2  " } },
        );
        fireEvent.click(revoke);
        await waitFor(() =>
            expect(onRevoke).toHaveBeenCalledWith("Fixed in v2"),
        );
    });
});

it("keeps the form opened again while an earlier revoke was being saved", async () => {
    let answer!: (ok: boolean) => void;
    const onRevoke = jest.fn(
        () => new Promise<boolean>((resolve) => (answer = resolve)),
    );
    render(<RevokeAccepted onRevoke={onRevoke} />);
    const open = screen.getByRole("button", { name: "Undo accepted" });
    const type = (value: string) =>
        fireEvent.change(
            screen.getByPlaceholderText("Say why this is no longer accepted."),
            { target: { value } },
        );
    fireEvent.click(open);
    type("first");
    fireEvent.click(screen.getByRole("button", { name: "Revoke" }));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.click(open);
    type("second");
    await act(async () => answer(true));
    expect(screen.getByDisplayValue("second")).toBeTruthy();
});
