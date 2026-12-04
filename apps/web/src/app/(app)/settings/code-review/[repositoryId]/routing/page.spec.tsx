/** @jest-environment jsdom */
import "@testing-library/jest-dom";

import { useState } from "react";
import { TooltipProvider } from "@components/ui/tooltip";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
    act,
    fireEvent,
    render,
    screen,
    waitFor,
    within,
} from "@testing-library/react";
import { FormProvider, useForm } from "react-hook-form";
import type { BYOKConfig } from "src/features/ee/byok/_types";

import { ReviewRoutingSummary } from "../general/_components/review-routing-summary";
import RoutingPage from "./page";

let mockRepo = "global";
let mockUltraReview = true;
let mockTeam: string | undefined = "team";
let mockDirectory: string | undefined;
let mockCanEdit = true;
let mockCanRead = true;
let mockRuntimeReleased = false;
let mockRuntimePreview = false;
let mockOrgEdit = true;
let mockOrgRead = true;
let mockOrgUpdate = false;
let mockProviderError = false;
let mockProviderChecking = false;
let mockHeavy = true;
let mockConfig: any;
const mockStatus: any = {
    source: "byok",
    models: [
        {
            modelId: "a",
            model: "model-a",
            providerId: "openai",
            credentialId: "cred",
            resolvable: true,
            capabilities: {
                structuredOutput: "json_schema",
                toolCalling: "native",
            },
        },
        {
            modelId: "b",
            model: "model-b",
            providerId: "openai",
            credentialId: "cred",
            resolvable: true,
            capabilities: {
                structuredOutput: "json_schema",
                toolCalling: "native",
            },
        },
        {
            modelId: "c",
            model: "risk-model",
            providerId: "openai",
            credentialId: "cred",
            resolvable: true,
            capabilities: {
                structuredOutput: "json_schema",
                toolCalling: "native",
            },
        },
    ],
    byok: {
        configured: true,
        model: "model-a",
        providerId: undefined as string | undefined,
    },
    env: { configured: false },
    reviewModels: {
        balanced: { modelId: "a", inherited: true },
        heavy: { modelId: "b", inherited: false },
    },
    reviewModelsByOverride: {
        a: { balanced: "a", heavy: "a" },
        b: { balanced: "b", heavy: "b" },
        c: { balanced: "c", heavy: "c" },
        rejected: { balanced: "a", heavy: "b" },
    },
    modelRouting: {
        defaultModelId: "a",
        fallbackModelId: "b",
        riskAssessment: { modelId: "c", inherited: false },
    },
};
const mockToast = jest.fn();
jest.mock("@components/ui/toaster/use-toast", () => ({
    toast: (...args: unknown[]) => mockToast(...args),
}));
const save = jest.fn();
const saveModels = jest.fn();
const mockReadStatus = jest.fn();
const mockReadModels = jest.fn();
const mockPush = jest.fn();
const mockRefresh = jest.fn();
const mockRuntimeEnvironments = jest.fn();
const mockRuntimeSettings = jest.fn();
const originalStatus = JSON.parse(JSON.stringify(mockStatus));
let mockByok: BYOKConfig;
jest.mock("src/core/utils/reactQuery", () => ({
    generateQueryKey: (path: string, options?: unknown) => [path, options],
}));
jest.mock("@services/parameters/fetch", () => ({
    createOrUpdateCodeReviewParameter: (...args: unknown[]) => save(...args),
}));
jest.mock("@services/organizationParameters/fetch", () => ({
    testBYOKModel: jest.fn(),
    getBYOK: () => mockReadModels(),
    getLLMConfigStatus: () => mockReadStatus(),
    createOrUpdateOrganizationParameter: (...args: unknown[]) =>
        saveModels(...args),
    listModelOverrides: () =>
        Promise.resolve({ overrides: [], mismatchedCount: 0 }),
}));
jest.mock("src/app/(app)/settings/_hooks", () => ({
    useCurrentConfigLevel: () =>
        mockDirectory
            ? "directory"
            : mockRepo === "global"
              ? "global"
              : "repository",
    useCodeReviewRouteParams: () => ({
        repositoryId: mockRepo,
        directoryId: mockDirectory,
    }),
}));
jest.mock("src/app/(app)/settings/_components/context", () => ({
    useCodeReviewConfig: () => mockConfig,
    useInitialTeamId: () => "team",
    // The deep scan's routing row shows only inside its alpha.
    useFeatureFlags: () => ({
        deepScan: false,
        kodyRuntime: mockRuntimeReleased,
        ultraReview: mockUltraReview,
    }),
    useCodeReviewModelData: () => ({
        llmConfigStatus: mockStatus,
        hasConnectedProvider: mockStatus.byok.configured,
        providerStatusError: mockProviderError,
        isCheckingProvider: mockProviderChecking,
        byokModels: [],
    }),
}));
jest.mock("@components/runtime/repository-runtime-settings", () => ({
    RuntimeRoutingSection: ({ repositoryId }: { repositoryId: string }) => (
        <div>scope {repositoryId}</div>
    ),
}));
jest.mock("@services/runtime/queries", () => ({
    runtimeKeys: { all: ["runtime"] },
    useRuntimeEnvironments: () => mockRuntimeEnvironments(),
    useRuntimeSettings: () => mockRuntimeSettings(),
}));
jest.mock("@services/permissions/hooks", () => ({
    usePermission: (action: string, resource: string) =>
        resource === "organization_settings"
            ? action === "read"
                ? mockOrgRead
                : action === "create"
                  ? mockOrgEdit
                  : mockOrgUpdate
            : action === "read"
              ? mockCanRead
              : mockCanEdit,
}));
jest.mock(
    "src/features/ee/subscription/_providers/subscription-context",
    () => ({
        useSubscriptionContext: () => ({
            license: {
                valid: true,
                subscriptionStatus: "active",
                planType: mockHeavy ? "teams_byok" : "free_byok",
            },
        }),
    }),
);
jest.mock("src/core/providers/selected-team-context", () => ({
    useSelectedTeamId: () => ({ teamId: mockTeam }),
}));
jest.mock("../../_components/centralized-config-readonly-alert", () => ({
    CentralizedConfigReadOnlyAlert: () => null,
}));
jest.mock("next/navigation", () => ({
    useRouter: () => ({ push: mockPush, refresh: mockRefresh }),
    useSearchParams: () =>
        new URLSearchParams(mockRuntimePreview ? "previewRuntimePolicy=b" : ""),
    redirect: (href: string) => {
        throw new Error(`REDIRECT:${href}`);
    },
    usePathname: () => "/settings/code-review/global/routing",
}));

