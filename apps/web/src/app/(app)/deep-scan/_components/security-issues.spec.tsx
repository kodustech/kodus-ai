/** @jest-environment jsdom */
import { TooltipProvider } from "@components/ui/tooltip";
import { placeKey } from "@libs/security-scan/domain/repository-checks";
import type { IssueListItem } from "@services/issues/types";
import { getSecurityScan } from "@services/security-scans/fetch";
import type { SecurityScan } from "@services/security-scans/types";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { NuqsTestingAdapter } from "nuqs/adapters/testing";
import { axiosAuthorized } from "src/core/utils/axios";

import { SecurityIssues, unreadNote } from "./security-issues";
import { renderWithQuery } from "./testing/render-with-query";

global.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
};
Element.prototype.scrollIntoView = jest.fn();
jest.mock("@services/permissions/hooks", () => ({ usePermission: () => true }));
jest.mock("@services/security-scans/fetch", () => ({
    getSecurityScan: jest.fn(),
    securityScansPath: () => "/security-scans",
}));
jest.mock("src/core/utils/axios", () => ({
    axiosAuthorized: { post: jest.fn() },
}));
jest.mock("../../settings/plugins/_components/cloud-account-check", () => ({
    moduleNames: {},
}));
jest.mock("@components/ui/syntax-highlight", () => ({
    SyntaxHighlight: () => null,
}));
jest.mock("../../issues/_components/copy-fix-prompt-button", () => ({
    CopyFixPromptButton: ({ label, ids }: { label: string; ids: string[] }) => (
        <button type="button" data-testid="copy-list">
            {label}: {ids.join(",")}
        </button>
    ),
}));
jest.mock("../../issues/_components/issue-details-right-sheet", () => ({
    IssueDetailsRightSheet: ({
        navigation,
    }: {
        navigation: { onNext?: () => void };
    }) => {
        const { useQueryState } = jest.requireActual("nuqs");
        const [peek] = useQueryState("peek");
        return peek ? (
            <div data-testid="finding-panel">
                {peek}
                <button type="button" onClick={navigation.onNext}>
                    next
                </button>
            </div>
        ) : null;
    },
}));

const repository = {
    id: "1",
    platform: "GITHUB",
    host: "github.com",
    name: "app",
    fullName: "org/app",
};
const other = { ...repository, id: "2", name: "web", fullName: "org/web" };
const source = (repo = repository, extra: Record<string, unknown> = {}) => ({
    repository: repo,
    packages: [],
    resources: [],
    partial: false,
    secretRisks: [],
    ...extra,
});
const secret = {
    secretRisks: [
        {
            rule: "repository-secret",
            severity: "high",
            path: "src/config.ts",
            line: 3,
        },
    ],
};
const lodash = {
    monitoring: {
        enabled: true,
        packages: [
            {
                name: "lodash",
                version: "4.17.0",
                urgency: "now",
                upgradeTo: "4.17.21",
                advisories: [{ id: "A", severity: "medium", fixed: "4.17.21" }],
            },
        ],
    },
};
const bucket = {
    severity: "high",
    kind: "exposure",
    title: "Public bucket",
    resource: "b1",
};
const buckets = (title = "Make buckets private") => ({
    accounts: [
        {
            connectionId: "c1",
            name: "prod",
            status: "read",
            total: 1,
            findings: [bucket],
        },
    ],
    cloudPriorities: [
        {
            title,
            why: "",
            impact: "",
            fix: "Turn on block public access.",
            findings: [{ account: "prod", ...bucket }],
        },
    ],
});
const reports: Record<string, unknown> = {};
const report = (id: string, sources: unknown[], extra = {}) => {
    reports[id] = {
        applicationReport: {
            catalog: false,
            partial: false,
            buckets: [],
            sources,
            ...extra,
        },
    };
};
const scan = (uuid: string, over: Record<string, unknown> = {}) =>
    ({
        uuid,
        status: "completed",
        contextProfile: "repository_cloud",
        teamId: "team",
        analyses: ["code", "supply", "infrastructure", "cloud"],
        repository,
        createdAt: "2026-12-15T12:00:00Z",
        ...over,
    }) as unknown as SecurityScan;
