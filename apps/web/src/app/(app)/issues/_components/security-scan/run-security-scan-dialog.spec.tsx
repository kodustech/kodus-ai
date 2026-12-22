/** @jest-environment jsdom */
import {
    cleanup,
    fireEvent,
    render,
    screen,
    waitFor,
} from "@testing-library/react";

import { RunSecurityScanButton } from "./run-security-scan-dialog";

const mockStart = jest.fn(async (..._args: unknown[]) => ({}));
jest.mock("@services/security-scans/fetch", () => ({
    securityScansPath: () => "/security-scans",
    startSecurityScan: (...args: unknown[]) => mockStart(...args),
}));
jest.mock("@services/permissions/hooks", () => ({ usePermission: () => true }));
jest.mock("@services/security-scans/cloud", () => ({
    providers: { aws: "AWS" },
    useCloudConnections: () => ({
        data: [
            {
                id: "c_" + "a".repeat(32),
                name: "Production",
                provider: "aws",
                count: 0,
                verified: true,
            },
        ],
    }),
}));
jest.mock("@services/codeManagement/hooks", () => ({
    useGetSelectedRepositories: () => ({
        data: [{ id: 1, name: "api", organizationName: "acme" }],
        isLoading: false,
    }),
}));
let mockScans: unknown[] = [];
jest.mock("@services/security-scans/hooks", () => ({
    useSecurityScans: () => ({ data: mockScans, isFetched: true }),
}));
jest.mock("@tanstack/react-query", () => ({
    useQueryClient: () => ({ invalidateQueries: jest.fn() }),
    useQuery: () => ({}),
}));
jest.mock("src/core/providers/auth.provider", () => ({
    useAuth: () => ({ organizationId: "org" }),
}));
jest.mock("src/core/providers/permissions.provider", () => ({
    usePermissions: () => ({}),
}));
jest.mock("src/core/providers/selected-team-context", () => ({
    useSelectedTeamId: () => ({ teamId: "team" }),
}));
jest.mock("src/core/utils/permission-map", () => ({
    hasPermission: () => true,
}));
jest.mock("@components/ui/toaster/use-toast", () => ({ toast: jest.fn() }));
jest.mock("../../../deep-scan/_components/use-scan-models", () => ({
    useScanModels: () => ({
        isLoading: false,
        models: [],
        routingLabel: "Routing",
        routingName: "Deepseek",
        nameOf: () => "",
    }),
}));
jest.mock("../../../deep-scan/_components/repository-combobox", () => ({
    RepositoryCombobox: ({ onChange }: { onChange: (v: string) => void }) => (
        <button type="button" onClick={() => onChange("1")}>
            pick repository
        </button>
    ),
}));

beforeAll(() => {
    global.ResizeObserver = class {
        observe() {}
        unobserve() {}
        disconnect() {}
    };
});

const open = (props: Parameters<typeof RunSecurityScanButton>[0] = {}) => {
    render(<RunSecurityScanButton {...props} />);
    fireEvent.click(screen.getByRole("button", { name: "Run deep scan" }));
};
const start = () =>
    screen.getByRole("button", { name: "Start scan" }) as HTMLButtonElement;
const tick = (name: string) =>
    fireEvent.click(screen.getByRole("checkbox", { name }));
const change = () =>
    fireEvent.click(screen.getByRole("button", { name: /^Change/ }));
const payload = async () => {
    fireEvent.click(start());
    await waitFor(() => expect(mockStart).toHaveBeenCalledTimes(1));
    return mockStart.mock.calls[0][0] as Record<string, unknown>;
};

beforeEach(() => {
    mockStart.mockReset().mockResolvedValue({});
    mockScans = [];
});

it("opens ready to start on the repository the page shows, and stops at $20", async () => {
    open({ repositoryId: "1" });
    screen.getByText("Deepseek · stops at $20");
    expect(start().disabled).toBe(false);
    expect(await payload()).toMatchObject({
        teamId: "team",
        repositoryId: "1",
        analyses: ["code", "supply", "infrastructure"],
        mode: "incremental",
        maxUsd: 20,
    });
});

it("scans Cloud alone on the account, without asking for a repository", async () => {
    const onStarted = jest.fn();
    open({ repositoryId: "1", onStarted });
    for (const area of ["Cloud", "Code", "Dependencies", "Infrastructure"])
        tick(area);
    expect(screen.queryByText("In which repository?")).toBeNull();
    screen.getByText("AWS · Production");
    const sent = await payload();
    expect(sent).toMatchObject({
        analyses: ["cloud"],
        contextProfile: "c_" + "a".repeat(32),
    });
    // Not even the one the page was showing.
    expect(sent).not.toHaveProperty("repositoryId");
    await waitFor(() => expect(onStarted).toHaveBeenCalled());
});

it("starts on Cloud alone from the page of the cloud accounts", () => {
    open({ cloud: true });
    screen.getByText("In which account?");
    expect(screen.queryByText("In which repository?")).toBeNull();
    expect(start().disabled).toBe(false);
});

it("says what is missing while Start waits", () => {
    open({ repositoryId: "not-mine" });
    expect(start().disabled).toBe(true);
    screen.getByText("Choose a repository.");
    fireEvent.click(screen.getByRole("button", { name: "pick repository" }));
    expect(start().disabled).toBe(false);
    for (const area of ["Code", "Dependencies", "Infrastructure"]) tick(area);
    screen.getByText("Choose what to check.");
});

it("sends the limit changed in the options, and never starts without one unless told to", async () => {
    open({ repositoryId: "1" });
    change();
    const limit = () => screen.getByLabelText("Stop at");
    fireEvent.change(limit(), { target: { value: "" } });
    expect(start().disabled).toBe(true);
    fireEvent.change(limit(), { target: { value: "5" } });
    fireEvent.click(
        screen.getByRole("button", { name: "Back to what to check" }),
    );
    screen.getByText("Deepseek · stops at $5");
    expect(await payload()).toMatchObject({ maxUsd: 5 });
});

it("runs without a limit only when the box is ticked, and says what that costs", async () => {
    open({ repositoryId: "1" });
    change();
    tick("Run without a limit");
    screen.getByText("It spends whatever reading everything takes.");
    const sent = await payload();
    expect(sent).not.toHaveProperty("maxUsd");
    expect(sent).not.toHaveProperty("maxTokens");
});

it("says the plan is made when the scan starts, only for a repository never scanned", () => {
    open({ repositoryId: "1" });
    change();
    screen.getByText(/The plan is made when the scan starts/);
    cleanup();
    mockScans = [{ repository: { id: "1" }, status: "completed" }];
    open({ repositoryId: "1" });
    change();
    expect(
        screen.queryByText(/The plan is made when the scan starts/),
    ).toBeNull();
});
