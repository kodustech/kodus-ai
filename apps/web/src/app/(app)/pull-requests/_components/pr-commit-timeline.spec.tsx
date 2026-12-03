/** @jest-environment jsdom */
import "@testing-library/jest-dom";

import type { ReactNode } from "react";
import { usePermission } from "@services/permissions/hooks";
import type { PullRequestExecution } from "@services/pull-requests";
import type {
    PrRuntime,
    PrRunView,
} from "@services/runtime/model/pull-request-runs";
import { useRequestPullRequestRun } from "@services/runtime/pull-request-runs";
import { render, screen, within } from "@testing-library/react";

import { PrCommitTimeline } from "./pr-commit-timeline";
import { RuntimeExecutionStep } from "./pr-runtime";

jest.mock("@services/permissions/hooks", () => {
    const usePermission = jest.fn();
    return {
        usePermission,
        usePermissionOnEvery: (...args: unknown[]) => usePermission(...args),
    };
});
jest.mock("@services/runtime/pull-request-runs", () => ({
    useRequestPullRequestRun: jest.fn(),
}));
jest.mock("@components/ui/toaster/use-toast", () => ({ toast: jest.fn() }));
jest.mock("next/navigation", () => ({
    useRouter: () => ({ push: jest.fn() }),
}));
jest.mock("next/link", () => ({
    __esModule: true,
    default: ({ children, href }: { children: ReactNode; href: string }) => (
        <a href={href}>{children}</a>
    ),
}));

const REVIEWED = "3c9e1aa".padEnd(40, "0");
const FIRST = "6".repeat(40);

const execution = (
    sha: string,
    status: NonNullable<PullRequestExecution["automationExecution"]>["status"],
    at: string,
    sent = 0,
): PullRequestExecution => ({
    prId: "pr-1",
    prNumber: 7,
    title: "Update orders",
    status: "open",
    merged: false,
    url: "https://github.com/acme/shop/pull/7",
    baseBranchRef: "main",
    headBranchRef: "update-orders",
    repositoryId: "repo-1",
    repositoryName: "acme/shop",
    executionId: `exec-${sha.slice(0, 4)}`,
    reviewedCommitSha: sha,
    automationExecution: {
        uuid: `ae-${sha.slice(0, 4)}`,
        status,
        createdAt: at,
        updatedAt: at,
        errorMessage: null,
        origin: "system",
    },
    openedAt: at,
    closedAt: "",
    createdAt: at,
    updatedAt: at,
    provider: "GITHUB",
    author: { id: "author-1", username: "contributor", name: "Contributor" },
    isDraft: false,
    suggestionsCount: { sent, filtered: 0 },
    codeReviewTimeline: [],
    enrichedData: {},
});

const run = (patch: Partial<PrRunView>): PrRunView => ({
    runId: "run-1",
    attempt: 1,
    headSha: REVIEWED,
    environmentId: "env-1",
    state: "regression",
    requestedAt: "2026-11-10T10:05:00.000Z",
    regressions: 1,
    probes: 3,
    firstRegression: {
        title: "Orders page",
        field: { path: "items[0].quantity", base: "2", pr: '""' },
        differingFields: ["items[0].quantity"],
        boot: false,
        destabilizes: false,
    },
    ...patch,
});

const runtime = (patch: Partial<PrRuntime> = {}): PrRuntime => ({
    repositoryId: "repo-1",
    prNumber: 7,
    environment: {
        environmentId: "env-1",
        name: "acme/shop",
        ready: true,
        on: true,
    },
    latest: null,
    commits: [run({})],
    ...patch,
});

const reviewOnReviewed = execution(
    REVIEWED,
    "success",
    "2026-11-10T10:00:00.000Z",
    2,
);
const reviewOnFirst = execution(FIRST, "error", "2026-11-08T10:00:00.000Z");
const group = {
    prId: "pr-1",
    latest: reviewOnReviewed,
    executions: [reviewOnReviewed, reviewOnFirst],
    reviewCount: 2,
};

beforeEach(() => {
    (usePermission as jest.Mock).mockReturnValue(true);
    (useRequestPullRequestRun as jest.Mock).mockReturnValue({
        mutate: jest.fn(),
        isPending: false,
    });
});

const view = (props: Partial<Parameters<typeof PrCommitTimeline>[0]> = {}) =>
    render(
        <PrCommitTimeline
            group={group}
            runtime={runtime()}
            renderReview={({ execution, number, openByDefault, run }) => (
                <section aria-label={`Review ${number}`}>
                    <p>{execution.reviewedCommitSha}</p>
                    {openByDefault && <p>Open on expand</p>}
                    {run && (
                        <ol aria-label="Execution steps">
                            <RuntimeExecutionStep
                                run={run}
                                repositoryId={execution.repositoryId}
                                prNumber={execution.prNumber}
                            />
                        </ol>
                    )}
                </section>
            )}
            {...props}
        />,
    );

describe("Runtime in the review timeline", () => {
    it("attaches the result to the newest review of the same commit", () => {
        view({
            group: {
                ...group,
                executions: [
                    reviewOnReviewed,
                    { ...reviewOnReviewed, executionId: "older-review" },
                    reviewOnFirst,
                ],
                reviewCount: 3,
            },
        });
        const latestReview = screen.getByRole("region", { name: "Review 3" });
        expect(within(latestReview).getByText("Open on expand")).toBeVisible();
        const steps = within(latestReview).getByRole("list", {
            name: "Execution steps",
        });
        expect(within(steps).getByText("Completed")).toBeInTheDocument();
        expect(
            within(steps).getByRole("link", { name: "View Runtime result" }),
        ).toHaveAttribute(
            "href",
            "/pull-requests/repo-1/7?tab=runtime&run=run-1",
        );
        expect(
            screen.getAllByRole("link", { name: "View Runtime result" }),
        ).toHaveLength(1);
    });

    it("keeps a Run accessible if that commit has no review", () => {
        view({
            runtime: runtime({ commits: [run({ headSha: "a".repeat(40) })] }),
        });
        const standalone = screen.getByRole("region", {
            name: "Runtime on commit aaaaaaa",
        });
        expect(
            within(standalone).getByRole("link", {
                name: "View Runtime result",
            }),
        ).toBeInTheDocument();
        expect(
            screen.getByRole("button", { name: "Run on this PR" }),
        ).toBeInTheDocument();
    });

    it("has no Runtime stage or action when the viewer cannot read Runs", () => {
        view({ runtime: undefined });
        expect(screen.queryByText("Kody Runtime")).not.toBeInTheDocument();
        expect(
            screen.queryByRole("button", { name: "Run on this PR" }),
        ).not.toBeInTheDocument();
    });
});