const finding = (uuid: string, over: Record<string, unknown> = {}) =>
    ({
        uuid,
        title: `Bug ${uuid}`,
        severity: "high",
        status: "open",
        source: "security_scan",
        filePath: `src/${uuid}.ts`,
        startLine: 7,
        repository,
        createdAt: "2026-12-10T12:00:00Z",
        evidence: { verified: true },
        ...over,
    }) as unknown as IssueListItem;

const show = (
    props: Partial<React.ComponentProps<typeof SecurityIssues>>,
    searchParams = {},
) => {
    const onCoverage = jest.fn();
    renderWithQuery(
        <NuqsTestingAdapter hasMemory searchParams={searchParams}>
            <TooltipProvider>
                <SecurityIssues
                    scans={[]}
                    findings={[]}
                    loading={false}
                    showRepository={false}
                    onCoverage={onCoverage}
                    {...props}
                />
            </TooltipProvider>
        </NuqsTestingAdapter>,
    );
    return onCoverage;
};
const titles = () =>
    screen.queryAllByTestId("issue-title").map((e) => e.textContent);
const rowOf = (title: string | RegExp) =>
    screen
        .getAllByTestId("issue-title")
        .find((e) =>
            typeof title === "string"
                ? e.textContent === title
                : title.test(e.textContent!),
        )!
        .closest("tr")!;
const filter = (name: string, group: string) => {
    if (!screen.queryByRole("group", { name: group }))
        fireEvent.click(screen.getByRole("button", { name: /^Filters/ }));
    fireEvent.click(
        within(screen.getByRole("group", { name: group })).getByRole("button", {
            name,
        }),
    );
};

let marks: unknown[] = [];
beforeEach(() => {
    marks = [];
    for (const key of Object.keys(reports)) delete reports[key];
    jest.mocked(getSecurityScan).mockReset();
    jest.mocked(getSecurityScan).mockImplementation((async (id: string) => {
        if (!(id in reports)) throw new Error("gone");
        return reports[id];
    }) as never);
    jest.mocked(axiosAuthorized.post).mockReset();
    jest.mocked(axiosAuthorized.post).mockImplementation((async () => ({
        data: marks,
    })) as never);
});

