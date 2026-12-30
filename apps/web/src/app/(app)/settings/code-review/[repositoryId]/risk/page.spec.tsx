/** @jest-environment jsdom */
import "@testing-library/jest-dom";

import { previewPrRisk } from "@services/risk-assessment/fetch";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
    act,
    fireEvent,
    render,
    screen,
    waitFor,
    within,
} from "@testing-library/react";
import { FormProvider, useForm, type UseFormReturn } from "react-hook-form";

import RiskPage from "./page";

jest.mock("@services/permissions/hooks", () => ({ usePermission: () => true }));
let mockAccess = true;
jest.mock("src/app/(app)/settings/_components/context", () => ({
    useFeatureFlags: () => ({ conditionalPrApproval: mockAccess }),
}));
jest.mock(
    "src/features/ee/subscription/_providers/subscription-context",
    () => ({
        useSubscriptionContext: () => ({
            license: {
                valid: true,
                subscriptionStatus: "active",
                planType: "teams_monthly",
            },
        }),
    }),
);
jest.mock(
    "src/app/(app)/settings/_components/use-code-management-platform",
    () => ({ useApprovalTeamsUnavailable: () => false }),
);
jest.mock("src/core/providers/selected-team-context", () => ({
    useSelectedTeamId: () => ({ teamId: "team" }),
}));
jest.mock("../../../_hooks", () => ({
    useCodeReviewRouteParams: () => ({
        repositoryId: "repo",
        directoryId: undefined,
    }),
}));
jest.mock("../../_components/centralized-config-readonly-alert", () => ({
    CentralizedConfigReadOnlyAlert: () => null,
}));
jest.mock("../../_components/override", () => ({
    OverrideIndicatorForm: () => null,
}));
jest.mock("@services/codeManagement/hooks", () => ({
    useGetSelectedRepositories: () => ({ data: [] }),
}));
jest.mock("@services/risk-assessment/fetch", () => ({
    previewPrRisk: jest.fn(),
}));
const DEFAULT_RULES = [
    {
        id: "kodus-security",
        name: "Security and permissions",
        enabled: true,
        instructions: "A change to authentication or permissions.",
    },
    {
        id: "kodus-shared-contract",
        name: "Shared contracts and public interfaces",
        enabled: true,
        instructions: "A change to what other code relies on.",
    },
];
const loadedDefaults = () => ({
    data: { criteria: DEFAULT_RULES, retiredIds: ["kodus-retired"] },
});
let mockDefaultRules: {
    data?: ReturnType<typeof loadedDefaults>["data"];
    isLoading?: boolean;
    isError?: boolean;
} = loadedDefaults();
jest.mock("@services/risk-assessment/hooks", () => ({
    useDefaultRiskCriteria: () => mockDefaultRules,
}));
jest.mock("@components/ui/toaster/use-toast", () => ({ toast: jest.fn() }));
const saveSettings = jest.fn();
jest.mock("../../_hooks/use-code-review-settings-mutation", () => ({
    useCodeReviewSettingsMutation: () => ({ saveSettings }),
}));

type RiskTestForm = {
    riskAssessmentActive: { value: boolean; level: string };
    riskCriteria: {
        value: import("@services/risk-assessment/types").RiskCriterion[];
        level: string;
    };
    pullRequestApprovalActive: { value: boolean; level: string };
};
let currentForm: UseFormReturn<RiskTestForm>;
function setup(
    active = true,
    criteria: RiskTestForm["riskCriteria"]["value"] = [],
) {
    const queryClient = new QueryClient({
        defaultOptions: {
            queries: { retry: false },
            mutations: { retry: false },
        },
    });
    function Host() {
        const form = useForm<RiskTestForm>({
            defaultValues: {
                riskAssessmentActive: { value: active, level: "global" },
                riskCriteria: { value: criteria, level: "global" },
                pullRequestApprovalActive: { value: false, level: "global" },
            },
        });
        currentForm = form;
        return (
            <QueryClientProvider client={queryClient}>
                <FormProvider {...form}>
                    <RiskPage />
                    <span data-testid="form-state">
                        {form.formState.isDirty ? "dirty" : "clean"}
                    </span>
                </FormProvider>
            </QueryClientProvider>
        );
    }
    return render(<Host />);
}

