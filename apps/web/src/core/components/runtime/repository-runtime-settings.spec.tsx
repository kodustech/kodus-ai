/** @jest-environment jsdom */
import "@testing-library/jest-dom";

import { Action } from "@services/permissions/types";
import { usePermission } from "@services/permissions/hooks";
import type { RuntimeRepositorySettings } from "@services/runtime/contracts";
import {
    useRuntimeEnvironments,
    useRuntimeSettings,
    useUpdateEnvironmentRepository,
    useUpdateRuntimeRepositorySettings,
} from "@services/runtime/queries";
import { fireEvent, render, screen, within } from "@testing-library/react";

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

    it("keeps environment destinations available when review providers are unavailable", () => {
        (useRuntimeEnvironments as jest.Mock).mockReturnValue({
            data: environmentsWithShop,
        });
        render(
            <RuntimeRoutingSection repositoryId="repo-1" destinationsOnly />,
        );
        expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
        expect(
            screen.getByRole("switch", { name: /pull requests in api/ }),
        ).toBeEnabled();
    });

    it("lists every repository with its two selects on the global page", () => {
        render(<RuntimeRoutingSection repositoryId="global" />);

        const rows = screen.getAllByRole("row").slice(1);
        expect(rows).toHaveLength(2);
        expect(
            screen.getAllByRole("columnheader").map((h) => h.textContent),
        ).toEqual(["Repository", "Runs", "Who may ask @kody runtime"]);
        expect(within(rows[0]).getByText("acme/shop")).toHaveAttribute(
            "href",
            "/settings/code-review/repo-1/kody-runtime",
        );
        expect(
            within(rows[0]).getByRole("combobox", {
                name: "When Kody Runtime runs on acme/shop",
            }),
        ).toHaveTextContent("On request");
        expect(
            within(rows[0]).getByRole("combobox", {
                name: "Who may ask @kody runtime on acme/shop",
            }),
        ).toHaveTextContent("Anyone with write access");
    });

    it("saves a change of a row through the repository settings mutation", async () => {
        render(<RuntimeRoutingSection repositoryId="global" />);

        fireEvent.click(
            screen.getByRole("combobox", {
                name: "Who may ask @kody runtime on acme/shop",
            }),
        );
        fireEvent.click(
            await screen.findByRole("option", {
                name: "Maintainers and admins",
            }),
        );

        expect(mutate).toHaveBeenCalledWith(
            { repositoryId: "repo-1", whoCanAsk: "maintainers" },
            expect.any(Object),
        );
    });

    it("shows only the repository's own two selects on a repository page", () => {
        render(<RuntimeRoutingSection repositoryId="repo-2" />);

        expect(screen.queryByRole("table")).not.toBeInTheDocument();
        expect(
            screen.getByRole("combobox", {
                name: "When Kody Runtime runs on acme/api",
            }),
        ).toHaveTextContent("Off");
        // Off: nobody may ask, so that select waits for a mode.
        expect(
            screen.getByRole("combobox", {
                name: "Who may ask @kody runtime on acme/api",
            }),
        ).toBeDisabled();
        expect(screen.queryByText("acme/shop")).not.toBeInTheDocument();
    });

    it("saves the repository's mode through the same mutation", async () => {
        render(<RuntimeRoutingSection repositoryId="repo-1" />);

        fireEvent.click(
            screen.getByRole("combobox", {
                name: "When Kody Runtime runs on acme/shop",
            }),
        );
        fireEvent.click(await screen.findByRole("option", { name: "Off" }));

        expect(mutate).toHaveBeenCalledWith(
            { repositoryId: "repo-1", mode: "off" },
            expect.any(Object),
        );
    });

    it("disables the selects of whoever may not edit the repository", () => {
        (usePermission as jest.Mock).mockReturnValue(false);
        render(<RuntimeRoutingSection repositoryId="repo-1" />);
        expect(
            screen.getByRole("combobox", {
                name: "When Kody Runtime runs on acme/shop",
            }),
        ).toBeDisabled();
    });

    it("never shows a table of defaults when the settings cannot be read", () => {
        (useRuntimeSettings as jest.Mock).mockReturnValue({
            data: undefined,
            isLoading: false,
            isError: true,
            error: new Error("boom"),
            refetch: jest.fn(),
        });
        render(<RuntimeRoutingSection repositoryId="global" />);
        expect(screen.queryByRole("table")).not.toBeInTheDocument();
    });
});
