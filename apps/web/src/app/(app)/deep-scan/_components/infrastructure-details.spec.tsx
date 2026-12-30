/** @jest-environment jsdom */
import { imageIssues } from "@services/security-scans/image-issues";
import {
    fireEvent,
    render,
    screen,
    waitFor,
    within,
} from "@testing-library/react";
import { anchor } from "src/app/(app)/settings/plugins/_components/cloud-account-check";

import { InfrastructureDetails } from "./infrastructure-details";

const mockDecide = jest.fn(async () => true);
const mockRevoke = jest.fn(async (..._a: unknown[]) => true);
let mockMarks: object[] = [];
let mockDecideMany: ((...a: any[]) => Promise<boolean>) | undefined;
jest.mock("@services/security-scans/accepted-risks", () => ({
    useAcceptedRisks: () => ({
        marks: mockMarks,
        decide: mockDecide,
        revoke: mockRevoke,
        decideMany: mockDecideMany,
    }),
}));
const mockCopy = jest.fn();
jest.mock("src/core/utils/clipboard", () => ({
    ClipboardHelpers: { copyTextToClipboard: (t: string) => mockCopy(t) },
}));

beforeEach(() => {
    mockMarks = [];
    mockDecideMany = async () => true;
    mockCopy.mockClear();
});

/** One report's details, of a scan that ended well unless said otherwise. */
const details = (sources: object[], scan: object = {}, focus?: string) => (
    <InfrastructureDetails
        scan={
            {
                uuid: "s",
                teamId: "t",
                status: "completed",
                analyses: ["infrastructure"],
                repository: { id: "1", fullName: "acme/api" },
                ...scan,
            } as never
        }
        report={
            { catalog: false, partial: false, buckets: [], sources } as never
        }
        focus={focus}
    />
);
/** The status and the text of one "What was checked" row. */
const checked = (name: string) =>
    within(screen.getByRole("list", { name: "What was checked" })).getByText(
        name,
    ).parentElement!.textContent!;
const list = () => screen.getByRole("region", { name: "Issues" });
/** A source of a current scan that read everything and found nothing. */
const read = (extra: object = {}) => ({
    ...(source([]) as object),
    agents: [],
    safeguardRisks: [],
        agentsScanner: 2,
    sensitiveFiles: [],
    ...extra,
});

const source = (resources: object[]) =>
    ({
        repository: { id: "1", fullName: "acme/api" },
        packages: [],
        resources,
        partial: false,
    }) as never;

it("says in one list what is wrong, the moving image first, with its line and digest command", () => {
    render(
        details([
            read({
                resources: [
                    {
                        kind: "image",
                        name: "node:24",
                        path: "Dockerfile",
                        line: 1,
                    },
                    {
                        kind: "image",
                        name: "nginx",
                        path: "web/Dockerfile",
                        line: 2,
                    },
                ],
            }),
        ]),
    );
    expect(list().textContent).toContain("2 issues · most urgent first");
    const titles = within(list()).getAllByText(/Base image not pinned/);
    expect(titles[0].textContent).toBe(
        "Base image not pinned to a digest: nginx",
    );
    fireEvent.click(titles[0]);
    expect(screen.getByText("web/Dockerfile:2")).toBeTruthy();
    fireEvent.click(
        screen.getAllByRole("button", { name: "Copy digest command" })[0],
    );
    expect(mockCopy).toHaveBeenCalledWith(
        "docker buildx imagetools inspect 'nginx' --format '{{.Manifest.Digest}}'",
    );
});

const threeRisks = read({
    containerRisks: [
        {
            rule: "container-privileged",
            severity: "high",
            path: "compose.yml",
            line: 4,
            name: "api",
        },
        {
            rule: "container-no-limits",
            severity: "low",
            path: "k8s/api.yaml",
            line: 9,
        },
        {
            rule: "dockerfile-add-url",
            severity: "low",
            path: "Dockerfile",
            line: 3,
        },
    ],
});

it("copies one prompt for every issue, or only for the ones picked", () => {
    render(details([threeRisks]));
    fireEvent.click(
        screen.getByRole("button", { name: "Copy prompt for all 3" }),
    );
    expect(mockCopy.mock.calls[0][0]).toContain("k8s/api.yaml");
    fireEvent.click(screen.getByLabelText("Select Container runs privileged"));
    fireEvent.click(
        screen.getByLabelText("Select ADD fetches a URL without a checksum"),
    );
    fireEvent.click(
        screen.getByRole("button", { name: "Copy prompt for 2 selected" }),
    );
    const prompt = mockCopy.mock.calls[1][0] as string;
    expect(prompt).toMatch(/^Fix these 2 security issues/);
    expect(prompt).toContain("compose.yml:4");
    expect(prompt).toContain("Dockerfile:3");
    expect(prompt).not.toContain("k8s/api.yaml");
});

