/** @jest-environment jsdom */
import type { SecurityScan } from "@services/security-scans/types";
import { fireEvent, render, screen } from "@testing-library/react";

import { SecurityOverview, statusFor } from "./security-overview";

const mockManage = jest.fn(() => false);
jest.mock("@services/permissions/hooks", () => ({
    usePermission: () => mockManage(),
}));
jest.mock("@services/security-scans/fetch", () => ({
    getSecurityScan: jest.fn(async () => ({
        applicationReport: {
            accounts: [
                {
                    connectionId: "a",
                    name: "Prod",
                    status: "failed",
                    cause: "trust-denied",
                    total: 0,
                },
            ],
        },
    })),
}));
jest.mock("../../settings/plugins/_components/cloud-account-check", () => ({
    moduleNames: {},
}));
const failedProd = {
    connectionId: "a",
    name: "Prod",
    status: "failed",
    cause: "trust-denied",
    total: 0,
};
let mockReport: Record<string, unknown> = { accounts: [failedProd] };
jest.mock("@tanstack/react-query", () => ({
    useQuery: ({ enabled }: { enabled: boolean }) => ({
        data: enabled ? { applicationReport: mockReport } : undefined,
    }),
}));
beforeEach(() => {
    mockReport = { accounts: [failedProd] };
});

const scan = {
    repository: { fullName: "acme/api" },
    status: "completed",
    createdAt: "2026-12-17",
    analyses: ["code", "supply"],
    coverage: { unitsFailed: 1 },
} as SecurityScan;
it("shows the latest run per area and separates incomplete coverage from missing history", () => {
    const navigate = jest.fn();
    render(
        <SecurityOverview
            scans={[
                scan,
                {
                    ...scan,
                    repository: { ...scan.repository, fullName: "older/repo" },
                },
            ]}
            navigate={navigate}
        />,
    );
    expect(screen.queryByText("older/repo")).toBeNull();
    expect(screen.getAllByText("No recent scan")).toHaveLength(2);
    fireEvent.click(
        screen.getByRole("button", { name: /Code.*Partly checked/ }),
    );
    fireEvent.click(
        screen.getByRole("button", { name: /Dependencies.*Checked/ }),
    );
    fireEvent.click(screen.getByRole("button", { name: /Cloud/ }));
    expect(navigate.mock.calls).toEqual([
        ["issues"],
        ["dependencies"],
        ["cloud"],
    ]);
});
it("takes a failed scan to its history instead of a previous report", () => {
    const navigate = jest.fn();
    render(
        <SecurityOverview
            scans={[{ ...scan, status: "failed", analyses: ["supply"] }, scan]}
            navigate={navigate}
        />,
    );
    fireEvent.click(
        screen.getByRole("button", { name: /Dependencies.*Not checked/ }),
    );
    expect(navigate).toHaveBeenCalledWith("coverage");
});

it("shows an area the scan only partly read as partial, with what was not read, though the list carries no report", () => {
    render(
        <SecurityOverview
            scans={[
                {
                    ...scan,
                    analyses: ["supply", "infrastructure", "cloud"],
                    coverage: undefined,
                    readGaps: ["cloud", "alerts-off", "secrets"],
                },
            ]}
            navigate={jest.fn()}
        />,
    );
    screen.getByRole("button", { name: /Dependencies.*Not checked/ });
    screen.getByRole("button", { name: /Cloud.*Partly checked/ });
    screen.getByRole("button", { name: /Infrastructure.*Partly checked/ });
    screen.getByText(/not checked for known vulnerabilities/);
    screen.getByText(/possible secrets may be missing/i);
    expect(screen.queryByText("Checked")).toBeNull();
    // No scan reviewed the code: the row says how to get it.
    screen.getByText(/Select Code when you run a scan/);
});
it("keeps an area completed when nothing was left unread", () => {
    render(
        <SecurityOverview
            scans={[{ ...scan, analyses: ["supply"], readGaps: ["cloud"] }]}
            navigate={jest.fn()}
        />,
    );
    screen.getByRole("button", { name: /Dependencies.*Checked/ });
});

