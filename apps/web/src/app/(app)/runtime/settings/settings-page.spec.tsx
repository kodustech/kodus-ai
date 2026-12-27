/** @jest-environment jsdom */
import "@testing-library/jest-dom";

import { usePermission } from "@services/permissions/hooks";
import { fireEvent, render, screen, within } from "@testing-library/react";

import { RuntimeOrgSettingsPage } from "./_page-component";

let mockStopState = "active";
let mockBudget: {
    tokenBudgetPerDay: number | null;
    tokenBudgetPerDayDefault?: number | null;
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
            tokenBudgetPerDayDefault: null,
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

        const field = () =>
            within(section()).getByRole("spinbutton", {
                name: "Tokens per day",
            });

        const hint = (text: string) => within(section()).getByText(text);

        it("says what a spent budget does to a Run", () => {
            render(<RuntimeOrgSettingsPage />);
            expect(
                hint(
                    "Daily LLM limit for all Runs. A Run that reaches it stops with an error and no verdict; the budget resets at 00:00 UTC.",
                ),
            ).toBeInTheDocument();
        });

        it("says No limit when the org set none and the deployment sets no default, and that is what applies", () => {
            render(<RuntimeOrgSettingsPage />);
            expect(field()).toHaveAttribute("placeholder", "No limit");
            expect(
                hint("Empty, there is no daily token limit."),
            ).toBeInTheDocument();
        });

        it("does not claim No limit when an older API does not say what the default is", () => {
            mockBudget = { tokenBudgetPerDay: null };
            render(<RuntimeOrgSettingsPage />);
            expect(field()).toHaveAttribute("placeholder", "Default");
            expect(section()).not.toHaveTextContent(/no (daily token )?limit/i);
        });

        it("says the deployment's default applies to an empty field when an operator set one", () => {
            mockBudget = { ...mockBudget, tokenBudgetPerDayDefault: 8_000_000 };
            render(<RuntimeOrgSettingsPage />);
            expect(field()).toHaveAttribute(
                "placeholder",
                "8,000,000 (deployment default)",
            );
            expect(
                hint(
                    "Empty, this deployment's default of 8,000,000 tokens per day applies.",
                ),
            ).toBeInTheDocument();
        });

        it("shows the org's own value, above 5,000,000, as it applies, with no maximum", () => {
            mockBudget = { ...mockBudget, tokenBudgetPerDay: 25_000_000 };
            render(<RuntimeOrgSettingsPage />);
            expect(field()).toHaveValue(25_000_000);
            expect(field()).not.toHaveAttribute("max");
            expect(section()).not.toHaveTextContent(/maximum/i);
        });

        it("says what to enter when the draft is not a positive whole number", () => {
            render(<RuntimeOrgSettingsPage />);
            fireEvent.change(field(), { target: { value: "1.5" } });
            expect(field()).toHaveAttribute("aria-invalid", "true");
            expect(within(section()).getByRole("alert").textContent).toBe(
                "Enter a positive whole number, or leave it empty for no limit.",
            );
            fireEvent.change(field(), { target: { value: "30000000" } });
            expect(field()).toHaveAttribute("aria-invalid", "false");
            expect(within(section()).queryByRole("alert")).toBeNull();
        });
    });
});
