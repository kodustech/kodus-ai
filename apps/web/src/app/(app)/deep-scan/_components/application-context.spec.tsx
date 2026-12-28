/** @jest-environment jsdom */
import { getSecurityScan } from "@services/security-scans/fetch";
import type { SecurityScan } from "@services/security-scans/types";
import { fireEvent, screen } from "@testing-library/react";

import { ApplicationResults, latestReports } from "./application-context";
import { RepositoryReports } from "./repository-reports";
import { cyclone, sharedPackages } from "./sbom";
import { renderWithQuery as render } from "./testing/render-with-query";

jest.mock("@services/security-scans/accepted-risks", () => ({
    useAcceptedRisks: () => ({ marks: [] }),
}));
jest.mock("@services/security-scans/fetch", () => ({
    getSecurityScan: jest.fn(),
    configureAdvisories: jest.fn(),
}));
jest.mock("@services/permissions/hooks", () => ({ usePermission: () => true }));
it("exports a dependency graph and links identical versions across repositories", () => {
    const source = {
        repository: { fullName: "org/app", revision: "abc" },
        packages: [
            {
                path: "package-lock.json",
                name: "a",
                version: "1",
                parent: "root",
                advisories: [],
            },
            {
                path: "package-lock.json",
                name: "b",
                version: "2",
                parent: "a@1",
                advisories: [],
            },
        ],
        resources: [],
        partial: false,
    };
    expect(
        sharedPackages({
            sources: ["a.test", "b.test"].map((host) => ({
                ...source,
                repository: {
                    ...source.repository,
                    host,
                    id: "1",
                    platform: "GITHUB",
                },
            })),
            partial: false,
            catalog: false,
            buckets: [],
        })[0],
    ).toEqual([
        "a@1",
        new Set([
            "org/app (GITHUB / a.test / 1)",
            "org/app (GITHUB / b.test / 1)",
        ]),
    ]);
    expect(cyclone(source).dependencies).toEqual([
        { ref: "root", dependsOn: ["a@1"] },
        { ref: "a@1", dependsOn: ["b@2"] },
    ]);
    expect(
        sharedPackages({
            sources: [
                source,
                {
                    ...source,
                    repository: { fullName: "org/other", revision: "def" },
                    packages: source.packages.slice(1),
                },
            ],
            partial: false,
            catalog: false,
            buckets: [],
        }),
    ).toEqual([["b@2", new Set(["org/app", "org/other"])]]);
});

it("keeps a saved inventory accessible when the model fails without claiming security coverage", async () => {
    const scan = {
        uuid: "one",
        createdAt: "2026-12-01",
        repository: { fullName: "example/repo" },
        status: "failed",
        contextProfile: "repository",
    } as SecurityScan;
    jest.mocked(getSecurityScan).mockResolvedValueOnce({
        ...scan,
        applicationReport: {
            catalog: false,
            partial: false,
            buckets: [],
            sources: [],
        },
    });
    render(<ApplicationResults scans={[scan]} />);
    const detail = screen.getByText(/Security scan failed/).closest("details")!;
    fireEvent.click(detail.querySelector("summary")!);
    expect(
        await screen.findByText(/Only the inventory is available/),
    ).toBeTruthy();
    expect(getSecurityScan).toHaveBeenCalledWith("one");
});

it("shows what was sent to the model once the scan's detail loads, collapsed", async () => {
    const scan = {
        uuid: "two",
        createdAt: "2026-12-01",
        repository: { fullName: "example/repo" },
        status: "failed",
        contextProfile: "repository",
    } as SecurityScan;
    jest.mocked(getSecurityScan).mockResolvedValueOnce({
        ...scan,
        dataManifest: {
            provider: "api.example.test",
            model: "m",
            paths: [{ path: "src/a.ts", bytes: 10, reads: 1, via: ["tool"] }],
            refused: [],
            totals: {
                pathsSent: 1,
                bytesSent: 10,
                refusedCount: 0,
                unattributedBytes: 0,
                promptInputTokens: 0,
            },
        },
    });
    render(<ApplicationResults scans={[scan]} />);
    const detail = screen.getByText(/Security scan failed/).closest("details")!;
    fireEvent.click(detail.querySelector("summary")!);
    expect(await screen.findByText("What was sent to the model")).toBeTruthy();
    expect(screen.queryByText("src/a.ts")).toBeNull();
});

