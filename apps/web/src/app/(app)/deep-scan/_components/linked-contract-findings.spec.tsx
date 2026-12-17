/** @jest-environment jsdom */
import { getSecurityScan } from "@services/security-scans/fetch";
import type { SecurityScan } from "@services/security-scans/types";
import { fireEvent, render, screen } from "@testing-library/react";

import { LinkedContractFindings } from "./linked-contract-findings";
import { repositoryKey } from "./repository-filter";

jest.mock("@services/security-scans/fetch", () => ({
    getSecurityScan: jest.fn(),
}));
const mockResults = jest.fn();
jest.mock("../../issues/_components/copy-fix-prompt-button", () => ({
    CopyFixPromptButton: ({
        getPrompt,
    }: {
        getPrompt: () => Promise<unknown>;
    }) => (
        <button onClick={() => mockResults(getPrompt())}>
            Copy fix prompt
        </button>
    ),
}));
const repo = (id: string) => ({
    id,
    name: id,
    fullName: "org/" + id,
    revision: id + "-sha",
    platform: "GITHUB",
    host: "example.net",
});
const report = {
    partial: true,
    repositoriesReviewed: 1,
    findings: [
        {
            exchange: "billing",
            routingKey: "created",
            missing: ["tenantId"],
            publisher: { repository: repo("api"), file: "send.ts", line: 2 },
            subscriber: {
                repository: repo("worker"),
                file: "receive.ts",
                line: 5,
            },
        },
    ],
};
const run: SecurityScan = {
    uuid: "scan",
    organizationId: "org",
    teamId: "team",
    status: "completed",
    budget: {},
    spend: { usd: 0, inputTokens: 0, outputTokens: 0, requests: 0 },
    createdAt: "2026-01-01",
    updatedAt: "2026-01-01",
    repository: { ...repo("api"), defaultBranch: "main" },
    contractReport: report,
};

it("filters from either endpoint and rechecks both repositories when copying", async () => {
    render(
        <LinkedContractFindings
            scans={[run]}
            selection={repositoryKey(repo("worker"))}
        />,
    );
    expect(screen.getByText(/Partial coverage/)).toBeTruthy();
    expect(screen.getByText(/Publisher · org\/api@api-sha/)).toBeTruthy();
    const copy = screen.getByRole("button", { name: "Copy fix prompt" });
    jest.mocked(getSecurityScan)
        .mockResolvedValueOnce(run)
        .mockResolvedValueOnce({
            ...run,
            contractReport: { ...report, findings: [] },
        });
    fireEvent.click(copy);
    const first = await mockResults.mock.calls[0][0];
    expect(first.prompt).toContain("api-sha");
    expect(first.prompt).toContain("worker-sha");
    // Repository values only inside the fence: none in the instructions.
    const instructions = first.prompt.split("```")[0];
    expect(instructions).not.toContain("org/api");
    expect(instructions).not.toContain("tenantId");
    fireEvent.click(copy);
    expect(await mockResults.mock.calls[1][0]).toMatchObject({
        prompt: "",
        included: [],
    });
});

it("distinguishes shared HTTP documents from declared calls without a RabbitMQ finding", () => {
    const scan: SecurityScan = {
        ...run,
        contractReport: {
            ...report,
            partial: false,
            findings: [],
            serviceLinks: [
                {
                    kind: "OpenAPI",
                    from: { repository: repo("api"), file: "orders.yaml" },
                    to: { repository: repo("worker"), file: "openapi.json" },
                },
            ],
        },
    };
    const { rerender } = render(
        <LinkedContractFindings
            scans={[scan]}
            selection={repositoryKey(repo("worker"))}
        />,
    );
    expect(screen.getByText(/Identical OpenAPI contract/)).toBeTruthy();
    expect(screen.queryByText(/RabbitMQ/)).toBeNull();
    expect(screen.queryByText(/→/)).toBeNull();
    rerender(
        <LinkedContractFindings
            scans={[scan]}
            selection={repositoryKey(repo("unrelated"))}
        />,
    );
    expect(screen.queryByText(/Identical OpenAPI contract/)).toBeNull();
});
