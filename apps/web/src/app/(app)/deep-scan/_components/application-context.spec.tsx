/** @jest-environment jsdom */
import { getSecurityScan } from "@services/security-scans/fetch";
import type { SecurityScan } from "@services/security-scans/types";
import { fireEvent, screen } from "@testing-library/react";

import {
    ApplicationResults,
    ContextOptions,
    cyclone,
    sharedPackages,
    useAnalysisSelection,
} from "./application-context";
import { renderWithQuery as render } from "./testing/render-with-query";

jest.mock("@services/security-scans/cloud", () => ({
    providers: { aws: "AWS", azure: "Microsoft Azure", gcp: "Google Cloud" },
    useCloudConnections: () => ({
        data: ["aws", "azure", "gcp"].map((provider, i) => ({
            id: "c_" + String(i).repeat(32),
            name: "QA",
            provider,
        })),
    }),
}));
it("selects and removes connected environments in a single scan", () => {
    function Form() {
        const choice = useAnalysisSelection({ analyses: ["cloud"] });
        return (
            <>
                <ContextOptions
                    choice={choice}
                    teamId="t"
                    repositoryId="r"
                    disabled={false}
                />
                <output>
                    {choice.valid ? choice.contextProfile : "invalid"}
                </output>
            </>
        );
    }
    render(<Form />);
    const aws = screen.getByLabelText("AWS · QA");
    fireEvent.click(aws);
    fireEvent.click(screen.getByLabelText("Microsoft Azure · QA"));
    fireEvent.click(screen.getByLabelText("Google Cloud · QA"));
    expect(screen.getByRole("status").textContent).toBe(
        [0, 1, 2].map((i) => "c_" + String(i).repeat(32)).join(","),
    );
    fireEvent.click(aws);
    expect(screen.getByRole("status").textContent).toBe(
        [1, 2].map((i) => "c_" + String(i).repeat(32)).join(","),
    );
});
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

it("allows standalone inventories and requires a cloud plugin for new scans", () => {
    function Form() {
        const choice = useAnalysisSelection();
        return (
            <>
                <ContextOptions choice={choice} disabled={false} />
                <button disabled={!choice.valid}>
                    {choice.analyses.join("+") || "empty"}
                </button>
            </>
        );
    }
    render(<Form />);
    for (const [label, result, disabled] of [
        ["Code Security", "empty", true],
        ["Supply Chain", "supply", false],
        ["Infrastructure", "supply+infrastructure", false],
        ["Cloud Environment", "supply+infrastructure+cloud", true],
    ] as const) {
        fireEvent.click(screen.getByLabelText(label));
        expect((screen.getByText(result) as HTMLButtonElement).disabled).toBe(
            disabled,
        );
    }
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.queryByText("Legacy AWS environment")).toBeNull();
    fireEvent.click(screen.getByLabelText("AWS · QA"));
    expect(
        (screen.getByText("supply+infrastructure+cloud") as HTMLButtonElement)
            .disabled,
    ).toBe(false);
});

it("keeps a saved profile until explicitly cleared or replaced with a plugin", () => {
    function Form() {
        const choice = useAnalysisSelection({
            analyses: ["cloud"],
            contextProfile: "staging",
        });
        return (
            <>
                <ContextOptions
                    choice={choice}
                    repositoryId="r"
                    disabled={false}
                />
                <output>
                    {choice.valid ? choice.contextProfile : "invalid"}
                </output>
            </>
        );
    }
    render(<Form />);
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.getByRole("status").textContent).toBe("staging");
    fireEvent.click(screen.getByText("Saved environment · Clear"));
    expect(screen.getByRole("status").textContent).toBe("invalid");
    fireEvent.click(screen.getByLabelText("Google Cloud · QA"));
    expect(screen.getByRole("status").textContent).toBe("c_" + "2".repeat(32));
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
    jest.mocked(getSecurityScan).mockResolvedValueOnce({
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
    render(<ApplicationResults scans={[scan]} view="supply" />);
    fireEvent.click(screen.getByText("org/shop"));
    expect(await screen.findByText("Check the lockfile")).toBeTruthy();
    expect(screen.queryByText("Check the deployment")).toBeNull();
    fireEvent.click(screen.getByText(/26 dependency links/));
    expect(screen.queryByText("pkg25@1")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Show more/ }));
    expect(screen.getByText("pkg25@1")).toBeTruthy();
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
    render(<ApplicationResults scans={[scan]} view="supply" />);
    expect(screen.queryByLabelText("Completed")).toBeNull();
    expect(screen.getByLabelText("Completed, partly read")).toBeTruthy();
    expect(screen.getByText(/packages were not checked/)).toBeTruthy();
    // The cloud account belongs to the Infrastructure tab.
    expect(screen.queryByText(/a cloud account was not fully read/)).toBeNull();
    fireEvent.click(screen.getByText("org/partly"));
    expect(
        await screen.findByText("Not checked for vulnerabilities"),
    ).toBeTruthy();
    expect(screen.queryByText(/with advisories/)).toBeNull();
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
    render(<ApplicationResults scans={[scan]} view="supply" />);
    expect(screen.getByLabelText("Completed")).toBeTruthy();
    fireEvent.click(screen.getByText("org/osv"));
    expect(await screen.findByText("1 with advisories")).toBeTruthy();
    expect(screen.getByText("PyPI · django@4.2.1")).toBeTruthy();
    expect(screen.queryByText("Not checked for vulnerabilities")).toBeNull();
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
        <ApplicationResults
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

it("says what the Cloud environments read covers", () => {
    function Form() {
        const choice = useAnalysisSelection();
        return <ContextOptions choice={choice} disabled={false} />;
    }
    render(<Form />);
    const blurb = screen.getByText(
        /security alerts \(Security Hub, GuardDuty\)/,
    );
    expect(blurb.textContent).toContain("IAM");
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
        <ApplicationResults scans={[scan]} view="supply" />,
    );
    expect(screen.getByText(/Stopped at the spending limit/)).toBeTruthy();
    expect(screen.queryByLabelText("Completed")).toBeNull();
    // The code it did not read is told where the code is.
    expect(screen.getByText(/Partly read:/).textContent).not.toContain("code");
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
    render(<ApplicationResults scans={[scan]} view="supply" />);
    fireEvent.click(
        screen
            .getByText(/example\/repo/)
            .closest("details")!
            .querySelector("summary")!,
    );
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
        <ApplicationResults
            scans={[scan]}
            view="infrastructure"
            focus="sensitive:no-such-row"
        />,
    );
    fireEvent.click(screen.getByText("org/infra"));
    expect(
        await screen.findByText("This item is no longer in the latest scan."),
    ).toBeTruthy();
    gone.unmount();
    render(
        <ApplicationResults
            scans={[scan]}
            view="infrastructure"
            focus="sensitive:credential-file"
        />,
    );
    fireEvent.click(screen.getByText("org/infra"));
    expect(await screen.findByText("Credential files committed")).toBeTruthy();
    expect(
        screen.queryByText("This item is no longer in the latest scan."),
    ).toBeNull();
});
