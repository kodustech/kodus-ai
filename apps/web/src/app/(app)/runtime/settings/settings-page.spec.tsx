/** @jest-environment jsdom */
import "@testing-library/jest-dom";

import { usePermission } from "@services/permissions/hooks";
import { fireEvent, render, screen, within } from "@testing-library/react";

import { RuntimeOrgSettingsPage } from "./_page-component";

let mockStopState = "active";
let mockBudget: {
    tokenBudgetPerDay: number | null;
    tokenBudgetPerDayDefault?: number;
    tokenBudgetPerDayMax?: number;
} = { tokenBudgetPerDay: null };

jest.mock("@services/permissions/hooks", () => ({ usePermission: jest.fn() }));
jest.mock("@services/runtime/queries", () => ({
    useRuntimeSettings: () => ({
        data: {
            ...mockBudget,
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
        mockBudget = {
            tokenBudgetPerDay: null,
            tokenBudgetPerDayDefault: 5_000_000,
            tokenBudgetPerDayMax: 25_000_000,
        };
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

    describe("Token budget", () => {
        const section = () =>
            screen.getByRole("region", { name: "Token budget" });

        it("says the default applies, with its number, when the org set none", () => {
            render(<RuntimeOrgSettingsPage />);
            expect(
                within(section()).queryByText(/No limit/),
            ).not.toBeInTheDocument();
            expect(
                within(section()).getByRole("spinbutton", {
                    name: "Tokens per day",
                }),
            ).toHaveAttribute("placeholder", "5,000,000 (default)");
            expect(section()).toHaveTextContent(
                "Empty, the default of 5,000,000 tokens per day applies. You can set up to 25,000,000.",
            );
        });

        it("shows the org's own value above the default in the field, and the maximum it may reach", () => {
            mockBudget = { ...mockBudget, tokenBudgetPerDay: 20_000_000 };
            render(<RuntimeOrgSettingsPage />);
            expect(
                within(section()).getByRole("spinbutton", {
                    name: "Tokens per day",
                }),
            ).toHaveValue(20_000_000);
            expect(section()).toHaveTextContent(
                "You can set up to 25,000,000.",
            );
        });

        it("says what to enter when the draft is not a whole number up to the maximum", () => {
            render(<RuntimeOrgSettingsPage />);
            const field = within(section()).getByRole("spinbutton", {
                name: "Tokens per day",
            });
            fireEvent.change(field, { target: { value: "30000000" } });
            expect(field).toHaveAttribute("aria-invalid", "true");
            expect(section()).toHaveTextContent(
                "Enter a whole number from 1 to 25,000,000, or leave it empty for the default.",
            );
            fireEvent.change(field, { target: { value: "20000000" } });
            expect(field).toHaveAttribute("aria-invalid", "false");
            expect(section()).not.toHaveTextContent("Enter a whole number");
        });

        it("says the maximum applies to a value stored above it", () => {
            mockBudget = {
                ...mockBudget,
                tokenBudgetPerDay: 1_000_000_000_000,
            };
            render(<RuntimeOrgSettingsPage />);
            expect(section()).toHaveTextContent(
                "Above the maximum: 25,000,000 tokens per day apply.",
            );
        });

        it("only offers lowering when the maximum is the default", () => {
            mockBudget = { ...mockBudget, tokenBudgetPerDayMax: 5_000_000 };
            render(<RuntimeOrgSettingsPage />);
            expect(section()).toHaveTextContent(
                "Empty, the default of 5,000,000 tokens per day applies. You can lower it.",
            );
        });
    });
});
