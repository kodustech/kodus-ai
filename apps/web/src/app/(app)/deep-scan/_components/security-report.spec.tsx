/** @jest-environment jsdom */
import type { IssueListItem } from "@services/issues/types";
import { getSecurityScan } from "@services/security-scans/fetch";
import type { SecurityScan } from "@services/security-scans/types";
import { fireEvent, screen } from "@testing-library/react";

import { reportHtml, securityReport } from "./security-report";
import { SecurityReportButton } from "./security-report-dialog";
import type { SecurityRow } from "./security-rows";
import { renderWithQuery } from "./testing/render-with-query";

jest.mock("@services/permissions/hooks", () => ({ usePermission: () => true }));
jest.mock("@services/security-scans/fetch", () => ({
    getSecurityScan: jest.fn(),
    securityScansPath: () => "/security-scans",
}));
jest.mock("src/core/utils/axios", () => ({
    axiosAuthorized: { post: jest.fn(async () => ({ data: [] })) },
}));
jest.mock("./cloud-account-rows", () => ({ CloudAccountRows: () => null }));
jest.mock("./issue-list", () => ({
    AREA_LABEL: {
        code: "Code",
        dependency: "Dependencies",
        repository: "Infrastructure",
        cloud: "Cloud",
    },
}));

const repository = { id: "1", name: "app", fullName: "org/app" };
const scan = (over: object = {}) =>
    ({
        uuid: "s1",
        status: "completed",
        contextProfile: "repository",
        analyses: ["code", "supply", "infrastructure"],
        repository,
        createdAt: "2026-12-20T10:00:00Z",
        ...over,
    }) as unknown as SecurityScan;
const row = (item: object, over: object = {}) =>
    ({
        id: "r",
        status: "open",
        found: "",
        item: { key: "k", area: "code", severity: "high", ...item },
        ...over,
    }) as unknown as SecurityRow;
const make = (over: Partial<Parameters<typeof securityReport>[0]> = {}) =>
    securityReport({
        repository: "org/app",
        scans: [scan()],
        rows: [],
        findings: [],
        now: new Date("2026-12-22T00:00:00Z"),
        ...over,
    });

it("counts what was not confirmed apart, and not an unread account", () => {
    const report = make({
        rows: [
            row({ sure: "confirmed", severity: "critical" }),
            row({ sure: "reported" }),
            row({ sure: "confirmed", readiness: { tier: "recheck" } }),
            row({ area: "dependency", sure: "reported" }),
            row({ area: "cloud", sure: "checked", key: "cloud-unread:a" }),
            row({ sure: "confirmed" }, { status: "resolved" }),
            // As the Issues list says it: "Depends on your setup" and
            // "Matched by a pattern" are not confirmed.
            row({
                sure: "confirmed",
                severity: "medium",
                readiness: { tier: "assumes" },
            }),
            row({
                area: "repository",
                sure: "checked",
                severity: "medium",
                key: "secret:x",
            }),
        ],
    });
    expect(report.open.slice(0, 3)).toEqual([
        { severity: "Critical", confirmed: 1, unconfirmed: 0 },
        { severity: "High", confirmed: 1, unconfirmed: 2 },
        { severity: "Medium", confirmed: 0, unconfirmed: 2 },
    ]);
    expect(report.summary).toBe("6 open issues: 1 critical, 3 high, 2 medium.");
});

it("says when the cloud issues it counts are from an earlier scan", () => {
    const said = (r: ReturnType<typeof make>) =>
        r.limits.some((l) => l.includes("from an earlier scan, of 2026-12-12"));
    expect(said(make({ earlierCloud: "2026-12-12T12:00:00Z" }))).toBe(true);
    expect(said(make())).toBe(false);
});

it("never says where an open problem is", () => {
    const html = reportHtml(
        make({
            rows: [
                row({
                    sure: "confirmed",
                    title: "SECRET-TITLE",
                    where: "src/SECRET-PATH.ts:3",
                    places: ["SECRET-PATH"],
                    what: "SECRET-WHAT",
                    fix: "SECRET-FIX",
                    owner: "SECRET-OWNER",
                }),
            ],
            findings: [
                {
                    uuid: "f",
                    title: "SECRET-TITLE",
                    filePath: "SECRET-PATH",
                    status: "dismissed",
                    dismissal: {
                        category: "accepted-risk",
                        reason: "SECRET-REASON",
                        at: "",
                    },
                } as unknown as IssueListItem,
            ],
        }),
    );
    expect(html).toContain("Risk accepted");
    expect(html).not.toContain("SECRET");
});

