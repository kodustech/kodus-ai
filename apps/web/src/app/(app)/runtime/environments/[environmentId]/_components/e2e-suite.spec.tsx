/** @jest-environment jsdom */
import "@testing-library/jest-dom";

import { suiteCatalogRequest } from "@services/runtime/api";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import type { RuntimeEnvironmentSuite } from "@services/runtime/contracts";
import {
    useEnvironmentSuite,
    useResumeSuiteSelection,
    useUpdateEnvironmentSettings,
} from "@services/runtime/queries";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";

import { EnvironmentSuiteSection } from "./e2e-suite";

jest.mock("@services/runtime/api", () => ({ suiteCatalogRequest: jest.fn(async () => ({ items: [], total: 0 })) }));
jest.mock("next/link", () => ({
    __esModule: true,
    default: ({
        href,
        children,
        ...rest
    }: {
        href: string;
        children: ReactNode;
    }) => (
        <a href={href} {...rest}>
            {children}
        </a>
    ),
}));
jest.mock("@services/runtime/queries", () => ({
    useEnvironmentSuite: jest.fn(),
    useResumeSuiteSelection: jest.fn(),
    useUpdateEnvironmentSettings: jest.fn(),
}));
jest.mock("@components/ui/toaster/use-toast", () => ({ toast: jest.fn() }));

beforeAll(() => {
    global.ResizeObserver = class {
        observe = jest.fn();
        unobserve = jest.fn();
        disconnect = jest.fn();
    };
});

const MAIN = "a41c0d3".padEnd(40, "0");
const suite = (
    over: Partial<RuntimeEnvironmentSuite> = {},
): RuntimeEnvironmentSuite => ({
    environmentId: "env-1",
    recipe: {
        runner: "playwright",
        specs: "e2e/**/*.spec.ts",
        command: "npx playwright test {specs} --reporter=junit",
        results: "results/*.xml",
        shards: 3,
        gate: "default",
        baseline: true,
    },
    lastBaseline: {
        sha: MAIN,
        specs: 24,
        passed: 22,
        failed: 2,
        finishedAt: "2026-11-24T14:02:00.000Z",
    },
    selection: { enabled: true },
    ci: { enabled: false, source: "deployment" },
    ...over,
});

const update = jest.fn();
const resume = jest.fn();
const show = (data: RuntimeEnvironmentSuite | undefined, canManage = true) => {
    (useEnvironmentSuite as jest.Mock).mockReturnValue({
        data,
        isLoading: false,
        isError: false,
    });
    return render(
        <QueryClientProvider client={new QueryClient()}><EnvironmentSuiteSection environmentId="env-1" canManage={canManage} /></QueryClientProvider>,
    );
};
beforeEach(() => {
    update.mockReset();
    resume.mockReset();
    (useUpdateEnvironmentSettings as jest.Mock).mockReturnValue({
        mutate: update,
        isPending: false,
    });
    (useResumeSuiteSelection as jest.Mock).mockReturnValue({
        mutate: resume,
        isPending: false,
    });
});

