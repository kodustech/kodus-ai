/** @jest-environment jsdom */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render as rtl, screen } from "@testing-library/react";

import { CloudAccounts } from "./cloud-accounts";

const render = (ui: React.ReactElement) =>
    rtl(
        <QueryClientProvider client={new QueryClient()}>
            {ui}
        </QueryClientProvider>,
    );
jest.mock("@services/security-scans/fetch", () => ({
    getSecurityScan: jest.fn(),
}));

const mockPermission = jest.fn(() => true);
const mockConnections = jest.fn();
jest.mock("@services/permissions/hooks", () => ({
    usePermission: () => mockPermission(),
}));
jest.mock("src/core/providers/selected-team-context", () => ({
    useSelectedTeamId: () => ({ teamId: "team" }),
}));
jest.mock("@services/security-scans/cloud", () => ({
    providers: { aws: "AWS", gcp: "Google Cloud", azure: "Microsoft Azure" },
    useCloudConnections: (teamId?: string) => mockConnections(teamId),
}));
jest.mock("../../settings/plugins/_components/cloud-account-check", () => ({
    AccountCheckPanel: ({ connection }: { connection: { id: string } }) => (
        <p>check {connection.id}</p>
    ),
}));

it("shows the account check of each connected account, and only those", () => {
    mockConnections.mockReturnValue({
        isLoading: false,
        data: [
            {
                id: "c_prod",
                name: "Prod",
                provider: "aws",
                verified: true,
                target: "611816806956",
            },
            { id: "c_new", name: "New", provider: "aws", verified: false },
        ],
    });
    render(<CloudAccounts />);
    expect(screen.getByRole("region", { name: "Prod" })).toBeTruthy();
    expect(screen.getByText("check c_prod")).toBeTruthy();
    expect(screen.getByText(/AWS · 611816806956/)).toBeTruthy();
    expect(screen.queryByText("check c_new")).toBeNull();
});

it("points to Plugins when no account is connected yet", () => {
    mockConnections.mockReturnValue({ isLoading: false, data: [] });
    render(<CloudAccounts />);
    expect(screen.getByText("No cloud account connected.")).toBeTruthy();
    expect(
        screen
            .getByRole("link", { name: "Connect a cloud account" })
            .getAttribute("href"),
    ).toBe("/settings/plugins#cloud");
});

it("asks nothing of the API without the permission to manage connections", () => {
    mockPermission.mockReturnValueOnce(false);
    mockConnections.mockReturnValue({ isLoading: false, data: [] });
    const { container } = render(<CloudAccounts />);
    expect(mockConnections).toHaveBeenLastCalledWith(undefined);
    expect(container.innerHTML).toBe("");
});
