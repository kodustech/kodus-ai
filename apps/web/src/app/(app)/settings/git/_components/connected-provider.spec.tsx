/** @jest-environment jsdom */
import "@testing-library/jest-dom";

import { updateConnection } from "@services/codeManagement/fetch";
import { fireEvent, render, screen } from "@testing-library/react";
import { AuthMode } from "src/core/types";

import { GitConnectedProvider } from "./connected-provider";
import { packRepositories } from "./repository-index";
import { GitRepositoriesTable } from "./table";

const mockRefresh = jest.fn();

jest.mock("next/navigation", () => ({
    useRouter: () => ({
        push: jest.fn(),
        refresh: mockRefresh,
    }),
}));

jest.mock("src/core/providers/selected-team-context", () => ({
    useSelectedTeamId: () => ({ teamId: "team-1" }),
}));

jest.mock("@services/permissions/hooks", () => ({
    usePermission: () => true,
}));

jest.mock("@services/codeManagement/fetch", () => ({
    updateConnection: jest.fn().mockResolvedValue({}),
}));

jest.mock("@components/ui/magic-modal", () => ({
    magicModal: {
        show: jest.fn(),
        hide: jest.fn(),
    },
}));

jest.mock("@components/ui/toaster/use-toast", () => ({
    toast: jest.fn(),
}));

jest.mock("src/core/utils/revalidate-server-side", () => ({
    revalidateServerSidePath: jest.fn().mockResolvedValue(undefined),
}));

jest.mock("@hooks/use-invalidate-queries", () => ({
    useReactQueryInvalidateQueries: () => ({
        generateQueryKey: jest.fn().mockReturnValue(["key"]),
        resetQueries: jest.fn().mockResolvedValue(undefined),
        invalidateQueries: jest.fn().mockResolvedValue(undefined),
    }),
}));

const makeConnection = (overrides: Record<string, unknown> = {}) =>
    ({
        connectionId: "conn-1",
        connectionName: null,
        platformName: "GITHUB",
        category: "CODE_MANAGEMENT",
        hasConnection: true,
        reviewEnabled: true,
        config: { authMode: AuthMode.OAUTH },
        ...overrides,
    }) as any;

const makeRepo = (index: number) =>
    ({
        id: `repo-${index}`,
        name: `service-${index}`,
        organizationName: "kodustech",
        connectionId: "conn-1",
    }) as any;

