/** @jest-environment jsdom */
import { getSecurityScan } from "@services/security-scans/fetch";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";

import { LinkedScanSheet, ScanHistory } from "./scan-history";

jest.mock("./schedules-dialog", () => ({ SchedulesButton: () => null }));
jest.mock("nuqs", () => ({
    useQueryState: () => ["6650a1b2c3d4e5f6a7b8c9d0", jest.fn()],
}));
jest.mock("@services/security-scans/fetch", () => ({
    getSecurityScan: jest.fn(),
}));
jest.mock("./cancel-scan-button", () => ({ CancelScanButton: () => null }));
jest.mock("./instruction-review", () => ({ InstructionReview: () => null }));
const openLink = () =>
    render(
        <QueryClientProvider client={new QueryClient()}>
            <LinkedScanSheet />
        </QueryClientProvider>,
    );
it("opens the scan from an email even after it drops out of recent history", async () => {
    jest.mocked(getSecurityScan).mockResolvedValueOnce({
        uuid: "6650a1b2c3d4e5f6a7b8c9d0",
        repository: { fullName: "acme/api" },
        status: "completed",
        budget: {},
        createdAt: new Date().toISOString(),
        spend: { inputTokens: 0, outputTokens: 0, requests: 0 },
    } as Awaited<ReturnType<typeof getSecurityScan>>);
    openLink();
    expect(await screen.findByText("acme/api")).toBeTruthy();
    expect(getSecurityScan).toHaveBeenCalledWith("6650a1b2c3d4e5f6a7b8c9d0");
});
it("does not substitute another scan when access has been revoked", async () => {
    jest.mocked(getSecurityScan).mockRejectedValueOnce(new Error("Forbidden"));
    openLink();
    expect(await screen.findByText(/no longer have access/)).toBeTruthy();
});
it("keeps a scan to one line, and says when its code was only partly read", () => {
    const { container } = render(
        <QueryClientProvider client={new QueryClient()}>
            <ScanHistory
                scans={
                    [
                        {
                            uuid: "s1",
                            repository: { fullName: "acme/api" },
                            status: "completed",
                            analyses: ["code"],
                            budget: {},
                            createdAt: new Date().toISOString(),
                            coverage: {
                                unitsTotal: 5,
                                unitsDone: 4,
                                unitsFailed: 1,
                                unitsSkippedByBudget: 0,
                            },
                            spend: {
                                inputTokens: 0,
                                outputTokens: 0,
                                requests: 0,
                            },
                        },
                    ] as never
                }
            />
        </QueryClientProvider>,
    );
    expect(container.textContent).toContain("code partly read");
    // No green check either.
    expect(screen.getByLabelText("Completed, partly read")).toBeTruthy();
    expect(screen.queryByLabelText("Completed")).toBeNull();
    expect(
        screen.getByText("What was read and what was not").closest("details")!
            .open,
    ).toBe(false);
});
