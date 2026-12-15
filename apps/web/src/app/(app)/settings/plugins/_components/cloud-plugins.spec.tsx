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
    fireEvent.change(screen.getByLabelText("Cloud repository"), {
        target: { value: "repo" },
    });
    fireEvent.click(screen.getAllByText("Add environment")[0]);
    for (const [label, value] of [
        [/Environment name/, "QA"],
        [/IAM role ARN/, "arn:aws:iam::123456789012:role/demo"],
        [/Region/, "us-east-1"],
        [/S3 buckets \(/, "demo-a, demo-b"],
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
