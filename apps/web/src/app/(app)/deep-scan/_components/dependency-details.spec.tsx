/** @jest-environment jsdom */
import type { SecurityScan } from "@services/security-scans/types";
import { screen, within } from "@testing-library/react";

import { DependencyDetails } from "./dependency-details";
import { renderWithQuery as render } from "./testing/render-with-query";

jest.mock("@services/security-scans/fetch", () => ({
    configureAdvisories: jest.fn(),
    getSecurityScan: jest.fn(),
}));
jest.mock("@services/permissions/hooks", () => ({ usePermission: () => true }));

const pkg = (name: string, over = {}) => ({
    name,
    version: "1.0.0",
    path: "package-lock.json",
    parent: "root",
    advisories: [],
    ...over,
});
const show = (source = {}, report = {}, scan = {}) =>
    render(
        <DependencyDetails
            scan={
                {
                    uuid: "s",
                    status: "completed",
                    repository: { id: "1" },
                    ...scan,
                } as SecurityScan
            }
            report={
                {
                    catalog: false,
                    partial: false,
                    buckets: [],
                    sources: [
                        {
                            repository: { fullName: "org/app", revision: "a" },
                            resources: [],
                            partial: false,
                            packages: [pkg("a")],
                            ...source,
                        },
                    ],
                    ...report,
                } as never
            }
        />,
    );
const lines = () =>
    within(screen.getByRole("list", { name: "What was checked" }))
        .getAllByRole("listitem")
        .map((l) => l.textContent);

it("shows what the live check found on this scan's own packages", () => {
    show(
        { packages: [pkg("a"), pkg("b", { parent: "a@1.0.0" })] },
        {
            monitoring: {
                enabled: true,
                checkedAt: "2026-12-22T10:00:00Z",
                tracked: 2,
                packages: [
                    {
                        name: "b",
                        version: "1.0.0",
                        urgency: "now",
                        upgradeTo: "1.0.1",
                        advisories: [{ id: "GHSA-1", severity: "high" }],
                    },
                ],
            },
        },
    );
    expect(lines()[1]).toMatch(/^Known vulnerabilitiesCheckedLast check/);
    const row = screen.getByRole("cell", { name: "b@1.0.0" }).closest("tr")!;
    expect(row.textContent).toContain("GHSA-1 · fixed in 1.0.1");
    expect(row.textContent).toContain("a@1.0.0");
    expect(screen.getByText("1 to upgrade")).toBeTruthy();
});

it("never says checked while the first check is pending, failed, or belongs to another scan", () => {
    for (const monitoring of [
        { enabled: true, alerts: true },
        { enabled: true, alerts: false, failed: true },
        { enabled: true, checkedAt: "2026-12-22", tracked: 1, otherScan: true },
        { enabled: true, checkedAt: "2026-12-22", tracked: 0 },
    ]) {
        const { unmount } = show({}, { monitoring });
        expect(lines()[1]).toMatch(/^Known vulnerabilitiesNot checked/);
        expect(screen.queryByText("None known")).toBeNull();
        unmount();
    }
});

it("offers the check when it was allowed only after this scan ran", () => {
    show({}, { monitoring: { enabled: true, alerts: false } });
    screen.getByText("1 package found, not checked for vulnerabilities");
    screen.getByRole("button", { name: "Check now" });
});

it("says partly when the newest check failed, a private package was left out, or the list was cut", () => {
    const first = show(
        {},
        {
            monitoring: {
                enabled: true,
                checkedAt: "2026-12-22",
                tracked: 1,
                failed: true,
            },
        },
    );
    expect(lines()[1]).toContain("Partly checked");
    first.unmount();
    show({
        advisoriesChecked: true,
        uncheckedDeps: 2,
        lockfilesNotRead: ["web/yarn.lock"],
    });
    expect(lines()).toEqual([
        "Package listPartly checked1 package. These package files were not read: web/yarn.lock.",
        "Known vulnerabilitiesPartly checkedCompared with OSV.dev during the scan. 2 private or unpinned packages could not be checked.",
    ]);
});

it("says partly when an action could not be checked during the scan", () => {
    show({ advisoriesChecked: true, uncheckedActions: 1 });
    expect(lines()[1]).toMatch(
        /Partly checked.*1 GitHub Action could not be checked/,
    );
});

it("does not call the list whole when the scan ended early or read no package file", () => {
    const first = show({}, {}, { status: "stopped_by_budget" });
    expect(lines()).toEqual(["Package listPartly checked1 package."]);
    first.unmount();
    show({}, { sources: [] });
    expect(lines()[0]).toBe("Package listNot checkedNo package file was read.");
});

it("never says checked when no lockfile lists the packages, and names the file", () => {
    show({ packages: [], manifestsWithoutLock: ["package.json"] });
    expect(lines()[0]).toBe(
        "Package listNot checkedNo packages found. No lockfile pins the packages of package.json, so they were not listed or checked. Commit the lockfile and scan again.",
    );
    expect(lines()[1]).toContain("There is no package list to check yet.");
});

const checked = {
    enabled: true,
    checkedAt: "2026-12-22T10:00:00Z",
    tracked: 1,
    packages: [],
};
const cell = (name: string) =>
    screen.getByText(name).closest("tr")!.querySelector("td:last-child")!
        .textContent;

it("calls a package of a linked repository, or with no exact version, not checked", () => {
    const own = { id: "1", fullName: "org/app", revision: "a" };
    const source = (repository: object, packages: object[]) => ({
        repository,
        packages,
        resources: [],
        partial: false,
    });
    show(
        {},
        {
            monitoring: checked,
            sources: [
                source(own, [pkg("a"), pkg("b", { version: "^2.0.0" })]),
                source({ id: "2", fullName: "org/lib", revision: "b" }, [
                    pkg("c"),
                ]),
            ],
        },
        { repository: own },
    );
    expect(cell("a@1.0.0")).toBe("None known");
    expect(cell("b@^2.0.0")).toBe("Not checked");
    expect(cell("c@1.0.0")).toBe("Not checked");
    expect(lines()[1]).toContain("Partly checked");
    expect(lines()[1]).toContain(
        "1 package of linked repositories was not looked up.",
    );
});

it("shows the vulnerabilities found when the scan stopped at its limit", () => {
    show(
        {},
        {
            monitoring: {
                ...checked,
                packages: [
                    {
                        name: "a",
                        version: "1.0.0",
                        urgency: "now",
                        upgradeTo: "1.0.1",
                        advisories: [{ id: "GHSA-9", severity: "high" }],
                    },
                ],
            },
        },
        { status: "stopped_by_budget" },
    );
    expect(screen.getByRole("button", { name: "Check again" })).toBeTruthy();
});

it("drops an advisory the live check no longer lists, unless that check was not whole", () => {
    const vulnerable = { packages: [pkg("a", { advisories: ["CVE-2026-1"] })] };
    const monitoring = {
        enabled: true,
        checkedAt: "2026-12-22T10:00:00Z",
        tracked: 1,
        packages: [],
    };
    const { unmount } = show(vulnerable, { monitoring });
    expect(screen.queryByText(/CVE-2026-1/)).toBeNull();
    unmount();
    show(vulnerable, { monitoring: { ...monitoring, partial: true } });
    expect(screen.getAllByText(/CVE-2026-1/).length).toBeGreaterThan(0);
});

it("never calls a package safe after a live check that did not finish", () => {
    show(
        { packages: [pkg("a")] },
        { monitoring: { ...checked, partial: true } },
    );
    expect(cell("a@1.0.0")).toBe("Not checked");
});
