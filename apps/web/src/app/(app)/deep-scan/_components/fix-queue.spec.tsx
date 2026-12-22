/** @jest-environment jsdom */
import type { IssueListItem } from "@services/issues/types";
import { useAcceptedRisks } from "@services/security-scans/accepted-risks";
import { getSecurityScan } from "@services/security-scans/fetch";
import type { SecurityScan } from "@services/security-scans/types";
import { fireEvent, screen, within } from "@testing-library/react";
import { NuqsTestingAdapter } from "nuqs/adapters/testing";

import { FixQueue as Queue } from "./fix-queue";
import { renderWithQuery as render } from "./testing/render-with-query";

jest.mock("../../issues/_components/copy-fix-prompt-button", () => ({
    CopyFixPromptButton: ({ ids }: { ids: string[] }) => (
        <button type="button">Copy fix prompt {ids.join(",")}</button>
    ),
}));

const FixQueue = (props: React.ComponentProps<typeof Queue>) => (
    <NuqsTestingAdapter hasMemory>
        <Queue {...props} />
    </NuqsTestingAdapter>
);

jest.mock("@services/security-scans/accepted-risks", () => ({
    useAcceptedRisks: jest.fn(() => ({ marks: [] })),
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
            evidence: { verified: true },
        },
    ] as IssueListItem[];
    render(<FixQueue scans={scans} findings={findings} />);
    expect(screen.getByText("IDOR on invoices")).toBeTruthy();
    expect(screen.getByText("Confirmed by a second read")).toBeTruthy();
    expect(
        await screen.findByText("After the scan of 2026-12-15: 1 fixed."),
    ).toBeTruthy();
});

