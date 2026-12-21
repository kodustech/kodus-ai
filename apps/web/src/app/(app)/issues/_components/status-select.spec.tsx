/** @jest-environment jsdom */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

import { validDismissal } from "./dismiss-finding-dialog";
import { StatusSelect } from "./status-select";

const mockChange = jest.fn(async (..._a: unknown[]) => ({}));
const mockDismiss = jest.fn(async (..._a: unknown[]) => ({}));
jest.mock("@services/issues/fetch", () => ({
    changeIssueParameter: (...a: unknown[]) => mockChange(...a),
}));
jest.mock("@services/security-scans/decisions", () => ({
    ...jest.requireActual("@services/security-scans/decisions"),
    dismissIssue: (...a: unknown[]) => mockDismiss(...a),
}));
jest.mock("@services/permissions/hooks", () => ({ usePermission: () => true }));

// Radix Select needs these in jsdom.
beforeAll(() => {
    Element.prototype.hasPointerCapture ??= () => false;
    Element.prototype.scrollIntoView ??= () => undefined;
    Element.prototype.releasePointerCapture ??= () => undefined;
});
beforeEach(() => jest.clearAllMocks());

const renderSelect = (
    props: Partial<React.ComponentProps<typeof StatusSelect>> = {},
) =>
    render(
        <QueryClientProvider client={new QueryClient()}>
            <StatusSelect
                issueId="i1"
                status="open"
                repoId="r1"
                source="security_scan"
                {...props}
            />
        </QueryClientProvider>,
    );
const choose = (name: string) => {
    fireEvent.keyDown(screen.getByRole("combobox"), { key: "Enter" });
    fireEvent.click(screen.getByRole("option", { name }));
};

it("needs a category and a reason of 10 characters before a finding can be dismissed", () => {
    expect(validDismissal("", "long enough reason")).toBe(false);
    expect(validDismissal("false-positive", "short")).toBe(false);
    expect(validDismissal("nope", "long enough reason")).toBe(false);
    expect(validDismissal("will-not-fix", "  long enough  ")).toBe(true);
});

it("opens the dialog for a deep scan finding and keeps Dismiss off until it is valid", async () => {
    renderSelect();
    choose("dismissed");
    expect(await screen.findByText("Dismiss this finding")).toBeTruthy();
    expect(mockChange).not.toHaveBeenCalled();
    const dismiss = screen.getByRole("button", { name: "Dismiss" });
    expect((dismiss as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("Reason (required)"), {
        target: { value: "short" },
    });
    expect(screen.getByText("Say why in at least 10 characters.")).toBeTruthy();
    expect((dismiss as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("Reason (required)"), {
        target: { value: "The gateway already checks this" },
    });
    // Still no category.
    expect((dismiss as HTMLButtonElement).disabled).toBe(true);
});

it("changes the status straight away for a code review issue", async () => {
    renderSelect({ source: "code_review" });
    choose("dismissed");
    await waitFor(() =>
        expect(mockChange).toHaveBeenCalledWith({
            id: "i1",
            field: "status",
            value: "dismissed",
        }),
    );
    expect(screen.queryByText("Dismiss this finding")).toBeNull();
});

it("asks before reopening a dismissed deep scan finding", async () => {
    renderSelect({ status: "dismissed" });
    choose("open");
    expect(await screen.findByText("Reopen this finding")).toBeTruthy();
    expect(mockChange).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Reopen" }));
    await waitFor(() =>
        expect(mockChange).toHaveBeenCalledWith({
            id: "i1",
            field: "status",
            value: "open",
        }),
    );
});

it("sends the category, reason and review date, and marks the finding dismissed", async () => {
    renderSelect();
    choose("dismissed");
    await screen.findByText("Dismiss this finding");
    fireEvent.change(screen.getByLabelText("Reason (required)"), {
        target: { value: "The gateway already checks this" },
    });
    fireEvent.change(screen.getByLabelText("Look at it again on (optional)"), {
        target: { value: "2099-01-01" },
    });
    // The category is picked in the dialog's own select.
    fireEvent.keyDown(screen.getByRole("combobox"), { key: "Enter" });
    fireEvent.click(
        await screen.findByRole("option", { name: "Mitigated elsewhere" }),
    );
    const dismiss = screen.getByRole("button", { name: "Dismiss" });
    await waitFor(() =>
        expect((dismiss as HTMLButtonElement).disabled).toBe(false),
    );
    fireEvent.click(dismiss);
    await waitFor(() =>
        expect(mockDismiss).toHaveBeenCalledWith({
            issueId: "i1",
            category: "mitigated-elsewhere",
            reason: "The gateway already checks this",
            reviewOn: "2099-01-01",
        }),
    );
    expect(mockChange).not.toHaveBeenCalled();
});