const leaf = (value: unknown) => ({ value, level: "global" });
const config = (active: boolean) => ({
    riskAssessmentActive: leaf(active),
    reviewMode: leaf("balanced"),
    riskReviewRouting: { noRisk: leaf("balanced"), riskFound: leaf("heavy") },
    byokModelId: leaf(""),
});
const mount = (
    active = false,
    summary = false,
    override: any = {},
    queryClient = new QueryClient(),
) => {
    mockConfig = { ...config(active), ...override };
    let update!: () => void;
    function Harness() {
        const [, force] = useState(0);
        update = () => force((value) => value + 1);
        const form = useForm<any>({
            defaultValues: mockConfig,
            disabled: !mockCanEdit,
        });
        return (
            <FormProvider {...form}>
                {summary ? (
                    <>
                        <ReviewRoutingSummary />
                        <button
                            onClick={() =>
                                form.setValue("byokModelId.value", "")
                            }>
                            Clear override
                        </button>
                    </>
                ) : (
                    <RoutingPage />
                )}
            </FormProvider>
        );
    }
    const view = render(
        <QueryClientProvider client={queryClient}>
            <TooltipProvider>
                <Harness />
            </TooltipProvider>
        </QueryClientProvider>,
    );
    return { ...view, queryClient, refreshEnvironment: () => act(update) };
};
beforeEach(() => {
    mockToast.mockClear();
    mockTeam = "team";
    mockRepo = "global";
    mockUltraReview = true;
    mockDirectory = undefined;
    mockCanEdit = true;
    mockCanRead = true;
    mockRuntimeReleased = false;
    mockRuntimePreview = false;
    sessionStorage.clear();
    mockRuntimeEnvironments.mockReset().mockReturnValue({ data: [] });
    mockRuntimeSettings
        .mockReset()
        .mockReturnValue({ data: { repositories: [] } });
    mockOrgEdit = true;
    mockOrgRead = true;
    mockOrgUpdate = false;
    mockProviderError = false;
    mockProviderChecking = false;
    Object.assign(mockStatus, JSON.parse(JSON.stringify(originalStatus)));
    mockHeavy = true;
    mockStatus.byok.providerId = undefined;
    mockStatus.byok.configured = true;
    mockByok = {
        version: 2,
        credentials: [{ id: "cred", provider: "openai", apiKey: "masked-key" }],
        models: mockStatus.models.map((model: any) => ({
            id: model.modelId,
            credentialId: "cred",
            model: model.model,
        })),
        routing: {
            defaultModelId: "a",
            fallbackModelId: "b",
            taskOverrides: { codeReviewHeavy: "b", riskAssessment: "c" },
        },
    };
    saveModels.mockReset().mockResolvedValue(true);
    mockReadStatus.mockReset().mockImplementation(async () => mockStatus);
    mockReadModels.mockReset().mockImplementation(async () => mockByok);
    mockPush.mockReset();
    mockRefresh.mockReset();
    save.mockReset().mockResolvedValue(true);
});
beforeAll(() => {
    globalThis.ResizeObserver = class {
        observe() {}
        unobserve() {}
        disconnect() {}
    };
    HTMLElement.prototype.scrollIntoView = jest.fn();
});