it("opens the lower priority items and closes them again", () => {
    const findings = [
        {
            uuid: "h",
            title: "High one",
            severity: "high",
            status: "open",
            evidence: { verified: true },
        },
        {
            uuid: "m",
            title: "Medium one",
            severity: "medium",
            status: "open",
            evidence: { verified: true },
        },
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
    expect(screen.queryByRole("list", { name: "Fixed" })).toBeNull();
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
    expect(await screen.findByText(/0 new since the scan of/)).toBeTruthy();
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
    expect(screen.queryByRole("list", { name: "Fixed" })).toBeNull();
});

const full = (extra: Record<string, unknown>) => ({
    applicationReport: {
        ...report(false).applicationReport,
        ...extra,
    },
});
const stopped = {
    uuid: "stop",
    status: "stopped_by_budget",
    hasReport: true,
    contextProfile: "repository",
    repository,
    createdAt: "2026-12-16T12:00:00Z",
} as unknown as SecurityScan;
const cloudReport = {
    cloudPriorities: [
        {
            title: "Make buckets private",
            why: "",
            impact: "",
            fix: "Turn on block public access for the account.",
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
};
const packageReport = {
    monitoring: {
        enabled: true,
        packages: [
            {
                name: "lodash",
                version: "4.17.0",
                urgency: "now",
                upgradeTo: "4.17.21",
                advisories: [{ id: "A", severity: "high", fixed: "4.17.21" }],
            },
        ],
    },
};

it("reads a stopped newest scan and tells it is a sample", async () => {
    jest.mocked(getSecurityScan)
        .mockReset()
        .mockResolvedValueOnce(
            full({ ...cloudReport, ...packageReport }) as never,
        )
        .mockResolvedValueOnce(report(false) as never);
    render(<FixQueue scans={[stopped, two[1]]} findings={[]} />);
    expect(await screen.findByText("lodash@4.17.0")).toBeTruthy();
    expect(screen.getByText("Make buckets private")).toBeTruthy();
    expect(
        screen.getByText(/which stopped at the spending limit/),
    ).toBeTruthy();
    expect(screen.getByText("Upgrade to 4.17.21.")).toBeTruthy();
    expect(
        screen.getByText("Turn on block public access for the account."),
    ).toBeTruthy();
});

it("opens the tab of a package, check or cloud row", async () => {
    jest.mocked(getSecurityScan)
        .mockReset()
        .mockResolvedValueOnce(
            full({
                ...cloudReport,
                ...packageReport,
                sources: [
                    {
                        ...(report(false).applicationReport
                            .sources[0] as object),
                        secretRisks: [
                            {
                                rule: "repository-secret",
                                severity: "high",
                                path: "src/config.ts",
                                line: 3,
                            },
                        ],
                    },
                ],
            }) as never,
        )
        .mockResolvedValueOnce(undefined as never);
    const navigate = jest.fn();
    render(<FixQueue scans={[stopped]} findings={[]} navigate={navigate} />);
    await screen.findByText("lodash@4.17.0");
    const buttons = screen.getAllByRole("button", { name: "Open" });
    expect(buttons).toHaveLength(3);
    buttons.forEach((b) => fireEvent.click(b));
    expect(navigate.mock.calls.map((c) => c[0]).sort()).toEqual([
        "dependencies",
        "infrastructure",
        "infrastructure",
    ]);
    // The row's own key goes with the view, so the tab opens at that row.
    expect(navigate.mock.calls.map((c) => c[2])).toEqual(
        expect.arrayContaining(["lodash@4.17.0", "secret:repository-secret"]),
    );
});

it("gives a check, a package and a cloud row a short fix, the full fix, and a prompt; a failed account is a row", async () => {
    const copy = jest.fn().mockReturnValue(true);
    const { ClipboardHelpers } = jest.requireActual("src/core/utils/clipboard");
    ClipboardHelpers.copyTextToClipboard = copy;
    jest.mocked(getSecurityScan)
        .mockReset()
        .mockResolvedValueOnce(
            full({
                ...cloudReport,
                ...packageReport,
                accounts: [
                    {
                        connectionId: "c9",
                        name: "staging",
                        status: "failed",
                        cause: "expired",
                        total: 0,
                        findings: [],
                    },
                ],
                sources: [
                    {
                        ...(report(false).applicationReport
                            .sources[0] as object),
                        agentRisks: [
                            {
                                rule: "workflow-unpinned-action",
                                severity: "high",
                                path: ".github/workflows/deploy.yml",
                                line: 3,
                            },
                        ],
                    },
                ],
            }) as never,
        )
        .mockResolvedValueOnce(undefined as never);
    render(<FixQueue scans={[stopped]} findings={[]} navigate={jest.fn()} />);
    await screen.findByText("lodash@4.17.0");
    expect(screen.getByText("Cloud account staging was not read")).toBeTruthy();
    const prompts = screen.getAllByRole("button", { name: "Copy prompt" });
    // check, package, cloud priority, failed account
    expect(prompts).toHaveLength(4);
    expect(screen.getAllByRole("button", { name: "Open" })).toHaveLength(4);
    // The check's fix opens in full, with the ready block.
    screen
        .getAllByRole("button", { name: "Show full fix" })
        .forEach((b) => fireEvent.click(b));
    expect(screen.getByText(/package-ecosystem: github-actions/)).toBeTruthy();
    prompts.forEach((b) => fireEvent.click(b));
    const text = copy.mock.calls
        .map((c) => c[0] as string)
        .find((t) => t.includes("workflow"))!;
    expect(text).toContain("repository: ");
    expect(text).toContain(".github/workflows/deploy.yml:3");
    expect(text).toContain("how to fix:");
    expect(text).toContain("Re-run Deep Scan to verify.");
});

it("gives a code row the Open button and the copy prompt for its finding", async () => {
    jest.mocked(getSecurityScan)
        .mockReset()
        .mockResolvedValue({} as never);
    const findings = [
        { uuid: "uuid-1", title: "IDOR", severity: "high", status: "open" },
    ] as IssueListItem[];
    render(<FixQueue scans={[]} findings={findings} navigate={jest.fn()} />);
    expect(screen.getByRole("button", { name: "Open" })).toBeTruthy();
    expect(
        screen.getByRole("button", { name: "Copy fix prompt uuid-1" }),
    ).toBeTruthy();
});

it("lists code findings only when the report could not be loaded", async () => {
    jest.mocked(getSecurityScan)
        .mockReset()
        .mockResolvedValue({} as never);
    const findings = [
        {
            uuid: "u",
            title: "IDOR",
            severity: "high",
            status: "open",
            evidence: { verified: true },
        },
    ] as IssueListItem[];
    render(<FixQueue scans={[stopped]} findings={findings} />);
    expect(await screen.findByText(/could not be loaded/)).toBeTruthy();
    expect(screen.getByText("IDOR")).toBeTruthy();
});

it("never says fixed since for a credential area the stopped scan did not read in full", async () => {
    jest.mocked(getSecurityScan)
        .mockReset()
        .mockResolvedValueOnce(report(false, { secretsMore: true }) as never)
        .mockResolvedValueOnce(report(true) as never);
    render(
        <FixQueue
            scans={[{ ...stopped, analyses: undefined }, two[1]]}
            findings={[]}
        />,
    );
    await screen.findByText(/Not compared with the scan of/);
    expect(screen.queryByRole("list", { name: "Fixed" })).toBeNull();
});

it("calls a finding nobody re-checked reported, not confirmed", () => {
    const findings = [
        { uuid: "u", title: "Unjudged", severity: "high", status: "open" },
        {
            uuid: "j",
            title: "Failed check",
            severity: "high",
            status: "open",
            evidence: { verified: false },
        },
    ] as IssueListItem[];
    render(<FixQueue scans={[]} findings={findings} />);
    expect(screen.getAllByText("Reported, not re-checked")).toHaveLength(2);
    expect(screen.queryByText("Confirmed by a second read")).toBeNull();
});

it("shows what a code finding needs, the files it touches and its owner under its title", () => {
    const findings = [
        {
            uuid: "n1",
            title: "IDOR on invoices",
            severity: "high",
            status: "open",
            filePath: "src/invoices.ts",
            owner: { gitId: "x", username: "billing", origin: "codeowners" },
            evidence: {
                verified: true,
                foothold: "an authenticated user of the tenant",
                attackPath: [
                    { file: "src/a.ts", line: 1, note: "entry" },
                    { file: "src/b.ts", line: 2, note: "sink" },
                ],
            },
        },
        {
            uuid: "n2",
            title: "No hint",
            severity: "high",
            status: "open",
            evidence: { verified: false },
        },
    ] as IssueListItem[];
    render(<FixQueue scans={[]} findings={findings} />);
    const needs = screen.getAllByTestId("queue-needs");
    expect(needs).toHaveLength(1);
    expect(needs[0].textContent).toBe(
        "Needs: an authenticated user of the tenant",
    );
    expect(screen.getByText(/Touches 2 files/).textContent).toContain(
        "Owner: @billing",
    );
});

it("shows a credential-file row with its full fix, every place, the owner, a link and a prompt that carries them all", async () => {
    const copy = jest.fn().mockReturnValue(true);
    const { ClipboardHelpers } = jest.requireActual("src/core/utils/clipboard");
    ClipboardHelpers.copyTextToClipboard = copy;
    const files = Array.from({ length: 12 }, (_, i) => ({
        path: `infra/env${i}/prod.tfstate`,
        kind: "Terraform state",
    }));
    jest.mocked(getSecurityScan)
        .mockReset()
        .mockResolvedValueOnce(
            full({
                sources: [
                    {
                        ...(report(false).applicationReport
                            .sources[0] as object),
                        sensitiveFiles: files,
                        ownerOf: { "infra/env0/prod.tfstate": "@platform" },
                    },
                ],
            }) as never,
        )
        .mockResolvedValueOnce(undefined as never);
    render(<FixQueue scans={[stopped]} findings={[]} navigate={jest.fn()} />);
    expect(
        await screen.findByText("Credential file committed to the repository"),
    ).toBeTruthy();
    // The whole fix, no second click.
    // Kodus never opens the file: the fix says so and when to keep it.
    expect(
        screen.getByText(/If the state holds real resource attributes/),
    ).toBeTruthy();
    expect(screen.getByText(/sample state, keep it/)).toBeTruthy();
    expect(screen.getByText(/Owner: @platform/)).toBeTruthy();
    // Five places, then the rest on one click.
    const places = () =>
        within(screen.getByRole("list", { name: "Places" })).getAllByRole(
            "listitem",
        );
    expect(places()).toHaveLength(5);
    fireEvent.click(screen.getByText("Show 7 more"));
    expect(places()).toHaveLength(12);
    fireEvent.click(screen.getByRole("button", { name: "Copy link" }));
    const url = new URL(copy.mock.calls.at(-1)![0] as string);
    expect(url.searchParams.get("view")).toBe("infrastructure");
    expect(url.searchParams.get("item")).toBe("sensitive:credential-file");
    expect(url.search).toContain("item=sensitive%3Acredential-file");
    fireEvent.click(screen.getByRole("button", { name: "Copy prompt" }));
    const prompt = copy.mock.calls.at(-1)![0] as string;
    expect(prompt).toContain("- infra/env11/prod.tfstate");
    expect(prompt.match(/^- infra\//gm)).toHaveLength(12);
});

it("gives each code row its readiness tier, the assumption it holds under, and the open question of one with no evidence", () => {
    const findings = [
        {
            uuid: "a",
            title: "Export skips the owner check",
            severity: "high",
            status: "open",
            evidence: { verified: true, assumption: "Exports are on." },
        },
        {
            uuid: "b",
            title: "Raw SQL in search",
            severity: "high",
            status: "open",
            filePath: "src/search.ts",
            vulnerabilityClass: "injection",
            startLine: 5,
            evidence: { verified: false },
        },
    ] as IssueListItem[];
    render(<FixQueue scans={[]} findings={findings} />);
    expect(screen.getByText("Holds if")).toBeTruthy();
    expect(screen.getByTestId("queue-assumption").textContent).toBe(
        "If: Exports are on.",
    );
    expect(screen.getByText("Open question")).toBeTruthy();
    expect(
        screen.getByText(
            "Open question: at src/search.ts:5, can input run as code or as part of a query (injection)? The independent check could not judge it.",
        ),
    ).toBeTruthy();
    expect(screen.queryByText("Raw SQL in search")).toBeNull();
});

it("asks to check again a code row proven on code that changed since", () => {
    const provenAt = {
        commitSha: "c1",
        files: [{ path: "src/keys.ts", blob: "b1" }],
    };
    const findings = [
        {
            uuid: "k",
            title: "Signing key committed",
            severity: "high",
            status: "open",
            filePath: "src/keys.ts",
            evidence: {
                verified: true,
                provenAt,
                seenAt: {
                    commitSha: "c2",
                    files: [{ path: "src/keys.ts", blob: "b2" }],
                },
            },
        },
    ] as IssueListItem[];
    render(<FixQueue scans={[]} findings={findings} />);
    expect(screen.getByText("Signing key committed")).toBeTruthy();
    expect(screen.getByText("Check again")).toBeTruthy();
    expect(screen.queryByText("Proven")).toBeNull();
    expect(screen.getByTestId("queue-recheck").textContent).toMatch(
        /^This was proven on an older version of src\/keys.ts\./,
    );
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
        render(<FixQueue scans={[codeScan]} findings={findings} />);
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
        render(<FixQueue scans={[codeScan]} findings={findings} />);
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
            <FixQueue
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

it("tells an assumption once, and counts what the queue holds by area", async () => {
    jest.mocked(getSecurityScan).mockReset();
    jest.mocked(getSecurityScan).mockResolvedValue(report(true) as never);
    render(
        <FixQueue
            scans={[two[0]]}
            findings={
                [
                    {
                        uuid: "a",
                        title: "Role header",
                        severity: "high",
                        status: "open",
                        filePath: "src/a.ts",
                        evidence: {
                            verified: true,
                            assumption: "the gateway forwards the header",
                        },
                    },
                ] as IssueListItem[]
            }
        />,
    );
    expect(await screen.findByText(/Code: 1, Repository: \d/)).toBeTruthy();
    expect(screen.getAllByText(/the gateway forwards the header/)).toHaveLength(
        1,
    );
});
