/** @jest-environment jsdom */
import { fireEvent, render, screen, within } from "@testing-library/react";
import { NuqsTestingAdapter } from "nuqs/adapters/testing";

import DeepScanPage from "./page";

jest.mock("src/core/providers/auth.provider", () => ({
    useAuth: () => ({ organizationId: "org" }),
}));
jest.mock("src/core/providers/permissions.provider", () => ({
    usePermissions: () => ({}),
}));
jest.mock("src/core/utils/permission-map", () => ({
    hasPermission: () => true,
}));
jest.mock("@services/security-scans/hooks", () => ({
    useSecurityScans: () => ({ data: [], isFetched: true }),
}));
jest.mock("@services/issues/hooks", () => ({
    useIssues: () => ({
        data: ["billing", "shop"].map((name) => ({
            repository: {
                id: name,
                name,
                platform: "GITHUB",
                host: "example.test",
            },
            uuid: name,
            title: name + " finding",
            source: "security_scan",
            status: "open",
            severity: "high",
            filePath: "src/app.ts",
            createdAt: "2026-01-01",
        })),
    }),
}));
jest.mock(
    "../issues/_components/security-scan/use-refresh-issues-as-scans-progress",
    () => ({ useRefreshIssuesAsScansProgress: () => {} }),
);
jest.mock("../issues/_components/issue-details-right-sheet", () => ({
    IssueDetailsRightSheet: () => null,
}));
jest.mock(
    "../issues/_components/security-scan/run-security-scan-dialog",
    () => ({ RunSecurityScanButton: () => null }),
);
jest.mock("./_components/schedules-dialog", () => ({
    SchedulesButton: () => null,
}));
jest.mock("./_components/scan-history", () => ({
    ScanHistoryButton: () => null,
}));
jest.mock("./_components/scan-status-banner", () => ({
    ScanStatusBanner: () => null,
}));
jest.mock("./_components/severity-summary", () => ({
    SeveritySummary: () => null,
}));
jest.mock("../issues/_components/copy-fix-prompt-button", () => ({
    CopyFixPromptButton: ({ ids }: { ids: string[] }) => (
        <button>Copy {ids.join(",")}</button>
    ),
}));
jest.mock("../issues/_components/status-badge", () => ({
    StatusBadge: () => null,
}));
jest.mock("@components/system/issue-severity-level-badge", () => ({
    IssueSeverityLevelBadge: () => null,
}));
jest.mock("@components/ui/page", () => ({
    Page: { Root: "main", Header: "header", Title: "h1", Content: "div" },
}));
jest.mock("@components/ui/badge", () => ({ Badge: "span" }));

it("selects a repository beside Findings and scopes the count and copy action", async () => {
    global.ResizeObserver = class {
        observe() {}
        unobserve() {}
        disconnect() {}
    };
    Element.prototype.scrollIntoView = jest.fn();
    render(
        <NuqsTestingAdapter>
            <DeepScanPage />
        </NuqsTestingAdapter>,
    );
    const section = screen
        .getByRole("heading", { name: "Findings" })
        .closest("section")!;
    fireEvent.click(
        within(section).getByRole("combobox", { name: "All repositories" }),
    );
    fireEvent.click(await screen.findByRole("option", { name: "shop" }));
    expect(await within(section).findByText("Copy shop")).toBeTruthy();
    expect(within(section).queryByText("billing finding")).toBeNull();
    expect(within(section).getByRole("tab", { name: /Open\s*1/ })).toBeTruthy();
    fireEvent.click(within(section).getByRole("combobox", { name: "shop" }));
    fireEvent.click(
        await screen.findByRole("option", { name: "All repositories" }),
    );
    expect(await within(section).findByText("billing finding")).toBeTruthy();
});