it("shows one configured mode for all PRs when risk is off, before organization models", async () => {
    mount(false);
    await screen.findByRole("combobox", { name: "Default model" });
    const models = screen.getByRole("region", { name: "Models" });
    const review = screen.getByRole("region", { name: "Review mode" });
    expect(
        review.compareDocumentPosition(models) &
            Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(screen.getByRole("combobox", { name: "All PRs" })).toHaveTextContent(
        "Balanced",
    );
    expect(
        screen.queryByRole("combobox", { name: "Risk found" }),
    ).not.toBeInTheDocument();
    expect(screen.getByText("Default model")).toBeInTheDocument();
    expect(screen.getByText("Fallback model")).toBeInTheDocument();
    expect(
        screen.queryByText(/Not configured|Runtime|Light/),
    ).not.toBeInTheDocument();
});

it("shows both risk outcomes and a separate default for unavailable assessments", async () => {
    mount(true);
    await screen.findByRole("combobox", { name: "Risk assessment model" });
    expect(
        screen.getByRole("combobox", { name: "No risk found" }),
    ).toHaveTextContent("Balanced");
    expect(
        screen.getByRole("combobox", { name: "Risk found" }),
    ).toHaveTextContent("Heavy");
    expect(
        screen.getByRole("combobox", { name: "Risk assessment unavailable" }),
    ).toHaveTextContent("Balanced");
    expect(screen.getByText("Risk Model")).toBeInTheDocument();
});

it("saves only the changed outcome and retains the inherited other outcome", async () => {
    mount(true);
    fireEvent.keyDown(screen.getByRole("combobox", { name: "No risk found" }), {
        key: "Enter",
    });
    fireEvent.click(screen.getByRole("option", { name: "Heavy" }));
    await waitFor(() =>
        expect(
            screen.getByRole("button", { name: "Save settings" }),
        ).toBeEnabled(),
    );
    fireEvent.click(screen.getByRole("button", { name: "Save settings" }));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    expect(save.mock.calls[0][0]).toEqual({
        riskReviewRouting: { noRisk: "heavy" },
    });
});

it("restores each routing override independently with the native indicator", async () => {
    mockRepo = "repo";
    mount(true, false, {
        riskReviewRouting: {
            noRisk: {
                value: "heavy",
                level: "repository",
                overriddenValue: "balanced",
                overriddenLevel: "global",
            },
            riskFound: {
                value: "balanced",
                level: "repository",
                overriddenValue: "heavy",
                overriddenLevel: "global",
            },
        },
    });
    const noRisk = screen.getByRole("group", { name: "No risk found" });
    const riskFound = screen.getByRole("group", { name: "Risk found" });
    const noRiskBadge = within(noRisk).getByText("Overridden");
    expect(within(riskFound).getByText("Overridden")).toBeInTheDocument();
    fireEvent.click(
        noRiskBadge
            .closest("[data-decorative]")!
            .parentElement!.querySelector("svg")!,
    );
    expect(within(noRisk).getByRole("combobox")).toHaveTextContent("Balanced");
    expect(within(noRisk).queryByText("Overridden")).not.toBeInTheDocument();
    expect(within(riskFound).getByText("Overridden")).toBeInTheDocument();
    await waitFor(() =>
        expect(
            screen.getByRole("button", { name: "Save settings" }),
        ).toBeEnabled(),
    );
    fireEvent.click(screen.getByRole("button", { name: "Save settings" }));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    expect(save.mock.calls[0][0]).toEqual({
        riskReviewRouting: { noRisk: "balanced" },
    });
    expect(save.mock.calls[0][5]).toEqual({
        inheritFields: ["riskReviewRouting.noRisk"],
    });
});

it("restores a just-saved override before the server metadata refreshes", async () => {
    mockRepo = "repo";
    mount(true);
    fireEvent.click(screen.getByRole("combobox", { name: "No risk found" }));
    fireEvent.click(screen.getByRole("option", { name: "Heavy" }));
    await waitFor(() =>
        expect(
            screen.getByRole("button", { name: "Save settings" }),
        ).toBeEnabled(),
    );
    fireEvent.click(screen.getByRole("button", { name: "Save settings" }));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    await waitFor(() =>
        expect(
            screen.getByRole("button", { name: "Save settings" }),
        ).toBeDisabled(),
    );
    // The mocked server snapshot still describes the inherited Global value.
    const row = screen.getByRole("group", { name: "No risk found" });
    const badge = within(row).getByText("Overridden");
    fireEvent.click(
        badge
            .closest("[data-decorative]")!
            .parentElement!.querySelector("svg")!,
    );
    await waitFor(() =>
        expect(
            screen.getByRole("button", { name: "Save settings" }),
        ).toBeEnabled(),
    );
    fireEvent.click(screen.getByRole("button", { name: "Save settings" }));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(2));
    expect(save.mock.calls[1][5]).toEqual({
        inheritFields: ["riskReviewRouting.noRisk"],
    });
});

it("does not change the inactive risk mappings when a fixed mode changes", async () => {
    mount(false);
    fireEvent.keyDown(screen.getByRole("combobox", { name: "All PRs" }), {
        key: "Enter",
    });
    fireEvent.click(screen.getByRole("option", { name: "Heavy" }));
    await waitFor(() =>
        expect(
            screen.getByRole("button", { name: "Save settings" }),
        ).toBeEnabled(),
    );
    fireEvent.click(screen.getByRole("button", { name: "Save settings" }));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    expect(save.mock.calls[0][0]).toEqual({ reviewMode: "heavy" });
});

it("resets an unsaved mapping to its loaded value", async () => {
    mount(true);
    fireEvent.keyDown(screen.getByRole("combobox", { name: "Risk found" }), {
        key: "Enter",
    });
    fireEvent.click(screen.getByRole("option", { name: "Balanced" }));
    fireEvent.click(screen.getByRole("button", { name: "Reset" }));
    expect(
        screen.getByRole("combobox", { name: "Risk found" }),
    ).toHaveTextContent("Heavy");
    expect(save).not.toHaveBeenCalled();
});

it("keeps model configuration read-only for repository admins", () => {
    mockOrgEdit = false;
    mount(true);
    expect(
        screen.queryByRole("link", { name: "Edit models" }),
    ).not.toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "Risk found" })).toBeEnabled();
});

it("disables route mutations without settings permission", () => {
    mockCanEdit = false;
    mount(false);
    expect(screen.getByRole("combobox", { name: "All PRs" })).toBeDisabled();
    expect(
        screen.getByRole("button", { name: "Save settings" }),
    ).toBeDisabled();
});

it("summarizes active modes and models in General without editable controls", () => {
    mockRepo = "repo";
    mockDirectory = "dir";
    mount(true, true);
    expect(screen.getByText("No risk found").parentElement).toHaveTextContent(
        "Balanced Model A",
    );
    expect(screen.getByText("Risk found").parentElement).toHaveTextContent(
        "Heavy Model B",
    );
    expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
    expect(
        screen.getByRole("link", { name: "Configure routing" }),
    ).toHaveAttribute(
        "href",
        "/settings/code-review/repo/routing?directoryId=dir",
    );
});

