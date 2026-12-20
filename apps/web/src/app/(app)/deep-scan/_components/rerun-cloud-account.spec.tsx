/** @jest-environment jsdom */
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

import { RerunCloudAccount } from "./rerun-cloud-account";

const mockStart = jest.fn(async (..._args: unknown[]) => ({}));
jest.mock("@services/permissions/hooks", () => ({ usePermission: () => true }));
jest.mock("@tanstack/react-query", () => ({
    useQueryClient: () => ({ invalidateQueries: jest.fn() }),
}));
jest.mock("@services/security-scans/fetch", () => ({
    securityScansPath: () => "/security-scans",
    startSecurityScan: (...args: unknown[]) => mockStart(...args),
}));
jest.mock("@components/ui/toaster/use-toast", () => ({ toast: jest.fn() }));

const connection = "c_" + "a".repeat(32);
const scan = (status: string) =>
    ({
        status,
        teamId: "team",
        repository: { id: "repo-1" },
    }) as never;

it("starts the cloud-only scan of that account once the scan that recorded the failure ended", async () => {
    render(
        <RerunCloudAccount
            scan={scan("completed")}
            connectionId={connection}
        />,
    );
    expect(screen.queryByText("Available when this scan ends")).toBeNull();
    fireEvent.click(
        screen.getByRole("button", { name: "Re-run this account" }),
    );
    await waitFor(() =>
        expect(mockStart).toHaveBeenCalledWith({
            teamId: "team",
            repositoryId: "repo-1",
            analyses: ["cloud"],
            contextProfile: connection,
        }),
    );
});

it("starts nothing while the scan runs: one scan per repository", () => {
    mockStart.mockClear();
    render(
        <RerunCloudAccount scan={scan("running")} connectionId={connection} />,
    );
    const button = screen.getByRole("button", { name: "Re-run this account" });
    expect((button as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(button);
    expect(mockStart).not.toHaveBeenCalled();
});
