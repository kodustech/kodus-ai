/** @jest-environment jsdom */
import {
    fireEvent,
    render,
    screen,
    waitFor,
    within,
} from "@testing-library/react";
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
let mockScans: unknown[] = [];
const mockAsked: unknown[] = [];
let mockScansQuery = {};
let mockScannedRepositories: unknown[] = [];
jest.mock("@services/security-scans/hooks", () => ({
    useSecurityScans: (repository?: unknown) => {
        mockAsked.push(repository);
        return { data: mockScans, isFetched: true, ...mockScansQuery };
    },
    useScannedRepositories: () => ({ data: mockScannedRepositories }),
}));
let mockNoIssues = false;
jest.mock("@services/issues/hooks", () => ({
    useIssues: () => ({
        data: (mockNoIssues ? [] : ["billing", "shop"]).map((name) => ({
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
            evidence: { verified: true },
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
jest.mock("./_components/cloud-accounts", () => ({
    CloudAccounts: ({ scan }: { scan?: { uuid: string } }) => (
        <p>cloud accounts from {scan?.uuid ?? "none"}</p>
    ),
}));
jest.mock("@services/security-scans/threat-model", () => ({
    useThreatModel: () => ({}),
}));
jest.mock("./_components/fix-queue", () => ({
    FixQueue: ({ navigate }: { navigate: (view: string) => void }) => (
        <button type="button" onClick={() => navigate("dependencies")}>
            queue navigate
        </button>
    ),
}));
jest.mock("./_components/schedules-dialog", () => ({
    SchedulesButton: () => null,
}));
jest.mock("./_components/scan-history", () => ({
    LinkedScanSheet: () => null,
    ScanHistory: () => null,
}));
jest.mock("./_components/scan-status-banner", () => ({
    ScanStatusBanner: () => <p>scan status banner</p>,
}));
jest.mock("./_components/severity-summary", () => ({
    SeveritySummary: () => null,
}));
// The real copy button: what reaches the clipboard is what is asserted.
jest.mock("@services/issues/fetch", () => ({
    FixPromptSelectionTooLarge: class extends Error {},
    getIssuesFixPrompt: jest.fn(async (ids: string[]) => ({
        prompt: `fix ${ids.join(",")}`,
        included: ids,
        skipped: [],
    })),
}));
jest.mock("src/app/(app)/settings/_components/context", () => ({
    useFeatureFlags: () => ({ deepScan: true }),
}));
jest.mock("@components/ui/toaster/use-toast", () => ({ toast: jest.fn() }));
jest.mock("src/core/utils/clipboard", () => ({
    copySelectedText: () => false,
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

it("selects a repository on Overview and scopes the count and copy action", async () => {
    global.ResizeObserver = class {
        observe() {}
        unobserve() {}
        disconnect() {}
    };
    Element.prototype.scrollIntoView = jest.fn();
    render(
        <NuqsTestingAdapter hasMemory>
            <DeepScanPage />
        </NuqsTestingAdapter>,
    );
    expect(screen.getByText("Security")).toBeTruthy();
    expect(screen.getByText("2 open code findings")).toBeTruthy();
    fireEvent.click(screen.getByRole("combobox", { name: "All repositories" }));
    fireEvent.click(await screen.findByRole("option", { name: "shop" }));
    fireEvent.click(
        await screen.findByRole("button", { name: /View findings/ }),
    );
    const section = (
        await screen.findByRole("heading", { name: "Code findings" })
    ).closest("section")!;
    const writeText = jest.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: { writeText },
    });
    fireEvent.click(
        await within(section).findByRole("button", { name: /Copy fix prompt/ }),
    );
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("fix shop"));
    expect(within(section).queryByText("billing finding")).toBeNull();
    expect(within(section).getByRole("tab", { name: /Open\s*1/ })).toBeTruthy();
    fireEvent.click(screen.getByRole("combobox", { name: "shop" }));
    fireEvent.click(
        await screen.findByRole("option", { name: "All repositories" }),
    );
    expect(await within(section).findByText("billing finding")).toBeTruthy();
});

it.each([
    ["code", "Findings"],
    ["supply", "Dependencies"],
    ["cloud", "Infrastructure"],
    ["infrastructure", "Infrastructure"],
    ["unknown", "Overview"],
])("keeps the %s link on %s", (view, label) => {
    render(
        <NuqsTestingAdapter searchParams={{ view }}>
            <DeepScanPage />
        </NuqsTestingAdapter>,
    );
    expect(
        screen.getByRole("tab", { name: label, selected: true }),
    ).toBeTruthy();
});

it.each([
    ["stopped_by_budget", true],
    ["failed", true],
    ["completed", false],
])("shows the scan status banner for a newest %s scan: %s", (status, shown) => {
    global.ResizeObserver = class {
        observe() {}
        unobserve() {}
        disconnect() {}
    };
    mockScans = [
        {
            uuid: "s",
            organizationId: "org",
            status,
            analyses: ["code"],
            repository: { id: "shop", fullName: "acme/shop" },
            createdAt: "2026-12-17",
        },
    ];
    try {
        render(
            <NuqsTestingAdapter hasMemory>
                <DeepScanPage />
            </NuqsTestingAdapter>,
        );
        expect(!!screen.queryByText("scan status banner")).toBe(shown);
    } finally {
        mockScans = [];
    }
});

it("hands the fix queue a navigate that switches the tab", () => {
    render(
        <NuqsTestingAdapter hasMemory>
            <DeepScanPage />
        </NuqsTestingAdapter>,
    );
    fireEvent.click(screen.getByText("queue navigate"));
    expect(
        screen.getByRole("tab", { name: "Dependencies", selected: true }),
    ).toBeTruthy();
});

it("says so when nothing was scanned yet: fetched, no scans, no error", () => {
    mockScans = [];
    render(
        <NuqsTestingAdapter hasMemory>
            <DeepScanPage />
        </NuqsTestingAdapter>,
    );
    expect(screen.getByText("scan status banner")).toBeTruthy();
});

it("never reads 'No open code findings' as clean when only part of the code was read", () => {
    mockNoIssues = true;
    mockScans = [
        {
            uuid: "s",
            organizationId: "org",
            status: "completed",
            analyses: ["code"],
            repository: { id: "shop", fullName: "acme/shop" },
            createdAt: "2026-12-17",
            coverage: {
                unitsTotal: 2027,
                unitsDone: 4,
                unitsFailed: 0,
                unitsSkippedByBudget: 0,
                filesBeyondPlan: 3896,
            },
        },
    ];
    try {
        render(
            <NuqsTestingAdapter hasMemory>
                <DeepScanPage />
            </NuqsTestingAdapter>,
        );
        expect(
            screen.getByText(
                "No open code findings in the 4 of 2,027 files read in full",
            ),
        ).toBeTruthy();
    } finally {
        mockNoIssues = false;
        mockScans = [];
    }
});

it("shows the cloud accounts of the newest scan that kept its cloud read, a budget stop included", () => {
    global.ResizeObserver = class {
        observe() {}
        unobserve() {}
        disconnect() {}
    };
    const scan = (
        uuid: string,
        status: string,
        createdAt: string,
        extra = {},
    ) => ({
        uuid,
        organizationId: "org",
        status,
        analyses: ["code", "cloud"],
        contextProfile: "c_1",
        repository: { id: "shop", fullName: "acme/shop" },
        createdAt,
        ...extra,
    });
    mockScans = [
        scan("failed-no-accounts", "failed", "2026-12-21T20:00:00Z"),
        scan("budget-stop", "stopped_by_budget", "2026-12-21T19:00:00Z", {
            hasReport: true,
        }),
        scan("older-completed", "completed", "2026-12-20T10:00:00Z", {
            hasReport: true,
        }),
    ];
    try {
        render(
            <NuqsTestingAdapter searchParams={{ view: "cloud" }}>
                <DeepScanPage />
            </NuqsTestingAdapter>,
        );
        expect(
            screen.getByText("cloud accounts from budget-stop"),
        ).toBeTruthy();
    } finally {
        mockScans = [];
    }
});

const anyRepositoryScan = (id: string, status: string) => ({
    uuid: "s",
    organizationId: "org",
    status,
    analyses: ["code"],
    repository: {
        id,
        name: id,
        fullName: `acme/${id}`,
        platform: "GITHUB",
        host: "example.test",
    },
    createdAt: "2026-12-17",
});

it("puts what to fix above how the last scan ended, across repositories", () => {
    mockScans = [anyRepositoryScan("shop", "failed")];
    const { unmount } = render(
        <NuqsTestingAdapter hasMemory>
            <DeepScanPage />
        </NuqsTestingAdapter>,
    );
    const follows = () =>
        screen
            .getByText("queue navigate")
            .compareDocumentPosition(screen.getByText("scan status banner")) &
        Node.DOCUMENT_POSITION_FOLLOWING;
    try {
        expect(follows()).toBeTruthy();
        unmount();
        // A scan running now stays on top.
        mockScans = [anyRepositoryScan("shop", "running")];
        render(
            <NuqsTestingAdapter hasMemory>
                <DeepScanPage />
            </NuqsTestingAdapter>,
        );
        expect(follows()).toBeFalsy();
    } finally {
        mockScans = [];
    }
});

it("asks for the picked repository's own scans, one outside the recent list included", async () => {
    // Scanned long ago: neither a recent scan nor an open finding names it.
    mockScannedRepositories = [
        {
            id: "old",
            name: "old",
            fullName: "acme/old",
            platform: "GITHUB",
            host: "example.test",
        },
    ];
    try {
        render(
            <NuqsTestingAdapter searchParams={{ view: "threats" }} hasMemory>
                <DeepScanPage />
            </NuqsTestingAdapter>,
        );
        // With no repository picked, the threat model offers them.
        fireEvent.click(
            await screen.findByRole("button", { name: "acme/old" }),
        );
        await waitFor(() =>
            expect(mockAsked).toContainEqual({
                id: "old",
                platform: "GITHUB",
                host: "example.test",
            }),
        );
        expect(
            await screen.findByText(/No scan of this repository yet/),
        ).toBeTruthy();
    } finally {
        mockScannedRepositories = [];
    }
});

it("keeps what loaded when a refresh fails, and says it may be old", () => {
    mockScans = [anyRepositoryScan("shop", "completed")];
    // What react-query reports once data is held and the next read fails.
    mockScansQuery = { isError: true, isRefetchError: true };
    try {
        render(
            <NuqsTestingAdapter hasMemory>
                <DeepScanPage />
            </NuqsTestingAdapter>,
        );
        expect(screen.getByText("queue navigate")).toBeTruthy();
        expect(screen.getByText(/Could not refresh/)).toBeTruthy();
        expect(screen.queryByText("Could not load recent scans.")).toBeNull();
    } finally {
        mockScansQuery = {};
        mockScans = [];
    }
});
