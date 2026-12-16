/** @jest-environment jsdom */
import "@testing-library/jest-dom";

import type { RuntimeEnvironment } from "@services/runtime/contracts";
import { fireEvent, render, screen } from "@testing-library/react";

import { EnvironmentRecipeEditor } from "./recipe-editor";

const mockUpdate = jest.fn();
beforeEach(() => {
    mockUpdate.mockReset();
});

jest.mock("@services/runtime/queries", () => ({
    useUpdateEnvironmentRecipe: () => ({
        mutate: mockUpdate,
        isPending: false,
    }),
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

const gitSource = {
    repositoryId: "infra",
    branch: "release/shop",
    path: "env/shop.yml",
    buildFiles: [".kodus/Dockerfile"],
};

it("validates a configuration-only repository without saving or uploading YAML", () => {
    mockUpdate.mockImplementation((_, { onSuccess }) =>
        onSuccess({ recipe: { content: "version: 2" } }),
    );
    render(
        <EnvironmentRecipeEditor
            env={env(false)}
            canEdit
            canManage
            connected={[
                { repositoryId: "infra", repositoryName: "acme/infra" },
            ]}
        />,
    );
    fireEvent.click(screen.getByRole("radio", { name: "Git" }));
    const change = (el: HTMLElement, value: string) =>
        fireEvent.change(el, { target: { value } });
    change(screen.getByRole("combobox"), "infra");
    change(screen.getByLabelText("Branch"), gitSource.branch);
    change(screen.getByLabelText("YAML path"), gitSource.path);
    fireEvent.click(screen.getByRole("checkbox"));
    change(screen.getByLabelText(/Build file paths/), gitSource.buildFiles[0]);
    fireEvent.click(screen.getByRole("button", { name: "Validate" }));
    expect(mockUpdate.mock.calls[0][0]).toEqual({
        environmentId: "env-1",
        gitSource,
        validateOnly: true,
        rebuild: false,
    });
    expect(screen.getByLabelText("Environment recipe YAML")).toHaveValue(
        "version: 2",
    );
    change(screen.getByLabelText("Branch"), "other");
    expect(screen.queryByText("Validated Git configuration")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Save & rebuild" }));
    expect(mockUpdate.mock.calls[1][0]).toEqual({
        environmentId: "env-1",
        gitSource: { ...gitSource, branch: "other" },
        validateOnly: false,
        rebuild: true,
    });
});

it("requires management permission to detach and keeps the displayed build files", () => {
    const current = env(false);
    const files = [{ path: gitSource.buildFiles[0], content: "FROM scratch" }];
    current.recipe = {
        content: "version: 1",
        files,
        gitSource: { ...gitSource, repositoryName: "acme/infra" },
    };
    const view = render(<EnvironmentRecipeEditor env={current} canEdit />);
    expect(screen.queryByRole("radio")).toBeNull();
    view.rerender(<EnvironmentRecipeEditor env={current} canEdit canManage />);
    fireEvent.click(screen.getByRole("radio", { name: "Cloud" }));
    fireEvent.click(screen.getByRole("button", { name: "Save & rebuild" }));
    expect(mockUpdate.mock.calls[0][0]).toEqual({
        environmentId: "env-1",
        content: "version: 1",
        files,
        followDefaultBranch: false,
        validateOnly: false,
        rebuild: true,
    });
});
