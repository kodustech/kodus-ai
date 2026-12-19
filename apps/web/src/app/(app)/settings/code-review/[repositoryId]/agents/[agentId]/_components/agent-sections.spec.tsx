/** @jest-environment jsdom */
import "@testing-library/jest-dom";

import type { CustomAgent } from "@services/custom-agents/types";
import { getBYOK } from "@services/organizationParameters/fetch";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

import {
    CommentsAndModel,
    FilesAndKnowledge,
    InstructionsCard,
} from "./agent-sections";

// The knowledge card lists other repositories through the resolve endpoint.
jest.mock("@services/custom-agents/hooks", () => ({
    useResolveCustomAgent: () => ({
        isLoading: false,
        isFetching: false,
        data: undefined,
    }),
}));

jest.mock("@services/organizationParameters/fetch", () => ({
    getBYOK: jest.fn(),
}));

jest.mock("next/link", () => ({
    __esModule: true,
    default: ({ children, href, ...rest }: any) => (
        <a href={typeof href === "string" ? href : ""} {...rest}>
            {children}
        </a>
    ),
}));

const agent: CustomAgent = {
    id: "ledger",
    name: "Ledger reviewer",
    enabled: false,
    instructions: "Every posting must balance.",
    scope: {},
    tools: {},
    presentation: {
        tag: { color: "#6366f1" },
        format: "inline",
        suggestedFix: "when-confident",
    },
};

describe("InstructionsCard", () => {
    it("defaults existing agents to every pull request and saves only the new run mode", () => {
        const change = jest.fn();
        render(<InstructionsCard agent={agent} canEdit onChange={change} />);
        expect(
            screen.getByRole("radio", { name: /^Every pull request/ }),
        ).toHaveAttribute("aria-checked", "true");
        fireEvent.click(
            screen.getByRole("radio", { name: /^When risk is found/ }),
        );
        expect(change.mock.calls[0][0](agent)).toEqual({
            ...agent,
            runWhen: "risk-found",
        });
    });

    it("keeps the run mode read-only for inherited settings", () => {
        render(
            <InstructionsCard
                agent={{ ...agent, runWhen: "risk-found" }}
                canEdit={false}
                onChange={jest.fn()}
            />,
        );
        expect(
            screen.getByRole("radio", { name: /^When risk is found/ }),
        ).toHaveAttribute("aria-checked", "true");
        expect(
            screen.getByRole("radio", { name: /^Every pull request/ }),
        ).toBeDisabled();
    });
    it("shows a name error inline and marks the field invalid", () => {
        render(
            <InstructionsCard
                agent={agent}
                canEdit
                onChange={jest.fn()}
                nameError='Another agent, "Ledger Reviewer", already answers to @kody -v ledger-reviewer. Choose a different name.'
            />,
        );
        expect(screen.getByRole("alert")).toHaveTextContent(
            "already answers to @kody -v ledger-reviewer",
        );
        expect(screen.getByLabelText("Name")).toHaveAttribute(
            "aria-invalid",
            "true",
        );
    });

    it("shows no error when the name is free", () => {
        render(<InstructionsCard agent={agent} canEdit onChange={jest.fn()} />);
        expect(screen.queryByRole("alert")).toBeNull();
    });
});

const renderFiles = (scope: CustomAgent["scope"]) =>
    render(
        <FilesAndKnowledge
            agent={{ ...agent, scope }}
            knowledge={[]}
            canEdit
            onChange={jest.fn()}
            onKnowledgeChange={jest.fn()}
            skillsHref="/settings/code-review/repo-1/skills"
        />,
    );