describe("one list for everything", () => {
    it("puts code, dependencies, infrastructure and cloud in one order, each with how sure it is", async () => {
        report("s", [source(repository, secret)], { ...lodash, ...buckets() });
        show({ scans: [scan("s")], findings: [finding("idor")] });

        await screen.findByText("lodash@4.17.0");
        expect(titles()).toEqual([
            "Bug idor",
            "Credential written in the repository",
            "Make buckets private",
            "lodash@4.17.0",
        ]);
        expect(rowOf("Bug idor").textContent).toMatch(
            /Code · src\/idor\.ts:7.*HighConfirmed by the scan/,
        );
        expect(rowOf("lodash@4.17.0").textContent).toMatch(
            /Dependencies.*MediumPublished advisory/,
        );
        expect(rowOf("Make buckets private").textContent).toMatch(
            /Cloud.*HighFound by a check/,
        );
        expect(screen.getByText("4 issues")).toBeTruthy();
    });

    it("says how sure in plain words, and never the claim of a finding with no evidence", () => {
        show({
            findings: [
                finding("proven"),
                finding("assumed", {
                    evidence: {
                        verified: true,
                        assumption: "the port is open",
                    },
                }),
                finding("blocked", {
                    title: "Secret claim",
                    evidence: { verified: false },
                }),
                finding("old", {
                    evidence: {
                        verified: true,
                        provenAt: {
                            commitSha: "c1",
                            files: [{ path: "a", blob: "1" }],
                        },
                        seenAt: {
                            commitSha: "c2",
                            files: [{ path: "a", blob: "2" }],
                        },
                    },
                }),
            ],
        });
        expect(rowOf("Bug proven").textContent).toContain("HighConfirmed");
        expect(rowOf("Bug assumed").textContent).toContain(
            "MediumDepends on your setup",
        );
        expect(rowOf("Bug old").textContent).toContain(
            "MediumCode changed since confirmed",
        );
        expect(rowOf(/^Open question/).textContent).toContain(
            "LowCould not be confirmed",
        );
        expect(document.body.textContent).not.toContain("Secret claim");
        // The filter keeps one level, as a chip that clears it.
        filter("Medium", "Confidence");
        expect(titles().sort()).toEqual(["Bug assumed", "Bug old"]);
        fireEvent.click(
            screen.getByRole("button", { name: "Remove Confidence · Medium" }),
        );
        expect(titles()).toHaveLength(4);
        // Nor by searching for it.
        fireEvent.change(screen.getByLabelText("Search issues"), {
            target: { value: "Secret claim" },
        });
        expect(titles()).toEqual([]);
    });

    it("lists a Node.js version to upgrade, as the Dependencies page does", async () => {
        report("all", [source()], {
            monitoring: {
                ...lodash.monitoring,
                runtimes: [
                    {
                        name: "node",
                        version: "24.3.0",
                        path: ".nvmrc",
                        urgency: "now",
                        securityReleases: 2,
                        upgradeTo: "24.9.0",
                    },
                ],
            },
        });
        show({ scans: [scan("all")] });
        await screen.findByText("Node.js 24.3.0");
        expect(rowOf("Node.js 24.3.0").textContent).toContain("Dependencies");
    });

    it("keeps the dependencies of an earlier scan when the latest read the code alone", async () => {
        report("all", [source()], lodash);
        report("infra", [source(repository, secret)]);
        show({
            scans: [
                scan("infra", { analyses: ["infrastructure"] }),
                scan("all", { createdAt: "2026-12-01T12:00:00Z" }),
            ],
        });
        await screen.findByText("lodash@4.17.0");
        expect(titles()).toContain("Credential written in the repository");
    });

    it("keeps the cloud issues of an account the latest scan could not read, and says when they are from", async () => {
        const unread = {
            accounts: [
                {
                    connectionId: "c1",
                    name: "prod",
                    status: "failed",
                    total: 0,
                    cause: "network",
                },
            ],
        };
        report("now", [source()], unread);
        report("yesterday", [source()], unread);
        report("before", [source()], buckets());
        report("older", [source()], buckets("Older"));
        const onCoverage = show({
            scans: [
                scan("now"),
                scan("yesterday", { createdAt: "2026-12-14T12:00:00Z" }),
                scan("before", { createdAt: "2026-12-12T12:00:00Z" }),
                scan("older", { createdAt: "2026-12-01T12:00:00Z" }),
            ],
        });
        await screen.findByText("Make buckets private");
        expect(titles().sort()).toEqual([
            "Cloud account prod was not read",
            "Make buckets private",
        ]);
        expect(rowOf("Make buckets private").textContent).toContain(
            "Cloud · From an earlier scan",
        );
        expect(document.body.textContent).toContain(
            "The last scan could not read the cloud account prod, so its issues are from the scan of Dec 12.",
        );
        // The read that was found ends the search.
        expect(getSecurityScan).not.toHaveBeenCalledWith(
            "older",
            expect.anything(),
        );
        expect(onCoverage).not.toHaveBeenCalled();
    });

    it("keeps the other accounts' issues after a re-run of one account", async () => {
        const account = (id: string, over = {}) => ({
            connectionId: id,
            name: id,
            status: "read",
            total: 1,
            findings: [{ ...bucket, resource: "bucket-" + id }],
            ...over,
        });
        const failed = {
            status: "failed",
            cause: "network",
            total: 0,
            findings: [],
        };
        report("rerun", [source()], { accounts: [account("c1")] });
        report("all", [source()], {
            accounts: [account("c1"), account("c2"), account("c3", failed)],
        });
        // Before a scan of every account: "gone" is no longer connected.
        report("older", [source()], {
            accounts: [account("c3"), account("gone")],
        });
        show({
            scans: [
                scan("rerun", { contextProfile: "c_1", analyses: ["cloud"] }),
                scan("all", { createdAt: "2026-12-12T12:00:00Z" }),
                scan("older", { createdAt: "2026-12-01T12:00:00Z" }),
            ],
        });
        await screen.findByText(/The last scan did not read/);
        const text = document.body.textContent!;
        expect(text).toContain(
            "The last scan did not read the cloud account c2, so its issues are from the scan of Dec 12.",
        );
        expect(text).toContain("cloud account c3, so its issues");
        expect(titles()).toContain("Cloud account c3 was not read");
        expect(text).not.toContain("gone");
        // One row of the re-run, one each of c2 and c3.
        expect(titles()).toHaveLength(4);
    });

    it("lists every repository's checks, named, and the team's cloud once", async () => {
        report("a", [source(repository, secret)], buckets());
        report("b", [source(other, secret)], buckets());
        show({
            showRepository: true,
            scans: [scan("a"), scan("b", { repository: other })],
        });
        await waitFor(() =>
            expect(titles()).toEqual([
                "Credential written in the repository",
                "Credential written in the repository",
                "Make buckets private",
            ]),
        );
        expect(document.body.textContent).toContain("app · Infrastructure");
        expect(document.body.textContent).toContain("web · Infrastructure");
    });

    it("marks what the latest scan added since a comparable one", async () => {
        report("new", [source(repository, secret)]);
        report("old", [source()]);
        show({
            scans: [
                scan("new"),
                scan("old", { createdAt: "2026-12-01T12:00:00Z" }),
            ],
        });
        await screen.findByText("Credential written in the repository");
        await waitFor(() =>
            expect(
                rowOf("Credential written in the repository").textContent,
            ).toMatch(/New$/),
        );
    });

    it("lists an account that could not be read as an issue", async () => {
        report("s", [source()], {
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
        });
        show({ scans: [scan("s")] });
        expect(
            await screen.findByText("Cloud account staging was not read"),
        ).toBeTruthy();
    });
});