it("shows the effective default instead of an unconfigured state when risk is off", () => {
    mount(false, true);
    expect(screen.getByText("All PRs").parentElement).toHaveTextContent(
        "Balanced Model A",
    );
    expect(screen.queryByText(/Not configured/)).not.toBeInTheDocument();
});

it("reflects clearing a scope model immediately, including different Balanced and Heavy organization models", () => {
    mount(true, true, { byokModelId: leaf("c") });
    expect(screen.getAllByText("Risk Model")).toHaveLength(2);
    fireEvent.click(screen.getByRole("button", { name: "Clear override" }));
    expect(screen.getByText("No risk found").parentElement).toHaveTextContent(
        "Model A",
    );
    expect(screen.getByText("Risk found").parentElement).toHaveTextContent(
        "Model B",
    );
});

it("shows the actual Balanced fallback after a plan downgrade", () => {
    mockHeavy = false;
    mount(false, true, { reviewMode: leaf("heavy") });
    expect(screen.getByText("All PRs").parentElement).toHaveTextContent(
        "Balanced Model A",
    );
});

it("falls back to the effective organization models when a saved model was deleted", () => {
    mount(true, true, { byokModelId: leaf("deleted-model") });
    expect(screen.getByText("No risk found").parentElement).toHaveTextContent(
        "Model A",
    );
    expect(screen.getByText("Risk found").parentElement).toHaveTextContent(
        "Model B",
    );
    expect(screen.queryByText("deleted-model")).not.toBeInTheDocument();
});

it("shows the server-resolved capability fallback for a configured pin", () => {
    mockStatus.models.push({
        modelId: "rejected",
        model: "not-a-review-model",
        resolvable: true,
    });
    try {
        mount(true, true, { byokModelId: leaf("rejected") });
        expect(
            screen.getByText("No risk found").parentElement,
        ).toHaveTextContent("Model A");
        expect(screen.getByText("Risk found").parentElement).toHaveTextContent(
            "Model B",
        );
    } finally {
        mockStatus.models.pop();
    }
});

it("does not turn a legacy model name into an ID when only the mode changes", async () => {
    mockStatus.byok.providerId = "openai";
    mount(false, false, {
        byokModelId: undefined,
        byokModel: leaf("legacy-custom-model"),
    });
    fireEvent.keyDown(screen.getByRole("combobox", { name: "All PRs" }), {
        key: "Enter",
    });
    fireEvent.click(screen.getByRole("option", { name: "Heavy" }));
    await waitFor(() =>
        expect(
            screen.getByRole("button", { name: "Save settings" }),
        ).toBeEnabled(),
    );
    fireEvent.click(screen.getByRole("button", { name: "Save settings" }));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    expect(save.mock.calls[0][0]).toEqual({ reviewMode: "heavy" });
});

it("keeps the summary and its routing link visible without a connected provider", () => {
    mockStatus.byok.configured = false;
    mount(true, true);
    expect(screen.getByText("Risk found").parentElement).toHaveTextContent(
        "Heavy Model B",
    );
    expect(
        screen.getByRole("link", { name: /Configure routing/ }),
    ).toHaveAttribute("href", "/settings/code-review/global/routing");
});

it("opens a locked routing screen without a provider instead of redirecting or allowing edits", () => {
    mockStatus.byok.configured = false;
    mockRepo = "repo";
    mockDirectory = "directory";
    mount();
    expect(screen.getByRole("heading", { name: "Routing" })).toBeVisible();
    expect(
        screen.getByRole("heading", {
            name: "Connect an AI provider to use routing",
        }),
    ).toBeVisible();
    expect(
        screen.getByRole("link", { name: "Connect AI provider" }),
    ).toHaveAttribute("href", "/byok");
    expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
    expect(
        screen.queryByRole("button", { name: "Save settings" }),
    ).not.toBeInTheDocument();
    expect(save).not.toHaveBeenCalled();
});

it("explains who can connect a provider when organization editing is not permitted", () => {
    mockStatus.byok.configured = false;
    mockOrgEdit = false;
    mount();
    expect(
        screen.getByText("Ask an organization admin to connect a provider."),
    ).toBeVisible();
    expect(
        screen.queryByRole("link", { name: "Connect AI provider" }),
    ).not.toBeInTheDocument();
    expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
});

it("shows the effective risk model when capability fallback differs from the inherited default", async () => {
    const previous = mockStatus.modelRouting.riskAssessment;
    mockStatus.modelRouting.riskAssessment = { modelId: "b", inherited: true };
    try {
        mount(true);
        expect(await screen.findByText("Uses Model B")).toBeVisible();
        expect(
            screen.queryByText("Uses default model"),
        ).not.toBeInTheDocument();
    } finally {
        mockStatus.modelRouting.riskAssessment = previous;
    }
});

const chooseOrgModel = async (label: string, name: RegExp) => {
    fireEvent.click(await screen.findByRole("combobox", { name: label }));
    fireEvent.click(await screen.findByRole("option", { name }));
};
const saveButton = () => screen.getByRole("button", { name: "Save settings" });
const chooseReviewMode = async (label: string, name: string) => {
    fireEvent.click(screen.getByRole("combobox", { name: label }));
    fireEvent.click(await screen.findByRole("option", { name }));
};