it("does not read as clean when part was not read", () => {
    const report = make({
        scans: [
            scan({
                status: "stopped_by_budget",
                analyses: ["code"],
                coverage: { unitsTotal: 100, unitsDone: 4 },
            }),
        ],
    });
    expect(report.summary).toBe(
        "No open issues in what was read. Not everything was read: see What was checked.",
    );
    expect(report.checked[0]).toMatchObject({ status: "Partly checked" });
    expect(report.checked[0].detail).toMatch(/4 of 100/);
    expect(JSON.stringify(report)).not.toMatch(/spending/);
    expect(report.checked[1]).toMatchObject({
        area: "Dependencies",
        status: "Not checked",
    });
});

it("tells the reader what was not checked, not what the team should do", () => {
    const [, supply] = make({
        scans: [scan({ hasReport: true, readGaps: ["alerts-off"] })],
    }).checked;
    expect(supply).toMatchObject({
        status: "Not checked",
        detail: "Packages were not checked for known vulnerabilities.",
    });
});

it("never calls an account read in part, or packages left out, checked", () => {
    const [, supply, , cloud] = make({
        scans: [
            scan({ hasReport: true, analyses: ["code", "supply", "cloud"] }),
        ],
        accounts: [
            { status: "read", coverage: { buckets: { read: 3, total: 9 } } },
        ],
        supply: [
            { packages: [], uncheckedDeps: 2, uncheckedActions: 1 },
        ] as never,
    }).checked;
    expect(supply).toMatchObject({
        status: "Partly checked",
        detail: "2 packages and 1 GitHub Action could not be checked for known vulnerabilities: private, or with no exact version.",
    });
    expect(cloud).toMatchObject({
        status: "Partly checked",
        detail: "A cloud account was not fully read.",
    });
});

it("does not ask code of a report on the team's cloud accounts", () => {
    const { checked } = make({
        repository: "Cloud accounts",
        scans: [
            scan({
                hasReport: true,
                analyses: ["cloud"],
                repository: { id: "cloud-t", platform: "cloud" },
            }),
        ],
        accounts: [{ status: "read" }],
    });
    expect(checked.map((c) => [c.area, c.status])).toEqual([
        ["Cloud", "Checked"],
    ]);
});

it("calls fixed only what a checked pull request fixed", () => {
    const issue = (over: object) =>
        ({ status: "resolved", ...over }) as unknown as IssueListItem;
    expect(
        make({
            findings: [
                issue({ verifiedFixes: [{ number: 1, url: "u" }] }),
                issue({}),
                issue({ duplicateOf: "x" }),
            ],
        }).handled.map((h) => h.count),
    ).toEqual([1, 1]);
});

it("writes a repository's name as text, in a file with no script", () => {
    const html = reportHtml(
        make({ repository: "<img src=x onerror=alert(1)>" }),
    );
    expect(html).not.toContain("<img");
    expect(html).not.toContain("<script");
    expect(html).toContain("default-src 'none'");
});

it("is not made when the results could not be loaded", async () => {
    jest.mocked(getSecurityScan).mockRejectedValue(new Error("down"));
    renderWithQuery(
        <SecurityReportButton
            scans={[scan({ hasReport: true })]}
            findings={[]}
        />,
    );
    expect(getSecurityScan).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Report to share" }));
    expect((await screen.findByRole("alert")).textContent).toMatch(
        /the report was not made/,
    );
    expect(screen.queryByRole("button", { name: "Download" })).toBeNull();
});

it("counts only the issues of its own repository", async () => {
    jest.mocked(getSecurityScan).mockResolvedValue(
        scan({
            applicationReport: { sources: [], buckets: [], partial: false },
        }) as never,
    );
    const finding = (id: string, repo: string) =>
        ({
            uuid: id,
            title: "Issue " + id,
            status: "open",
            severity: "high",
            source: "security_scan",
            filePath: "src/" + id + ".ts",
            evidence: { verified: true },
            repository: { ...repository, id: repo, fullName: "org/" + repo },
        }) as never;
    const summary = async (findings: never[]) => {
        const { unmount } = renderWithQuery(
            <SecurityReportButton
                scans={[
                    scan({
                        repository: { ...repository, fullName: "org/1" },
                    }),
                ]}
                findings={findings}
            />,
        );
        fireEvent.click(
            screen.getByRole("button", { name: "Report to share" }),
        );
        await screen.findByRole("button", { name: "Download" });
        const text = screen.getByRole("dialog").textContent;
        unmount();
        return text;
    };
    const own = await summary([finding("a", "1")]);
    expect(await summary([])).not.toBe(own);
    expect(await summary([finding("a", "1"), finding("b", "2")])).toBe(own);
});
