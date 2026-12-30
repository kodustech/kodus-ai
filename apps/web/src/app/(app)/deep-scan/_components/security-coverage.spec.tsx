/** @jest-environment jsdom */
import type { IssueListItem } from "@services/issues/types";
import { useAcceptedRisks } from "@services/security-scans/accepted-risks";
import { getSecurityScan } from "@services/security-scans/fetch";
import type { SecurityScan } from "@services/security-scans/types";
import { screen, within } from "@testing-library/react";
import { NuqsTestingAdapter } from "nuqs/adapters/testing";

import { SecurityCoverage } from "./security-coverage";
import { renderWithQuery as render } from "./testing/render-with-query";

// Only what became of earlier findings is under test here.
jest.mock("./security-overview", () => ({
    ...jest.requireActual("./security-overview"),
    SecurityOverview: () => null,
}));
jest.mock("./scan-history", () => ({ ScanHistory: () => null }));
jest.mock("./scan-status-banner", () => ({ ScanStatusBanner: () => null }));
jest.mock("./application-context", () => ({ ApplicationResults: () => null }));
jest.mock("./cloud-accounts", () => ({ CloudAccounts: () => null }));
jest.mock("./cloud-account-rows", () => ({ CloudAccountRows: () => null }));

const Coverage = (
    props: Pick<
        React.ComponentProps<typeof SecurityCoverage>,
        "scans" | "findings"
    >,
) => (
    <NuqsTestingAdapter hasMemory>
        <SecurityCoverage
            {...props}
            allScans={props.scans}
            repository=""
            navigate={jest.fn()}
        />
    </NuqsTestingAdapter>
);

jest.mock("@services/security-scans/accepted-risks", () => ({
    useAcceptedRisks: jest.fn(() => ({ marks: [] })),
    acceptedRisksQuery: jest.fn(),
}));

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
    render(<Coverage scans={two} findings={[]} />);
    expect(
        await screen.findByText(/Not compared with the scan of/),
    ).toBeTruthy();
    expect(screen.queryByRole("list", { name: "Fixed" })).toBeNull();
});

it("does not say files went unread when the latest scan was not asked to read the area", async () => {
    const [latest, earlier] = two;
    const container = report(false, {
        containerRisks: [
            {
                rule: "container-ai-server-open",
                severity: "medium",
                path: "Dockerfile",
                line: 1,
            },
        ],
    });
    jest.mocked(getSecurityScan)
        .mockReset()
        .mockResolvedValueOnce(report(false) as never)
        .mockResolvedValueOnce(container as never);
    render(
        <Coverage
            scans={[
                { ...latest, analyses: ["supply"] },
                { ...earlier, analyses: ["supply", "infrastructure"] },
            ]}
            findings={[]}
        />,
    );
    expect(
        await screen.findByText(
            /container setup \(only one of the two scans covered it\)/,
        ),
    ).toBeTruthy();
});

it("tells what a full read of both scans no longer lists", async () => {
    jest.mocked(getSecurityScan)
        .mockReset()
        .mockResolvedValueOnce(report(false) as never)
        .mockResolvedValueOnce(report(true) as never);
    render(<Coverage scans={two} findings={[]} />);
    expect(
        await screen.findByText("After the scan of 2026-12-15: 1 fixed."),
    ).toBeTruthy();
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
    render(<Coverage scans={two} findings={[]} />);
    expect(
        await screen.findByText(/Not compared with the scan of/),
    ).toBeTruthy();
    expect(screen.queryByRole("list", { name: "Fixed" })).toBeNull();
});