it("lets an organization-only editor save models without writing review settings", async () => {
    mockCanEdit = false;
    mount();
    expect(screen.getByRole("combobox", { name: "All PRs" })).toBeDisabled();
    await chooseOrgModel("Default model", /Model B/);
    await waitFor(() => expect(saveButton()).toBeEnabled());
    fireEvent.click(saveButton());
    await waitFor(() => expect(saveModels).toHaveBeenCalledTimes(1));
    expect(save).not.toHaveBeenCalled();
    expect(saveModels.mock.calls[0][1].routing.defaultModelId).toBe("b");
});
it("lets a review-only editor save modes without fetching or writing credential configuration", async () => {
    mockOrgEdit = false;
    mockOrgRead = false;
    mount();
    expect(
        screen.queryByRole("combobox", { name: "Default model" }),
    ).not.toBeInTheDocument();
    await chooseReviewMode("All PRs", "Heavy");
    await waitFor(() => expect(saveButton()).toBeEnabled());
    fireEvent.click(saveButton());
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    expect(mockReadModels).not.toHaveBeenCalled();
    expect(saveModels).not.toHaveBeenCalled();
});
it("does not confuse Update permission with the API's Create permission for organization routing", async () => {
    mockOrgEdit = false;
    mockOrgUpdate = true;
    mount();
    expect(
        await screen.findByRole("combobox", { name: "Default model" }),
    ).toBeDisabled();
    expect(saveModels).not.toHaveBeenCalled();
});
it("does not save either edit when the organization model write fails", async () => {
    saveModels.mockRejectedValue(new Error("Fixture org save failed"));
    mount();
    await chooseOrgModel("Default model", /Model B/);
    await chooseReviewMode("All PRs", "Heavy");
    fireEvent.click(saveButton());
    await waitFor(() => expect(saveModels).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(saveButton()).toBeEnabled());
    expect(save).not.toHaveBeenCalled();
    expect(
        screen.getByRole("combobox", { name: "Default model" }),
    ).toHaveTextContent("Model B");
    expect(screen.getByRole("combobox", { name: "All PRs" })).toHaveTextContent(
        "Heavy",
    );
});
it("keeps the unsaved review edit after models save but the review write fails", async () => {
    save.mockRejectedValue(new Error("Fixture review save failed"));
    mount();
    await chooseOrgModel("Default model", /Model B/);
    await chooseReviewMode("All PRs", "Heavy");
    fireEvent.click(saveButton());
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(saveButton()).toBeEnabled());
    expect(saveModels).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("combobox", { name: "All PRs" })).toHaveTextContent(
        "Heavy",
    );
});
it("rechecks provider status before saving and does not write after the last provider is removed", async () => {
    mount();
    await chooseReviewMode("All PRs", "Heavy");
    mockReadStatus.mockResolvedValue({
        source: "none",
        models: [],
        byok: { configured: false },
        env: { configured: false },
    });
    fireEvent.click(saveButton());
    await waitFor(() => expect(mockReadStatus).toHaveBeenCalled());
    await waitFor(() => expect(saveButton()).toBeEnabled());
    expect(save).not.toHaveBeenCalled();
    expect(saveModels).not.toHaveBeenCalled();
});
it("lets a user discard edits and reconnect instead of trapping navigation after disconnection", async () => {
    const view = mount();
    await chooseReviewMode("All PRs", "Heavy");
    mockStatus.byok.configured = false;
    view.refreshEnvironment();
    fireEvent.click(
        await screen.findByRole("button", {
            name: "Discard changes and connect",
        }),
    );
    expect(mockPush).toHaveBeenCalledWith("/byok");
    expect(save).not.toHaveBeenCalled();
    expect(saveModels).not.toHaveBeenCalled();
});
it("blocks all controls while provider status is being verified and explains a verification failure", async () => {
    mockProviderChecking = true;
    const view = mount(true);
    expect(screen.getByRole("combobox", { name: "Risk found" })).toBeDisabled();
    mockProviderChecking = false;
    mockProviderError = true;
    view.refreshEnvironment();
    expect(
        screen.getByRole("heading", { name: "Could not verify AI providers" }),
    ).toBeVisible();
    expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Retry" })).toBeEnabled();
});
it("one connected model does not prevent choosing review depth", async () => {
    mockByok.models = mockByok.models.slice(0, 1);
    mockByok.routing = { defaultModelId: "a" };
    mount();
    expect(
        await screen.findByRole("combobox", { name: "Default model" }),
    ).toBeDisabled();
    expect(screen.getByRole("combobox", { name: "All PRs" })).toBeEnabled();
});

it("refreshes the seeded team's provider cache and replaces a cached overview after saving a scope pin", async () => {
    mockTeam = undefined;
    mockRepo = "stale";
    const queryClient = new QueryClient();
    queryClient.setQueryData(["routing-model-overrides", "team"], {
        overrides: [
            {
                scope: "repository",
                repositoryId: "stale",
                repositoryName: "acme/stale",
                model: "a",
            },
        ],
        mismatchedCount: 0,
    });
    const view = mount(false, false, {}, queryClient);
    fireEvent.click(
        screen.getByRole("combobox", { name: "Code review model override" }),
    );
    fireEvent.click(await screen.findByRole("option", { name: /Model B/ }));
    fireEvent.click(saveButton());
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(saveButton()).toBeDisabled());
    view.unmount();
    mockRepo = "global";
    mount(false, false, {}, queryClient);
    await screen.findByText(/No repository overrides/);
    expect(screen.queryByText("acme/stale")).not.toBeInTheDocument();
    expect(queryClient.getQueryData(["llm-config-status", "team"])).toEqual(
        mockStatus,
    );
    expect(
        queryClient.getQueryData(["llm-config-status", undefined]),
    ).toBeUndefined();
});