it("tells a scan stored before the data record that it has none", async () => {
    const scan = {
        uuid: "three",
        createdAt: "2026-12-01",
        repository: { fullName: "example/repo" },
        status: "failed",
        contextProfile: "repository",
    } as SecurityScan;
    jest.mocked(getSecurityScan).mockResolvedValueOnce({ ...scan });
    render(<ApplicationResults scans={[scan]} />);
    const detail = screen.getByText(/Security scan failed/).closest("details")!;
    fireEvent.click(detail.querySelector("summary")!);
    expect(
        await screen.findByText(
            "This scan ran before the data record existed.",
        ),
    ).toBeTruthy();
});

it("preserves edges from scoped parents in a truncated lockfile", () => {
    const parent = "@scope/parent@1.0.0";
    const bom = cyclone({
        repository: { fullName: "org/app", revision: "abc" },
        partial: true,
        resources: [],
        packages: [
            {
                name: "child",
                version: "2.0.0",
                path: "pnpm-lock.yaml",
                advisories: [],
                parent,
            },
        ],
    });
    expect(bom.components).toContainEqual({
        "type": "library",
        "name": "@scope/parent",
        "version": "1.0.0",
        "bom-ref": parent,
    });
    expect(bom.dependencies).toEqual([
        { ref: parent, dependsOn: ["child@2.0.0"] },
    ]);
});

it("shows only the selected analysis and expands long dependency lists in batches", async () => {
    const scan = {
        uuid: "two",
        repository: { fullName: "org/shop" },
        analyses: ["supply", "infrastructure"],
        contextProfile: "repository",
        createdAt: "2026-12-12",
        status: "completed",
    } as SecurityScan;
    jest.mocked(getSecurityScan).mockResolvedValue({
        ...scan,
        applicationReport: {
            catalog: true,
            partial: false,
            buckets: [],
            review: {
                supply: "Check the lockfile",
                infrastructure: "Check the deployment",
            },
            sources: [
                {
                    repository: { fullName: "org/shop", revision: "abc" },
                    resources: [],
                    packages: Array.from({ length: 26 }, (_, i) => ({
                        name: "pkg" + i,
                        parent: "root",
                        version: "1",
                        path: "package-lock.json",
                        advisories: [],
                    })),
                    partial: false,
                },
            ],
        },
    } as SecurityScan);
    render(<RepositoryReports view="supply" scans={[scan]} />);
    expect(await screen.findByText("pkg24@1")).toBeTruthy();
    expect(screen.queryByText("pkg25@1")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Show more/ }));
    expect(screen.getByText("pkg25@1")).toBeTruthy();
    // The written summary is folded under the packages.
    fireEvent.click(screen.getByText("Scan report"));
    expect(await screen.findByText("Check the lockfile")).toBeTruthy();
    expect(screen.queryByText("Check the deployment")).toBeNull();
});

it("shows a fully read account's bucket versioning once, in the account check", async () => {
    const scan = {
        uuid: "three",
        repository: { fullName: "org/infra" },
        analyses: ["cloud"],
        contextProfile: "c_" + "0".repeat(32),
        createdAt: "2026-12-17",
        status: "completed",
    } as SecurityScan;
    jest.mocked(getSecurityScan).mockResolvedValueOnce({
        ...scan,
        applicationReport: {
            catalog: false,
            partial: false,
            sources: [],
            accounts: [
                {
                    connectionId: "c_" + "0".repeat(32),
                    name: "Prod",
                    status: "read",
                    total: 1,
                },
            ],
            buckets: [
                {
                    provider: "aws",
                    environment: "Prod",
                    name: "uploads",
                    observed: "Suspended",
                    status: "observed",
                },
                {
                    provider: "gcp",
                    environment: "Data",
                    name: "exports",
                    observed: "Enabled",
                    status: "observed",
                },
            ],
        },
    } as SecurityScan);
    render(<ApplicationResults scans={[scan]} view="cloud" />);
    fireEvent.click(screen.getByText("org/infra"));
    expect(
        await screen.findByText(/Versioning of the buckets in Prod/),
    ).toBeTruthy();
    expect(screen.queryByText(/aws · Prod · uploads/)).toBeNull();
    expect(screen.getByText(/gcp · Data · exports/)).toBeTruthy();
});