describe("filters", () => {
    const findings = [
        finding("one", { cwe: "CWE-89" }),
        finding("two", { severity: "low" }),
        finding("three", { status: "dismissed" }),
    ];

    it("starts at the open ones, and each filter is a chip that clears it", () => {
        show({ findings });
        expect(titles()).toEqual(["Bug one", "Bug two"]);
        // The default hides the closed ones, so it is a chip too.
        screen.getByRole("button", { name: "Remove Status · Open" });
        filter("Dismissed", "Status");
        expect(titles()).toEqual(["Bug three"]);
        fireEvent.click(
            screen.getByRole("button", { name: "Remove Status · Dismissed" }),
        );
        expect(titles().sort()).toEqual(["Bug one", "Bug three", "Bug two"]);
        filter("Low", "Severity");
        expect(titles()).toEqual(["Bug two"]);
    });

    it("searches titles, paths and CWEs", () => {
        show({ findings });
        const search = screen.getByLabelText("Search issues");
        fireEvent.change(search, { target: { value: "cwe-89" } });
        expect(titles()).toEqual(["Bug one"]);
        fireEvent.change(search, { target: { value: "src/two" } });
        expect(titles()).toEqual(["Bug two"]);
        fireEvent.change(search, { target: { value: "nothing" } });
        expect(screen.getByText("No issues match these filters")).toBeTruthy();
        fireEvent.click(screen.getByRole("button", { name: "Reset filters" }));
        expect(titles()).toHaveLength(2);
    });

    const copyList = () => screen.getByTestId("copy-list").textContent;

    it("offers one prompt for everything listed, across repositories and kinds", async () => {
        report("s", [source(repository, secret)], buckets());
        show({
            scans: [scan("s")],
            findings: [finding("one"), finding("two", { repository: other })],
        });
        await screen.findByText("Make buckets private");
        expect(copyList()).toMatch(/^Copy fix prompt for 4 issues: /);
    });

    it("copies only what the filters show and what is still open", () => {
        show({
            findings: [...findings, finding("done", { status: "resolved" })],
        });
        expect(copyList()).toBe(
            "Copy fix prompt for 2 issues: code:one,code:two",
        );
        filter("All", "Status");
        expect(copyList()).toBe(
            "Copy fix prompt for 2 issues: code:one,code:two",
        );
        filter("Low", "Severity");
        expect(copyList()).toBe("Copy fix prompt for 1 issue: code:two");
    });

    it("copies the picked rows alone, and picking opens nothing", () => {
        show({ findings });
        const box = screen.getByRole("checkbox", { name: "Select Bug two" });
        fireEvent.keyDown(box, { key: " " });
        fireEvent.click(box);
        expect(screen.queryByTestId("finding-panel")).toBeNull();
        expect(copyList()).toBe("Copy fix prompt for 1 selected: code:two");
        fireEvent.click(
            screen.getByRole("checkbox", { name: "Select all issues" }),
        );
        expect(copyList()).toBe(
            "Copy fix prompt for 2 selected: code:one,code:two",
        );
        fireEvent.click(
            screen.getByRole("button", { name: "Clear selection" }),
        );
        expect(copyList()).toMatch(/for 2 issues/);
    });

    it("does not copy a picked row the filters hide", () => {
        show({ findings });
        fireEvent.click(
            screen.getByRole("checkbox", { name: "Select Bug one" }),
        );
        filter("Low", "Severity");
        expect(copyList()).toBe("Copy fix prompt for 1 issue: code:two");
    });
});

