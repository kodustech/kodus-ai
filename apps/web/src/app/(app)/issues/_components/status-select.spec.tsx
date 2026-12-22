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
global.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
} as never;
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

it("needs a reason, and an explanation of 10 characters only to accept a risk", () => {
    expect(validDismissal("", "long enough reason")).toBe(false);
    expect(validDismissal("nope", "long enough reason")).toBe(false);
    expect(validDismissal("false-positive", "")).toBe(true);
    expect(validDismissal("mitigated-elsewhere", "")).toBe(true);
    expect(validDismissal("will-not-fix", "")).toBe(true);
    expect(validDismissal("accepted-risk", " short    ")).toBe(false);
    expect(validDismissal("accepted-risk", "long enough")).toBe(true);
});

const answer = (name: RegExp) =>
    fireEvent.click(screen.getByRole("radio", { name }));
const submit = () =>
    screen.getByRole<HTMLButtonElement>("button", { name: "Dismiss issue" });

it("asks why for a deep scan finding, and one answer is enough", async () => {
    renderSelect();
    choose("dismissed");
    await screen.findByRole("dialog");
    expect(mockChange).not.toHaveBeenCalled();
    expect(submit().disabled).toBe(true);
    // Nothing else to fill in until an answer asks for it.
    expect(screen.queryByRole("textbox")).toBeNull();
    answer(/not a real issue/);
    expect(screen.getByLabelText("Comment (optional)")).toBeTruthy();
    expect(screen.queryByLabelText(/Look at it again/)).toBeNull();
    fireEvent.click(submit());
    await waitFor(() =>
        expect(mockDismiss).toHaveBeenCalledWith({
            issueId: "i1",
            category: "false-positive",
        }),
    );
});

it("asks to explain an accepted risk, and forgets its date when the answer changes", async () => {
    renderSelect();
    choose("dismissed");
    await screen.findByRole("dialog");
    answer(/accept the risk/);
    expect(submit().disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("Why is the risk acceptable?"), {
        target: { value: "short" },
    });
    expect(screen.getByText("Use at least 10 characters.")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Look at it again on (optional)"), {
        target: { value: "2099-01-01" },
    });
    answer(/handled somewhere else/);
    expect(submit().disabled).toBe(false);
    fireEvent.click(submit());
    await waitFor(() =>
        expect(mockDismiss).toHaveBeenCalledWith({
            issueId: "i1",
            category: "mitigated-elsewhere",
            reason: "short",
        }),
    );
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
    expect(screen.queryByText("Why are you dismissing this issue?")).toBeNull();
});

it("asks before reopening a dismissed deep scan finding", async () => {
    renderSelect({ status: "dismissed" });
    choose("open");
    expect(await screen.findByText("Reopen this issue?")).toBeTruthy();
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

const nextMonth = new Date(Date.now() + 30 * 86_400_000)
    .toISOString()
    .slice(0, 10);

it("sends the answer, the explanation and the review date", async () => {
    renderSelect();
    choose("dismissed");
    await screen.findByRole("dialog");
    answer(/accept the risk/);
    fireEvent.change(screen.getByLabelText("Why is the risk acceptable?"), {
        target: { value: "Only our own staff can reach it" },
    });
    fireEvent.change(screen.getByLabelText("Look at it again on (optional)"), {
        target: { value: nextMonth },
    });
    fireEvent.click(submit());
    await waitFor(() =>
        expect(mockDismiss).toHaveBeenCalledWith({
            issueId: "i1",
            category: "accepted-risk",
            reason: "Only our own staff can reach it",
            reviewOn: nextMonth,
        }),
    );
    expect(mockChange).not.toHaveBeenCalled();
});
