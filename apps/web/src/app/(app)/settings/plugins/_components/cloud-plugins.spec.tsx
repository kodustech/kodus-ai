/** @jest-environment jsdom */
import { fireEvent, render, screen } from "@testing-library/react";

import { CloudPlugins } from "./cloud-plugins";

jest.mock("src/core/providers/selected-team-context", () => ({
    useSelectedTeamId: () => ({ teamId: "team" }),
}));
jest.mock("@services/permissions/hooks", () => ({ usePermission: () => true }));
const mockRepos = jest.fn(() => ({
    data: [{ id: "repo", organizationName: "example", name: "app" }],
}));
jest.mock("@services/codeManagement/hooks", () => ({
    useGetSelectedRepositories: () => mockRepos(),
}));
const mockSave = jest.fn();
jest.mock("@services/security-scans/cloud", () => ({
    providers: { aws: "AWS", gcp: "Google Cloud", azure: "Microsoft Azure" },
    cloudRequest: (...args: unknown[]) => mockSave(...args),
    useCloudConnections: () => ({ data: [], refetch: jest.fn() }),
}));
it("scopes an AWS connection to the chosen team and repository and returns setup instructions", async () => {
    mockSave.mockResolvedValue({
        id: "test",
        provider: "aws",
        template: {},
        consoleUrl: "https://console.aws.amazon.com",
    });
    render(<CloudPlugins />);
    fireEvent.click(screen.getByRole("button", { name: "Connect AWS" }));
    for (const [label, value] of [
        [/Environment name/, "QA"],
        [/AWS account ID/, "123456789012"],
        [/Region/, "us-east-1"],
        [/S3 buckets/, "demo-a, demo-b"],
    ] as const)
        fireEvent.change(screen.getByLabelText(label), { target: { value } });
    fireEvent.click(screen.getByText("Continue"));
    await screen.findByText("Download template");
    expect(mockSave).toHaveBeenCalledWith("team", "repo", {
        operation: "prepare",
        config: {
            provider: "aws",
            name: "QA",
            accountId: "123456789012",
            region: "us-east-1",
            buckets: ["demo-a", "demo-b"],
        },
    });
});

it("distinguishes saving from testing and shows partial reads", async () => {
    mockSave
        .mockResolvedValueOnce({
            id: "gcp-id",
            provider: "gcp",
            zip: "zip",
            consoleUrl: "https://console.cloud.google.com",
        })
        .mockResolvedValueOnce({ observed: 1, total: 2 });
    render(<CloudPlugins />);
    fireEvent.click(
        screen.getByRole("button", { name: "Connect Google Cloud" }),
    );
    for (const [label, value] of [
        [/Environment name/, "Stage"],
        [/Storage project number/, "12345"],
        [/Project ID/, "example-project"],
        [/Cloud Storage buckets/, "data-one,data-two"],
    ] as const)
        fireEvent.change(screen.getByLabelText(label), { target: { value } });
    fireEvent.click(screen.getByText("Continue"));
    await screen.findByText("Download Terraform ZIP");
    expect(screen.queryByText(/Access verified/)).toBeNull();
    fireEvent.click(
        screen.getByRole("link", { name: "Open Infrastructure Manager" }),
    );
    fireEvent.focus(window);
    await screen.findByText(/Partial access/);
    expect(mockSave).toHaveBeenLastCalledWith("team", "repo", {
        operation: "test",
        id: "gcp-id",
    });
});

it("shows all providers and points to Git settings without an empty repository picker", () => {
    mockRepos.mockReturnValueOnce({ data: [] });
    render(<CloudPlugins />);
    expect(screen.queryByRole("combobox")).toBeNull();
    expect(
        screen
            .getByRole("link", { name: "Open Git settings" })
            .getAttribute("href"),
    ).toBe("/settings/git");
    for (const name of ["AWS", "Google Cloud", "Microsoft Azure"]) {
        const button = screen.getByRole("button", {
            name: name + " setup requirements",
        });
        fireEvent.click(button);
        expect(button.getAttribute("aria-expanded")).toBe("true");
    }
    expect(screen.queryByRole("button", { name: "Connect AWS" })).toBeNull();
});

it("verifies Azure on pasting the deployment output", async () => {
    const clientId = "a0000000-0000-4000-8000-000000000001";
    mockSave
        .mockResolvedValueOnce({
            id: "az",
            provider: "azure",
            consoleUrl: "https://portal.azure.com",
            template: {},
        })
        .mockResolvedValueOnce({ observed: 1, total: 1 });
    render(<CloudPlugins />);
    fireEvent.click(
        screen.getByRole("button", { name: "Connect Microsoft Azure" }),
    );
    for (const [label, value] of [
        [/Environment name/, "Prod"],
        [/Tenant ID/, clientId],
        [/Subscription ID/, clientId],
        [/Resource group/, "myrg"],
        [/Blob storage accounts/, "myaccount"],
    ] as const)
        fireEvent.change(screen.getByLabelText(label), { target: { value } });
    fireEvent.click(screen.getByText("Continue"));
    fireEvent.change(await screen.findByLabelText(/Deployment client ID/), {
        target: { value: clientId },
    });
    await screen.findByText(/Access verified/);
    expect(mockSave).toHaveBeenLastCalledWith("team", "repo", {
        operation: "test",
        id: "az",
        clientId,
    });
});