describe("opening a row", () => {
    it("opens a finding in its panel, and next goes on to whatever comes after", async () => {
        report("s", [source(repository, secret)]);
        show({ scans: [scan("s")], findings: [finding("idor")] });
        await screen.findByText("Credential written in the repository");
        fireEvent.click(rowOf("Bug idor"));
        expect(
            (await screen.findByTestId("finding-panel")).textContent,
        ).toContain("idor");
        fireEvent.click(screen.getByText("next"));
        const panel = await screen.findByRole("dialog");
        expect(panel.textContent).toContain(
            "Credential written in the repository",
        );
        expect(screen.queryByTestId("finding-panel")).toBeNull();
    });

    it("tells a check's fix and place, copies its prompt, and opens its report", async () => {
        const { ClipboardHelpers } = jest.requireActual(
            "src/core/utils/clipboard",
        );
        const copy = jest.fn();
        ClipboardHelpers.copyTextToClipboard = copy;
        report("s", [source(repository, secret)]);
        const onCoverage = show(
            { scans: [scan("s")] },
            { item: "secret:repository-secret" },
        );
        const panel = within(await screen.findByRole("dialog"));
        expect(panel.getByText("How to fix")).toBeTruthy();
        expect(panel.getByText("src/config.ts:3")).toBeTruthy();
        fireEvent.click(panel.getByRole("button", { name: "Copy fix prompt" }));
        expect(copy.mock.calls[0][0]).toContain("src/config.ts:3");
        expect(copy.mock.calls[0][0]).toContain("repository: org/app");
        fireEvent.click(
            panel.getByRole("button", { name: "Open the full report" }),
        );
        expect(onCoverage).toHaveBeenCalledWith(
            "infrastructure",
            "secret:repository-secret",
        );
    });

    it("never lists a check as open before the team's decisions are read", async () => {
        report("s", [source(repository, secret)], lodash);
        let answer: (value: unknown) => void = () => undefined;
        jest.mocked(axiosAuthorized.post).mockImplementation(
            (() => new Promise((resolve) => (answer = resolve))) as never,
        );
        show({ scans: [scan("s")] });

        await screen.findByText("lodash@4.17.0");
        expect(titles()).toEqual(["lodash@4.17.0"]);
        answer({ data: [] });
        await screen.findByText("Credential written in the repository");
    });

    it("takes a check the team accepted out of the open ones, with who and why under Dismissed", async () => {
        report("s", [source(repository, secret)]);
        marks = [
            {
                key: placeKey("secret", "repository-secret", "src/config.ts"),
                reason: "Test fixture value",
                by: "ops@example.com",
                at: "2026-12-01T00:00:00Z",
                until: "2099-03-01T23:59:59Z",
            },
        ];
        show({ scans: [scan("s")], findings: [finding("idor")] });
        // Listed once its report and the team's decisions are read.
        filter("Dismissed", "Status");
        await waitFor(() =>
            expect(titles()).toEqual(["Credential written in the repository"]),
        );
        filter("Open", "Status");
        expect(titles()).toEqual(["Bug idor"]);
        filter("Dismissed", "Status");
        fireEvent.click(rowOf("Credential written in the repository"));
        const panel = await screen.findByRole("dialog", {
            name: "Credential written in the repository",
        });
        expect(panel.textContent).toContain("Test fixture value");
        expect(panel.textContent).toContain("ops@example.com");
        expect(within(panel).getByText("Reopen")).toBeTruthy();
        expect(within(panel).queryByText("Dismiss")).toBeNull();
    });
});