it("never shows a partly read scan as clean: no green check, and packages not looked up say so", async () => {
    const scan = {
        uuid: "three",
        repository: { fullName: "org/partly" },
        analyses: ["supply", "cloud"],
        contextProfile: "repository",
        createdAt: "2026-12-18",
        status: "completed",
        readGaps: ["cloud", "advisories"],
    } as SecurityScan;
    jest.mocked(getSecurityScan).mockResolvedValueOnce({
        ...scan,
        applicationReport: {
            catalog: false,
            partial: false,
            buckets: [],
            sources: [
                {
                    repository: { fullName: "org/partly", revision: "abc" },
                    resources: [],
                    packages: [
                        {
                            name: "left-pad",
                            parent: "root",
                            version: "1.3.0",
                            path: "package-lock.json",
                            advisories: [],
                        },
                    ],
                    partial: false,
                },
            ],
        },
    } as SecurityScan);
    render(<RepositoryReports view="supply" scans={[scan]} />);
    await screen.findByText("left-pad@1.3.0");
    // Said once, with the way out, and no column that could read as clean.
    expect(
        screen.getAllByText(/not checked for vulnerabilities/i),
    ).toHaveLength(1);
    expect(
        screen.queryByRole("columnheader", { name: "Vulnerabilities" }),
    ).toBeNull();
    expect(screen.queryByText(/a cloud account was not fully read/)).toBeNull();
});
it("adds a gap the open report proves to the stored list, so an older scan cannot hide it", async () => {
    const scan = {
        uuid: "stale",
        repository: { fullName: "org/stale" },
        analyses: ["supply", "infrastructure"],
        contextProfile: "repository",
        createdAt: "2026-12-18",
        status: "completed",
        readGaps: ["cloud", "alerts-off", "files"],
    } as unknown as SecurityScan;
    jest.mocked(getSecurityScan).mockResolvedValueOnce({
        ...scan,
        applicationReport: {
            catalog: false,
            partial: false,
            buckets: [],
            sources: [
                {
                    repository: { fullName: "org/stale", revision: "abc" },
                    resources: [],
                    packages: [],
                    partial: false,
                    secretsMore: true,
                },
            ],
        },
    } as unknown as SecurityScan);
    render(<ApplicationResults scans={[scan]} view="overview" />);
    expect(screen.queryByText(/possible secrets may be missing/)).toBeNull();
    fireEvent.click(screen.getByText("org/stale"));
    expect(
        await screen.findByText(/possible secrets may be missing/),
    ).toBeTruthy();
});
it("counts advisories the scan looked up on OSV, and names other ecosystems", async () => {
    const scan = {
        uuid: "four",
        repository: { fullName: "org/osv" },
        analyses: ["supply"],
        contextProfile: "repository",
        createdAt: "2026-12-18",
        status: "completed",
        readGaps: [],
    } as unknown as SecurityScan;
    jest.mocked(getSecurityScan).mockResolvedValueOnce({
        ...scan,
        applicationReport: {
            catalog: false,
            partial: false,
            buckets: [],
            sources: [
                {
                    repository: { fullName: "org/osv", revision: "abc" },
                    resources: [],
                    advisoriesChecked: true,
                    packages: [
                        {
                            name: "django",
                            parent: "root",
                            version: "4.2.1",
                            path: "requirements.txt",
                            advisories: ["PYSEC-1"],
                            ecosystem: "PyPI",
                        },
                        {
                            name: "left-pad",
                            parent: "root",
                            version: "1.3.0",
                            path: "package-lock.json",
                            advisories: [],
                        },
                    ],
                    partial: false,
                },
            ],
        },
    } as SecurityScan);
    render(<RepositoryReports view="supply" scans={[scan]} />);
    const django = (await screen.findByText("django@4.2.1")).closest("tr")!;
    expect(django.textContent).toContain("PyPI");
    expect(django.textContent).toContain("PYSEC-1");
    expect(
        screen.getByText("left-pad@1.3.0").closest("tr")!.textContent,
    ).toContain("None known");
    expect(screen.queryByText(/not checked for vulnerabilities/i)).toBeNull();
});