describe("what happened to earlier findings", () => {
    const codeScan = {
        uuid: "latest",
        status: "stopped_by_budget",
        analyses: ["code"],
        commitSha: "bbbbbbbbbb",
        repository: { ...repository, fullName: "org/app" },
        createdAt: "2026-12-15T12:00:00Z",
        coverage: {
            examinedFiles: ["src/read.ts"],
            examinedByClass: [
                { vulnerabilityClass: "authz", filePaths: ["src/read.ts"] },
            ],
        },
    } as unknown as SecurityScan;
    const earlier = {
        severity: "high",
        source: "security_scan",
        vulnerabilityClass: "authz",
        repository: { ...repository, name: "app" },
        createdAt: "2026-12-01T12:00:00Z",
        lastSeenCommitSha: "aaaaaaaaaa",
        evidence: { verified: true },
    };

    it("never counts as fixed a finding in a file the scan stopped before reading, nor one gone only at another commit", () => {
        const findings = [
            {
                ...earlier,
                uuid: "gone",
                title: "Invoices readable by anyone",
                status: "resolved",
                filePath: "src/read.ts",
                lastMissedScanId: "latest",
                verifiedFixes: [{ number: 7, url: "https://git.example/pr/7" }],
            },
            {
                ...earlier,
                uuid: "moved",
                title: "Reports readable by anyone",
                status: "resolved",
                filePath: "src/read.ts",
                lastMissedScanId: "latest",
            },
            {
                ...earlier,
                uuid: "cut",
                title: "Exports readable by anyone",
                status: "open",
                filePath: "src/export.ts",
            },
        ] as IssueListItem[];
        render(<Coverage scans={[codeScan]} findings={findings} />);
        const fixed = within(screen.getByRole("list", { name: "Fixed" }));
        expect(fixed.getByText(/Invoices readable by anyone/)).toBeTruthy();
        expect(fixed.getByText("Pull request #7")).toBeTruthy();
        expect(fixed.queryByText(/Exports readable by anyone/)).toBeNull();
        // Another commit alone is no proof the file changed.
        expect(fixed.queryByText(/Reports readable by anyone/)).toBeNull();
        const notChecked = within(
            screen.getByRole("list", { name: "Not counted as fixed" }),
        );
        expect(
            notChecked.getByText(
                /Exports readable by anyone\. Not checked again/,
            ),
        ).toBeTruthy();
        expect(
            notChecked.getByText(
                /Reports readable by anyone\. Not found again, but Kodus cannot tell/,
            ),
        ).toBeTruthy();
        expect(
            screen.getByText(
                "After the scan of 2026-12-15: 1 fixed, 2 findings not counted as fixed.",
            ),
        ).toBeTruthy();
    });

    it("lists a dismissed finding with who, why and when to look again", () => {
        const findings = [
            {
                ...earlier,
                uuid: "dismissed",
                title: "Admin route without a check",
                status: "dismissed",
                filePath: "src/admin.ts",
                dismissal: {
                    category: "will-not-fix",
                    reason: "Route is removed next release",
                    by: { email: "lead@example.com" },
                    at: "2026-12-14T00:00:00Z",
                    until: "2099-01-31T00:00:00Z",
                },
            },
        ] as IssueListItem[];
        render(<Coverage scans={[codeScan]} findings={findings} />);
        const deferred = within(screen.getByRole("list", { name: "Deferred" }));
        expect(
            deferred.getByText(
                /Admin route without a check\. Will not fix\. Decided by lead@example\.com on 2026-12-14\. Look at it again by 2099-01-31\./,
            ),
        ).toBeTruthy();
        expect(
            deferred.getByText("Why: “Route is removed next release”"),
        ).toBeTruthy();
    });

    it("lists an accepted check by the title the report gives it, with why and the review date", async () => {
        jest.mocked(useAcceptedRisks).mockReturnValue({
            marks: [
                {
                    key: "secret:repository-secret",
                    reason: "Test fixture value",
                    by: "ops@example.com",
                    at: "2026-12-01T00:00:00Z",
                    until: "2099-03-01T23:59:59Z",
                },
            ],
        } as never);
        // Answers queued by earlier tests are not this test's.
        jest.mocked(getSecurityScan).mockReset();
        jest.mocked(getSecurityScan).mockResolvedValue(report(true) as never);
        render(
            <Coverage
                scans={[
                    {
                        ...codeScan,
                        status: "completed",
                        teamId: "t",
                        contextProfile: "repository",
                    } as SecurityScan,
                ]}
                findings={[]}
            />,
        );
        // The report loads after the first render: wait for its titles.
        expect(
            await screen.findByText(
                /^Credential written in the repository\. Risk accepted/,
            ),
        ).toBeTruthy();
        const deferred = within(screen.getByRole("list", { name: "Deferred" }));
        expect(
            deferred.getByText(
                /Risk accepted\. Decided by ops@example\.com on 2026-12-01\. Look at it again by 2099-03-01\./,
            ),
        ).toBeTruthy();
        expect(deferred.queryByText(/^secret:repository-secret/)).toBeNull();
        jest.mocked(useAcceptedRisks).mockReturnValue({ marks: [] } as never);
    });
});
