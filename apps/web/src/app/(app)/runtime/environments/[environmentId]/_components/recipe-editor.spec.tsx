/** @jest-environment jsdom */
import "@testing-library/jest-dom";

import type { RuntimeEnvironment } from "@services/runtime/contracts";
import { render, screen } from "@testing-library/react";

import { EnvironmentRecipeEditor } from "./recipe-editor";

jest.mock("@services/runtime/queries", () => ({
    useUpdateEnvironmentRecipe: () => ({ mutate: jest.fn(), isPending: false }),
}));

const env = (tracked: boolean): RuntimeEnvironment => ({
    environmentId: "env-1",
    repositoryId: "repo-1",
    state: "active",
    machineSize: null,
    forkPullRequests: "require_approval",
    pool: { size: 1, setting: null, defaultSize: 1, maxSize: 3 },
    recipe: { content: "version: 1", followDefaultBranch: tracked },
});

it("directs tracked edits to Git and keeps saved recipes editable", () => {
    const view = render(<EnvironmentRecipeEditor env={env(true)} canEdit />);
    expect(screen.getByText(/edit .kodus\/workspace.yaml/)).toBeVisible();
    expect(screen.getByLabelText("Environment recipe YAML")).toBeDisabled();
    expect(screen.queryByRole("button", { name: "Save & rebuild" })).toBeNull();
    view.rerender(<EnvironmentRecipeEditor env={env(false)} canEdit />);
    expect(screen.getByLabelText("Environment recipe YAML")).toBeEnabled();
    expect(
        screen.getByRole("button", { name: "Save & rebuild" }),
    ).toBeVisible();
});

it("distinguishes a missing setup snapshot from editable YAML", () => {
    const pending = env(true);
    pending.recipe = {
        ...pending.recipe!,
        content: "",
        contentUnavailable: true,
    };
    render(<EnvironmentRecipeEditor env={pending} canEdit />);
    expect(screen.getByText(/Recipe unavailable until setup/)).toBeVisible();
    const yaml = screen.getByLabelText("Environment recipe YAML");
    expect(yaml).toBeDisabled();
    expect(yaml).not.toHaveAttribute("placeholder");
});
