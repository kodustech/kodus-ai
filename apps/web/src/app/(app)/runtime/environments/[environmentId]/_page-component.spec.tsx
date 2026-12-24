/** @jest-environment jsdom */
import "@testing-library/jest-dom";

import type { ReactNode } from "react";
import type {
    EnvironmentSetup,
    RuntimeEnvironment,
} from "@services/runtime/contracts";
import { fireEvent, render, screen } from "@testing-library/react";

import { EnvironmentDetailPage } from "./_page-component";

const mockEnvironment = { data: undefined as RuntimeEnvironment | undefined };
const mockBlockers = { data: [] as unknown[] };
const mockLessons = { data: [] as unknown[] };
const mockEnvironments = { data: [] as RuntimeEnvironment[] };

jest.mock("next/link", () => ({
    __esModule: true,
    default: (props: React.ComponentProps<"a">) => <a {...props} />,
}));
jest.mock("nuqs", () => ({
    parseAsStringLiteral: () => ({ withDefault: (value: string) => value }),
    useQueryState: (_key: string, initial: string) =>
        require("react").useState(initial),
}));
jest.mock("@services/permissions/hooks", () => ({
    usePermission: () => true,
    usePermissionOnEvery: () => true,
}));
jest.mock("@services/runtime/configuration.query", () => ({
    useEnvironmentConfiguration: () => ({query: {data: {variables:[], accounts:[], inheritedVariables:[], shared:[], inheritedRoles:{}}}, mutation:{}}),
}));
jest.mock("@services/runtime/queries", () => ({
    useRuntimeEnvironment: () => ({
        isLoading: false,
        isError: false,
        data: mockEnvironment.data,
    }),
    useUpdateEnvironmentRecipe: () => ({mutate: jest.fn(), isPending: false}),
    useEnvironmentBlockers: () => ({
        isLoading: false,
        isError: false,
        data: mockBlockers.data,
    }),
    useEnvironmentLessons: () => ({ data: mockLessons.data }),
    useUpdateEnvironmentRecipe: () => ({ mutate: jest.fn(), isPending: false }),
    useProposeInferredRecipe: () => ({ mutate: jest.fn(), isPending: false }),
    useRuntimeEnvironments: () => ({ data: mockEnvironments.data }),
    useRuntimeSettings: () => ({ data: { repositories: [] } }),
    useUpdateEnvironmentRepository: () => ({
        mutate: jest.fn(),
        isPending: false,
    }),
}));
jest.mock("./_components/e2e-suite", () => ({
    EnvironmentSuiteSection: ({ environmentId }: { environmentId: string }) => (
        <section aria-label="Flows">{environmentId}</section>
    ),
}));
jest.mock("./_components/repositories", () => ({
    EnvironmentRepositories: ({
        env,
    }: {
        env: { repositories: unknown[] };
    }) => (
        <section aria-label="Repositories">
            {env.repositories.length} repositories
        </section>
    ),
}));
jest.mock("@components/runtime/environment-setup", () => ({
    SetupEnvironmentButton: () => <button type="button">Set up</button>,
    EnvironmentSetupCard: () => <p>steps</p>,
}));
jest.mock("@components/runtime/kody-attempts", () => ({
    KodyAttempts: () => null,
}));
jest.mock("@components/runtime/blocker-card", () => ({
    BlockerCard: ({ group }: { group: { signature: string } }) => (
        <p>{group.signature}</p>
    ),
}));
jest.mock("@components/runtime/simulate-on-past-prs", () => ({
    SimulateOnPastPrs: () => <p>simulate form</p>,
}));
jest.mock("./_components/lessons", () => ({
    EnvironmentLessons: () => <p>lessons list</p>,
}));
jest.mock("./_components/machine-size", () => ({
    MachineSizeSetting: () => <p>machine size form</p>,
}));
jest.mock("./_components/fork-pull-requests", () => ({
    ForkPullRequestsSetting: () => <p>forks form</p>,
}));
jest.mock("./_components/warm-pool", () => ({
    WarmPool: () => <p>warm pool form</p>,
}));
jest.mock("./_components/egress-approval", () => ({
    ApproveHostForm: () => <p>approve host form</p>,
}));
jest.mock("@components/runtime/egress-access", () => ({
    EgressApprovalsList: () => <p>approved hosts</p>,
}));
// The preview section reaches next-auth (ESM-only) through the auth provider.
jest.mock("./_components/environment-preview", () => ({
    EnvironmentPreviewSection: () => <p>preview section</p>,
}));