it("shows the environment fallback when risk resolution has no BYOK slot", async () => {
    mockRepo = "repo";
    // The status projector always emits riskAssessment. An unresolved slot
    // leaves its optional modelId absent in the JSON response.
    mockStatus.modelRouting.riskAssessment = { inherited: true };
    for (const model of mockStatus.models)
        model.capabilities = { structuredOutput: "none", toolCalling: "none" };
    mockStatus.reviewModels = {
        balanced: { inherited: true },
        heavy: { inherited: true },
    };
    mockStatus.env = { configured: true, model: "environment-risk-model" };
    mount(true);
    const organization = screen.getByRole("region", {
        name: "Models",
    });
    const riskModelRow = within(organization)
        .getByText("Risk assessment")
        .closest("div")!;
    expect(
        within(riskModelRow).getByText("Environment Risk Model"),
    ).toBeVisible();
    expect(
        within(riskModelRow).queryByText("Uses default model"),
    ).not.toBeInTheDocument();
});

it.each([
    [
        { error: 409 },
        "These settings changed. Reload the page before saving again.",
    ],
    [
        { error: 400, messages: ["private-provider-token-canary"] },
        "Some review settings are invalid. Check your changes before saving again.",
    ],
])(
    "explains a refused settings save without exposing upstream text: %j",
    async (result, message) => {
        save.mockResolvedValue(result);
        mount();
        await chooseReviewMode("All PRs", "Heavy");
        fireEvent.click(saveButton());
        await waitFor(() =>
            expect(mockToast).toHaveBeenCalledWith(
                expect.objectContaining({
                    description: message,
                    variant: "danger",
                }),
            ),
        );
        expect(JSON.stringify(mockToast.mock.calls)).not.toContain(
            "private-provider-token-canary",
        );
        expect(
            screen.getByRole("combobox", { name: "All PRs" }),
        ).toHaveTextContent("Heavy");
    },
);

describe("the Proof section", () => {
    it("is absent when Kody Runtime is not released to the organization", async () => {
        mount(false);
        await screen.findByRole("combobox", { name: "Default model" });
        expect(
            screen.queryByRole("region", { name: "Proof" }),
        ).not.toBeInTheDocument();
    });

    it("saves the global Proof policy from its own card", async () => {
        mockRuntimeReleased = true;
        mount(false);
        const reviewMode = screen.getByRole("region", { name: "Review mode" });
        const proof = screen.getByRole("region", { name: "Proof" });
        expect(reviewMode).not.toContainElement(proof);
        fireEvent.click(
            within(proof).getByRole("radio", { name: "When risk is found" }),
        );
        const saveButton = screen.getByRole("button", {
            name: "Save settings",
        });
        await waitFor(() => expect(saveButton).toBeEnabled());
        fireEvent.click(saveButton);
        await waitFor(() =>
            expect(save).toHaveBeenCalledWith(
                {
                    runtimeEnabled: true,
                    runtimePolicy: { mode: "risk" },
                },
                "team",
                "global",
                undefined,
            ),
        );
    });

    it("previews review, model, and Proof together with risk fallback", async () => {
        mockRuntimeReleased = true;
        mount(true, false, {
            runtimeEnabled: leaf(true),
            runtimePolicy: { mode: leaf("risk") },
        });
        const proof = screen.getByRole("region", { name: "Proof" });
        expect(
            within(proof).getByRole("radio", { name: "When risk is found" }),
        ).toHaveAttribute("aria-checked", "true");

        fireEvent.click(
            screen.getByRole("button", { name: "Preview on a PR" }),
        );
        let preview = screen.getByRole("dialog", { name: "Preview on a PR" });
        expect(preview).toHaveTextContent("Heavy");
        expect(preview).toHaveTextContent("Model B");
        expect(preview).toHaveTextContent("Runs automatically");
        fireEvent.click(
            within(preview).getByRole("combobox", { name: "Risk result" }),
        );
        fireEvent.click(
            screen.getByRole("option", { name: "Assessment unavailable" }),
        );
        expect(preview).toHaveTextContent("Automatic approval stays blocked.");
        expect(preview).toHaveTextContent("@kody runtime");

        fireEvent.click(
            within(preview).getByRole("button", { name: "Close preview" }),
        );
        fireEvent.click(
            within(proof).getByRole("combobox", {
                name: "Assessment unavailable or off",
            }),
        );
        fireEvent.click(screen.getByRole("option", { name: "Off" }));
        fireEvent.click(
            screen.getByRole("button", { name: "Preview on a PR" }),
        );
        preview = screen.getByRole("dialog", { name: "Preview on a PR" });
        expect(preview).toHaveTextContent("ProofOff");
        fireEvent.click(
            within(preview).getByRole("button", { name: "Close preview" }),
        );
        await waitFor(() =>
            expect(
                screen.getByRole("button", { name: "Save settings" }),
            ).toBeEnabled(),
        );
    });

    it("saves an explicit repository Off over an inherited On", async () => {
        mockRuntimeReleased = true;
        mockRepo = "repo-1";
        mount(false, false, { runtimeEnabled: leaf(true) });
        const proof = screen.getByRole("region", { name: "Proof" });
        expect(
            within(proof).getByRole("radio", { name: "On request" }),
        ).toHaveAttribute("aria-checked", "true");
        fireEvent.click(within(proof).getByRole("radio", { name: "Off" }));
        const saveButton = screen.getByRole("button", {
            name: "Save settings",
        });
        await waitFor(() => expect(saveButton).toBeEnabled());
        fireEvent.click(saveButton);
        await waitFor(() =>
            expect(save).toHaveBeenCalledWith(
                {
                    runtimeEnabled: false,
                    runtimePolicy: { mode: "off" },
                },
                "team",
                "repo-1",
                undefined,
            ),
        );
    });

    it("keeps repository Proof settings available without a review provider", async () => {
        mockRuntimeReleased = true;
        mockRepo = "repo-1";
        mockStatus.byok.configured = false;
        mockStatus.source = "none";
        mount(false);
        expect(
            await screen.findByRole("heading", {
                name: "Connect an AI provider to use routing",
            }),
        ).toBeInTheDocument();
        expect(
            within(
                screen.getByRole("region", { name: "Proof" }),
            ).getByRole("link", { name: /Environments/ }),
        ).toHaveAttribute("href", "/runtime/environments");
    });

    it("is scoped to the repository on a repository page", async () => {
        mockRuntimeReleased = true;
        mockRepo = "repo-1";
        mount(false);
        const proof = await screen.findByRole("region", { name: "Proof" });
        expect(
            within(proof).getByRole("link", { name: /Environments/ }),
        ).toHaveAttribute("href", "/runtime/environments");
    });

    it("is available to members with read-only access to a repository", async () => {
        mockRuntimeReleased = true;
        mockRepo = "repo-1";
        mockCanEdit = false;
        mount(false);
        await screen.findByRole("region", { name: "Review mode" });
        expect(
            within(
                screen.getByRole("region", { name: "Proof" }),
            ).getByRole("link", { name: /Environments/ }),
        ).toHaveAttribute("href", "/runtime/environments");
    });

    it("is hidden from whoever cannot read the repository settings", async () => {
        mockRuntimeReleased = true;
        mockRepo = "repo-1";
        mockCanRead = false;
        mount(false);
        await screen.findByRole("region", { name: "Review mode" });
        expect(
            screen.queryByRole("region", { name: "Proof" }),
        ).not.toBeInTheDocument();
    });

    it("is not shown on a directory page", async () => {
        mockRuntimeReleased = true;
        mockRepo = "repo-1";
        mockDirectory = "src/app";
        mount(false);
        await screen.findByRole("region", { name: "Review mode" });
        expect(
            screen.queryByRole("region", { name: "Proof" }),
        ).not.toBeInTheDocument();
    });

    it("shows the destination's primary repository policy in General", () => {
        mockRuntimeReleased = true;
        mockRepo = "repo-1";
        mockRuntimeEnvironments.mockReturnValue({
            data: [
                {
                    environmentId: "shared",
                    managed: true,
                    repositoryId: "repo-2",
                    repositoryName: "acme/shop",
                    repositories: [
                        {
                            repositoryId: "repo-1",
                            role: "member",
                            triggers: true,
                        },
                    ],
                },
                {
                    environmentId: "disabled",
                    managed: true,
                    repositoryId: "repo-3",
                    repositoryName: "acme/disabled",
                    repositories: [
                        {
                            repositoryId: "repo-1",
                            role: "member",
                            triggers: false,
                        },
                    ],
                },
            ],
        });
        mockRuntimeSettings.mockReturnValue({
            data: {
                repositories: [
                    { repositoryId: "repo-1", mode: "off" },
                    { repositoryId: "repo-2", mode: "on_request" },
                    { repositoryId: "repo-3", mode: "rules" },
                ],
            },
        });
        mount(false, true);
        expect(screen.getByText("Proof").parentElement).toHaveTextContent(
            "On request shop",
        );
        expect(screen.queryByText("disabled")).not.toBeInTheDocument();
    });

    it("shows Off in General when no environment accepts the repository's PRs", () => {
        mockRuntimeReleased = true;
        mockRepo = "repo-1";
        mount(false, true);
        expect(screen.getByText("Proof").parentElement).toHaveTextContent(
            "Off No environments enabled",
        );
    });
});

