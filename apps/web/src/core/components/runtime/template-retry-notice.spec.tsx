/** @jest-environment jsdom */
import "@testing-library/jest-dom";

import type { RuntimeEnvironment } from "@services/runtime/contracts";
import { fireEvent, render, screen } from "@testing-library/react";

import { TemplateRetryNotice } from "./template-retry-notice";

const mutate = jest.fn();
let pending = false;
let canEdit = true;
jest.mock("@services/permissions/hooks", () => ({
    usePermissionOnEvery: () => canEdit,
}));
jest.mock("@services/runtime/queries", () => ({
    useRetryEnvironmentTemplate: () => ({ mutate, isPending: pending }),
}));

const stopped = {
    environmentId: "env-1",
    repositoryId: "repo-1",
    state: "active",
    templateRetry: {
        state: "stopped",
        failures: 3,
        reason: "bake_failed: cell never registered",
        stoppedAt: "2026-12-04T23:00:00.000Z",
    },
} as unknown as RuntimeEnvironment;

beforeEach(() => {
    mutate.mockReset();
    pending = false;
    canEdit = true;
});

describe("TemplateRetryNotice", () => {
    it("says in plain words that Kody stopped rebuilding the template, why, and offers Try again", () => {
        render(<TemplateRetryNotice env={stopped} />);
        const notice = screen.getByTestId("template-retry-notice");
        expect(notice).toHaveTextContent("stopped rebuilding");
        expect(notice).toHaveTextContent("3 times in a row");
        expect(notice).toHaveTextContent("bake_failed: cell never registered");
        fireEvent.click(screen.getByRole("button", { name: "Try again" }));
        expect(mutate).toHaveBeenCalledWith("env-1", expect.any(Object));
    });

    it("disables the button while the request is pending", () => {
        pending = true;
        render(<TemplateRetryNotice env={stopped} />);
        expect(screen.getByRole("button", { name: /Try again/ })).toBeDisabled();
    });

    it("shows nothing for a template that is not stopped, and no button to someone who may not change settings", () => {
        const { container, unmount } = render(
            <TemplateRetryNotice env={{ ...stopped, templateRetry: undefined } as RuntimeEnvironment} />,
        );
        expect(container).toBeEmptyDOMElement();
        unmount();
        canEdit = false;
        render(<TemplateRetryNotice env={stopped} />);
        expect(screen.getByTestId("template-retry-notice")).toBeInTheDocument();
        expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    });
});

// prod 2026-12-16: the setup page showed every step done while the template bake had failed and every Run booted cold.
describe("TemplateRetryNotice for a failed template build", () => {
    const failed = {
        ...stopped,
        templateRetry: {
            state: "failed",
            reason: "bake_failed:error: RUN npm ci: exit status 1",
            failedAt: "2026-12-16T10:00:00.000Z",
        },
    } as unknown as RuntimeEnvironment;

    it("says the template failed, why, and that Runs boot cold, with no retry button", () => {
        render(<TemplateRetryNotice env={failed} />);
        const notice = screen.getByTestId("template-failed-notice");
        expect(notice).toHaveTextContent("failed to build (bake_failed:error: RUN npm ci: exit status 1)");
        expect(notice).toHaveTextContent("Runs boot cold");
        expect(screen.queryByRole("button")).not.toBeInTheDocument();
    });
});
