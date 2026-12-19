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
            reason: "bake_failed:boot:command_failed: npm start exited 1",
            failedAt: "2026-12-16T10:00:00.000Z",
        },
    } as unknown as RuntimeEnvironment;

    it("says the template failed, why, that Runs can't start without it and to run the setup again, with no retry button", () => {
        render(<TemplateRetryNotice env={failed} />);
        const notice = screen.getByTestId("template-failed-notice");
        expect(notice).toHaveTextContent("failed to build (bake_failed:boot:command_failed: npm start exited 1)");
        expect(notice).toHaveTextContent("Runs can't start without it: run the setup again");
        expect(screen.queryByRole("button")).not.toBeInTheDocument();
    });
});

// The cell's image bake failed after the setup was ready: Kodus's side, and Kody builds it again by itself.
describe("TemplateRetryNotice for a failed image bake", () => {
    const withReason = (state: "failed" | "stopped", reason: string) =>
        ({
            ...stopped,
            templateRetry: { state, failures: 3, reason, failedAt: "2026-12-16T10:00:00.000Z", stoppedAt: "2026-12-16T10:00:00.000Z" },
        }) as unknown as RuntimeEnvironment;

    it.each([
        "image_bake_failed:error: bake volume logs_data",
        "bake_failed:error: bake volume logs_data",
        "bake_failed:timeout",
    ])("says %s is on Kodus's side and that Kody tries again by itself, never to run the setup again", (reason) => {
        render(<TemplateRetryNotice env={withReason("failed", reason)} />);
        const notice = screen.getByTestId("template-failed-notice");
        expect(notice).toHaveTextContent("on Kodus's side");
        expect(notice).toHaveTextContent("Kody tries again by itself");
        expect(notice).not.toHaveTextContent("run the setup again");
        // A Run on a perRun pool needs the template (each side on its own host): it waits, it does not start without it.
        expect(notice).toHaveTextContent("Pull request Runs wait for it");
        expect(notice).not.toHaveTextContent("start without it");
    });

    it("says a stopped image bake is tried again by itself, not that Kody stopped rebuilding it", () => {
        render(<TemplateRetryNotice env={withReason("stopped", "image_bake_failed:error")} />);
        const notice = screen.getByTestId("template-retry-notice");
        expect(notice).toHaveTextContent("on Kodus's side");
        expect(notice).toHaveTextContent("Kody tries again by itself");
        expect(notice).not.toHaveTextContent("stopped rebuilding");
    });
});

// dev 2026-12-16: a repository Kodus could no longer read stopped the template with a bare `bake_failed`, and nothing said what to do.
describe("TemplateRetryNotice for a setup Kodus refused", () => {
    const refused = {
        ...stopped,
        templateRetry: {
            state: "stopped",
            failures: 1,
            reason: "setup_refused:setup:token_unavailable: The repository download token could not be issued.",
            stoppedAt: "2026-12-16T10:00:00.000Z",
        },
    } as unknown as RuntimeEnvironment;

    it("says why in plain words, what to change, and offers Try again, without the internal reason or a count", () => {
        render(<TemplateRetryNotice env={refused} />);
        const notice = screen.getByTestId("template-retry-notice");
        expect(notice).toHaveTextContent(
            "Kody can't build this environment's template: The repository download token could not be issued.",
        );
        expect(notice).toHaveTextContent("Check that the repository is still connected to Kodus, then try again.");
        expect(notice).not.toHaveTextContent("setup_refused");
        expect(notice).not.toHaveTextContent("times in a row");
        expect(screen.getByRole("button", { name: "Try again" })).toBeEnabled();
    });
});
