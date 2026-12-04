/** @jest-environment jsdom */
import "@testing-library/jest-dom";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { FormProvider, useForm } from "react-hook-form";

import Approval from "./page";

const save = jest.fn();
let canEdit = true;
let github = true;
let scope = {
    repositoryId: "global",
    directoryId: undefined as string | undefined,
};
jest.mock("@services/permissions/hooks", () => ({
    usePermission: () => canEdit,
}));
jest.mock("../../../_hooks", () => ({ useCodeReviewRouteParams: () => scope }));
jest.mock("src/app/(app)/settings/_components/context", () => ({
    usePlatformConfig: () => ({}),
    useFeatureFlags: () => ({ conditionalPrApproval: true }),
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
jest.mock("src/core/providers/selected-team-context", () => ({
    useSelectedTeamId: () => ({ teamId: "team" }),
}));
jest.mock("src/core/components/system/gate-cta-link", () => ({
    useCanFollowGateLink: () => false,
}));
jest.mock("../../_components/centralized-config-readonly-alert", () => ({
    CentralizedConfigReadOnlyAlert: () => null,
}));
jest.mock("src/app/(app)/settings/code-review/_components/override", () => ({
    OverrideIndicatorForm: () => null,
}));
jest.mock(
    "src/app/(app)/settings/_components/use-code-management-platform",
    () => ({
        useHasGithubConnection: () => github,
        useApprovalLabelsUnavailable: () => false,
        useApprovalTeamsUnavailable: () => false,
    }),
);
jest.mock("@components/ui/toaster/use-toast", () => ({ toast: jest.fn() }));
jest.mock("src/core/utils/reactQuery", () => ({
    generateQueryKey: (...args: unknown[]) => args,
}));
jest.mock("@services/parameters/fetch", () => ({
    createOrUpdateCodeReviewParameter: (...args: unknown[]) => save(...args),
}));

function Host() {
    const form = useForm({
        disabled: !canEdit,
        mode: "all",
        defaultValues: {
            pullRequestApprovalActive: { value: false, level: "global" },
            approvalPolicies: { value: [], level: "global" },
            approvalSensitivePaths: { value: [], level: "global" },
            humanReviewLabelEnabled: { value: false, level: "global" },
            humanReviewLabelName: {
                value: "kody-ready-for-human-review",
                level: "global",
            },
        },
    });
    return (
        <FormProvider {...form}>
            <Approval />
        </FormProvider>
    );
}
const mount = () =>
    render(
        <QueryClientProvider client={new QueryClient()}>
            <Host />
        </QueryClientProvider>,
    );
beforeEach(() => {
    canEdit = true;
    github = true;
    save.mockReset().mockResolvedValue(true);
});
it.each([
    { repositoryId: "global" },
    { repositoryId: "repo" },
    { repositoryId: "repo", directoryId: "dir" },
])("saves the label independently at scope %j", async (current) => {
    scope = { directoryId: undefined, ...current };
    mount();
    const checkbox = await screen.findByRole("checkbox", {
        name: "Add a GitHub label",
    });
    expect(checkbox).not.toBeChecked();
    fireEvent.click(checkbox);
    const name = screen.getByLabelText("Label name");
    expect(name).toHaveValue("kody-ready-for-human-review");
    fireEvent.change(name, { target: { value: "review-ready" } });
    expect(
        screen.getByRole("switch", { name: "Automatic PR approval" }),
    ).not.toBeChecked();
    const submit = screen.getByRole("button", { name: "Save settings" });
    await waitFor(() => expect(submit).toBeEnabled());
    fireEvent.click(submit);
    await waitFor(() => expect(save).toHaveBeenCalled());
    expect(save.mock.calls[0][0]).toEqual({
        humanReviewLabelEnabled: true,
        humanReviewLabelName: "review-ready",
    });
});
it.each([
    [false, true],
    [true, false],
])(
    "disables labeling for edit permission %s and GitHub connection %s",
    async (edit, connected) => {
        canEdit = edit;
        github = connected;
        mount();
        expect(
            await screen.findByRole("checkbox", { name: "Add a GitHub label" }),
        ).toBeDisabled();
    },
);
