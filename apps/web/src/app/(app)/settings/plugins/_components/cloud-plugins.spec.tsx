/** @jest-environment jsdom */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
    act,
    fireEvent,
    render as renderBare,
    screen,
    waitFor,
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
        [/Project number/, "12345"],
        [/Project ID/, "example-project"],
        [/Cloud Storage buckets/, "data-one,data-two"],
    ] as const)
        fireEvent.change(screen.getByLabelText(label), { target: { value } });
    fireEvent.click(screen.getByText("Continue"));
    await screen.findByText("Download Terraform ZIP");
    expect(screen.queryByText(/Connected\./)).toBeNull();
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
    await screen.findByText(/Connected\./);
    expect(mockSave).toHaveBeenLastCalledWith("team", {
        operation: "test",
        id: "az",
        clientId,
    });
});

it("never shows access verified when the sign-in was refused", async () => {
    const clientId = "a0000000-0000-4000-8000-000000000001";
    mockSave
        .mockResolvedValueOnce({
            id: "az",
            provider: "azure",
            consoleUrl: "https://portal.azure.com",
            template: {},
        })
        .mockResolvedValueOnce({
            verified: true,
            observed: 0,
            total: 0,
            cause: "token-rejected",
        });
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
    await screen.findByText(/Sign-in refused/);
    expect(screen.queryByText(/Connected\./)).toBeNull();
    expect(screen.queryByText(/Scans read every bucket/)).toBeNull();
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

it("asks AWS by itself once the command is copied, and says connected with no click", async () => {
    const setup = {
        id: "c_0123456789abcdef0123456789abcdef",
        provider: "aws",
        region: "sa-east-1",
        account: "123456789012",
        template: {},
        consoleUrl: "https://console.aws.amazon.com",
    };
    answer(
        setup,
        { verified: false, observed: 0, total: 0, cause: "token-rejected" },
        { verified: false, observed: 0, total: 0, cause: "token-rejected" },
        { verified: true, observed: 0, total: 0, modules: { posture: true } },
    );
    render(<CloudPlugins />);
    fireEvent.click(screen.getByRole("button", { name: "Connect AWS" }));
    for (const [label, value] of [
        [/Environment name/, "QA"],
        [/AWS account ID/, "123456789012"],
        [/Region/, "sa-east-1"],
    ] as const)
        fireEvent.change(screen.getByLabelText(label), { target: { value } });
    fireEvent.click(screen.getByText("Continue"));
    fireEvent.click(await screen.findByRole("link", { name: /AWS terminal/ }));
    await screen.findByText(/Waiting for AWS/);
    const tests = () =>
        mockSave.mock.calls.filter(([, body]) => body.operation === "test");
    // Not there yet: it keeps waiting, with no error on the screen.
    fireEvent.focus(window);
    await waitFor(() => expect(tests()).toHaveLength(1));
    expect(screen.queryByText(/Sign-in refused/)).toBeNull();
    expect(screen.getByText(/Waiting for AWS/)).toBeTruthy();
    fireEvent.click(screen.getByText("Test connection"));
    await screen.findByText("Not connected yet.");
    screen.getByText(/Check that the command finished/);
    fireEvent.focus(window);
    await screen.findByText(/Connected\./);
    expect(screen.queryByText(/Waiting for AWS/)).toBeNull();
    // Nothing left to follow, and it reads in the words of the form.
    expect(screen.queryByText("Copy command")).toBeNull();
    expect(screen.getByText("Storage settings")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Done" })).toBeTruthy();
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
    fireEvent.click(screen.getByRole("checkbox", { name: /Security alerts/ }));
    fireEvent.click(screen.getByRole("radio", { name: /Terraform/ }));
    fireEvent.click(
        await screen.findByRole("checkbox", { name: "example/app" }),
    );
    fireEvent.change(screen.getByLabelText(/Folder/), {
        target: { value: "infra/prod" },
    });
    fireEvent.click(screen.getByText("Continue"));
    await screen.findByText("Download template");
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
    fireEvent.click(screen.getByRole("checkbox", { name: /Security alerts/ }));
    fireEvent.click(screen.getByText("Save changes"));
    await screen.findByText("Security alerts: waiting for AWS");
    expect(mockSave).toHaveBeenCalledWith("team", {
        operation: "update",
        id,
        config: {
            modules: { posture: true, threats: true },
            iac: { kind: "terraform", repositories: [{ id: "repo" }] },
        },
    });
    expect(screen.getByText("Update the access")).toBeTruthy();
    const open = screen.getByText("Open CloudFormation").closest("a")!;
    expect(open.getAttribute("href")).toContain(
        "#/stacks?filteringText=kodus-" + "a".repeat(20),
    );
    // Back from the console before the update finished: still waiting.
    fireEvent.click(open);
    fireEvent.focus(window);
    await waitFor(() =>
        expect(mockSave).toHaveBeenLastCalledWith("team", {
            operation: "test",
            id,
        }),
    );
    expect(screen.queryByText(/not granted yet/)).toBeNull();
    // Asked by hand, it says what is missing.
    fireEvent.click(screen.getByText("Test connection"));
    await screen.findByText(/not granted yet/);
    expect(screen.getByText("Security alerts: waiting for AWS")).toBeTruthy();
    fireEvent.click(screen.getByText("Test again"));
    await screen.findByText(/Everything you chose is active/);
    expect(screen.queryByText("Security alerts: waiting for AWS")).toBeNull();
    expect(screen.queryByText("Update the access")).toBeNull();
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
        screen.getByText(/Security alerts waiting for the stack update/),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Manage/ }));
    await screen.findByText("Update the access");
    expect(mockSave).toHaveBeenCalledWith("team", { operation: "setup", id });
    fireEvent.click(screen.getByText("Discard this change"));
    await screen.findByText(/Change discarded/);
    expect(mockSave).toHaveBeenCalledWith("team", {
        operation: "update",
        id,
        config: { discard: true },
    });
    expect(screen.queryByText("Update the access")).toBeNull();
    mockConnections.mockReturnValue({ data: [], refetch: jest.fn() });
});