const cloudScan = {
    ...scan,
    analyses: ["cloud"],
    coverage: undefined,
    readGaps: ["cloud"],
} as unknown as SecurityScan;
it("names accounts and causes only to plugin managers; others learn only that one was not read", () => {
    mockManage.mockReturnValue(false);
    const { unmount } = render(
        <SecurityOverview scans={[cloudScan]} navigate={jest.fn()} />,
    );
    expect(screen.getByText("A cloud account was not read.")).toBeTruthy();
    expect(screen.queryByText("Prod")).toBeNull();
    unmount();
    mockManage.mockReturnValue(true);
    render(<SecurityOverview scans={[cloudScan]} navigate={jest.fn()} />);
    expect(screen.getByText("Prod")).toBeTruthy();
    // The account row and the area row say the same: one state per account.
    expect(screen.getAllByText("Not checked")).toHaveLength(2);
    screen.getByRole("button", { name: /Cloud.*Not checked/ });
    expect(screen.queryByText(/Partly checked/)).toBeNull();
});

const stopped = {
    ...scan,
    status: "stopped_by_budget",
    analyses: ["code", "supply", "infrastructure", "cloud"],
    hasReport: true,
    readGaps: ["cloud", "alerts-off", "files", "agents", "secrets"],
    coverage: {
        unitsTotal: 2028,
        unitsDone: 6,
        unitsFailed: 0,
        unitsSkippedByBudget: 3,
        filesBeyondPlan: 3896,
    },
} as unknown as SecurityScan;

it("shows what a scan stopped at the spending limit did and did not read, per area", () => {
    mockManage.mockReturnValue(true);
    render(<SecurityOverview scans={[stopped]} navigate={jest.fn()} />);
    screen.getByRole("button", {
        name: /Code.*Stopped at the spending limit/,
    });
    screen.getByText(
        "6 of 5,924 files read. The scan stopped at the spending limit.",
    );
    screen.getByRole("button", { name: /Dependencies.*Not checked/ });
    screen.getByRole("button", { name: /Cloud.*Not checked/ });
    screen.getByText(/not checked for known vulnerabilities/);
    expect(screen.getByText("Prod")).toBeTruthy();
});

it("says a failed scan without a report read none of the other areas, and does not throw", () => {
    mockManage.mockReturnValue(false);
    render(
        <SecurityOverview
            scans={[
                {
                    ...stopped,
                    status: "failed",
                    hasReport: undefined,
                    readGaps: undefined,
                },
            ]}
            navigate={jest.fn()}
        />,
    );
    screen.getByRole("button", { name: /Code.*Failed/ });
    screen.getByRole("button", { name: /Dependencies.*Not checked/ });
    screen.getByRole("button", { name: /Infrastructure.*Not checked/ });
    screen.getByRole("button", { name: /Cloud.*Not checked/ });
    expect(
        screen.getAllByText("The scan ended before it read this area."),
    ).toHaveLength(3);
    screen.getByText(
        "No cloud account was read: the scan ended before it reached the cloud.",
    );
});

it("never says Checked for an area of a failed scan: no stored gap is not proof it was read", () => {
    mockManage.mockReturnValue(false);
    render(
        <SecurityOverview
            scans={[
                {
                    ...stopped,
                    status: "failed",
                    analyses: ["code", "supply"],
                    readGaps: [],
                },
            ]}
            navigate={jest.fn()}
        />,
    );
    screen.getByRole("button", { name: /Code.*Failed/ });
    screen.getByRole("button", { name: /Dependencies.*Not confirmed/ });
    expect(screen.queryByText("Checked")).toBeNull();
    screen.getByText(/The scan failed\./);
});

it("says Partly checked with the count only when some accounts were opened", () => {
    mockManage.mockReturnValue(true);
    mockReport = {
        accounts: [
            failedProd,
            { connectionId: "b", name: "Dev", status: "read", total: 0 },
        ],
    };
    render(<SecurityOverview scans={[cloudScan]} navigate={jest.fn()} />);
    screen.getByRole("button", {
        name: /Cloud.*Partly checked: 1 of 2 accounts not read/,
    });
});

