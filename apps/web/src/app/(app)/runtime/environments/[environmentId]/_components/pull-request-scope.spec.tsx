/** @jest-environment jsdom */
import "@testing-library/jest-dom";

import { toast } from "@components/ui/toaster/use-toast";
import { useUpdateEnvironmentSettings } from "@services/runtime/queries";
import { fireEvent, render, screen } from "@testing-library/react";

import { PullRequestScopeSetting, scopeFromFields } from "./pull-request-scope";

jest.mock("@services/runtime/queries", () => ({
    useUpdateEnvironmentSettings: jest.fn(),
}));
jest.mock("@components/ui/toaster/use-toast", () => ({ toast: jest.fn() }));

const mutate = jest.fn();
beforeEach(() => {
    mutate.mockReset();
    (toast as jest.Mock).mockReset();
    (useUpdateEnvironmentSettings as jest.Mock).mockReturnValue({ mutate, isPending: false });
});

describe("scopeFromFields", () => {
    it("reads one entry per line, drops blanks and repeats, and is null when nothing selects a pull request", () => {
        expect(scopeFromFields({ paths: " apps/mobile/** \n\napps/mobile/**", ignore: "", diffMentions: "" })).toEqual({ paths: ["apps/mobile/**"] });
        expect(scopeFromFields({ paths: "", ignore: "**/*.md", diffMentions: "" })).toBeNull();
        expect(scopeFromFields({ paths: "", ignore: "", diffMentions: "isSelfHosted" })).toEqual({ paths: [], diffMentions: ["isSelfHosted"] });
    });
});

describe("PullRequestScopeSetting", () => {
    it("saves the scope typed and names the comment that runs it anyway", () => {
        render(<PullRequestScopeSetting environmentId="env-1" environmentName="Mobile apps" scope={null} canEdit />);
        expect(screen.getByText("@kody proof mobile-apps")).toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
        fireEvent.change(screen.getByLabelText(/Changed files/), { target: { value: "apps/mobile/**" } });
        fireEvent.click(screen.getByRole("button", { name: "Save" }));
        expect(mutate).toHaveBeenCalledWith({ environmentId: "env-1", scope: { paths: ["apps/mobile/**"] } }, expect.anything());
    });

    it("clears a saved scope back to every pull request", () => {
        render(<PullRequestScopeSetting environmentId="env-1" environmentName="legacy" scope={{ paths: ["legacy/app/**"] }} canEdit />);
        expect(screen.getByLabelText(/Changed files/)).toHaveValue("legacy/app/**");
        fireEvent.click(screen.getByRole("button", { name: "Run on every pull request" }));
        expect(mutate).toHaveBeenCalledWith({ environmentId: "env-1", scope: null }, expect.anything());
    });

    it("is read-only for someone who cannot manage the environment", () => {
        render(<PullRequestScopeSetting environmentId="env-1" environmentName="legacy" scope={{ paths: ["legacy/app/**"] }} canEdit={false} />);
        expect(screen.getByLabelText(/Changed files/)).toBeDisabled();
        expect(screen.getByRole("button", { name: "Run on every pull request" })).toBeDisabled();
    });
});
