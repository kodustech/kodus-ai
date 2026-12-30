/** @jest-environment jsdom */
import { getSecurityScan } from "@services/security-scans/fetch";
import type { SecurityScan } from "@services/security-scans/types";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
    fireEvent,
    render as rtl,
    screen,
    waitFor,
} from "@testing-library/react";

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

jest.mock("./application-context", () => ({
    ApplicationResults: ({ folded }: { folded?: boolean }) => (
        <p>report {folded ? "folded" : "open"}</p>
    ),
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
    render(<CloudAccounts scans={[]} />);
    expect(screen.getByRole("region", { name: "Prod" })).toBeTruthy();
    expect(screen.getByText("check c_prod")).toBeTruthy();
    expect(screen.getByText(/AWS · 611816806956/)).toBeTruthy();
    expect(screen.queryByText("check c_new")).toBeNull();
});

it("points to Plugins when no account is connected yet", () => {
    mockConnections.mockReturnValue({ isLoading: false, data: [] });
    render(<CloudAccounts scans={[]} />);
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
    const { container } = render(<CloudAccounts scans={[]} />);
    expect(mockConnections).toHaveBeenLastCalledWith(undefined);
    // The scan's own report still says what this person may know.
    expect(container.textContent).toBe("report open");
});

describe("the scan's own report", () => {
    const scan = {
        uuid: "s",
        status: "completed",
        analyses: ["cloud"],
        hasReport: true,
        repository: { id: "r" },
    } as unknown as SecurityScan;
    const open = async (applicationReport: Record<string, unknown>) => {
        mockConnections.mockReturnValue({
            isLoading: false,
            data: [{ id: "c", name: "Prod", provider: "aws", verified: true }],
        });
        jest.mocked(getSecurityScan).mockResolvedValue({
            ...scan,
            applicationReport,
        } as never);
        render(<CloudAccounts scans={[scan]} />);
        await waitFor(() => expect(getSecurityScan).toHaveBeenCalled());
    };

    it("stays folded when the accounts already show what was found", async () => {
        await open({ buckets: [{ provider: "aws" }] });
        expect(await screen.findByText("report folded")).toBeTruthy();
    });

    it("opens when only it shows a result: storage outside AWS, or an attack", async () => {
        await open({ buckets: [{ provider: "gcp" }] });
        expect(await screen.findByText("report open")).toBeTruthy();
        document.body.innerHTML = "";
        await open({ attackChains: [{ title: "a" }] });
        expect(await screen.findByText("report open")).toBeTruthy();
    });
});

it("keeps the last cloud results on screen after the accounts are disconnected", () => {
    mockConnections.mockReturnValue({ isLoading: false, data: [] });
    render(<CloudAccounts scans={[]} />);
    expect(screen.getByText("No cloud account connected.")).toBeTruthy();
    expect(screen.getByText("report open")).toBeTruthy();
});

it("says the accounts could not be loaded, never that none is connected", () => {
    const refetch = jest.fn();
    mockConnections.mockReturnValue({
        isLoading: false,
        isError: true,
        refetch,
    });
    render(<CloudAccounts scans={[]} />);
    expect(screen.getByRole("alert").textContent).toContain(
        "We couldn’t load your cloud accounts.",
    );
    expect(screen.queryByText("No cloud account connected.")).toBeNull();
    // What the scan already read is still there.
    expect(screen.getByText(/^report/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(refetch).toHaveBeenCalled();
});