it("filters the list by the kind of file", () => {
    render(
        details([
            {
                ...threeRisks,
                sensitiveFiles: [{ path: ".npmrc", kind: "Registry token" }],
            },
        ]),
    );
    fireEvent.click(screen.getByRole("button", { name: "Containers 3" }));
    expect(list().textContent).toContain("3 issues");
    fireEvent.click(screen.getByRole("button", { name: "Credentials 1" }));
    expect(list().textContent).toMatch(/^1 issue(?!s)/);
    expect(screen.queryByText("Container runs privileged")).toBeNull();
});

describe("a link to one issue", () => {
    const images = read({
        resources: Array.from({ length: 25 }, (_, i) => ({
            kind: "image",
            name: `app${String(i).padStart(2, "0")}:1`,
            path: "Dockerfile",
            line: i + 1,
        })),
    });
    const last = imageIssues([images] as never).at(-1)!;

    it("opens it past the first 20", () => {
        const { unmount } = render(details([images]));
        expect(document.getElementById(anchor(last.key))).toBeNull();
        expect(
            screen.getByRole("button", { name: "Show all 25 issues" }),
        ).toBeTruthy();
        unmount();
        render(details([images], {}, last.key));
        expect(
            document.getElementById(anchor(last.key))!.querySelector("details")!
                .open,
        ).toBe(true);
    });

    it("opens the closed list it sits in", () => {
        render(
            details(
                [
                    read({
                        containerRisks: [
                            {
                                rule: "container-runs-as-root",
                                severity: "medium",
                                path: "docker/Dockerfile.dev",
                                line: 1,
                            },
                        ],
                    }),
                ],
                {},
                "container:container-runs-as-root#dev",
            ),
        );
        expect(
            screen.getByText("Development and test files").closest("details")!
                .open,
        ).toBe(true);
    });
});

