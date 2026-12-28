/** @jest-environment jsdom */
import "@testing-library/jest-dom";

import type { PrRunView } from "@services/runtime/model/pull-request-runs";
import { useRequestPullRequestRun } from "@services/runtime/pull-request-runs";
import { fireEvent, render, screen } from "@testing-library/react";

import { RequestRunButton, RuntimeExecutionStep } from "./pr-runtime";

let mockAllowedRepositories = new Set<string>();
jest.mock("@services/permissions/hooks", () => ({
    usePermissionOnEvery: (_a: string, _r: string, ids: string[]) =>
        ids.every((id) => mockAllowedRepositories.has(id)),
}));
jest.mock("@services/runtime/pull-request-runs", () => ({
    useRequestPullRequestRun: jest.fn(),
}));
jest.mock("@components/ui/toaster/use-toast", () => ({ toast: jest.fn() }));

const run: PrRunView = {
    runId: "run-1",
    attempt: 1,
    headSha: "head",
    environmentId: "system",
    state: "regression",
    regressions: 3,
    probes: 5,
    requestedAt: "2026-11-11T10:00:00.000Z",
    finishedAt: "2026-11-11T10:03:00.000Z",
};

const view = (changes: Partial<PrRunView> = {}) =>
    render(
        <ol>
            <RuntimeExecutionStep
                run={{ ...run, ...changes }}
                repositoryId="repo-1"
                prNumber={7}
            />
        </ol>,
    );

it("shows a completed Run with findings and links to that exact Run in the PR", () => {
    view();
    expect(screen.getByText("Completed")).toBeInTheDocument();
    expect(screen.getByText("3 regressions")).toBeInTheDocument();
    expect(screen.getByRole("listitem").querySelector(".bg-danger")).toBeNull();
    expect(
        screen.getByRole("link", { name: "View Runtime result" }),
    ).toHaveAttribute("href", "/pull-requests/repo-1/7?tab=runtime&run=run-1");
});

it("reserves the error marker for execution errors", () => {
    view({ state: "errored", regressions: 0 });
    expect(screen.getByText("Run failed")).toBeInTheDocument();
    expect(
        screen.getByRole("listitem").querySelector(".bg-danger"),
    ).toBeInTheDocument();
});

it("shows a partial test as incomplete", () => {
    view({ state: "partly_tested", regressions: 0 });
    expect(screen.getByText("Partly tested")).toBeInTheDocument();
    expect(
        screen.getByRole("listitem").querySelector(".bg-warning"),
    ).toBeInTheDocument();
});

it("needs permission on every repository before it can request a Run", () => {
    const mutate = jest.fn();
    (useRequestPullRequestRun as jest.Mock).mockReturnValue({
        mutate,
        isPending: false,
    });
    const props = {
        repositoryId: "repo-1",
        prNumber: 7,
        repositoryIds: ["repo-1", "repo-2"],
    };
    mockAllowedRepositories = new Set(["repo-1"]);
    const { rerender } = render(<RequestRunButton {...props} />);
    expect(screen.queryByRole("button")).toBeNull();
    mockAllowedRepositories.add("repo-2");
    rerender(<RequestRunButton {...props} />);
    fireEvent.click(screen.getByRole("button", { name: "Run on this PR" }));
    expect(mutate).toHaveBeenCalledWith(
        { repositoryId: "repo-1", prNumber: 7 },
        expect.any(Object),
    );
});
