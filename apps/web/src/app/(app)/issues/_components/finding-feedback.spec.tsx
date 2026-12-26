/** @jest-environment jsdom */
import { TooltipProvider } from "@components/ui/tooltip";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

import { FindingFeedback } from "./finding-feedback";

const mockAgree = jest.fn(async (..._a: unknown[]) => ({}));
const mockDismiss = jest.fn(async (..._a: unknown[]) => ({}));
let mockCanEdit = true;
jest.mock("@services/issues/fetch", () => ({}));
jest.mock("@services/security-scans/decisions", () => ({
    ...jest.requireActual("@services/security-scans/decisions"),
    agreeWithIssue: (...a: unknown[]) => mockAgree(...a),
    dismissIssue: (...a: unknown[]) => mockDismiss(...a),
}));
jest.mock("@services/permissions/hooks", () => ({
    usePermission: () => mockCanEdit,
}));

global.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
} as never;
beforeEach(() => {
    jest.clearAllMocks();
    mockCanEdit = true;
});

const show = (agreement?: { mine: boolean; by: string[] }) =>
    render(
        <QueryClientProvider client={new QueryClient()}>
            <TooltipProvider>
                <FindingFeedback
                    issueId="i1"
                    repoId="r1"
                    agreement={agreement}
                />
            </TooltipProvider>
        </QueryClientProvider>,
    );

it("agrees in one click, without asking anything", async () => {
    show();
    const up = screen.getByRole("button", { name: "Makes sense" });
    expect(up.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(up);
    await waitFor(() => expect(mockAgree).toHaveBeenCalledWith("i1", true));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(mockDismiss).not.toHaveBeenCalled();
});

it("takes the reader's own agreement back, not a teammate's", async () => {
    const { unmount } = show({ mine: true, by: ["a@x.io"] });
    const up = screen.getByRole("button", { name: "Makes sense" });
    expect(up.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(up);
    await waitFor(() => expect(mockAgree).toHaveBeenCalledWith("i1", false));
    unmount();

    show({ mine: false, by: ["b@x.io"] });
    fireEvent.click(screen.getByRole("button", { name: "Makes sense" }));
    await waitFor(() => expect(mockAgree).toHaveBeenLastCalledWith("i1", true));
});

it("asks why before a thumbs down dismisses it", async () => {
    show();
    fireEvent.click(screen.getByRole("button", { name: "Doesn’t make sense" }));
    expect(mockDismiss).not.toHaveBeenCalled();
    fireEvent.click(
        await screen.findByRole("radio", { name: /not a real issue/ }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Dismiss issue" }));
    await waitFor(() =>
        expect(mockDismiss).toHaveBeenCalledWith({
            issueId: "i1",
            category: "false-positive",
        }),
    );
});

it("shows nothing to a person who cannot change the issue", () => {
    mockCanEdit = false;
    show();
    expect(screen.queryByRole("button")).toBeNull();
});