it("shows only the latest matching report per repository and loads it on demand", () => {
    const scan = {
        uuid: "one",
        repository: { id: "1", fullName: "org/api" },
        createdAt: "2026-12-01",
        status: "completed",
        contextProfile: "repository",
        analyses: ["supply"],
    } as SecurityScan;
    jest.mocked(getSecurityScan).mockClear();
    render(
        <RepositoryReports
            view="supply"
            scans={[
                { ...scan, uuid: "code", analyses: ["code"] },
                scan,
                { ...scan, uuid: "older" },
                {
                    ...scan,
                    uuid: "other",
                    repository: {
                        ...scan.repository,
                        id: "2",
                        fullName: "org/ui",
                    },
                },
            ]}
        />,
    );
    expect(screen.getAllByText("org/api")).toHaveLength(1);
    expect(screen.getByText("org/ui")).toBeTruthy();
    expect(getSecurityScan).not.toHaveBeenCalled();
});

it("shows a scan stopped at the spending limit as partly read, not as clean", () => {
    const scan = {
        uuid: "stopped",
        repository: { fullName: "org/stopped" },
        analyses: ["code", "supply"],
        contextProfile: "repository",
        createdAt: "2026-12-18",
        status: "stopped_by_budget",
        coverage: { unitsTotal: 10, unitsDone: 3, unitsSkippedByBudget: 7 },
        readGaps: ["alerts-off"],
    } as unknown as SecurityScan;
    const { unmount } = render(
        <RepositoryReports view="supply" scans={[scan]} />,
    );
    expect(
        screen.getByText("The scan stopped at its spending limit."),
    ).toBeTruthy();
    unmount();
    render(<ApplicationResults scans={[scan]} view="overview" />);
    expect(screen.getByText(/Partly read:/).textContent).toContain(
        "some of the code was not read",
    );
});

it("puts what the export did not check into its metadata", () => {
    const source = {
        repository: { fullName: "org/app", revision: "abc" },
        partial: true,
        resources: [],
        packages: [],
        lockfilesNotRead: ["a/bun.lockb"],
        manifestsWithoutLock: ["package.json"],
        packagesCut: {
            listed: 1500,
            notListed: 214,
            directNotListed: 0,
            invalid: 0,
            lockfilesCut: ["b/package-lock.json"],
        },
    };
    const props = (bom: ReturnType<typeof cyclone>) =>
        Object.fromEntries(
            bom.metadata.properties.map((p) => [p.name, p.value]),
        );
    expect(props(cyclone(source))).toEqual({
        "kodus:advisoriesChecked": "false",
        "kodus:packagesNotListed": "214",
        "kodus:lockfilesNotRead": "a/bun.lockb;b/package-lock.json",
        "kodus:manifestsWithoutLockfile": "package.json",
    });
    expect(
        props(cyclone({ ...source, advisoriesChecked: true }))[
            "kodus:advisoriesChecked"
        ],
    ).toBe("true");
    expect(
        props(
            cyclone({
                ...source,
                packagesCut: undefined,
                lockfilesNotRead: [],
                manifestsWithoutLock: undefined,
            }),
        ),
    ).toEqual({ "kodus:advisoriesChecked": "false" });
});

it("does not rule a package out when it sits past the cap", async () => {
    const scan = {
        uuid: "cap",
        createdAt: "2026-12-01",
        repository: { id: "1", fullName: "example/repo" },
        status: "completed",
        analyses: ["supply"],
        contextProfile: "repository",
    } as SecurityScan;
    jest.mocked(getSecurityScan).mockResolvedValueOnce({
        ...scan,
        applicationReport: {
            catalog: false,
            partial: true,
            buckets: [],
            sources: [
                {
                    repository: { fullName: "example/repo", revision: "abc" },
                    partial: true,
                    resources: [],
                    advisoriesChecked: true,
                    packages: [
                        {
                            name: "a",
                            version: "1.0.0",
                            path: "package-lock.json",
                            parent: "root",
                            advisories: [],
                        },
                    ],
                    packagesCut: {
                        listed: 1500,
                        notListed: 214,
                        directNotListed: 0,
                        invalid: 0,
                        lockfilesCut: [],
                    },
                },
            ],
        },
    });
    render(<RepositoryReports view="supply" scans={[scan]} />);
    fireEvent.change(await screen.findByLabelText(/Search packages/), {
        target: { value: "zzz" },
    });
    expect((await screen.findByRole("status")).textContent).toContain(
        "214 not listed, so this does not rule it out.",
    );
});