describe("pull-request conditions", () => {
    const withTicket: CustomAgent = {
        ...agent,
        runWhen: "always",
        prConditions: [
            {
                field: "title-or-description",
                operator: "contains",
                values: ["PF-"],
            },
        ],
    };

    it("starts one condition when the conditions mode is picked, and drops them when it is left", () => {
        const change = jest.fn();
        render(<InstructionsCard agent={agent} canEdit onChange={change} />);
        fireEvent.click(
            screen.getByRole("radio", {
                name: /^Pull requests that meet conditions/,
            }),
        );
        expect(change.mock.calls[0][0](agent)).toEqual({
            ...agent,
            runWhen: "always",
            prConditions: [
                {
                    field: "title-or-description",
                    operator: "contains",
                    values: [],
                },
            ],
        });

        change.mockClear();
        render(
            <InstructionsCard agent={withTicket} canEdit onChange={change} />,
        );
        fireEvent.click(
            screen.getAllByRole("radio", { name: /^When risk is found/ })[1],
        );
        expect(change.mock.calls[0][0](withTicket)).toEqual({
            ...agent,
            runWhen: "risk-found",
        });
    });

    it("shows the builder only in the conditions mode", () => {
        render(<InstructionsCard agent={agent} canEdit onChange={jest.fn()} />);
        expect(screen.queryByTestId("agent-pr-condition")).toBeNull();
    });

    it("names the condition that still needs a value, and offers no remove for the only one", () => {
        render(
            <InstructionsCard
                agent={{
                    ...agent,
                    prConditions: [
                        { field: "label", operator: "is-one-of", values: [] },
                    ],
                }}
                canEdit
                onChange={jest.fn()}
            />,
        );
        expect(screen.getByRole("alert").textContent).toBe(
            "Condition 1 needs at least one value, or remove it.",
        );
        // The only condition is not removable: leaving the mode removes it.
        expect(
            screen.queryByRole("button", { name: "Remove condition 1" }),
        ).toBeNull();
    });

    it("adds a condition below the others and removes one of several", () => {
        const change = jest.fn();
        render(
            <InstructionsCard agent={withTicket} canEdit onChange={change} />,
        );
        fireEvent.click(screen.getByRole("button", { name: "Add condition" }));
        const twoConditions = change.mock.calls[0][0](withTicket);
        expect(twoConditions.prConditions).toEqual([
            ...withTicket.prConditions!,
            { field: "title-or-description", operator: "contains", values: [] },
        ]);

        change.mockClear();
        render(
            <InstructionsCard
                agent={twoConditions}
                canEdit
                onChange={change}
            />,
        );
        expect(screen.getByText("and")).toBeInTheDocument();
        fireEvent.click(
            screen.getByRole("button", { name: "Remove condition 2" }),
        );
        expect(change.mock.calls[0][0](twoConditions)).toEqual(withTicket);
    });

    it("lists the values of an existing condition", () => {
        render(
            <InstructionsCard
                agent={withTicket}
                canEdit
                onChange={jest.fn()}
            />,
        );
        expect(screen.getAllByTestId("agent-pr-condition")).toHaveLength(1);
        expect(
            screen.getByRole("button", { name: "Remove PF-" }).textContent,
        ).toBe("PF-");
        expect(
            screen.getByText(
                "All conditions must match; a value matches where a word starts, ignoring case. Description reads what the author wrote; once the PR summary replaces it, only ticket lines are left. Bitbucket has no labels.",
            ),
        ).toBeInTheDocument();
    });

    it("keeps a value typed without Enter when the field loses focus, as clicking Save does", () => {
        const change = jest.fn();
        render(
            <InstructionsCard agent={withTicket} canEdit onChange={change} />,
        );
        const input = screen.getByPlaceholderText("PROJ-, then Enter");
        fireEvent.change(input, { target: { value: "FT-" } });
        fireEvent.blur(input);
        expect(change).toHaveBeenCalledTimes(1);
        expect(change.mock.calls[0][0](withTicket)).toEqual({
            ...withTicket,
            prConditions: [
                {
                    field: "title-or-description",
                    operator: "contains",
                    values: ["PF-", "FT-"],
                },
            ],
        });
    });
});

describe("FilesAndKnowledge", () => {
    it("explains that brackets and parentheses also match literally", () => {
        renderFiles({ include: ["src/app/(shop)/[id]/**"] });
        expect(screen.getByRole("note")).toHaveTextContent(
            "src/app/(shop)/[id]/**",
        );
        expect(screen.getByRole("note")).toHaveTextContent(/literal/i);
    });

    it("shows no note for plain globs", () => {
        renderFiles({ include: ["src/**"], exclude: ["**/*.spec.ts"] });
        expect(screen.queryByRole("note")).toBeNull();
    });
});

describe("CommentsAndModel", () => {
    it("shows model names, never raw ids", async () => {
        (getBYOK as jest.Mock).mockResolvedValue({
            models: [
                {
                    id: "m-flash",
                    credentialId: "c1",
                    model: "accounts/fireworks/models/glm-5p3-flash",
                },
            ],
            routing: { defaultModelId: "m-flash" },
        });
        render(
            <QueryClientProvider client={new QueryClient()}>
                <CommentsAndModel agent={agent} canEdit onChange={jest.fn()} />
            </QueryClientProvider>,
        );
        await waitFor(() =>
            expect(
                screen.getByRole("combobox", { name: "Model" }),
            ).toHaveTextContent("Routing default · GLM 5.3 Flash"),
        );
        expect(screen.queryByText(/accounts\/fireworks/)).toBeNull();
    });

    it("tells apart a pin and its alias on two connections, and leaves the Kodus default out", async () => {
        (getBYOK as jest.Mock).mockResolvedValue({
            credentials: [
                { id: "c-openai", provider: "openai" },
                { id: "c-openrouter", provider: "openrouter" },
                { id: "c-env", provider: "openai", managed: true },
            ],
            models: [
                { id: "m-openai", credentialId: "c-openai", model: "gpt-5.4" },
                {
                    id: "m-openrouter",
                    credentialId: "c-openrouter",
                    model: "openai/gpt-5.4",
                },
                // The Kodus default runs the pin's id. Routing does not offer
                // it, nor compares against it.
                {
                    id: "m-env",
                    credentialId: "c-env",
                    model: "gpt-5.4-2026-03-05",
                },
                {
                    id: "m-pin",
                    credentialId: "c-openai",
                    model: "gpt-5.4-2026-03-05",
                },
            ],
            routing: { defaultModelId: "m-pin" },
        });
        render(
            <QueryClientProvider client={new QueryClient()}>
                <CommentsAndModel agent={agent} canEdit onChange={jest.fn()} />
            </QueryClientProvider>,
        );
        const trigger = screen.getByRole("combobox", { name: "Model" });
        await waitFor(() =>
            expect(trigger).toHaveTextContent(
                "Routing default · GPT 5.4 (gpt-5.4-2026-03-05)",
            ),
        );
        // Radix Select scrolls the picked option into view; jsdom has no layout.
        Element.prototype.scrollIntoView = jest.fn();
        fireEvent.click(trigger);
        const options = (await screen.findAllByRole("option")).map(
            (o) => o.textContent,
        );
        expect(options).toEqual([
            "Routing default · GPT 5.4 (gpt-5.4-2026-03-05)",
            "GPT 5.4 (gpt-5.4)",
            "GPT 5.4 (openai/gpt-5.4)",
            "GPT 5.4 (gpt-5.4-2026-03-05)",
        ]);
    });
});
