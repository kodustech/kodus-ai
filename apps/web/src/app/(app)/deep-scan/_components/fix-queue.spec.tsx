/** @jest-environment jsdom */
import type { IssueListItem } from "@services/issues/types";
import { getSecurityScan } from "@services/security-scans/fetch";
import type { SecurityScan } from "@services/security-scans/types";
import { fireEvent, render, screen } from "@testing-library/react";

import { FixQueue } from "./fix-queue";

jest.mock("@services/security-scans/fetch", () => ({
    getSecurityScan: jest.fn(),
}));

const repository = { id: "1", host: "github.com" };
const report = (secret: boolean, extra: Record<string, unknown> = {}) => ({
    applicationReport: {
        catalog: false,
        partial: false,
        buckets: [],
        sources: [
            {
                repository: { fullName: "org/app", ...repository },
                ...extra,
                packages: [],
                resources: [],
                partial: false,
                secretRisks: secret
                    ? [
                          {
                              rule: "repository-secret",
                              severity: "high",
                              path: "src/config.ts",
                              line: 3,
                          },
                      ]
                    : [],
            },
        ],
    },
});

it("lists code, repository and earlier-scan fixes in one queue", async () => {
    jest.mocked(getSecurityScan)
        .mockResolvedValueOnce(report(false) as never)
        .mockResolvedValueOnce(report(true) as never);
    const scans = [
        {
            uuid: "new",
            status: "completed",
            contextProfile: "repository",
            repository,
            createdAt: "2026-12-15T12:00:00Z",
        },
        {
            uuid: "old",
            status: "completed",
            contextProfile: "repository",
            repository,
            createdAt: "2026-12-12T12:00:00Z",
        },
    ] as SecurityScan[];
    const findings = [
        {
            uuid: "f1",
            title: "IDOR on invoices",
            severity: "high",
            status: "open",
            filePath: "src/invoices.ts",
        },
    ] as IssueListItem[];
    render(<FixQueue scans={scans} findings={findings} />);
    expect(screen.getByText("IDOR on invoices")).toBeTruthy();
    expect(screen.getByText("Confirmed by a second agent")).toBeTruthy();
    expect(await screen.findByText(/1 fixed since the scan of/)).toBeTruthy();
});

it("opens the lower priority items and closes them again", () => {
    const findings = [
        { uuid: "h", title: "High one", severity: "high", status: "open" },
        { uuid: "m", title: "Medium one", severity: "medium", status: "open" },
    ] as IssueListItem[];
    render(<FixQueue scans={[]} findings={findings} />);
    expect(screen.queryByText("Medium one")).toBeNull();
    fireEvent.click(screen.getByText("Show 1 lower priority"));
    expect(screen.getByText("Medium one")).toBeTruthy();
    fireEvent.click(screen.getByText("Show only the first to fix"));
    expect(screen.queryByText("Medium one")).toBeNull();
});

const two = [
    {
        uuid: "new",
        status: "completed",
        contextProfile: "repository",
        repository,
        createdAt: "2026-12-15T12:00:00Z",
    },
    {
        uuid: "old",
        status: "completed",
        contextProfile: "repository",
        repository,
        createdAt: "2026-12-12T12:00:00Z",
    },
] as unknown as SecurityScan[];

it("does not call credentials fixed when the latest search was cut", async () => {
    jest.mocked(getSecurityScan)
        .mockResolvedValueOnce(report(false, { secretsMore: true }) as never)
        .mockResolvedValueOnce(report(true) as never);
    render(<FixQueue scans={two} findings={[]} />);
    expect(
        await screen.findByText(/Not compared with the scan of/),
    ).toBeTruthy();
    expect(screen.queryByText(/fixed since/)).toBeNull();
});

it("marks a row New when the earlier comparable scan did not list it", async () => {
    jest.mocked(getSecurityScan)
        .mockResolvedValueOnce(report(true) as never)
        .mockResolvedValueOnce(report(false) as never);
    render(<FixQueue scans={two} findings={[]} />);
    expect(await screen.findByText("New")).toBeTruthy();
});

it("does not count a retitled cloud priority as fixed plus new", async () => {
    const cloud = (title: string) => ({
        applicationReport: {
            ...report(false).applicationReport,
            accounts: [
                {
                    connectionId: "c1",
                    name: "prod",
                    status: "read",
                    total: 1,
                    findings: [
                        {
                            severity: "high",
                            kind: "exposure",
                            title: "Public bucket",
                            resource: "b1",
                        },
                    ],
                },
            ],
            cloudPriorities: [
                {
                    title,
                    why: "",
                    impact: "",
                    fix: "",
                    findings: [
                        {
                            account: "prod",
                            severity: "high",
                            kind: "exposure",
                            title: "Public bucket",
                            resource: "b1",
                        },
                    ],
                },
            ],
        },
    });
    jest.mocked(getSecurityScan)
        .mockResolvedValueOnce(cloud("Make buckets private") as never)
        .mockResolvedValueOnce(cloud("Close public buckets") as never);
    render(<FixQueue scans={two} findings={[]} />);
    expect(
        await screen.findByText(/0 new · 0 fixed since the scan of/),
    ).toBeTruthy();
    expect(screen.getByText(/Still open since/)).toBeTruthy();
});

it("does not say a cloud item is fixed when its account name moved to another connection", async () => {
    const cloud = (connectionId: string, withFinding: boolean) => {
        const finding = {
            severity: "high",
            kind: "exposure",
            title: "Public bucket",
            resource: "b1",
        };
        return {
            applicationReport: {
                ...report(false).applicationReport,
                accounts: [
                    {
                        connectionId,
                        name: "prod",
                        status: "read",
                        total: withFinding ? 1 : 0,
                        findings: withFinding ? [finding] : [],
                    },
                ],
                cloudPriorities: withFinding
                    ? [
                          {
                              title: "Make buckets private",
                              why: "",
                              impact: "",
                              fix: "",
                              findings: [{ account: "prod", ...finding }],
                          },
                      ]
                    : [],
            },
        };
    };
    jest.mocked(getSecurityScan)
        .mockResolvedValueOnce(cloud("c2", false) as never)
        .mockResolvedValueOnce(cloud("c1", true) as never);
    render(<FixQueue scans={two} findings={[]} />);
    expect(
        await screen.findByText(/Not compared with the scan of/),
    ).toBeTruthy();
    expect(screen.queryByText(/[1-9]\d* fixed since/)).toBeNull();
});