it("says a linked check row is no longer in the latest scan, and opens a listed one", async () => {
    const scan = {
        uuid: "gone",
        repository: { id: "1", fullName: "org/infra" },
        analyses: ["infrastructure"],
        contextProfile: "repository",
        createdAt: "2026-12-18",
        status: "completed",
    } as SecurityScan;
    jest.mocked(getSecurityScan).mockResolvedValue({
        ...scan,
        applicationReport: {
            catalog: false,
            partial: false,
            buckets: [],
            sources: [
                {
                    repository: {
                        id: "1",
                        fullName: "org/infra",
                        revision: "abc12345",
                    },
                    resources: [],
                    packages: [],
                    partial: false,
                    advisoriesChecked: false,
                    sensitiveFiles: [
                        { path: "infra/prod.tfstate", kind: "Terraform state" },
                        { path: ".npmrc", kind: "Package registry token file" },
                    ],
                },
            ],
        },
    } as SecurityScan);
    const gone = render(
        <RepositoryReports
            scans={[scan]}
            view="infrastructure"
            focus="sensitive:no-such-row"
        />,
    );
    expect(
        await screen.findByText("This item is no longer in the latest scan."),
    ).toBeTruthy();
    gone.unmount();
    render(
        <RepositoryReports
            scans={[scan]}
            view="infrastructure"
            focus="sensitive:credential-file"
        />,
    );
    expect(
        await screen.findByText("prod.tfstate", { exact: false }),
    ).toBeTruthy();
    expect(
        screen.queryByText("This item is no longer in the latest scan."),
    ).toBeNull();
});

it("says in the closed row that a bucket differs from Terraform, in plain words", async () => {
    const scan = {
        uuid: "drift",
        repository: { fullName: "org/drift" },
        analyses: ["infrastructure", "cloud"],
        contextProfile: "repository",
        createdAt: "2026-12-26",
        status: "completed",
    } as SecurityScan;
    const bucket = { provider: "gcp", environment: "Data" };
    jest.mocked(getSecurityScan).mockResolvedValueOnce({
        ...scan,
        applicationReport: {
            catalog: false,
            partial: false,
            sources: [],
            buckets: [
                {
                    ...bucket,
                    name: "up",
                    observed: "Disabled",
                    status: "drift",
                },
                { ...bucket, name: "bk", observed: "Enabled", status: "match" },
                {
                    ...bucket,
                    name: "ex",
                    observed: "unknown",
                    status: "unknown",
                },
            ],
        },
    } as SecurityScan);
    render(<ApplicationResults scans={[scan]} view="cloud" />);
    fireEvent.click(screen.getByText("org/drift"));
    expect(
        await screen.findByText(
            /3 storage resources · 1 differs from Terraform/,
        ),
    ).toBeTruthy();
    expect(screen.getByText("Differs from Terraform")).toBeTruthy();
    expect(screen.getByText("Not read")).toBeTruthy();
    expect(screen.queryByText("drift")).toBeNull();
});

it("keeps the last report in view when a newer scan failed before writing one", () => {
    const scan = (uuid: string, status: string, hasReport?: true) =>
        ({
            uuid,
            status,
            hasReport,
            contextProfile: "repository",
            analyses: ["supply"],
            repository: { id: "1", platform: "GITHUB", host: "github.com" },
        }) as unknown as SecurityScan;
    expect(
        latestReports(
            [
                scan("failed-2", "failed"),
                scan("failed-1", "failed"),
                scan("good", "completed", true),
                scan("older", "completed", true),
            ],
            "supply",
        ).map((s) => s.uuid),
    ).toEqual(["failed-2", "good"]);
    expect(
        latestReports(
            [scan("new", "completed", true), scan("old", "completed", true)],
            "supply",
        ).map((s) => s.uuid),
    ).toEqual(["new"]);
});