const at = "2026-11-10T12:00:00.000Z";
const setup = (patch: Partial<EnvironmentSetup> = {}): EnvironmentSetup => ({
    state: "active",
    steps: [],
    blockers: [],
    requestedAt: at,
    updatedAt: at,
    finishedAt: at,
    sha: "b".repeat(40),
    recipe: {
        path: ".kodus/workspace.yaml",
        sha: "c".repeat(40),
        state: "found",
    },
    ...patch,
});
const env = (patch: Partial<RuntimeEnvironment> = {}): RuntimeEnvironment => ({
    environmentId: "env-1",
    repositoryId: "r1",
    repositoryName: "acme/shop",
    state: "active",
    machineSize: null,
    forkPullRequests: "require_approval",
    pool: { size: 1, setting: null, defaultSize: 1, maxSize: 3 },
    ...patch,
});
const section = (name: string) => screen.queryByRole("region", { name });
/** A folded section of the page: its <details>, found by its title. */
const fold = (name: string) =>
    screen.queryByRole("heading", { name })?.closest("details") ?? null;

beforeAll(() => {
    if (!("ResizeObserver" in globalThis)) {
        (globalThis as { ResizeObserver?: unknown }).ResizeObserver = class {
            observe() {}
            unobserve() {}
            disconnect() {}
        };
    }
});
beforeEach(() => {
    mockBlockers.data = [];
    mockLessons.data = [];
    mockEnvironments.data = [];
    window.location.hash = "";
});