describe("Settings, e2e suite", () => {
    it("is not there when the suite could not be read", () => {
        const { container } = show(undefined);
        expect(container).toBeEmptyDOMElement();
    });

    it("guides an environment with no suite: CI inference first, then a valid block per runner, the tuning keys optional", () => {
        show(suite({ recipe: undefined }));
        const flows = screen.getByRole("region", { name: "Flows" });
        expect(within(flows).getByText(/reads your CI workflow/i)).toBeInTheDocument();
        expect(within(flows).getByLabelText("Cypress suite block")).toHaveTextContent("runner: cypress");
        fireEvent.click(within(flows).getByRole("radio", { name: "Playwright" }));
        expect(within(flows).getByLabelText("Playwright suite block")).toHaveTextContent("runner: playwright");
        fireEvent.click(within(flows).getByRole("radio", { name: "Other runner" }));
        expect(within(flows).getByLabelText("Other runner suite block")).toHaveTextContent("results: { junit");
        expect(within(flows).getByLabelText("Optional tuning keys")).toHaveTextContent("batch:");
        expect(within(flows).getByRole("link", { name: "Add it to the recipe" })).toHaveAttribute("href", "/runtime/environments/env-1#recipe");
        // No switch acts on a suite that does not exist.
        expect(screen.queryByRole("switch")).not.toBeInTheDocument();
    });

    it("shows the measured suggestions with their YAML, and the automatic sizing in the summary", () => {
        show(
            suite({
                recipe: { ...suite().recipe!, shards: undefined, source: "environment", origin: "inferred", tuning: "automatic", maxHosts: 24 },
                hints: [{ kind: "spec_cap", longestSeconds: 150, suggestedSeconds: 480 }],
            }),
        );
        const hints = screen.getByRole("list", { name: "Suggestions from measured runs" });
        expect(within(hints).getByText("Cap how long one spec may run")).toBeInTheDocument();
        expect(within(hints).getByLabelText("Suggested YAML: Cap how long one spec may run")).toHaveTextContent("spec: 480s");
        expect(screen.getByText(/automatic, up to 24 hosts/)).toBeInTheDocument();
        expect(screen.getByText(/inferred from the repository and its CI/)).toBeInTheDocument();
    });

    it("has no suggestions section when nothing was measured", () => {
        show(suite());
        expect(screen.queryByRole("list", { name: "Suggestions from measured runs" })).not.toBeInTheDocument();
    });

    it("shows what the recipe says as facts, with the way to edit it, and no control for what the recipe owns", () => {
        show(suite());
        const flows = screen.getByRole("region", { name: "Flows" });
        const recipe = within(flows).getByText("From the recipe").closest("details")!;
        for (const text of [
            "Runner",
            "Playwright",
            "e2e/**/*.spec.ts · 24 files",
            "npx playwright test {specs} --reporter=junit",
            "results/*.xml",
            "a41c0d3 · 22 passed, 2 failed",
            "Maximum hosts per run",
            "3",
            "Neutral: only a confirmed regression fails the check",
        ])
            expect(within(recipe).getByText(text)).toBeInTheDocument();
        expect(
            within(recipe).getByRole("link", {
                name: "Edit recipe",
            }),
        ).toHaveAttribute("href", "/runtime/environments/env-1#recipe");
        // The shard ceiling and the gate are the recipe's: no select, no radio.
        expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
        expect(screen.queryByRole("radio")).not.toBeInTheDocument();
        expect(
            within(recipe).getByText(/command, specs, shards, batch and gate/i),
        ).toBeInTheDocument();
    });

    it("says nothing about a pause unless the shadow check braked selection", () => {
        show(suite());
        expect(
            screen.queryByRole("region", { name: "Selection paused" }),
        ).not.toBeInTheDocument();
    });

    it("shows the pause with its reason, and Resume selection asks the Runtime once", () => {
        show(
            suite({
                selection: {
                    enabled: true,
                    brake: {
                        off: false,
                        fullPrsLeft: 8,
                        miss: { prNumber: 38, specs: ["e2e/search.spec.ts"] },
                    },
                },
            }),
        );
        const banner = screen.getByRole("region", { name: "Selection paused" });
        expect(
            within(banner).getByText(
                "Spec selection is paused for the next 8 pull requests",
            ),
        ).toBeInTheDocument();
        expect(banner).toHaveTextContent("PR #38");
        expect(banner).toHaveTextContent("e2e/search.spec.ts");
        fireEvent.click(
            within(banner).getByRole("button", { name: "Resume selection" }),
        );
        expect(resume).toHaveBeenCalledWith("env-1", expect.anything());
    });

    it("hides Resume selection from who may not manage the environment", () => {
        show(
            suite({
                selection: {
                    enabled: true,
                    brake: { off: true, fullPrsLeft: 10 },
                },
            }),
            false,
        );
        expect(
            screen.getByRole("region", { name: "Selection paused" }),
        ).toBeInTheDocument();
        expect(
            screen.queryByRole("button", { name: "Resume selection" }),
        ).not.toBeInTheDocument();
    });

    it("has the two switches the environment owns, and toggling a switch saves immediately", () => {
        show(suite({ ci: { enabled: false, source: "deployment" } }));
        const selection = screen.getByRole("switch", {
            name: "Run only the specs the change reaches",
        });
        const ci = screen.getByRole("switch", {
            name: "Run Flows automatically",
        });
        expect(selection).toBeChecked();
        expect(ci).not.toBeChecked();
        expect(
            screen.queryByRole("button", { name: "Save" }),
        ).not.toBeInTheDocument();
        fireEvent.click(selection);
        expect(update).toHaveBeenCalledWith(
            { environmentId: "env-1", suiteSelection: false },
            expect.anything(),
        );
        update.mockReset();
        fireEvent.click(ci);
        expect(update).toHaveBeenCalledWith(
            { environmentId: "env-1", suiteCi: true },
            expect.anything(),
        );
    });

    it("disables GitHub-specific options on other providers", () => {
        show(suite({ ci: { enabled: true, source: "environment", github: false } }));
        expect(screen.getByLabelText("Current commit approved on GitHub")).toBeDisabled();
        expect(screen.getByLabelText("Test the GitHub merge commit")).toBeDisabled();
        expect(screen.getByLabelText("New commits pushed")).toBeEnabled();
    });

    it("replaces a legacy approval-only selection on another provider", () => {
        show(suite({ ci: { enabled: true, source: "environment", github: false, events: ["approved"] } }));
        fireEvent.click(screen.getByLabelText("New commits pushed"));
        expect(update.mock.calls[0][0]).toEqual({ environmentId: "env-1", suiteCiEvents: ["synchronize"] });
        expect(screen.getByLabelText("Current commit approved on GitHub")).not.toBeChecked();
    });

    it("saves selected events, protects the last choice and restores a failed edit", () => {
        show(
            suite({
                ci: {
                    enabled: true,
                    source: "environment",
                    events: ["approved"],
                },
            }),
        );
        const approval = screen.getByLabelText(
            "Current commit approved on GitHub",
        );
        const push = screen.getByLabelText("New commits pushed");
        expect(approval).toBeDisabled();
        expect(push).not.toBeChecked();
        fireEvent.click(push);
        expect(update).toHaveBeenCalledWith(
            {
                environmentId: "env-1",
                suiteCiEvents: ["synchronize", "approved"],
            },
            expect.anything(),
        );
        act(() => update.mock.calls[0][1].onError(new Error("boom")));
        expect(push).not.toBeChecked();
        expect(approval).toBeDisabled();
    });

    it("applies the merge option and paths together without changing events", () => {
        show(suite({ ci: { enabled: true, source: "environment" } }));
        const apply = screen.getByRole("button", { name: "Apply paths and checkout" });
        expect(apply).toBeDisabled();
        fireEvent.click(screen.getByLabelText("Test the GitHub merge commit"));
        fireEvent.change(screen.getByLabelText(/Or enter included paths/), {
            target: { value: "src/**\nconfig.json" },
        });
        fireEvent.click(apply);
        expect(update).toHaveBeenCalledWith(
            { environmentId: "env-1", suiteCiPolicy: { merge: true, paths: ["src/**", "config.json"] } },
            expect.anything(),
        );
        act(() => update.mock.calls[0][1].onError(new Error("boom")));
        expect(apply).toBeEnabled();
    });

    it("says where the CI default comes from, and rolls back when a save fails", () => {
        show(suite({ ci: { enabled: true, source: "deployment" } }));
        expect(screen.getByText(/Default: on/i)).toBeInTheDocument();
        const ci = screen.getByRole("switch", {
            name: "Run Flows automatically",
        });
        expect(ci).toBeChecked();
        fireEvent.click(ci);
        expect(ci).not.toBeChecked();
        expect(update).toHaveBeenCalledWith(
            { environmentId: "env-1", suiteCi: false },
            expect.anything(),
        );
        act(() => update.mock.calls[0][1].onError(new Error("boom")));
        expect(ci).toBeChecked();
    });

    it("is read only for who may not manage the environment: the switches are off the table and there is no Save", () => {
        show(suite(), false);
        expect(
            screen.getByRole("switch", {
                name: "Run only the specs the change reaches",
            }),
        ).toBeDisabled();
        expect(
            screen.queryByRole("button", { name: "Save" }),
        ).not.toBeInTheDocument();
    });
});
