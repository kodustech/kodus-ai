/** @jest-environment jsdom */
import { fireEvent, render, screen } from "@testing-library/react";

import { CloudPlugins } from "./cloud-plugins";

jest.mock("src/core/providers/selected-team-context", () => ({
    useSelectedTeamId: () => ({ teamId: "team" }),
}));
jest.mock("@services/permissions/hooks", () => ({ usePermission: () => true }));
jest.mock("@services/codeManagement/hooks", () => ({
    useGetSelectedRepositories: () => ({
        data: [{ id: "repo", organizationName: "example", name: "app" }],
    }),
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
        externalId: "generated-external-id",
    });
    render(<CloudPlugins />);
    fireEvent.click(screen.getByRole("button", { name: "Connect AWS" }));
    for (const [label, value] of [
        [/Environment name/, "QA"],
        [/IAM role ARN/, "arn:aws:iam::123456789012:role/demo"],
        [/Region/, "us-east-1"],
        [/S3 buckets/, "demo-a, demo-b"],
    ] as const)
        fireEvent.change(screen.getByLabelText(label), { target: { value } });
    fireEvent.click(screen.getByText("Save environment"));
    await screen.findByText(/generated-external-id/);
    expect(mockSave).toHaveBeenCalledWith("team", "repo", {
        operation: "connect",
        config: {
            provider: "aws",
            name: "QA",
            roleArn: "arn:aws:iam::123456789012:role/demo",
            region: "us-east-1",
            buckets: ["demo-a", "demo-b"],
        },
    });
});

it("distinguishes saving from testing and shows partial reads", async () => {
    mockSave
        .mockResolvedValueOnce({ id: "gcp-id" })
        .mockResolvedValueOnce({ observed: 1, total: 2 });
    render(<CloudPlugins />);
    fireEvent.click(
        screen.getByRole("button", { name: "Connect Google Cloud" }),
    );
    for (const [label, value] of [
        [/Environment name/, "Stage"],
        [/Storage project number/, "12345"],
        [
            /Workload identity audience/,
            "//iam.googleapis.com/projects/12345/locations/global/workloadIdentityPools/pool/providers/test",
        ],
        [/Cloud Storage buckets/, "data-one,data-two"],
    ] as const)
        fireEvent.change(screen.getByLabelText(label), { target: { value } });
    fireEvent.click(screen.getByText("Save environment"));
    await screen.findByText("/var/run/kodus/cloud/gcp-id.jwt");
    expect(screen.queryByText(/Access verified/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Test connection" }));
    await screen.findByText(/Partial access/);
    expect(mockSave).toHaveBeenLastCalledWith("team", "repo", {
        operation: "test",
        id: "gcp-id",
    });
});