describe("what was checked", () => {
    it("is checked, with no issues, only when all of it was read", () => {
        render(details([read({ containerFiles: 2, terraformFiles: 1 })]));
        expect(checked("Credentials")).toMatch(
            /Checked.*Values are never kept/,
        );
        expect(checked("AI agents and CI workflows")).toContain(
            "CheckedNone in this repository.",
        );
        expect(checked("Containers")).toContain(
            "CheckedRead 2 Dockerfiles and Compose files.",
        );
        expect(checked("Terraform")).toContain("CheckedRead 1 file.");
        expect(screen.getByText("No issues found.")).toBeTruthy();
    });

    it("says of what was not read that issues may be missing", () => {
        render(
            details([
                read({
                    partial: true,
                    partialCauses: { containers: true, terraform: true },
                    containerFiles: 3,
                    containerUnread: ["web/Dockerfile"],
                    terraformIncomplete: true,
                }),
            ]),
        );
        expect(checked("Containers")).toContain(
            "Partly checkedRead 2 of 3 Dockerfiles and Compose files. Some container or Kubernetes files were not read",
        );
        expect(checked("Terraform")).toContain(
            "Partly checkedSome Terraform files were not read",
        );
        expect(checked("Terraform")).not.toContain("No Terraform");
        expect(screen.getByText("Not read: web/Dockerfile.")).toBeTruthy();
        expect(screen.queryByText("No issues found.")).toBeNull();
        expect(
            screen.getByText("No issues found in what was read."),
        ).toBeTruthy();
    });

    it("counts a gap the scan stored against both kinds of file", () => {
        render(details([read()], { readGaps: ["files"] }));
        expect(checked("Containers")).toContain("Partly checked");
        expect(checked("Terraform")).toContain("Partly checked");
    });

    it("never calls a scan that did not end checked", () => {
        render(details([read()], { status: "stopped_by_budget" }));
        const rows = screen.getByRole("list", {
            name: "What was checked",
        }).textContent!;
        expect(rows.match(/Partly checked/g)).toHaveLength(5);
        expect(screen.queryByText("No issues found.")).toBeNull();
    });

    it("tells what an older scan did not record from a clean one", () => {
        render(details([source([])]));
        const rows = screen.getByRole("list", {
            name: "What was checked",
        }).textContent!;
        expect(rows.match(/Not checked/g)).toHaveLength(5);
        expect(rows).toContain("Run a new scan");
    });

    it("says the credential search stopped, or found more than it lists", () => {
        const secretRisks = [
            {
                rule: "repository-secret",
                severity: "high",
                path: "src/config.ts",
                line: 1,
                facts: ["GitHub token"],
            },
        ];
        const { rerender } = render(details([read({ secretsUnread: true })]));
        expect(checked("Credentials")).toContain(
            "Partly checkedThe search did not finish and listed no places.",
        );
        rerender(details([read({ secretRisks, secretsUnread: true })]));
        expect(checked("Credentials")).toContain(
            "The places listed are the ones found before it stopped.",
        );
        rerender(details([read({ secretRisks, secretsMore: true })]));
        expect(checked("Credentials")).toContain(
            "more than the 1 place listed",
        );
        expect(checked("Credentials")).toContain("Partly checked");
    });

    it("says which linked repositories were not searched for credentials", () => {
        render(
            details([
                read(),
                read({
                    repository: { id: "2", fullName: "acme/web" },
                }),
            ]),
        );
        expect(checked("Credentials")).toContain("files of acme/api only");
    });

    it("counts the agent files read, and never says none of a part", () => {
        render(
            details([
                read({
                    agentCoverage: {
                        workflows: { found: 55, read: 55 },
                        instructions: { found: 189, read: 20 },
                    },
                    agentsIncomplete: true,
                }),
            ]),
        );
        expect(checked("AI agents and CI workflows")).toContain(
            "Partly checkedRead 75 of 244 agent files: workflows 55 of 55, instructions 20 of 189. Instructions were read only in part, so risks in the other 169 may be missing.",
        );
    });

    it("tells an old scan apart: it did not record how many agent files exist", () => {
        render(
            details([
                read({
                    agents: Array.from({ length: 40 }, (_, i) => ({
                        kind: "instructions",
                        path: "a/" + i + "/AGENTS.md",
                    })),
                    agentsIncomplete: true,
                }),
            ]),
        );
        expect(checked("AI agents and CI workflows")).toContain(
            "Partly checkedRead 40 agent files (instructions 40). This scan did not record how many exist, and it read no workflows or skills. Run a new scan to see them.",
        );
    });
});

it("keeps accepted checks apart until their review date, and accepts one with a date", async () => {
    const images = [
        source([
            { kind: "image", name: "nginx", path: "web/Dockerfile", line: 2 },
            { kind: "image", name: "redis", path: "Dockerfile", line: 1 },
            { kind: "image", name: "mongo", path: "db/Dockerfile", line: 1 },
        ]),
    ];
    const [nginx, redis, mongo] = ["nginx", "redis", "mongo"].map((name) =>
        imageIssues(images).find((i) => i.title.includes(name))!,
    );
    mockMarks = [
        {
            key: nginx.key,
            reason: "vendor image",
            at: "",
            until: "2027-03-01T23:59:59.999Z",
        },
        {
            key: redis.key,
            reason: "old",
            at: "",
            until: "2026-01-01T23:59:59.999Z",
            expired: true,
        },
    ];
    render(details(images));
    expect(
        screen.getByText("1 place accepted until its review date"),
    ).toBeTruthy();
    expect(
        screen.getByText(/accepted until 2027-03-01: vendor image/),
    ).toBeTruthy();
    expect(
        screen.getByText(/1 accepted place passed its review date/),
    ).toBeTruthy();
    expect(document.getElementById(anchor(nginx.key))).toBeNull();
    expect(document.getElementById(anchor(redis.key))).toBeTruthy();

    const row = within(document.getElementById(anchor(mongo.key))!);
    fireEvent.click(row.getByText(/digest: mongo$/));
    fireEvent.click(row.getByRole("button", { name: "Don’t act on this" }));
    fireEvent.change(row.getByLabelText("Why not act on it"), {
        target: { value: "internal only" },
    });
    fireEvent.click(row.getByRole("button", { name: "Save" }));
    expect(mockDecide).toHaveBeenCalledWith(
        mongo.key,
        "internal only",
        new Date(Date.now() + 90 * 86_400_000).toISOString().slice(0, 10),
    );
});