describe("Environment page", () => {
    it("a new environment shows the next step and the setup, and nothing it cannot fill yet", () => {
        mockEnvironment.data = env();
        render(<EnvironmentDetailPage environmentId="env-1" />);
        expect(section("Next step")).toBeInTheDocument();
        expect(fold("Last setup")).toHaveAttribute("id", "setup");
        // No metric cards of "—", no simulation without a setup, no empty
        // blockers or lessons panels.
        expect(screen.queryByText("Boot success (7d)")).not.toBeInTheDocument();
        expect(section("Simulate on past PRs")).not.toBeInTheDocument();
        expect(section("Blockers")).not.toBeInTheDocument();
        expect(section("What Kody learned")).not.toBeInTheDocument();
        expect(screen.getByText("machine size form")).toBeInTheDocument();
        expect(section("Variables & Secrets")).toBeInTheDocument();
    });

    it("shows only Advanced controls on the Advanced tab without duplicating Last setup or showing Machines kept ready on cloud", () => {
        mockEnvironment.data = env();
        render(<EnvironmentDetailPage environmentId="env-1" />);
        fireEvent.click(screen.getByRole("link", { name: "Advanced" }));
        expect(fold("Machines kept ready")).not.toBeInTheDocument();
        expect(screen.queryByText("warm pool form")).not.toBeInTheDocument();
        expect(fold("Last setup")?.closest(".hidden")).toBeTruthy();
    });

    it("opens Configuration for a machine size link", () => {
        window.location.hash = "#machine-size";
        mockEnvironment.data = env({ setup: setup() });
        render(<EnvironmentDetailPage environmentId="env-1" />);
        expect(screen.getByText("machine size form")).toBeInTheDocument();
    });

    it("a ready environment folds its last setup, the takeaway on the summary", () => {
        mockEnvironment.data = env({ setup: setup() });
        render(<EnvironmentDetailPage environmentId="env-1" />);
        const last = fold("Last setup")!;
        expect(last.open).toBe(false);
        expect(last.querySelector("summary")).toHaveTextContent(
            /Finished ready/,
        );
    });

    it("a setup in progress opens its steps", () => {
        mockEnvironment.data = env({
            state: "setting_up",
            // Asked for now: one past the API's 3 h is no longer on its way (isEnvironmentBusy).
            setup: setup({ state: "setting_up" as EnvironmentSetup["state"], requestedAt: new Date().toISOString() }),
        });
        render(<EnvironmentDetailPage environmentId="env-1" />);
        expect(fold("Last setup")!.open).toBe(true);
    });

    // The next step "The setup did not finish" carries the setup (action `setup`), so the header hid its button; but
    // the card showed only when blocked, busy or never set up, so with a setup record and a request past the API's 3 h
    // the page offered no way to set up again.
    it.each([
        ["a lost rebuild request", { state: "setup_requested" as const, setupRequestedAt: new Date(Date.now() - 4 * 3_600_000).toISOString(), setup: setup() }],
        ["a setup still running past the API's wait", { state: "setting_up" as const, setup: setup({ state: "setting_up" as EnvironmentSetup["state"], requestedAt: new Date(Date.now() - 4 * 3_600_000).toISOString() }) }],
    ])("%s with a setup record shows the next step with its one Set up button", (_name, patch) => {
        mockEnvironment.data = env(patch);
        render(<EnvironmentDetailPage environmentId="env-1" />);
        expect(section("Next step")).toHaveTextContent("The setup did not finish");
        expect(screen.getAllByRole("button", { name: "Set up" })).toHaveLength(1);
    });

    it("ready: the simulation, the repository's recipe and what was learned show", () => {
        mockEnvironment.data = env({ setup: setup() });
        mockLessons.data = [{ lessonId: "l1" }];
        render(<EnvironmentDetailPage environmentId="env-1" />);
        expect(screen.getByText("Environment configuration source")).toBeVisible();
        fireEvent.click(screen.getByRole("link", { name: "Advanced" }));
        expect(fold("Simulate on past PRs")).toHaveAttribute("id", "simulation");
        expect(section("What Kody learned")).toBeInTheDocument();
    });

    it("keeps Flows settings out of the Environments page (owned by /runtime/flows)", () => {
        mockEnvironment.data = env({ setup: setup() });
        render(<EnvironmentDetailPage environmentId="env-1" />);
        expect(screen.queryByRole("link", { name: "Flows" })).toBeNull();
        expect(screen.queryByRole("region", { name: "Flows" })).toBeNull();
        fireEvent.click(screen.getByRole("link", { name: "Advanced" }));
        expect(screen.queryByRole("region", { name: "Flows" })).toBeNull();
    });

    it("blocked: the blockers section stays, since the next step points at it", () => {
        mockEnvironment.data = env({
            state: "blocked",
            setup: setup({
                state: "blocked",
                blockers: [
                    { kind: "boot_timeout", signature: "s", message: "m", at },
                ],
            }),
        });
        render(<EnvironmentDetailPage environmentId="env-1" />);
        expect(section("Blockers")).toHaveAttribute("id", "blockers");
        expect(
            screen.getByRole("link", { name: /Open the blocker/ }),
        ).toHaveAttribute("href", "#blockers");
        expect(
            section("Next step")!.compareDocumentPosition(
                section("Blockers")!,
            ) & Node.DOCUMENT_POSITION_FOLLOWING,
        ).toBeTruthy();
        expect(fold("Last setup")).toBeInTheDocument();
    });

    // Behavior: a blocker the API reports as fixed is not shown as a problem with a fix button; it is listed under Resolved.
    it("ready: a blocker a later setup cleared is listed as resolved, not as an open blocker", () => {
        mockEnvironment.data = env({ state: "active" });
        mockBlockers.data = [
            {
                signature: "boot_timeout",
                kind: "resources",
                title: "The app did not become ready in time",
                count: 1,
                lastAt: at,
                state: "fixed",
                resolvedAt: at,
                fixes: [
                    {
                        id: "bump",
                        action: "bump_machine",
                        who: "dev",
                        label: "Fix the recipe",
                    },
                ],
            },
        ];
        render(<EnvironmentDetailPage environmentId="env-1" />);
        const blockers = section("Blockers")!;
        expect(blockers).toHaveTextContent("No open blocker");
        expect(blockers).toHaveTextContent("Resolved (1)");
        expect(blockers).not.toHaveTextContent("Seen fewer than 10 times");
    });

    it("lists every repository of a system in its own section", () => {
        const repo = (
            id: string,
            name: string,
            role: "primary" | "member",
        ) => ({
            repositoryId: id,
            repositoryName: name,
            fullName: name,
            alias: name.split("/")[1],
            role,
            triggers: true,
            pairBranches: false,
        });
        mockEnvironment.data = env({
            repositories: [
                repo("r1", "acme/shop", "primary"),
                repo("r2", "acme/billing", "member"),
                repo("r3", "acme/auth", "member"),
            ],
        });
        render(<EnvironmentDetailPage environmentId="env-1" />);
        expect(section("Repositories")).toHaveTextContent("3 repositories");
    });

    it("an environment known only from earlier Runs offers no setup, no settings and no simulation, and links to its repository's managed environment", () => {
        const runOnly = env({
            environmentId: "h1-pkg-shop-repo",
            managed: false,
            setup: setup(),
            machineSize: undefined,
            forkPullRequests: undefined,
            pool: undefined,
        });
        mockEnvironment.data = runOnly;
        mockEnvironments.data = [runOnly, env({ managed: true })];
        render(<EnvironmentDetailPage environmentId="h1-pkg-shop-repo" />);
        expect(
            screen.queryByRole("button", { name: "Set up" }),
        ).not.toBeInTheDocument();
        expect(fold("Settings")).toBeNull();
        expect(section("Simulate on past PRs")).not.toBeInTheDocument();
        expect(
            screen.queryByRole("region", { name: "Flows" }),
        ).not.toBeInTheDocument();
        expect(
            screen.getAllByRole("link").map((a) => a.getAttribute("href")),
        ).toContain("/runtime/environments/env-1");
    });

    it("an environment the API lists no repositories for has no Repositories section", () => {
        mockEnvironment.data = env();
        render(<EnvironmentDetailPage environmentId="env-1" />);
        expect(section("Repositories")).not.toBeInTheDocument();
    });
});