beforeEach(() => {
    jest.resetAllMocks();
    mockAccess = true;
    mockDefaultRules = loadedDefaults();
    saveSettings.mockResolvedValue(undefined);
});

it.each([1, 2])(
    "preserves criterion deletion across refetch with %i saved criteria",
    async (count) => {
        const criteria = ["Access control", "Customer data"]
            .slice(-count)
            .map((name, index) => ({
                id: `criterion-${index}`,
                name,
                instructions: `Check ${name}.`,
                enabled: true,
            }));
        setup(true, criteria);
        const snapshot = JSON.parse(JSON.stringify(currentForm.getValues()));

        fireEvent.click(
            screen.getByRole("button", { name: "Delete Customer data" }),
        );
        expect(
            screen.queryByRole("heading", { name: "Customer data" }),
        ).toBeNull();
        expect(screen.getByTestId("form-state")).toHaveTextContent("dirty");

        act(() =>
            currentForm.reset(snapshot, {
                keepDirtyValues: true,
                keepDirty: true,
                keepErrors: true,
                keepTouched: true,
            }),
        );
        expect(
            screen.queryByRole("heading", { name: "Customer data" }),
        ).toBeNull();
        const remaining = criteria.slice(0, -1);
        expect(currentForm.getValues("riskCriteria.value")).toEqual(remaining);
        await waitFor(() =>
            expect(
                screen.getByRole("button", { name: "Save settings" }),
            ).toBeEnabled(),
        );
        fireEvent.click(screen.getByRole("button", { name: "Save settings" }));
        await waitFor(() => expect(saveSettings).toHaveBeenCalled());
        const [data, options] = saveSettings.mock.calls[0];
        expect(options.prepare(data).codeReviewConfig.riskCriteria).toEqual(
            remaining,
        );
    },
);

it("always allows turning a saved assessment off after access is removed", async () => {
    mockAccess = false;
    setup(true);
    const toggle = screen.getByRole("switch", { name: "Risk assessment" });
    expect(toggle).toBeEnabled();
    fireEvent.click(toggle);
    expect(currentForm.getValues("riskAssessmentActive.value")).toBe(false);
    expect(toggle).toBeDisabled();
    await waitFor(() =>
        expect(
            screen.getByRole("button", { name: "Save settings" }),
        ).toBeEnabled(),
    );
});

it("allows risk with approval off and changes only the independent toggle", async () => {
    setup(false);
    fireEvent.click(screen.getByRole("switch", { name: "Risk assessment" }));
    expect(currentForm.getValues("riskAssessmentActive.value")).toBe(true);
    expect(currentForm.getValues("pullRequestApprovalActive.value")).toBe(
        false,
    );
    expect(screen.queryByText(/medium|low|high/i)).toBeNull();
    await waitFor(() =>
        expect(
            screen.getByRole("button", { name: "Save settings" }),
        ).toBeEnabled(),
    );
});

it("lists Kodus's rules on before any team setting and saves only risk configuration", async () => {
    setup();
    const list = screen.getByRole("list", { name: "Risk rules" });
    for (const rule of DEFAULT_RULES) {
        expect(
            within(list).getByRole("heading", { name: rule.name }),
        ).toBeInTheDocument();
        expect(
            within(list).getByRole("switch", { name: `Enable ${rule.name}` }),
        ).toBeChecked();
    }
    expect(within(list).queryByRole("button", { name: /^Delete / })).toBeNull();
    fireEvent.click(screen.getByRole("switch", { name: "Risk assessment" }));
    await waitFor(() =>
        expect(
            screen.getByRole("button", { name: "Save settings" }),
        ).toBeEnabled(),
    );
    fireEvent.click(screen.getByRole("button", { name: "Save settings" }));
    await waitFor(() => expect(saveSettings).toHaveBeenCalled());
    const [data, options] = saveSettings.mock.calls[0];
    expect(options.prepare(data).codeReviewConfig).toEqual({
        riskAssessmentActive: false,
        riskCriteria: [],
    });
});