describe("GitConnectedProvider and GitRepositoriesTable", () => {
    beforeEach(() => {
        jest.clearAllMocks();
    });

    it("renders a unified connection card without red pill action buttons or duplicate repository CTAs", () => {
        const connections = [
            makeConnection({ connectionId: "conn-1" }),
            makeConnection({ connectionId: "conn-2" }),
        ];

        render(
            <GitConnectedProvider
                connection={connections[0]}
                connections={connections}
                repositoryCount={1}
                showConnectionActions>
                <GitRepositoriesTable
                    platformName="GITHUB"
                    repositories={[makeRepo(1)]}
                />
            </GitConnectedProvider>,
        );

        expect(screen.getByText("GitHub 1")).toBeInTheDocument();
        expect(screen.getByText("1 repository")).toBeInTheDocument();
        expect(screen.getAllByText("Add repository")).toHaveLength(1);
        expect(screen.queryByRole("switch")).not.toBeInTheDocument();
        expect(
            screen.queryByRole("button", { name: /^repositories$/i }),
        ).not.toBeInTheDocument();
        expect(
            screen.queryByRole("button", { name: /^rename$/i }),
        ).not.toBeInTheDocument();
        expect(
            screen.queryByRole("button", { name: /^access$/i }),
        ).not.toBeInTheDocument();
        expect(
            screen.queryByRole("button", { name: /^reset$/i }),
        ).not.toBeInTheDocument();
        expect(
            screen.getByRole("button", { name: /actions for github 1/i }),
        ).toBeInTheDocument();
        expect(screen.getByText("service-1")).toBeInTheDocument();
        // Fewer than 5 repositories should not show redundant search input.
        expect(
            screen.queryByPlaceholderText("Find repository"),
        ).not.toBeInTheDocument();
    });

    it("surfaces a paused indicator only when a connection already has reviews disabled", () => {
        const connection = makeConnection({
            connectionId: "conn-1",
            connectionName: "Core",
            reviewEnabled: false,
        });

        render(
            <GitConnectedProvider
                connection={connection}
                connections={[connection]}
                repositoryCount={2}
                showConnectionActions>
                <GitRepositoriesTable
                    platformName="GITHUB"
                    repositories={[makeRepo(1), makeRepo(2)]}
                />
            </GitConnectedProvider>,
        );

        expect(screen.getByText("Core")).toBeInTheDocument();
        expect(screen.getByText("GitHub")).toBeInTheDocument();
        expect(screen.getByText("2 repositories")).toBeInTheDocument();
        expect(screen.getByText("Reviews paused")).toBeInTheDocument();
        expect(screen.queryByRole("switch")).not.toBeInTheDocument();
        expect(updateConnection).not.toHaveBeenCalled();
    });

    it("hides Add repository when reviewing all repositories automatically", () => {
        const connection = makeConnection({ connectionId: "conn-1" });

        render(
            <GitConnectedProvider
                connection={connection}
                repositoryCount={1}
                reviewsAllRepositories>
                <GitRepositoriesTable
                    platformName="GITHUB"
                    repositories={[makeRepo(1)]}
                    reviewsAllRepositories
                />
            </GitConnectedProvider>,
        );

        expect(screen.queryByText("Add repository")).not.toBeInTheDocument();
        expect(screen.queryByRole("switch")).not.toBeInTheDocument();
    });

    it("renders Review every repository inside each connection card", () => {
        const connection = makeConnection({ connectionId: "conn-2" });

        render(
            <GitConnectedProvider
                connection={connection}
                repositoryIndex={packRepositories([makeRepo(1)])}
                initialRepositorySelection={{
                    mode: "manual",
                    includeForksAndMirrors: false,
                    sync: null,
                }}
                showConnectionActions
            />,
        );

        expect(screen.getByText("Review every repository")).toBeInTheDocument();
        expect(
            screen.getByText(
                "Review every repository this GitHub connection can see, including ones created later. Archived repositories are skipped, along with forks and mirrors and repositories already assigned to another connection.",
            ),
        ).toBeInTheDocument();
        const toggle = screen.getByRole("switch", {
            name: "Review every repository",
        });
        expect(toggle).not.toBeChecked();
        expect(screen.getByText("Add repository")).toBeInTheDocument();
    });

    it("disables the Review every repository switch when selection state could not be loaded", () => {
        const connection = makeConnection({ connectionId: "conn-2" });

        render(
            <GitConnectedProvider
                connection={connection}
                repositoryIndex={packRepositories([makeRepo(1)])}
                initialRepositorySelection={{
                    mode: "manual",
                    includeForksAndMirrors: false,
                    sync: null,
                }}
                repositorySelectionUnavailable
                showConnectionActions
            />,
        );

        expect(
            screen.getByText(
                "Could not load automatic repository sync settings. Reload the page to try again.",
            ),
        ).toBeInTheDocument();
        expect(
            screen.getByRole("switch", { name: "Review every repository" }),
        ).toBeDisabled();
    });

    it("shows inline repository search once a connection has 5 or more repositories and trims whitespace consistently", () => {
        const repos = [1, 2, 3, 4, 5].map(makeRepo);

        render(
            <GitRepositoriesTable platformName="GITHUB" repositories={repos} />,
        );

        const searchInput = screen.getByPlaceholderText("Find repository");
        expect(searchInput).toBeInTheDocument();

        fireEvent.change(searchInput, { target: { value: "  service-3  " } });

        expect(screen.getByText("1 of 5")).toBeInTheDocument();
        expect(screen.getByText("service-3")).toBeInTheDocument();
        expect(screen.queryByText("service-1")).not.toBeInTheDocument();
    });

    it("can clear a search after deleting the fifth repository", () => {
        const repos = Array.from({ length: 5 }, (_, i) => makeRepo(i + 1));
        const view = render(
            <GitRepositoriesTable platformName="GITHUB" repositories={repos} />,
        );
        const search = () => screen.getByPlaceholderText("Find repository");
        fireEvent.change(search(), { target: { value: "service-5" } });
        view.rerender(
            <GitRepositoriesTable
                platformName="GITHUB"
                repositories={repos.slice(0, 4)}
            />,
        );
        expect(search()).toHaveValue("service-5");
        fireEvent.change(search(), { target: { value: "" } });
        for (const repo of repos.slice(0, 4))
            expect(screen.getByText(repo.name)).toBeVisible();
        expect(screen.queryByPlaceholderText("Find repository")).toBeNull();
    });
    it("goes back from the displayed page after removing the last row", () => {
        const repos = Array.from({ length: 51 }, (_, i) => makeRepo(i + 1));
        const view = render(
            <GitRepositoriesTable platformName="GITHUB" repositories={repos} />,
        );
        fireEvent.click(screen.getByText("Next"));
        fireEvent.click(screen.getByText("Next"));
        expect(screen.getByText("Page 3 of 3 · 51 rows")).toBeInTheDocument();
        view.rerender(
            <GitRepositoriesTable
                platformName="GITHUB"
                repositories={repos.slice(0, 50)}
            />,
        );
        expect(screen.getByText("Page 2 of 2 · 50 rows")).toBeInTheDocument();
        fireEvent.click(screen.getByText("Prev"));
        expect(screen.getByText("Page 1 of 2 · 50 rows")).toBeInTheDocument();
    });

    it("sorts and searches the entire selection from a later page", () => {
        const repos = Array.from({ length: 5000 }, (_, i) => makeRepo(i + 1));
        render(
            <GitRepositoriesTable platformName="GITHUB" repositories={repos} />,
        );
        expect(
            screen.getByText("Page 1 of 200 · 5000 rows"),
        ).toBeInTheDocument();
        fireEvent.click(screen.getByText("Next"));
        expect(screen.getByText("service-26")).toBeInTheDocument();
        fireEvent.click(screen.getByText("Name"));
        fireEvent.click(screen.getByText("Name"));
        expect(screen.getByText("service-5000")).toBeInTheDocument();
        fireEvent.change(screen.getByPlaceholderText("Find repository"), {
            target: { value: " KODUSTECH/service-2793 " },
        });
        expect(screen.getByText("service-2793")).toBeInTheDocument();
        expect(screen.getByText("1 of 5000")).toBeInTheDocument();
    });
});
