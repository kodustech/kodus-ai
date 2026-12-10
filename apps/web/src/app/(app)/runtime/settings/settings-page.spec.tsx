/** @jest-environment jsdom */
import "@testing-library/jest-dom";

import { usePermission } from "@services/permissions/hooks";
import { render, screen, within } from "@testing-library/react";

import { RuntimeOrgSettingsPage } from "./_page-component";

let mockStopState = "active";

jest.mock("@services/permissions/hooks", () => ({ usePermission: jest.fn() }));
jest.mock("@services/runtime/queries", () => ({
    useRuntimeSettings: () => ({
        data: {
            tokenBudgetPerDay: null,
            stopState: mockStopState,
            exercisedLinesThresholdDefaultPercent: 50,
            exercisedLinesThresholdPercent: null,
            machineUsdPerHostHour: null,
            repositories: [{ repositoryId: "r", whoCanAsk: "writers" }],
        },
        isLoading: false,
        isError: false,
    }),
    useRuntimeCells: () => ({ data: [{ owner: "kodus" }] }),
    useRuntimeEnvironments: () => ({ data: [{}, {}] }),
    useRuntimeHealth: () => ({
        data: {
            stuck: { measured: true, items: [], notChecked: [] },
            summary: {
                setups: { measured: true, active: 1, blocked: 0, settingUp: 0 },
            },
            cells: { measured: true, items: [{ connected: true }], pool: {} },
        },
        isLoading: false,
    }),
    useUpdateRuntimeOrgSettings: () => ({ mutate: jest.fn() }),
    useStopRuntime: () => ({ mutate: jest.fn() }),
    useResumeRuntime: () => ({ mutate: jest.fn() }),
}));
jest.mock("@components/runtime/runtime-header", () => ({
    RuntimeHeader: () => null,
}));
jest.mock("@components/runtime/egress-access", () => ({
    OutboundAccessSection: () => null,
}));
jest.mock("@components/runtime/runtime-secrets", () => ({
    RuntimeSecretsSection: () => null,
}));
jest.mock("@components/runtime/preview-settings", () => ({
    RuntimePreviewSettingsSection: () => null,
}));
jest.mock("@components/runtime/sandbox-capacity", () => ({
    SandboxCapacitySection: () => null,
}));
jest.mock("@components/runtime/exercised-lines-threshold", () => ({
    ExercisedLinesThreshold: () => null,
}));
jest.mock("@components/runtime/machine-host-price", () => ({
    MachineHostPrice: () => null,
}));
jest.mock("@components/ui/toaster/use-toast", () => ({ toast: jest.fn() }));

describe("the Runtime settings page", () => {
    beforeEach(() => {
        mockStopState = "active";
        (usePermission as jest.Mock).mockReturnValue(true);
    });

    it("does not render Incident controls, Health link, or Changed lines exercised", () => {
        mockStopState = "org_stopped";
        render(<RuntimeOrgSettingsPage />);
        expect(
            screen.queryByRole("region", { name: "Incident controls" }),
        ).not.toBeInTheDocument();
        expect(
            screen.queryByRole("region", { name: "Changed lines exercised" }),
        ).not.toBeInTheDocument();
        expect(
            screen.queryByRole("button", { name: /Pause|Resume/ }),
        ).not.toBeInTheDocument();
        expect(
            screen.queryByRole("link", { name: "Health" }),
        ).not.toBeInTheDocument();
    });

    it("no longer holds the repositories table or the machine time card", () => {
        render(<RuntimeOrgSettingsPage />);

        expect(
            screen.queryByRole("region", { name: "Repositories" }),
        ).not.toBeInTheDocument();
        expect(
            screen.queryByRole("region", { name: "Machine time" }),
        ).not.toBeInTheDocument();
        expect(screen.queryByRole("table")).not.toBeInTheDocument();
        expect(
            screen.getByRole("region", { name: "Token budget" }),
        ).toBeInTheDocument();
    });

    it("points to Routing and Usage", () => {
        render(<RuntimeOrgSettingsPage />);

        expect(
            screen.getByRole("link", { name: "Code Review → Routing" }),
        ).toHaveAttribute("href", "/settings/code-review/global/routing");
        expect(
            screen.getByRole("link", { name: /Machine time & cost/ }),
        ).toHaveAttribute("href", "/token-usage?tab=runtime");
    });

    it("renders Token budget directly without collapsing behind Advanced settings", () => {
        render(<RuntimeOrgSettingsPage />);
        expect(
            screen.getByRole("region", { name: "Token budget" }),
        ).toBeInTheDocument();
    });
});
