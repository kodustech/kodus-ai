/** @jest-environment jsdom */
import "@testing-library/jest-dom";

import {
    act,
    fireEvent,
    render,
    screen,
    waitFor,
} from "@testing-library/react";
import {
    useController,
    useFormContext,
    useFormState,
    useWatch,
} from "react-hook-form";

import Layout from "./layout";

let mockConfig: any;
let mockLanguage: string | undefined = "en-US";
afterEach(() => {
    mockLanguage = "en-US";
});
jest.mock("next/navigation", () => ({
    useParams: () => ({ repositoryId: "global" }),
}));
jest.mock("@services/parameters/hooks", () => ({
    useOptionalParameterQuery: () => ({
        data: mockLanguage ? { configValue: mockLanguage } : undefined,
    }),
}));
jest.mock("@services/permissions/hooks", () => ({ usePermission: () => true }));
jest.mock("src/core/providers/selected-team-context", () => ({
    useSelectedTeamId: () => ({ teamId: "team" }),
}));
jest.mock("../../_hooks", () => ({
    useCodeReviewRouteParams: () => ({ repositoryId: "global" }),
}));
jest.mock("../../_components/context", () => ({
    useCodeReviewConfig: () => mockConfig,
    useDefaultCodeReviewConfig: () => ({}),
    useInitialTeamId: () => "team",
    useInitialParameter: () => null,
}));
function Editor() {
    const form = useFormContext();
    const { field } = useController({
        control: form.control,
        name: "riskCriteria.value",
    });
    const criteria = useWatch({
        control: form.control,
        name: "riskCriteria.value",
    });
    const language = useWatch({ control: form.control, name: "language" });
    const { isDirty } = useFormState({ control: form.control });
    return (
        <>
            <output>{JSON.stringify(criteria)}</output>
            <span>{language}</span>
            <span>{isDirty ? "dirty" : "clean"}</span>
            <button
                onClick={() =>
                    form.setValue("riskCriteria.value", [], {
                        shouldDirty: true,
                    })
                }>
                Delete criterion
            </button>
        </>
    );
}
it("preserves the last criterion deletion through the actual layout's same-scope refetch", async () => {
    const criterion = {
        id: "access",
        name: "Access control",
        instructions: "Check access",
        enabled: true,
    };
    mockConfig = { riskCriteria: { value: [criterion], level: "global" } };
    const view = render(
        <Layout>
            <Editor />
        </Layout>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Delete criterion" }));
    expect(screen.getByText("dirty")).toBeVisible();
    mockConfig = { riskCriteria: { value: [criterion], level: "global" } };
    await act(async () =>
        view.rerender(
            <Layout>
                <Editor />
            </Layout>,
        ),
    );
    await waitFor(() =>
        expect(screen.getByRole("status")).toHaveTextContent("[]"),
    );
    expect(screen.getByText("dirty")).toBeVisible();
});

it("hydrates a late team language without undoing edits in the same scope", async () => {
    mockLanguage = undefined;
    mockConfig = {
        riskCriteria: {
            value: [{ id: "access", name: "Access", enabled: true }],
            level: "global",
        },
    };
    const editor = <Editor />;
    const view = render(<Layout>{editor}</Layout>);
    fireEvent.click(screen.getByRole("button", { name: "Delete criterion" }));
    expect(screen.getByText("dirty")).toBeVisible();
    mockLanguage = "pt-BR";
    view.rerender(<Layout>{editor}</Layout>);
    expect(await screen.findByText("pt-BR")).toBeVisible();
    expect(screen.getByRole("status").textContent).toBe("[]");
    expect(screen.getByText("dirty")).toBeVisible();
});