describe("what an area read and found clean", () => {
    const infra = {
        ...scan,
        analyses: ["infrastructure"],
        coverage: undefined,
        hasReport: true,
    } as unknown as SecurityScan;
    const source = (over: Record<string, unknown> = {}) => ({
        packages: [],
        partial: false,
        terraformFiles: 312,
        ...over,
    });

    it("says Read 312 Terraform files: no issues only with no gap and no items", () => {
        mockReport = { sources: [source()] };
        render(<SecurityOverview scans={[infra]} navigate={jest.fn()} />);
        screen.getByText(/Read 312 Terraform files: no issues\./);
    });

    it("says the container files were read and no Terraform was found when only the package list was cut", () => {
        mockReport = {
            sources: [
                source({
                    terraformFiles: undefined,
                    containerFiles: 34,
                    partial: true,
                    partialCauses: { packages: true },
                }),
            ],
        };
        render(
            <SecurityOverview
                scans={[{ ...infra, readGaps: ["packages"] } as SecurityScan]}
                navigate={jest.fn()}
            />,
        );
        screen.getByText(/Read 34 Docker files: no issues\./);
        screen.getByText(/No Terraform files found\./);
    });

    it("never says no issues of a Dockerfile whose image is not pinned", () => {
        mockReport = {
            sources: [
                source({
                    terraformFiles: undefined,
                    containerFiles: 1,
                    repository: { id: "1", fullName: "acme/api" },
                    resources: [
                        {
                            kind: "image",
                            name: "python:3.12-slim",
                            path: "Dockerfile",
                            line: 1,
                        },
                    ],
                }),
            ],
        };
        render(<SecurityOverview scans={[infra]} navigate={jest.fn()} />);
        screen.getByText(/Read 1 Docker file\./);
        screen.getByText(/No Terraform files found\./);
        expect(screen.queryByText(/no issues/)).toBeNull();
    });

    it("counts a compose file that did not parse and names it", () => {
        mockReport = {
            sources: [
                source({
                    terraformFiles: undefined,
                    containerFiles: 34,
                    containerRisks: [{}, {}],
                    containerUnread: ["deploy/docker-compose.yml"],
                    partial: true,
                    partialCauses: { containers: true },
                }),
            ],
        };
        render(
            <SecurityOverview
                scans={[{ ...infra, readGaps: ["containers"] } as SecurityScan]}
                navigate={jest.fn()}
            />,
        );
        screen.getByText(
            /Read 33 of 34 Docker files: 2 issues\. 1 not read: deploy\/docker-compose\.yml\./,
        );
        expect(screen.queryByText(/No Terraform files found\./)).toBeNull();
    });

    it("says what was not read when the area has a gap, and nothing clean", () => {
        mockReport = {
            sources: [
                source({
                    terraformFiles: 280,
                    terraformRisks: [{ rule: "r" }, { rule: "r2" }],
                    agentCoverage: { workflows: { found: 10, read: 8 } },
                }),
            ],
        };
        render(
            <SecurityOverview
                scans={[{ ...infra, readGaps: ["files"] } as SecurityScan]}
                navigate={jest.fn()}
            />,
        );
        expect(screen.queryByText(/Terraform files: no issues/)).toBeNull();
        screen.getByText(
            /Read 8 of 10 workflow and agent files: 0 issues\. 2 not read\./,
        );
    });

    it("says no advisories only when the lookup ran", () => {
        const supply = { ...infra, analyses: ["supply"] } as SecurityScan;
        const pkg = { name: "a", version: "1.0.0", advisories: [] };
        mockReport = {
            sources: [source({ packages: [pkg], advisoriesChecked: true })],
        };
        const { unmount } = render(
            <SecurityOverview scans={[supply]} navigate={jest.fn()} />,
        );
        screen.getByText(/Read 1 package: no advisories\./);
        unmount();
        mockReport = { sources: [source({ packages: [pkg] })] };
        render(<SecurityOverview scans={[supply]} navigate={jest.fn()} />);
        expect(screen.queryByText(/no advisories/)).toBeNull();
    });
});

it("leaves Cloud out for a repository whose scans never read the accounts", () => {
    const { rerender } = render(
        <SecurityOverview
            scans={[scan]}
            repository="acme/api"
            navigate={jest.fn()}
        />,
    );
    expect(screen.queryByRole("button", { name: /Cloud/ })).toBeNull();
    rerender(<SecurityOverview scans={[scan]} navigate={jest.fn()} />);
    screen.getByRole("button", { name: /Cloud.*No recent scan/ });
});

it("never calls dependencies checked, in whole or in part, when no lockfile lists them", () => {
    const scan = {
        status: "completed",
        hasReport: true,
        readGaps: ["no-lockfile"],
    } as unknown as SecurityScan;
    expect(statusFor(scan, "supply")).toBe("Not checked");
    expect(statusFor(scan, "infrastructure")).toBe("Checked");
});