describe("what the cloud read found", () => {
    const cve = (id: string, resource: string) => ({
        severity: "critical",
        kind: "vulnerability",
        module: "threats",
        title: `${id} - zlib`,
        package: "zlib",
        resource,
        source: "Security Hub",
    });
    const account = (findings: unknown[], total = findings.length) => ({
        accounts: [
            {
                connectionId: "c1",
                name: "prod",
                status: "read",
                total,
                findings,
            },
        ],
    });

    it("lists every finding when the ranking failed, one row per check", async () => {
        report(
            "s",
            [],
            account([
                bucket,
                cve("CVE-2026-1", "arn:aws:ec2:us-east-1:123:instance/i-1"),
                cve("CVE-2026-2", "arn:aws:ec2:us-east-1:123:instance/i-2"),
            ]),
        );
        show({ scans: [scan("s", { analyses: ["cloud"] })] });
        await waitFor(() =>
            expect(titles()).toEqual([
                "Known vulnerabilities in zlib",
                "Public bucket",
            ]),
        );
        expect(rowOf("Known vulnerabilities in zlib").textContent).toContain(
            "instance/i-1 +1",
        );
    });

    it("lists what the ranking left out beside what it chose, once each", async () => {
        report("s", [], {
            ...buckets(),
            ...account([bucket, cve("CVE-2026-1", "i-1")]),
        });
        show({ scans: [scan("s", { analyses: ["cloud"] })] });
        await waitFor(() =>
            expect(titles()).toEqual([
                "Known vulnerabilities in zlib",
                "Make buckets private",
            ]),
        );
    });

    it("keeps one row for a package on a resource the ranking already chose", async () => {
        const chosen = cve("CVE-2026-1", "i-1");
        report("s", [], {
            ...account([
                chosen,
                cve("CVE-2026-2", "i-1"),
                cve("CVE-2026-3", "i-2"),
            ]),
            cloudPriorities: [
                {
                    title: "Patch zlib on i-1",
                    why: "w",
                    impact: "i",
                    fix: "f",
                    findings: [{ ...chosen, account: "prod" }],
                },
            ],
        });
        show({ scans: [scan("s", { analyses: ["cloud"] })] });
        await waitFor(() =>
            expect(titles().sort()).toEqual([
                "Known vulnerabilities in zlib",
                "Patch zlib on i-1",
            ]),
        );
        const rest = rowOf("Known vulnerabilities in zlib").textContent;
        expect(rest).toContain("i-2");
        expect(rest).not.toContain("i-1");
    });

    it("says how many findings the account has beyond the ones listed", async () => {
        report("s", [], account([bucket], 1025));
        show({ scans: [scan("s", { analyses: ["cloud"] })] });
        expect(
            await screen.findByText(
                /Showing 1 of 1,025 cloud findings in prod\. Coverage, Cloud has them all\./,
            ),
        ).toBeTruthy();
    });
});

describe("what an empty list means", () => {
    const whole = { unitsTotal: 10, unitsDone: 10, unitsFailed: 0 };

    it("is clean only after a scan that read everything", async () => {
        report("s", [source()]);
        show({ scans: [scan("s", { coverage: whole })] });
        expect(await screen.findByText("No open issues")).toBeTruthy();
        expect(screen.queryByText("See coverage")).toBeNull();
    });

    it("never reads as clean when only part of the code was read", async () => {
        report("s", [source()]);
        const onCoverage = show({
            scans: [
                scan("s", {
                    coverage: { ...whole, unitsTotal: 2027, unitsDone: 4 },
                }),
            ],
        });
        expect(
            await screen.findByText("No open issues in what was read"),
        ).toBeTruthy();
        expect(screen.getByText(/4 of 2,027 files read/)).toBeTruthy();
        fireEvent.click(screen.getByText("See coverage"));
        expect(onCoverage).toHaveBeenCalledWith();
    });

    it("never reads as clean before a scan finished, or when a report is missing", async () => {
        show({ scans: [scan("r", { status: "running" })] });
        expect(screen.getByText("No scan has finished yet")).toBeTruthy();
        document.body.innerHTML = "";
        show({ scans: [scan("lost", { coverage: whole })] });
        expect(await screen.findByText(/could not be loaded/)).toBeTruthy();
        expect(
            screen.getByText("No open issues in what was read"),
        ).toBeTruthy();
    });

    it("says why the last scan cannot speak for the rest", () => {
        const note = (over: Record<string, unknown>) =>
            unreadNote([scan("s", over)]);
        expect(note({ coverage: whole })).toBeUndefined();
        expect(note({ status: "failed" })).toMatch(/failed before it finished/);
        expect(note({ status: "stopped_by_budget" })).toMatch(/spending limit/);
        expect(note({ coverage: whole, readGaps: ["packages"] })).toMatch(
            /did not read everything/,
        );
        expect(
            unreadNote([
                scan("a", { coverage: whole }),
                scan("b", { repository: other, status: "failed" }),
            ]),
        ).toMatch(/^1 of 2 latest scans did not read everything/);
    });
});