it("asks once at a time, and ignores an answer from before the change was discarded", async () => {
    const id = "c_" + "b".repeat(32);
    let grant: (result: unknown) => void = () => {};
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
        new Promise((resolve) => (grant = resolve)),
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
    fireEvent.click(screen.getByRole("button", { name: /Manage/ }));
    await screen.findByText("Update the access");
    fireEvent.click(await screen.findByRole("link", { name: /AWS terminal/ }));
    const tests = () =>
        mockSave.mock.calls.filter(([, body]) => body.operation === "test");
    fireEvent.focus(window);
    fireEvent.focus(window);
    expect(tests()).toHaveLength(1);

    fireEvent.click(screen.getByText("Discard this change"));
    await screen.findByText(/Change discarded/);
    await act(async () => grant({ verified: true, waiting: [] }));
    expect(screen.queryByText(/Everything you chose is active/)).toBeNull();
    expect(screen.getByText(/Change discarded/)).toBeTruthy();
    mockConnections.mockReturnValue({ data: [], refetch: jest.fn() });
});

it("leaves the account read to the deep scan and points there", async () => {
    const id = "c_" + "c".repeat(32);
    mockSave.mockReset();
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
    const link = await screen.findByRole("link", {
        name: /Deep scan, Cloud/,
    });
    expect(link.getAttribute("href")).toBe("/deep-scan?view=cloud");
    expect(screen.queryByRole("button", { name: /Check now/ })).toBeNull();
    expect(screen.queryByText(/Cost Explorer/)).toBeNull();
    // The sheet neither starts a read nor shows its findings.
    expect(mockSave).not.toHaveBeenCalled();
    mockConnections.mockReturnValue({ data: [], refetch: jest.fn() });
});

it("names the role and the issuer to delete before and after disconnecting, and keeps them on screen", async () => {
    const issuer = "https://app.example/api/proxy/api/cloud-identity/c_1";
    const refetch = jest.fn();
    mockConnections.mockReturnValue({
        data: [
            {
                id: "c_" + "a".repeat(32),
                provider: "aws",
                name: "Production",
                count: 0,
                verified: true,
                target: "Account 123456789012 · us-east-1",
                roleName: "kodus-x",
                issuer,
            },
        ],
        refetch,
    });
    answer({
        removed: true,
        roleName: "kodus-x",
        issuer,
        account: "Account 123456789012 · us-east-1",
        verified: true,
    });
    render(<CloudPlugins />);
    fireEvent.click(screen.getByText("Manage"));
    fireEvent.click(await screen.findByText("Disconnect environment"));
    expect(
        screen.getByText(/Nothing is deleted in your AWS\s+account/),
    ).toBeTruthy();
    const line = `To remove the access, delete the CloudFormation stack that created role kodus-x and the identity provider ${issuer}.`;
    expect(screen.getByText(line)).toBeTruthy();
    fireEvent.click(screen.getByText("Confirm disconnect"));
    expect(await screen.findByText(line)).toBeTruthy();
    expect(screen.queryByText("Confirm disconnect")).toBeNull();
    mockConnections.mockReset();
    mockConnections.mockReturnValue({ data: [], refetch: jest.fn() });
});

it("does not call an account connected when the last sign-in failed, nor blame its permissions", () => {
    mockConnections.mockReturnValue({
        data: [
            {
                id: "c_" + "d".repeat(32),
                provider: "aws",
                name: "Production",
                count: 0,
                verified: true,
                signInFailedAt: "2026-01-02T03:00:00.000Z",
                modules: ["posture", "threats"],
                active: { posture: false, threats: false },
            },
        ],
        refetch: jest.fn(),
    });
    render(<CloudPlugins />);
    expect(screen.getByText("Sign-in failed")).toBeTruthy();
    expect(screen.queryByText("Connected")).toBeNull();
    expect(screen.queryByText(/not granted/)).toBeNull();
    expect(
        screen.getByText(/Open Manage and test the connection to see why/),
    ).toBeTruthy();
});
