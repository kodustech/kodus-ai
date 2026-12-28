/** @jest-environment jsdom */
import "@testing-library/jest-dom";

import { useState } from "react";
import { toast } from "@components/ui/toaster/use-toast";
import { TooltipProvider } from "@components/ui/tooltip";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
    act,
    fireEvent,
    render,
    screen,
    waitFor,
} from "@testing-library/react";
import { FormProvider, useForm } from "react-hook-form";

import { EnableCommittableSuggestions } from "../general/_components/enable-committable-suggestions";
import Approval from "./page";

jest.mock("@services/setup/hooks", () => ({
    useSuspenseGetConnections: () => [],
}));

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
jest.mock("../../../_hooks", () => ({
    useCodeReviewRouteParams: () => scope,
    useCurrentConfigLevel: () =>
        scope.directoryId
            ? "directory"
            : scope.repositoryId === "global"
              ? "global"
              : "repository",
}));
jest.mock("src/app/(app)/settings/_components/context", () => ({
    usePlatformConfig: () => ({}),
    useCodeReviewConfig: () => ({
        humanReviewLabelEnabled: { value: false, level: "global" },
    }),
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

function Host({ general = false }: { general?: boolean }) {
    const [onGeneral, setOnGeneral] = useState(general);
    const form = useForm({
        disabled: !canEdit,
        mode: "all",
        defaultValues: {
            enableCommittableSuggestions: { value: true, level: "global" },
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
        <TooltipProvider>
            <FormProvider {...form}>
                {onGeneral ? (
                    <>
                        <EnableCommittableSuggestions />
                        <button onClick={() => setOnGeneral(false)}>
                            Approval tab
                        </button>
                    </>
                ) : (
                    <Approval />
                )}
            </FormProvider>
        </TooltipProvider>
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
    expect(save.mock.calls[0].slice(1)).toEqual([
        "team",
        scope.repositoryId,
        scope.directoryId,
    ]);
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

it("explains an invalid label and permits saving once corrected", async () => {
    mount();
    fireEvent.click(
        await screen.findByRole("checkbox", { name: "Add a GitHub label" }),
    );
    const input = screen.getByLabelText("Label name");
    fireEvent.change(input, { target: { value: " leading" } });
    expect(await screen.findByRole("alert")).toHaveTextContent(
        "without leading or trailing spaces",
    );
    expect(
        screen.getByRole("button", { name: "Save settings" }),
    ).toBeDisabled();
    fireEvent.change(input, { target: { value: "ready" } });
    await waitFor(() =>
        expect(
            screen.getByRole("button", { name: "Save settings" }),
        ).toBeEnabled(),
    );
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
});

it("preserves a newer edit when an earlier save finishes", async () => {
    let finishSave!: (value: boolean) => void;
    save.mockImplementationOnce(
        () =>
            new Promise<boolean>((resolve) => {
                finishSave = resolve;
            }),
    );
    jest.mocked(toast).mockClear();
    mount();
    fireEvent.click(
        await screen.findByRole("checkbox", { name: "Add a GitHub label" }),
    );
    const input = screen.getByLabelText("Label name");
    fireEvent.change(input, { target: { value: "first" } });
    const submit = screen.getByRole("button", { name: "Save settings" });
    await waitFor(() => expect(submit).toBeEnabled());
    fireEvent.click(submit);
    await waitFor(() => expect(save).toHaveBeenCalled());
    fireEvent.change(input, { target: { value: "second" } });
    await act(async () => {
        finishSave(true);
    });
    expect(input).toHaveValue("second");
    expect(submit).toBeEnabled();
    expect(toast).not.toHaveBeenCalled();
});

it("saves automatic approval after hiding an invalid unsaved label name", async () => {
    mount();
    const toggle = await screen.findByRole("checkbox", {
        name: "Add a GitHub label",
    });
    fireEvent.click(toggle);
    fireEvent.change(screen.getByLabelText("Label name"), {
        target: { value: " invalid" },
    });
    expect(await screen.findByRole("alert")).toBeVisible();
    fireEvent.click(toggle);
    fireEvent.click(
        screen.getByRole("switch", { name: "Automatic PR approval" }),
    );
    const submit = screen.getByRole("button", { name: "Save settings" });
    await waitFor(() => expect(submit).toBeEnabled());
    fireEvent.click(submit);
    await waitFor(() => expect(save).toHaveBeenCalled());
    expect(save.mock.calls[0][0]).toEqual({ pullRequestApprovalActive: true });
});

it("accepts a non-GitHub save after visiting General with a disabled registered field", async () => {
    github = false;
    jest.mocked(toast).mockClear();
    render(
        <QueryClientProvider client={new QueryClient()}>
            <Host general />
        </QueryClientProvider>,
    );
    expect(screen.getByRole("switch")).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Approval tab" }));
    fireEvent.click(
        await screen.findByRole("switch", { name: "Automatic PR approval" }),
    );
    const button = screen.getByRole("button", { name: "Save settings" });
    await waitFor(() => expect(button).toBeEnabled());
    fireEvent.click(button);
    await waitFor(() =>
        expect(toast).toHaveBeenCalledWith({
            description: "Settings saved",
            variant: "success",
        }),
    );
    expect(save.mock.calls[0][0]).toEqual({ pullRequestApprovalActive: true });
    expect(
        screen.getByRole("switch", { name: "Automatic PR approval" }),
    ).toBeChecked();
});

it.each([undefined, "dir"])(
    "drops the invalid hidden label after reverting to inherited settings at scope %s",
    async (directoryId) => {
        scope = { repositoryId: "repo", directoryId };
        const view = mount();
        fireEvent.click(
            await screen.findByRole("checkbox", { name: "Add a GitHub label" }),
        );
        fireEvent.change(screen.getByLabelText("Label name"), {
            target: { value: " invalid" },
        });
        expect(await screen.findByRole("alert")).toBeVisible();
        const undo = view.container.querySelector("svg.lucide-undo-2");
        expect(undo).not.toBeNull();
        fireEvent.click(undo!);
        fireEvent.click(
            screen.getByRole("switch", { name: "Automatic PR approval" }),
        );
        const submit = screen.getByRole("button", { name: "Save settings" });
        await waitFor(() => expect(submit).toBeEnabled());
        fireEvent.click(submit);
        await waitFor(() => expect(save).toHaveBeenCalled());
        expect(save.mock.calls[0][0]).not.toHaveProperty(
            "humanReviewLabelName",
        );
        expect(save.mock.calls[0].slice(1)).toEqual([
            "team",
            "repo",
            directoryId,
        ]);
    },
);
