/** @jest-environment jsdom */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
    fireEvent,
    render as renderBare,
    screen,
} from "@testing-library/react";

import { CloudPlugins } from "./cloud-plugins";

// Radix checkboxes and radios measure their box; jsdom has no ResizeObserver.
(globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
};

/** Answers the account check's report with none, and everything else in order. */
function answer(...responses: unknown[]) {
    mockSave.mockReset();
    mockSave.mockImplementation(
        async (_team: string, { operation }: { operation: string }) =>
            operation === "report" ? { status: "none" } : responses.shift(),
    );
}
const render = (ui: React.ReactElement) =>
    renderBare(
        <QueryClientProvider client={new QueryClient()}>
            {ui}
        </QueryClientProvider>,
    );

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
const mockConnections = jest.fn(() => ({
    data: [] as unknown[],
    refetch: jest.fn(),
}));
jest.mock("@services/security-scans/cloud", () => ({
    providers: { aws: "AWS", gcp: "Google Cloud", azure: "Microsoft Azure" },
    cloudRequest: (...args: unknown[]) => mockSave(...args),
    useCloudConnections: () => mockConnections(),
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
    expect(mockSave).toHaveBeenCalledWith("team", {
        operation: "prepare",
        config: {
            provider: "aws",
            name: "QA",
            accountId: "123456789012",
            region: "us-east-1",
            buckets: ["demo-a", "demo-b"],
            modules: { posture: true },
            iac: { kind: "none" },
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
        .mockResolvedValueOnce({ verified: false, observed: 1, total: 2 });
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
    expect(mockSave).toHaveBeenLastCalledWith("team", {
        operation: "test",
        id: "gcp-id",
    });
});

it("connects cloud accounts per team, without choosing a repository", () => {
    render(<CloudPlugins />);
    expect(screen.queryByRole("combobox")).toBeNull();
    for (const name of ["AWS", "Google Cloud", "Microsoft Azure"])
        expect(
            screen.getByRole("button", { name: "Connect " + name }),
        ).toBeTruthy();
});

it("says which connections Deep Scan can use, which account each reads, and when a pending one expires", () => {
    mockConnections.mockReturnValueOnce({
        data: [
            {
                id: "c_" + "a".repeat(32),
                provider: "aws",
                name: "Production",
                count: 0,
                verified: true,
                target: "Account 123456789012 · us-east-1",
            },
            {
                id: "c_" + "b".repeat(32),
                provider: "aws",
                name: "Staging",
                count: 2,
                verified: false,
                target: "Account 210987654321 · sa-east-1",
                expiresAt: new Date(
                    Date.now() + 5 * 3_600_000 - 60_000,
                ).toISOString(),
            },
        ],
        refetch: jest.fn(),
    });
    render(<CloudPlugins />);
    expect(screen.getByText("Connected")).toBeTruthy();
    expect(
        screen.getByText(
            "Account 123456789012 · us-east-1 · Reads every bucket in the account",
        ),
    ).toBeTruthy();
    expect(
        screen.getByText("Waiting for deployment · expires in 5h"),
    ).toBeTruthy();
    expect(
        screen.getByText(
            "Account 210987654321 · sa-east-1 · 2 listed resources",
        ),
    ).toBeTruthy();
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
        .mockResolvedValueOnce({ verified: true, observed: 1, total: 1 });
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
    expect(mockSave).toHaveBeenLastCalledWith("team", {
        operation: "test",
        id: "az",
        clientId,
    });
});

it("refuses bucket ARNs before calling the API and says why", async () => {
    mockSave.mockClear();
    render(<CloudPlugins />);
    fireEvent.click(screen.getByRole("button", { name: "Connect AWS" }));
    for (const [label, value] of [
        [/Environment name/, "QA"],
        [/AWS account ID/, "123456789012"],
        [/S3 buckets/, "arn:aws:s3:::demo-a, demo-b"],
    ] as const)
        fireEvent.change(screen.getByLabelText(label), { target: { value } });
    fireEvent.click(screen.getByText("Continue"));
    expect((await screen.findByRole("alert")).textContent).toContain(
        "arn:aws:s3:::demo-a",
    );
    expect(mockSave).not.toHaveBeenCalled();
});

it("offers the AWS deploy as commands for the connection's account, region and template", async () => {
    mockSave.mockResolvedValue({
        id: "c_0123456789abcdef0123456789abcdef",
        provider: "aws",
        region: "sa-east-1",
        account: "123456789012",
        template: {},
        consoleUrl: "https://console.aws.amazon.com",
    });
    render(<CloudPlugins />);
    fireEvent.click(screen.getByRole("button", { name: "Connect AWS" }));
    for (const [label, value] of [
        [/Environment name/, "QA"],
        [/AWS account ID/, "123456789012"],
        [/Region/, "sa-east-1"],
        [/S3 buckets/, "demo-a"],
    ] as const)
        fireEvent.change(screen.getByLabelText(label), { target: { value } });
    fireEvent.click(screen.getByText("Continue"));
    fireEvent.click(
        await screen.findByRole("button", { name: /Prefer the command line/ }),
    );
    expect(
        screen.getByText(
            "aws cloudformation deploy --region sa-east-1 --stack-name kodus-0123456789abcdef0123 --template-file ~/Downloads/kodus-aws-01234567.json --capabilities CAPABILITY_NAMED_IAM",
        ),
    ).toBeTruthy();
    expect(
        screen.getByText(/credentials for account 123456789012/),
    ).toBeTruthy();
    expect(screen.getByText(/as an IAM administrator/)).toBeTruthy();
    expect(screen.getByText(/Finish within 24\s+hours/)).toBeTruthy();
});

it("connects AWS without a bucket list and verifies by identity", async () => {
    mockSave.mockReset();
    mockSave
        .mockResolvedValueOnce({
            id: "c_0123456789abcdef0123456789abcdef",
            provider: "aws",
            region: "us-east-1",
            account: "123456789012",
            template: {},
            consoleUrl: "https://console.aws.amazon.com",
        })
        .mockResolvedValueOnce({ verified: true, observed: 0, total: 0 });
    render(<CloudPlugins />);
    fireEvent.click(screen.getByRole("button", { name: "Connect AWS" }));
    for (const [label, value] of [
        [/Environment name/, "QA"],
        [/AWS account ID/, "123456789012"],
    ] as const)
        fireEvent.change(screen.getByLabelText(label), { target: { value } });
    fireEvent.click(screen.getByText("Continue"));
    await screen.findByText("Download template");
    expect(mockSave).toHaveBeenCalledWith("team", {
        operation: "prepare",
        config: {
            provider: "aws",
            name: "QA",
            accountId: "123456789012",
            region: "us-east-1",
            buckets: [],
            modules: { posture: true },
            iac: { kind: "none" },
        },
    });
    fireEvent.click(screen.getByText("Test connection"));
    await screen.findByText(/Scans read every bucket in the account/);
});

it("sends the chosen modules and the Terraform source with the connection", async () => {
    mockSave.mockReset();
    mockSave.mockResolvedValueOnce({
        id: "c_0123456789abcdef0123456789abcdef",
        provider: "aws",
        region: "us-east-1",
        account: "123456789012",
        template: {},
        consoleUrl: "https://console.aws.amazon.com",
    });
    render(<CloudPlugins />);
    fireEvent.click(screen.getByRole("button", { name: "Connect AWS" }));
    fireEvent.change(screen.getByLabelText(/Environment name/), {
        target: { value: "QA" },
    });
    fireEvent.change(screen.getByLabelText(/AWS account ID/), {
        target: { value: "123456789012" },
    });
    fireEvent.click(screen.getByRole("checkbox", { name: /Threats/ }));
    fireEvent.click(screen.getByRole("radio", { name: /Terraform/ }));
    fireEvent.click(
        await screen.findByRole("checkbox", { name: "example/app" }),
    );
    fireEvent.change(screen.getByLabelText(/Folder/), {
        target: { value: "infra/prod" },
    });
    fireEvent.click(screen.getByText("Continue"));
    await screen.findByText(/Download/);
    const [, payload] = mockSave.mock.calls[0];
    expect(payload.config).toMatchObject({
        provider: "aws",
        modules: { posture: true, threats: true },
        iac: {
            kind: "terraform",
            repositories: [{ id: "repo", path: "infra/prod" }],
        },
    });
    expect(payload.config).not.toHaveProperty("iacKind");
    expect(payload.config).not.toHaveProperty("threats");
    expect(payload.config.modules).not.toHaveProperty("cost");
});

it("waits for AWS before turning on a module added to a connected account, and turns it on once granted", async () => {
    const id = "c_" + "a".repeat(32);
    const stack = {
        id,
        provider: "aws",
        region: "us-east-1",
        account: "123456789012",
        template: {},
        consoleUrl: "https://console.aws.amazon.com",
    };
    answer(
        {
            ...stack,
            change: {
                added: ["threats"],
                removed: [],
                waiting: ["threats"],
                deploy: true,
            },
        },
        {
            verified: true,
            observed: 0,
            total: 0,
            modules: { posture: true, threats: false },
            waiting: ["threats"],
        },
        {
            verified: true,
            observed: 0,
            total: 0,
            modules: { posture: true, threats: true },
            waiting: [],
        },
    );
    mockConnections.mockReturnValue({
        data: [
            {
                id,
                provider: "aws",
                name: "Production",
                count: 0,
                verified: true,
                modules: ["posture"],
                iac: { kind: "terraform", repositories: [{ id: "repo" }] },
            },
        ],
        refetch: jest.fn(),
    });
    render(<CloudPlugins />);
    fireEvent.click(screen.getByRole("button", { name: /Manage/ }));
    expect(screen.queryByText("View setup instructions")).toBeNull();
    fireEvent.click(screen.getByText("Change what Kodus reads"));
    expect(
        screen
            .getByRole("radio", { name: /Terraform/ })
            .getAttribute("aria-checked"),
    ).toBe("true");
    fireEvent.click(screen.getByRole("checkbox", { name: /Threats/ }));
    fireEvent.click(screen.getByText("Save changes"));
    await screen.findByText("Threats: waiting for AWS");
    expect(mockSave).toHaveBeenCalledWith("team", {
        operation: "update",
        id,
        config: {
            modules: { posture: true, threats: true },
            iac: { kind: "terraform", repositories: [{ id: "repo" }] },
        },
    });
    expect(screen.getByText("Update the grants")).toBeTruthy();
    expect(screen.getByText(/UPDATE_COMPLETE/)).toBeTruthy();
    const open = screen.getByRole("link", { name: /Open CloudFormation/ });
    expect(open.getAttribute("href")).toContain(
        "#/stacks?filteringText=kodus-" + "a".repeat(20),
    );
    // Back from the console before the update finished: still waiting.
    fireEvent.click(open);
    fireEvent.focus(window);
    await screen.findByText(/not granted yet/);
    expect(screen.getByText("Threats: waiting for AWS")).toBeTruthy();
    fireEvent.click(screen.getByText("Test again"));
    await screen.findByText(/Every module you chose is active/);
    expect(screen.queryByText("Threats: waiting for AWS")).toBeNull();
    expect(screen.queryByText("Update the grants")).toBeNull();
    mockConnections.mockReturnValue({ data: [], refetch: jest.fn() });
});

it("opens a connection with a change still waiting on the stack update, and can discard it", async () => {
    const id = "c_" + "b".repeat(32);
    answer(
        {
            id,
            provider: "aws",
            region: "us-east-1",
            account: "123456789012",
            template: {},
            consoleUrl: "https://console.aws.amazon.com",
            change: {
                added: ["threats"],
                removed: [],
                waiting: ["threats"],
                deploy: true,
            },
        },
        { discarded: true },
    );
    mockConnections.mockReturnValue({
        data: [
            {
                id,
                provider: "aws",
                name: "Production",
                count: 0,
                verified: true,
                modules: ["posture"],
                waiting: ["threats"],
            },
        ],
        refetch: jest.fn(),
    });
    render(<CloudPlugins />);
    expect(
        screen.getByText(/Threats waiting for the stack update/),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Manage/ }));
    await screen.findByText("Update the grants");
    expect(mockSave).toHaveBeenCalledWith("team", { operation: "setup", id });
    fireEvent.click(screen.getByText("Discard this change"));
    await screen.findByText(/Change discarded/);
    expect(mockSave).toHaveBeenCalledWith("team", {
        operation: "update",
        id,
        config: { discard: true },
    });
    expect(screen.queryByText("Update the grants")).toBeNull();
    mockConnections.mockReturnValue({ data: [], refetch: jest.fn() });
});

it("checks a connected account from the sheet and points to Deep scan for what to fix", async () => {
    const id = "c_" + "c".repeat(32);
    let checked = false;
    mockSave.mockReset();
    mockSave.mockImplementation(
        async (_team: string, { operation }: { operation: string }) => {
            if (operation === "check") {
                checked = true;
                return { status: "running" };
            }
            if (operation === "report")
                return checked
                    ? {
                          status: "done",
                          startedAt: new Date().toISOString(),
                          report: {
                              checkedAt: new Date().toISOString(),
                              modules: {
                                  posture: "read",
                                  threats: "denied",
                                  // Stored before the cost module was removed: not shown.
                                  cost: "denied",
                              },
                              posture: {
                                  buckets: 3,
                                  checked: 3,
                                  truncated: false,
                              },
                              cost: {
                                  start: "2026-11-17",
                                  end: "2026-12-17",
                                  unit: "USD",
                                  total: 123.56,
                                  credits: -100,
                                  billed: 23.56,
                                  services: [
                                      { name: "Amazon EC2", amount: 120.46 },
                                  ],
                                  anomalies: 0,
                              },
                              findings: [
                                  {
                                      module: "posture",
                                      severity: "critical",
                                      title: "Bucket is public",
                                      resource: "open-assets",
                                      source: "S3",
                                  },
                              ],
                          },
                          ignored: [
                              {
                                  key: "cost:Cost anomaly: Amazon EC2",
                                  reason: "Expected",
                                  at: new Date().toISOString(),
                              },
                          ],
                      }
                    : { status: "none" };
            throw new Error("unexpected " + operation);
        },
    );
    mockConnections.mockReturnValue({
        data: [
            {
                id,
                provider: "aws",
                name: "Prod",
                count: 0,
                verified: true,
                modules: ["posture", "threats"],
            },
        ],
        refetch: jest.fn(),
    });
    render(<CloudPlugins />);
    fireEvent.click(screen.getByRole("button", { name: /Manage/ }));
    expect(screen.queryByText(/Cost Explorer/)).toBeNull();
    fireEvent.click(await screen.findByRole("button", { name: /Check now/ }));
    await screen.findByText("Exposed to anyone");
    expect(mockSave).toHaveBeenCalledWith("team", { operation: "check", id });
    expect(screen.getByText(/3 of 3 buckets/)).toBeTruthy();
    expect(screen.getByText(/AWS refused the Threats read/)).toBeTruthy();
    expect(screen.queryByText(/Cost/)).toBeNull();
    expect(screen.queryByText(/Not acted on/)).toBeNull();
    expect(
        screen
            .getByRole("link", { name: /See what to fix first in Deep scan/ })
            .getAttribute("href"),
    ).toBe("/deep-scan?view=cloud");
    // The list itself lives in Deep scan, not in the sheet.
    expect(screen.queryByText("open-assets")).toBeNull();
    mockConnections.mockReturnValue({ data: [], refetch: jest.fn() });
    mockSave.mockReset();
});

it("says AWS refused the sign-in instead of blaming each module", async () => {
    const id = "c_" + "c".repeat(32);
    mockSave.mockReset();
    mockSave.mockImplementation(async () => ({
        status: "done",
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
        report: {
            checkedAt: new Date().toISOString(),
            modules: {},
            findings: [],
            signIn: { error: "InvalidIdentityToken" },
        },
    }));
    mockConnections.mockReturnValue({
        data: [
            {
                id,
                provider: "aws",
                name: "Prod",
                count: 0,
                verified: true,
                modules: ["posture", "threats"],
            },
        ],
        refetch: jest.fn(),
    });
    render(<CloudPlugins />);
    fireEvent.click(screen.getByRole("button", { name: /Manage/ }));
    await screen.findByText(/refused Kodus’s sign-in \(InvalidIdentityToken\)/);
    expect(screen.queryByText(/AWS refused the read/)).toBeNull();
    mockConnections.mockReturnValue({ data: [], refetch: jest.fn() });
    mockSave.mockReset();
});
