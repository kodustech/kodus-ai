/** @jest-environment jsdom */
import type { SecurityScan } from "@services/security-scans/types";
import { render, screen } from "@testing-library/react";

import { LinkedServices } from "./linked-services";
import { repositoryKey } from "./repository-filter";

const repo = (id: string) => ({
    id,
    name: id,
    fullName: "org/" + id,
    revision: id + "-sha",
    platform: "GITHUB",
    host: "example.net",
});
const scan = (
    serviceLinks: NonNullable<SecurityScan["contractReport"]>["serviceLinks"],
): SecurityScan => ({
    uuid: "scan",
    organizationId: "org",
    teamId: "team",
    status: "completed",
    budget: {},
    spend: { usd: 0, inputTokens: 0, outputTokens: 0, requests: 0 },
    createdAt: "2026-01-01",
    updatedAt: "2026-01-01",
    repository: { ...repo("api"), defaultBranch: "main" },
    contractReport: { partial: false, repositoriesReviewed: 1, serviceLinks },
});

it("tells a shared document from a declared call, narrowed to the selected repository", () => {
    const withLinks = scan([
        {
            kind: "OpenAPI",
            from: { repository: repo("api"), file: "orders.yaml" },
            to: { repository: repo("worker"), file: "openapi.json" },
        },
    ]);
    const { rerender } = render(
        <LinkedServices
            scans={[withLinks]}
            selection={repositoryKey(repo("worker"))}
        />,
    );
    expect(screen.getByText(/Identical OpenAPI contract/)).toBeTruthy();
    expect(screen.queryByText(/→/)).toBeNull();
    rerender(
        <LinkedServices
            scans={[withLinks]}
            selection={repositoryKey(repo("unrelated"))}
        />,
    );
    expect(screen.queryByText(/Identical OpenAPI contract/)).toBeNull();
});

it("shows nothing when the scan saw no declared link", () => {
    const { container } = render(
        <LinkedServices scans={[scan([])]} selection="" />,
    );
    expect(container.innerHTML).toBe("");
});
