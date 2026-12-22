/** @jest-environment jsdom */
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

import { RunSecurityScanButton } from "./run-security-scan-dialog";

const mockStart = jest.fn(async (..._args: unknown[]) => ({}));
jest.mock("@services/security-scans/fetch", () => ({
    securityScansPath: () => "/security-scans",
    startSecurityScan: (...args: unknown[]) => mockStart(...args),
}));
jest.mock("@services/permissions/hooks", () => ({ usePermission: () => true }));
jest.mock("@services/codeManagement/hooks", () => ({
    useGetSelectedRepositories: () => ({
        data: [{ id: 1, name: "api", organizationName: "acme" }],
        isLoading: false,
    }),
}));
let mockScans: unknown[] = [];
jest.mock("@services/security-scans/hooks", () => ({
    useSecurityScans: () => ({ data: mockScans }),
}));
jest.mock("@tanstack/react-query", () => ({
    useQueryClient: () => ({ invalidateQueries: jest.fn() }),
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
        routingName: "Routing",
        nameOf: () => "",
    }),
}));
jest.mock("../../../deep-scan/_components/application-context", () => ({
    ...jest.requireActual("../../../deep-scan/_components/application-context"),
    ContextOptions: () => null,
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

const open = () => {
    render(<RunSecurityScanButton />);
    fireEvent.click(screen.getByRole("button", { name: "Run deep scan" }));
    fireEvent.click(screen.getByRole("button", { name: "pick repository" }));
};
const start = () =>
    screen.getByRole("button", { name: "Start scan" }) as HTMLButtonElement;

beforeEach(() => {
    mockStart.mockClear();
    mockScans = [];
});

it("keeps Start disabled with a reason until a limit is typed or the box is ticked", async () => {
    open();
    expect(start().disabled).toBe(true);
    screen.getByText("Choose a usage limit, or tick Run without a limit.");
    // No silent default: the field no longer reads "No limit".
    expect(screen.queryByPlaceholderText("No limit")).toBeNull();

    fireEvent.click(
        screen.getByRole("checkbox", { name: "Run without a limit" }),
    );
    expect(start().disabled).toBe(false);
    screen.getByText(
        "Without a limit the scan reads every planned file and spends what that takes.",
    );
    fireEvent.click(start());
    await waitFor(() => expect(mockStart).toHaveBeenCalledTimes(1));
    const payload = mockStart.mock.calls[0][0] as Record<string, unknown>;
    expect(payload).not.toHaveProperty("maxUsd");
    expect(payload).not.toHaveProperty("maxTokens");
    expect(payload).toMatchObject({ teamId: "team", repositoryId: "1" });
});

it("sends the limit typed, and leaves the box alone", async () => {
    open();
    fireEvent.change(screen.getByRole("textbox", { name: /Usage limit/ }), {
        target: { value: "20" },
    });
    expect(start().disabled).toBe(false);
    fireEvent.click(start());
    await waitFor(() => expect(mockStart).toHaveBeenCalledTimes(1));
    expect(mockStart.mock.calls[0][0]).toMatchObject({ maxUsd: 20 });
});

it("names what is read, not the whole repository", () => {
    open();
    // The visible value and the option list (a hidden native select).
    expect(
        screen.getAllByText("Only new or changed files").length,
    ).toBeGreaterThan(0);
    expect(screen.getAllByText("All planned files").length).toBeGreaterThan(0);
    expect(screen.queryByText("Entire repository")).toBeNull();
});

it("says the plan is made when the scan starts for a repository never scanned", () => {
    open();
    screen.getByText(/The plan is made when the scan starts/);
});

it("does not say the plan is yet to be made for a repository that was scanned", () => {
    mockScans = [{ repository: { id: "1" }, status: "completed" }];
    open();
    expect(
        screen.queryByText(/The plan is made when the scan starts/),
    ).toBeNull();
});

it("starts on the repository the page shows, only when this person can scan it", () => {
    const tickNoLimit = () =>
        fireEvent.click(
            screen.getByRole("checkbox", { name: "Run without a limit" }),
        );
    const { unmount } = render(<RunSecurityScanButton repositoryId="1" />);
    fireEvent.click(screen.getByRole("button", { name: "Run deep scan" }));
    tickNoLimit();
    expect(start().disabled).toBe(false);
    unmount();
    render(<RunSecurityScanButton repositoryId="not-mine" />);
    fireEvent.click(screen.getByRole("button", { name: "Run deep scan" }));
    tickNoLimit();
    expect(start().disabled).toBe(true);
});