describe("accepting per place", () => {
    const secrets = (paths: string[]) => [
        {
            repository: { id: "1", fullName: "acme/api" },
            packages: [],
            resources: [],
            partial: false,
            secretRisks: paths.map((path) => ({
                rule: "repository-secret",
                severity: "high",
                path,
                line: 1,
                facts: ["AWS access key"],
            })),
        } as never,
    ];
    const renderSecrets = (paths: string[]) => render(details(secrets(paths)));
    const aKey = "place:secret:repository-secret:src/a.ts#AWS access key";

    it("accepting one secret does not hide a new secret in another file", () => {
        mockMarks = [
            {
                key: aKey,
                reason: "local",
                at: "",
                until: "2099-03-01T00:00:00.000Z",
            },
        ];
        const { unmount } = renderSecrets(["src/a.ts", "src/b.ts"]);
        expect(screen.getByText("1 resource")).toBeTruthy();
        expect(screen.queryByText("src/a.ts:1")).toBeNull();
        unmount();
        renderSecrets(["src/a.ts", "src/b.ts", "src/c.ts"]);
        expect(screen.getByText("2 resources")).toBeTruthy();
    });

    it("a mark for the whole rule hides nothing and turns into one mark per place", async () => {
        mockMarks = [
            {
                key: "secret:repository-secret",
                reason: "local keys",
                at: "2026-01-01T00:00:00.000Z",
                until: "2099-03-01T00:00:00.000Z",
            },
        ];
        mockDecide.mockClear();
        const decideMany = jest.fn(async () => true);
        mockDecideMany = decideMany;
        renderSecrets(["src/a.ts", "src/b.ts"]);
        expect(screen.getByText("2 resources")).toBeTruthy();
        fireEvent.click(
            screen.getByRole("button", {
                name: "Accept the 2 places in the latest scan with the same reason",
            }),
        );
        await waitFor(() =>
            expect(decideMany).toHaveBeenCalledWith(
                [
                    aKey,
                    "place:secret:repository-secret:src/b.ts#AWS access key",
                ],
                "local keys",
                "2099-03-01",
            ),
        );
        await waitFor(() =>
            expect(mockRevoke).toHaveBeenCalledWith(
                "secret:repository-secret",
                "Replaced by one acceptance per place.",
            ),
        );
        mockDecideMany = undefined;
    });

    it("asks for a new review date when the broad mark's own date passed", () => {
        mockMarks = [
            {
                key: "secret:repository-secret",
                reason: "old",
                at: "2026-01-01T00:00:00.000Z",
                until: "2026-02-01T00:00:00.000Z",
                expired: true,
            },
        ];
        renderSecrets(["src/a.ts"]);
        expect(screen.getByLabelText("Review again in")).toBeTruthy();
    });
});

it("lists development and test files apart, closed, and build-context names with nothing to pin", () => {
    const root = (path: string) => ({
        rule: "container-runs-as-root",
        severity: "medium",
        path,
        line: 1,
    });
    const found = {
        ...(source([
            { kind: "image", name: "sandbox", path: "Dockerfile", line: 1 },
        ]) as object),
        containerRisks: [
            root("docker/Dockerfile.dev"),
            root("fixtures/app/Dockerfile"),
            root("services/api/Dockerfile"),
        ],
    } as never;
    render(details([found]));
    expect(list().textContent).toMatch(/^1 issue(?!s)/);
    const fold = (label: string) => screen.getByText(label).closest("details")!;
    expect(fold("Development and test files").open).toBe(false);
    expect(fold("Development and test files").textContent).toContain(
        "2 resources",
    );
    expect(
        fold("Names passed in by the build, nothing to pin").textContent,
    ).toContain("Build contexts, not images");
});

it("shows 30 sample places as one line and folds the list", () => {
    const rows = Array.from({ length: 30 }, (_, i) => ({
        rule: "repository-secret-sample",
        severity: "low",
        path: `test/f${i % 10}.json`,
        line: i + 1,
        facts: ["GitHub token", "development or sample"],
    }));
    render(
        details([{ ...(source([]) as object), secretRisks: rows } as never]),
    );
    expect(
        screen.getByText(
            "Development or sample values: 30 places in 10 files (GitHub token x30).",
        ),
    ).toBeTruthy();
    const folded = screen.getByText("Show the 30 places").closest("details");
    expect(folded?.hasAttribute("open")).toBe(false);
});
