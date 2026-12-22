/** @jest-environment jsdom */
import { getSecurityScan } from "@services/security-scans/fetch";
import type { SecurityScan } from "@services/security-scans/types";
import { screen, waitFor } from "@testing-library/react";
import { NuqsTestingAdapter } from "nuqs/adapters/testing";

import { SecurityIssues } from "./security-issues";
import { SecurityOverview } from "./security-overview";
import { renderWithQuery } from "./testing/render-with-query";

jest.mock("@services/permissions/hooks", () => ({
    usePermission: () => false,
}));
jest.mock("@services/security-scans/fetch", () => ({
    getSecurityScan: jest.fn(),
    securityScansPath: () => "/security-scans",
}));
jest.mock("../../issues/_components/issue-details-right-sheet", () => ({
    IssueDetailsRightSheet: () => null,
}));
jest.mock("../../settings/plugins/_components/cloud-account-check", () => ({
    moduleNames: {},
}));
jest.mock("../../issues/_components/copy-fix-prompt-button", () => ({
    CopyFixPromptButton: () => null,
}));

const latest = {
    uuid: "latest",
    status: "completed",
    contextProfile: "repository",
    analyses: ["code", "supply"],
    repository: { id: "1", host: "github.com", fullName: "acme/api" },
    createdAt: "2026-12-17T12:00:00Z",
} as unknown as SecurityScan;

it("reads the latest scan's report once for the issues and the overview together", async () => {
    jest.mocked(getSecurityScan).mockResolvedValue({
        ...latest,
        applicationReport: { catalog: false, partial: false, sources: [] },
    } as never);
    renderWithQuery(
        <NuqsTestingAdapter hasMemory>
            <SecurityOverview scans={[latest]} navigate={jest.fn()} />
            <SecurityIssues
                scans={[latest]}
                findings={[]}
                loading={false}
                showRepository={false}
                onCoverage={jest.fn()}
            />
        </NuqsTestingAdapter>,
    );
    expect(await screen.findByText("Latest scan by area")).toBeTruthy();
    await waitFor(() => expect(getSecurityScan).toHaveBeenCalled());
    // Let any second reader start its request before counting.
    await new Promise((resolve) => setTimeout(resolve, 50));
    const forLatest = jest
        .mocked(getSecurityScan)
        .mock.calls.filter(([id]) => id === "latest");
    expect(forLatest).toHaveLength(1);
    // The report part only: the views read no unit progress or manifest.
    expect(getSecurityScan).toHaveBeenCalledWith("latest", {
        parts: "report",
    });
});