it("adds team guidance through the dialog without changing approval", async () => {
    setup();
    fireEvent.click(screen.getByRole("button", { name: "Add rule" }));
    fireEvent.change(screen.getByLabelText("Name"), {
        target: { value: "Access control" },
    });
    fireEvent.change(screen.getByLabelText("What should Kody consider?"), {
        target: { value: "Check tenant isolation." },
    });
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    expect(
        await screen.findByRole("heading", { name: "Access control" }),
    ).toBeInTheDocument();
    expect(currentForm.getValues("riskCriteria.value")).toEqual([
        expect.objectContaining({ name: "Access control", enabled: true }),
    ]);
    expect(currentForm.getValues("pullRequestApprovalActive.value")).toBe(
        false,
    );
});

it("previews real service results in the side panel without saving or publishing", async () => {
    jest.mocked(previewPrRisk).mockResolvedValue({
        assessment: {
            status: "assessed",
            riskIdentified: true,
            reason: "Tenant isolation can change.",
        },
        files: [],
    });
    setup();
    fireEvent.click(screen.getByRole("button", { name: "Preview on a PR" }));
    expect(
        screen.getByRole("dialog", { name: "Preview on a PR" }),
    ).toHaveAttribute("data-slot", "sheet-content");
    fireEvent.change(screen.getByLabelText("PR number"), {
        target: { value: "17" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Preview risk" }));
    expect(
        await screen.findByRole("heading", { name: "Risk found" }),
    ).toBeInTheDocument();
    expect(previewPrRisk).toHaveBeenCalledWith(
        { teamId: "team", repositoryId: "repo", prNumber: 17, criteria: [] },
        expect.anything(),
    );
    expect(saveSettings).not.toHaveBeenCalled();
});

it("edits and validates both file filters in one sheet and discards its draft on Cancel", () => {
    setup();
    fireEvent.click(screen.getByRole("button", { name: "Add rule" }));
    const editor = screen.getByRole("dialog", { name: "Add rule" });
    expect(editor).toHaveAttribute("data-slot", "sheet-content");
    for (const name of ["Included files", "Excluded files"]) {
        const section = within(editor).getByRole("region", { name });
        fireEvent.click(
            within(section).getByRole("button", {
                name: `Edit ${name.toLowerCase()}`,
            }),
        );
        const pattern = within(section).getByRole("textbox", {
            name: "Add or search file patterns",
        });
        fireEvent.change(pattern, { target: { value: "src/**" } });
        fireEvent.keyDown(pattern, { key: "Enter" });
        fireEvent.change(
            within(section).getByRole("textbox", { name: "Test a file" }),
            { target: { value: "src/auth.ts" } },
        );
        expect(within(section).getByText(/Matched by/)).toHaveTextContent(
            "src/**",
        );
    }
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    expect(currentForm.getValues("riskCriteria.value")).toEqual([]);
    fireEvent.click(within(editor).getByRole("button", { name: "Cancel" }));
    expect(currentForm.getValues("riskCriteria.value")).toEqual([]);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Add rule" }));
    const reopened = screen.getByRole("dialog");
    for (const input of within(reopened).getAllByRole("textbox"))
        expect(input).toHaveValue("");
    expect(within(reopened).queryByText("src/**")).not.toBeInTheDocument();
});

it("stores a Kodus rule the team turns off as its id alone, and drops it when turned back on", async () => {
    setup();
    const toggle = screen.getByRole("switch", {
        name: "Enable Shared contracts and public interfaces",
    });
    fireEvent.click(toggle);
    expect(currentForm.getValues("riskCriteria.value")).toEqual([
        { id: "kodus-shared-contract", enabled: false },
    ]);
    expect(toggle).not.toBeChecked();
    await waitFor(() =>
        expect(
            screen.getByRole("button", { name: "Save settings" }),
        ).toBeEnabled(),
    );
    fireEvent.click(screen.getByRole("button", { name: "Save settings" }));
    await waitFor(() => expect(saveSettings).toHaveBeenCalled());
    const [data, options] = saveSettings.mock.calls[0];
    expect(options.prepare(data).codeReviewConfig.riskCriteria).toEqual([
        { id: "kodus-shared-contract", enabled: false },
    ]);
    fireEvent.click(toggle);
    expect(currentForm.getValues("riskCriteria.value")).toEqual([]);
});

it("keeps only what the team changed in an edited Kodus rule, and Reset restores Kodus's version", () => {
    setup();
    fireEvent.click(
        screen.getByRole("button", { name: "Edit Security and permissions" }),
    );
    const editor = screen.getByRole("dialog", { name: "Edit rule" });
    expect(within(editor).getByLabelText("Name")).toHaveValue(
        "Security and permissions",
    );
    fireEvent.change(
        within(editor).getByLabelText("What should Kody consider?"),
        {
            target: { value: "Only the billing permissions matter." },
        },
    );
    fireEvent.click(within(editor).getByRole("button", { name: "Apply" }));
    expect(currentForm.getValues("riskCriteria.value")).toEqual([
        {
            id: "kodus-security",
            enabled: true,
            instructions: "Only the billing permissions matter.",
        },
    ]);
    expect(screen.getByText("Kodus · edited")).toBeInTheDocument();
    fireEvent.click(
        screen.getByRole("button", { name: "Reset Security and permissions" }),
    );
    expect(currentForm.getValues("riskCriteria.value")).toEqual([]);
    expect(
        screen.getByText("A change to authentication or permissions."),
    ).toBeInTheDocument();
});

it("does not list an override of a rule Kodus stopped shipping, which the assessment drops", () => {
    setup(true, [
        {
            id: "kodus-retired",
            name: "Old rule",
            enabled: true,
            instructions: "Stale wording.",
        },
    ]);
    expect(screen.queryByRole("heading", { name: "Old rule" })).toBeNull();
    expect(
        within(screen.getByRole("list", { name: "Risk rules" })).getAllByRole(
            "heading",
        ),
    ).toHaveLength(DEFAULT_RULES.length);
});

it.each<[string, typeof mockDefaultRules]>([
    ["could not be loaded", { isError: true }],
    ["are still loading", { isLoading: true }],
])("keeps the list read-only while Kodus's rules %s", (_, defaultRules) => {
    mockDefaultRules = defaultRules;
    setup(true, [
        {
            id: "kodus-security",
            name: "Our security",
            enabled: true,
            instructions: "Only billing auth.",
        },
        {
            id: "tenant",
            name: "Tenant isolation",
            enabled: true,
            instructions: "Data must not cross tenants.",
        },
    ]);
    const list = screen.getByRole("list", { name: "Risk rules" });
    for (const control of [
        ...within(list).getAllByRole("switch"),
        ...within(list).getAllByRole("button"),
    ])
        expect(control).toBeDisabled();
    expect(screen.getByRole("button", { name: "Add rule" })).toBeDisabled();
    if (defaultRules.isError)
        expect(
            screen.getByText(/Could not load Kodus’s rules/),
        ).toBeInTheDocument();
});

it("at 50 stored entries, locks only the Kodus rules a change would add an entry for", () => {
    setup(true, [
        { id: "kodus-security", enabled: false },
        ...Array.from({ length: 49 }, (_, index) => ({
            id: `team-${index}`,
            name: `Team rule ${index}`,
            enabled: true,
            instructions: "Check it.",
        })),
    ]);
    expect(
        screen.getByText(
            "The settings keep up to 50 entries, counting your rules and the Kodus rules you changed.",
        ),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Add rule" })).toBeDisabled();
    const controls = (rule: string) => [
        screen.getByRole("switch", { name: `Enable ${rule}` }),
        screen.getByRole("button", { name: `Edit ${rule}` }),
    ];
    for (const control of controls("Shared contracts and public interfaces"))
        expect(control).toBeDisabled();
    // Already stored, so changing them replaces their entry in place.
    for (const control of [
        ...controls("Security and permissions"),
        ...controls("Team rule 0"),
    ])
        expect(control).toBeEnabled();
});
