/** @jest-environment jsdom */
import "@testing-library/jest-dom";

import { usePermission } from "@services/permissions/hooks";
import { Action } from "@services/permissions/types";
import type { RuntimeRepositorySettings } from "@services/runtime/contracts";
import {
    useRuntimeEnvironments,
    useRuntimeSettings,
    useUpdateEnvironmentRepository,
    useUpdateRuntimeRepositorySettings,
} from "@services/runtime/queries";
import { fireEvent, render, screen } from "@testing-library/react";

import { RuntimeRoutingSection } from "./repository-runtime-settings";

jest.mock("@services/permissions/hooks", () => ({ usePermission: jest.fn() }));
jest.mock("@services/runtime/queries", () => ({
    useRuntimeSettings: jest.fn(),
    useRuntimeEnvironments: jest.fn(),
    useUpdateEnvironmentRepository: jest.fn(),
    useUpdateRuntimeRepositorySettings: jest.fn(),
}));
jest.mock("@components/ui/toaster/use-toast", () => ({ toast: jest.fn() }));

const mutate = jest.fn();
const updateEnvironment = jest.fn();
const environmentsWithShop = [
    {
        environmentId: "env-own",
        repositoryId: "repo-1",
        repositoryName: "acme/shop",
        managed: true,
    },
    {
        environmentId: "env-target",
        repositoryId: "repo-2",
        repositoryName: "acme/api",
        managed: true,
        repositories: [
            { repositoryId: "repo-1", role: "member", triggers: false },
        ],
    },
    {
        environmentId: "env-archived",
        repositoryId: "repo-1",
        repositoryName: "acme/archived",
        managed: false,
    },
];

const repositories: RuntimeRepositorySettings[] = [
    {
        repositoryId: "repo-1",
        repositoryName: "acme/shop",
        mode: "on_request",
        whoCanAsk: "writers",
    },
    {
        repositoryId: "repo-2",
        repositoryName: "acme/api",
        mode: "off",
        whoCanAsk: "maintainers",
    },
];

beforeAll(() => {
    globalThis.ResizeObserver = class {
        observe() {}
        unobserve() {}
        disconnect() {}
    };
    HTMLElement.prototype.scrollIntoView = jest.fn();
});
beforeEach(() => {
    mutate.mockReset();
    updateEnvironment.mockReset();
    (useUpdateEnvironmentRepository as jest.Mock).mockReturnValue({
        mutate: updateEnvironment,
        isPending: false,
    });
    (usePermission as jest.Mock).mockReturnValue(true);
    (useRuntimeSettings as jest.Mock).mockReturnValue({
        data: { repositories },
        isLoading: false,
        isError: false,
    });
    (useRuntimeEnvironments as jest.Mock).mockReturnValue({ data: [] });
    (useUpdateRuntimeRepositorySettings as jest.Mock).mockReturnValue({
        mutate,
        isPending: false,
    });
});

describe("the Kody Runtime section of Code Review routing", () => {
    it("routes a repository's pull requests to the chosen environment without changing its mode", () => {
        (useRuntimeEnvironments as jest.Mock).mockReturnValue({
            data: environmentsWithShop,
        });
        render(<RuntimeRoutingSection repositoryId="repo-1" />);

        expect(
            screen.getByRole("switch", { name: /pull requests in shop/ }),
        ).toBeChecked();
        expect(
            screen.queryByRole("switch", { name: /archived/ }),
        ).not.toBeInTheDocument();
        const member = screen.getByRole("switch", {
            name: /pull requests in api/,
        });
        expect(member).not.toBeChecked();
        fireEvent.click(member);
        expect(updateEnvironment).toHaveBeenCalledWith({
            environmentId: "env-target",
            repositoryId: "repo-1",
            triggers: true,
        });
        expect(mutate).not.toHaveBeenCalled();
    });

    it("shows the destinations read-only to a user without environment management access", () => {
        (useRuntimeEnvironments as jest.Mock).mockReturnValue({
            data: environmentsWithShop,
        });
        (usePermission as jest.Mock).mockImplementation(
            (action) => action !== Action.Manage,
        );
        render(<RuntimeRoutingSection repositoryId="repo-1" />);
        expect(
            screen.getByRole("switch", { name: /pull requests in api/ }),
        ).toBeDisabled();
    });

    it("separates an environment's trigger from the run policy of its primary repository", () => {
        (useRuntimeEnvironments as jest.Mock).mockReturnValue({
            data: environmentsWithShop,
        });
        render(<RuntimeRoutingSection repositoryId="repo-1" />);

        expect(screen.queryByRole("table")).not.toBeInTheDocument();
        expect(
            screen.getByText("This policy applies to PRs routed to shop."),
        ).toBeInTheDocument();
        expect(
            screen.getByRole("combobox", { name: "When it runs" }),
        ).toHaveTextContent("On request");
        expect(screen.getByRole("link", { name: "api" })).toHaveAttribute(
            "href",
            "/runtime/environments/env-target",
        );
    });

    it("uses On request when a repository has no active rules", () => {
        render(<RuntimeRoutingSection repositoryId="repo-2" />);

        expect(
            screen.getByRole("combobox", { name: "When it runs" }),
        ).toHaveTextContent("On request");
        expect(
            screen.getByRole("combobox", { name: "Who may ask @kody runtime" }),
        ).toHaveTextContent("Maintainers and admins");
        expect(
            screen.getByRole("button", { name: "Save Runtime settings" }),
        ).toBeDisabled();
        expect(screen.queryByText("acme/shop")).not.toBeInTheDocument();
    });

    it("saves only after a valid change to the run policy", async () => {
        render(<RuntimeRoutingSection repositoryId="repo-1" />);

        fireEvent.click(screen.getByRole("combobox", { name: "When it runs" }));
        fireEvent.click(await screen.findByRole("option", { name: "Rules" }));
        const save = screen.getByRole("button", {
            name: "Save Runtime settings",
        });
        expect(save).toBeDisabled();
        expect(mutate).not.toHaveBeenCalled();

        fireEvent.click(screen.getByRole("button", { name: "Add rule" }));
        fireEvent.change(
            screen.getByRole("textbox", { name: /Changed paths match/ }),
            {
                target: { value: "apps/**" },
            },
        );
        fireEvent.click(save);

        expect(mutate).toHaveBeenCalledWith(
            {
                repositoryId: "repo-1",
                mode: "rules",
                whoCanAsk: "writers",
                runOnAgentPullRequests: false,
                runOnNewPushes: false,
                rules: [
                    {
                        conditions: [
                            { field: "changed_paths", matches: "apps/**" },
                        ],
                    },
                ],
            },
            expect.any(Object),
        );
        expect(updateEnvironment).not.toHaveBeenCalled();
    });

    it("disables the selects of whoever may not edit the repository", () => {
        (usePermission as jest.Mock).mockReturnValue(false);
        render(<RuntimeRoutingSection repositoryId="repo-1" />);
        expect(
            screen.getByRole("combobox", { name: "When it runs" }),
        ).toBeDisabled();
    });

    it("never shows default policy values when the settings cannot be read", () => {
        (useRuntimeSettings as jest.Mock).mockReturnValue({
            data: undefined,
            isLoading: false,
            isError: true,
            error: new Error("boom"),
            refetch: jest.fn(),
        });
        render(<RuntimeRoutingSection repositoryId="repo-1" />);
        expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
        expect(screen.getByText(/the Runtime settings/i)).toBeInTheDocument();
    });
});