describe("Ultra review mode", () => {
    it("is offered only once the three Ultra models are set", async () => {
        mount(false);
        fireEvent.keyDown(screen.getByRole("combobox", { name: "All PRs" }), {
            key: "Enter",
        });
        expect(
            screen.getByRole("option", { name: /Ultra · set up 3 models/ }),
        ).toHaveAttribute("aria-disabled", "true");
    });

    it("outside its alpha, Ultra is not offered: no mode option, no models row, no --ultra", async () => {
        mockUltraReview = false;
        mockStatus.modelRouting.ultraModelIds = ["c", "a", "b"];
        mount(false);
        fireEvent.keyDown(screen.getByRole("combobox", { name: "All PRs" }), {
            key: "Enter",
        });
        expect(
            screen.getByRole("option", { name: "Heavy" }),
        ).toBeInTheDocument();
        expect(
            screen.queryByRole("option", { name: /Ultra/ }),
        ).not.toBeInTheDocument();
        expect(
            screen.queryByRole("combobox", { name: "Ultra Model 1" }),
        ).not.toBeInTheDocument();
        expect(screen.queryByText("--ultra")).not.toBeInTheDocument();
    });

    it("saves Ultra and names the three models it runs on", async () => {
        mockStatus.modelRouting.ultraModelIds = ["c", "a", "b"];
        mount(false);
        fireEvent.keyDown(screen.getByRole("combobox", { name: "All PRs" }), {
            key: "Enter",
        });
        fireEvent.click(screen.getByRole("option", { name: "Ultra" }));
        expect(
            screen.getByText("All PRs").closest("[role=group]"),
        ).toHaveTextContent("Uses Risk Model, Model A, Model B.");
        await waitFor(() =>
            expect(
                screen.getByRole("button", { name: "Save settings" }),
            ).toBeEnabled(),
        );
        fireEvent.click(screen.getByRole("button", { name: "Save settings" }));
        await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
        expect(save.mock.calls[0][0]).toEqual({ reviewMode: "ultra" });
    });

    it("on a plan without Ultra, a saved Ultra says reviews do not run", () => {
        mockHeavy = false;
        mockStatus.modelRouting.ultraModelIds = ["c", "a", "b"];
        mount(false, false, { reviewMode: leaf("ultra") });
        expect(
            screen.getByText(/Ultra requires Teams or Enterprise/),
        ).toHaveTextContent("Reviews in this mode do not run until then.");
    });

    it("moving the mode off Ultra while clearing the saved trio saves the mode first", async () => {
        mockStatus.modelRouting.ultraModelIds = ["c", "a", "b"];
        mockByok.routing!.ultraModelIds = ["c", "a", "b"];
        mount(false, false, { reviewMode: leaf("ultra") });
        await chooseReviewMode("All PRs", "Balanced");
        for (const n of [1, 2, 3]) {
            await chooseOrgModel(`Ultra Model ${n}`, /^None$/);
        }
        await waitFor(() => expect(saveButton()).toBeEnabled());
        fireEvent.click(saveButton());
        await waitFor(() => expect(saveModels).toHaveBeenCalledTimes(1));
        expect(save).toHaveBeenCalledTimes(1);
        // The API refuses a cleared trio while the stored mode is Ultra.
        expect(save.mock.invocationCallOrder[0]).toBeLessThan(
            saveModels.mock.invocationCallOrder[0],
        );
    });

    it("when the mode saved first and the models were refused, says the mode saved and shows the API's reason", async () => {
        mockStatus.modelRouting.ultraModelIds = ["c", "a", "b"];
        mockByok.routing!.ultraModelIds = ["c", "a", "b"];
        const reason =
            'Ultra review is the review mode in repository "api". Keep three different Ultra models, or change that mode first.';
        saveModels.mockRejectedValue({
            response: { status: 400, data: { message: reason } },
        });
        mount(false, false, { reviewMode: leaf("ultra") });
        await chooseReviewMode("All PRs", "Balanced");
        for (const n of [1, 2, 3]) {
            await chooseOrgModel(`Ultra Model ${n}`, /^None$/);
        }
        await waitFor(() => expect(saveButton()).toBeEnabled());
        fireEvent.click(saveButton());
        await waitFor(() =>
            expect(mockToast).toHaveBeenCalledWith(
                expect.objectContaining({
                    description: `Review mode saved. Models were not saved: ${reason}`,
                    variant: "danger",
                }),
            ),
        );
        expect(save).toHaveBeenCalledTimes(1);
    });

    it("when the mode saved first and the status check after the models fails, does not call the mode unsaved", async () => {
        mockStatus.modelRouting.ultraModelIds = ["c", "a", "b"];
        mockByok.routing!.ultraModelIds = ["c", "a", "b"];
        saveModels.mockImplementation(async () => {
            mockReadStatus.mockRejectedValue(new Error("status down"));
            return true;
        });
        mount(false, false, { reviewMode: leaf("ultra") });
        await chooseReviewMode("All PRs", "Balanced");
        for (const n of [1, 2, 3]) {
            await chooseOrgModel(`Ultra Model ${n}`, /^None$/);
        }
        await waitFor(() => expect(saveButton()).toBeEnabled());
        fireEvent.click(saveButton());
        await waitFor(() =>
            expect(mockToast).toHaveBeenCalledWith(
                expect.objectContaining({
                    description:
                        "Models saved. Refresh provider status to continue.",
                }),
            ),
        );
        expect(save).toHaveBeenCalledTimes(1);
    });

    it("clearing the saved trio with only the model override edited saves the models first: no mode change goes first", async () => {
        mockStatus.modelRouting.ultraModelIds = ["c", "a", "b"];
        mockByok.routing!.ultraModelIds = ["c", "a", "b"];
        // Ultra is the mode of another scope only: this one keeps Balanced.
        mount(false, false, { byokModelId: leaf("c") });
        fireEvent.click(
            screen.getByRole("combobox", {
                name: "Code review model override",
            }),
        );
        fireEvent.click(await screen.findByRole("option", { name: /Model B/ }));
        for (const n of [1, 2, 3]) {
            await chooseOrgModel(`Ultra Model ${n}`, /^None$/);
        }
        await waitFor(() => expect(saveButton()).toBeEnabled());
        fireEvent.click(saveButton());
        await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
        expect(saveModels.mock.invocationCallOrder[0]).toBeLessThan(
            save.mock.invocationCallOrder[0],
        );
    });

    it("a saved trio that is one model twice is not a trio: models save first, as without one", async () => {
        mockByok.models.push({
            id: "a2",
            credentialId: "cred",
            model: mockByok.models.find((m) => m.id === "a")!.model,
        });
        mockByok.routing!.ultraModelIds = ["c", "a", "a2"];
        mount(false, false, { reviewMode: leaf("heavy") });
        await chooseReviewMode("All PRs", "Balanced");
        for (const n of [1, 2, 3]) {
            await chooseOrgModel(`Ultra Model ${n}`, /^None$/);
        }
        await waitFor(() => expect(saveButton()).toBeEnabled());
        fireEvent.click(saveButton());
        await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
        expect(saveModels.mock.invocationCallOrder[0]).toBeLessThan(
            save.mock.invocationCallOrder[0],
        );
    });

    it("a risk route saved on Ultra shows with risk assessment off, so it can be changed", () => {
        mockStatus.modelRouting.ultraModelIds = ["c", "a", "b"];
        mount(false, false, {
            riskReviewRouting: {
                noRisk: leaf("balanced"),
                riskFound: leaf("ultra"),
            },
        });
        expect(
            screen.getByRole("combobox", { name: "Risk found" }),
        ).toBeEnabled();
        expect(
            screen.getAllByText("Runs when risk assessment is on.").length,
        ).toBe(2);
    });

    it("the General summary shows Ultra with its models", () => {
        mockStatus.modelRouting.ultraModelIds = ["c", "a", "b"];
        mount(false, true, { reviewMode: leaf("ultra") });
        expect(screen.getByText("All PRs").parentElement).toHaveTextContent(
            "Ultra Uses Risk Model, Model A, Model B.",
        );
    });
});
