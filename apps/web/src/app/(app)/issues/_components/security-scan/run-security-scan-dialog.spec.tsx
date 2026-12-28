/** @jest-environment jsdom */
import { toast } from "@components/ui/toaster/use-toast";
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
    securityScanSchedulesPath: () => "/security-scans/schedules",
    startSecurityScan: (...args: unknown[]) => mockStart(...args),
    saveSecurityScanSchedule: (...args: unknown[]) => mockSchedule(...args),
}));
const mockSchedule = jest.fn(async (..._args: unknown[]) => ({}));
let mockLoading = false;
const mockCommit = jest.fn(async () => undefined);
jest.mock("@services/security-scans/package-check", () => ({
    useDependenciesChoice: (choice: unknown) => ({
        choice,
        loading: mockLoading,
        commit: mockCommit,
    }),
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
let mockSchedules: unknown[] = [];
let mockPrice = "known";
jest.mock("@services/security-scans/hooks", () => ({
    useSecurityScans: () => ({ data: mockScans, isFetched: true }),
    useScanModelPrice: () => ({ data: { price: mockPrice } }),
    useSecurityScanSchedules: () => ({
        data: mockSchedules,
        isFetched: true,
        isError: false,
    }),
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
// The real one opens a portal jsdom cannot click through.
jest.mock("@components/ui/select", () => {
    const Pass = ({ children }: { children?: React.ReactNode }) => children;
    return {
        Select: ({
            value,
            disabled,
            onValueChange,
            children,
        }: {
            value: string;
            disabled?: boolean;
            onValueChange: (v: string) => void;
            children: React.ReactNode;
        }) => (
            <select
                value={value}
                disabled={disabled}
                onChange={(e) => onValueChange(e.target.value)}>
                {children}
            </select>
        ),
        SelectTrigger: () => null,
        SelectValue: () => null,
        SelectContent: Pass,
        SelectItem: ({
            value,
            children,
        }: {
            value: string;
            children: React.ReactNode;
        }) => <option value={value}>{children}</option>,
    };
});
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
    fireEvent.click(screen.getByRole("button", { name: "More options" }));
const payload = async () => {
    fireEvent.click(start());
    await waitFor(() => expect(mockStart).toHaveBeenCalledTimes(1));
    return mockStart.mock.calls[0][0] as Record<string, unknown>;
};

beforeEach(() => {
    mockStart.mockReset().mockResolvedValue({});
    mockSchedule.mockReset().mockResolvedValue({});
    mockCommit.mockReset().mockResolvedValue(undefined);
    jest.mocked(toast).mockClear();
    mockScans = [];
    mockSchedules = [];
    mockPrice = "known";
    mockLoading = false;
});

it("opens ready to start on the repository the page shows, and stops at $20", async () => {
    open({ repositoryId: "1" });
    screen.getByText("Deepseek · stops at $20");
    expect(start().disabled).toBe(false);
    expect(await payload()).toMatchObject({
        teamId: "team",
        repositoryId: "1",
        analyses: ["code", "infrastructure"],
        mode: "incremental",
        maxUsd: 20,
    });
});

it("says before it starts that a limit in USD rests on an estimated price", () => {
    open({ repositoryId: "1" });
    expect(screen.queryByText(/Estimated price/)).toBeNull();
    cleanup();

    mockPrice = "estimated";
    open({ repositoryId: "1" });
    screen.getByText(/Estimated price/);
    expect(
        screen
            .getByRole("link", { name: /Enter the price/ })
            .getAttribute("href"),
    ).toBe("/byok?tab=budget");
    expect(start().disabled).toBe(false);
    // With no limit there is nothing the price can move.
    change();
    tick("Run without a limit");
    expect(screen.queryByText(/Estimated price/)).toBeNull();
});

it("scans Cloud alone on the account, without asking for a repository", async () => {
    const onStarted = jest.fn();
    open({ repositoryId: "1", onStarted });
    for (const area of ["Cloud", "Code", "Infrastructure"]) tick(area);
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
    for (const area of ["Code", "Infrastructure"]) tick(area);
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

const repeat = () => screen.getByRole("combobox") as HTMLSelectElement;

it("saves whether to check the packages before the scan reads it, and starts nothing when that fails", async () => {
    open({ repositoryId: "1" });
    mockCommit.mockRejectedValueOnce(new Error());
    fireEvent.click(start());
    await screen.findByText(/couldn't start the scan/);
    expect(mockStart).not.toHaveBeenCalled();
    fireEvent.click(start());
    await waitFor(() => expect(mockStart).toHaveBeenCalled());
    expect(mockCommit.mock.invocationCallOrder[1]).toBeLessThan(
        mockStart.mock.invocationCallOrder[0],
    );
});

it("runs once unless told to repeat, and repeats the very scan that started", async () => {
    open({ repositoryId: "1" });
    expect(repeat().value).toBe("never");
    fireEvent.change(repeat(), { target: { value: "weekly" } });
    screen.getByText(/03:00 UTC\. Each one stops at \$20\./);
    const sent = await payload();
    await waitFor(() =>
        expect(mockSchedule).toHaveBeenCalledWith({
            ...sent,
            cadence: "weekly",
            afterScan: true,
        }),
    );
});

it("never replaces the schedule a repository already has", async () => {
    mockSchedules = [
        {
            repository: { id: "1", platform: "GITHUB", host: "github.com" },
            cadence: "daily",
            enabled: true,
        },
    ];
    open({ repositoryId: "1" });
    expect(repeat().value).toBe("daily");
    expect(repeat().disabled).toBe(true);
    screen.getByText("Change it in Setup");
    await payload();
    await waitFor(() => expect(toast).toHaveBeenCalled());
    expect(mockSchedule).not.toHaveBeenCalled();
});

it("says the scan runs but will not repeat when the schedule is not saved", async () => {
    mockSchedule.mockRejectedValue(new Error());
    open({ repositoryId: "1" });
    fireEvent.change(repeat(), { target: { value: "daily" } });
    await payload();
    await waitFor(() =>
        expect(toast).toHaveBeenCalledWith(
            expect.objectContaining({
                title: "Deep scan started, but it will not repeat",
            }),
        ),
    );
    expect(mockStart).toHaveBeenCalledTimes(1);
});

it("asks for a limit before it repeats", () => {
    open({ repositoryId: "1" });
    fireEvent.change(repeat(), { target: { value: "daily" } });
    change();
    tick("Run without a limit");
    expect(start().disabled).toBe(true);
    screen.getByText(/needs a limit/);
});

it("waits for the repository's saved choice, so a quick start leaves nothing out", () => {
    mockLoading = true;
    open({ repositoryId: "1" });
    expect(start().disabled).toBe(true);
    screen.getByText(/Loading this repository/);
});
