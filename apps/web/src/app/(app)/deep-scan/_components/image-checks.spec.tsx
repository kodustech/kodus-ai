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

import {
    AcceptedChecksProvider,
    AgentChecks,
    ContainerChecks,
    ImageChecks,
    SecretChecks,
} from "./image-checks";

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

const source = (resources: object[]) =>
    ({
        repository: { id: "1", fullName: "acme/api" },
        packages: [],
        resources,
        partial: false,
    }) as never;

it("puts moving base images first, with the line and the digest command", () => {
    render(
        <ImageChecks
            sources={[
                source([
                    {
                        kind: "image",
                        name: "nginx",
                        path: "web/Dockerfile",
                        line: 2,
                    },
                    {
                        kind: "image",
                        name: "node:24",
                        path: "Dockerfile",
                        line: 1,
                    },
                ]),
            ]}
        />,
    );
    expect(screen.getByText("2 not pinned to a digest")).toBeTruthy();
    const fixFirst = screen.getByRole("region", { name: "Fix first" });
    expect(fixFirst.textContent).toContain("nginx");
    expect(fixFirst.textContent).not.toContain("node:24");
    fireEvent.click(screen.getByRole("button", { name: "How to fix" }));
    expect(screen.getByText("web/Dockerfile:2")).toBeTruthy();
    // The first issue is the moving image.
    fireEvent.click(
        screen.getAllByRole("button", { name: "Copy digest command" })[0],
    );
    expect(mockCopy).toHaveBeenCalledWith(
        "docker buildx imagetools inspect 'nginx' --format '{{.Manifest.Digest}}'",
    );
    // Nothing is recorded to ignore an image by.
    expect(screen.queryByText("Don’t act on this")).toBeNull();
});

it("says so when every image is pinned, and shows nothing without images", () => {
    const { rerender, container } = render(
        <ImageChecks
            sources={[
                source([
                    {
                        kind: "image",
                        name: "node@sha256:" + "a".repeat(64),
                        path: "Dockerfile",
                        line: 1,
                    },
                ]),
            ]}
        />,
    );
    expect(screen.getByText("All pinned to a digest")).toBeTruthy();
    rerender(
        <ImageChecks
            sources={[
                source([{ kind: "Service", name: "api", path: "k8s.yaml" }]),
            ]}
        />,
    );
    expect(container.textContent).toBe("");
});

it("copies one prompt for the issues picked, and only those", () => {
    mockCopy.mockClear();
    render(
        <ContainerChecks
            sources={[
                {
                    ...(source([]) as object),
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
                } as never,
            ]}
        />,
    );
    const copy = screen.getByRole("button", {
        name: /Select issues to copy one prompt/,
    }) as HTMLButtonElement;
    expect(copy.disabled).toBe(true);
    fireEvent.click(screen.getByLabelText("Select Container runs privileged"));
    fireEvent.click(
        screen.getByLabelText("Select ADD fetches a URL without a checksum"),
    );
    fireEvent.click(
        screen.getByRole("button", { name: /Copy prompt for 2 selected/ }),
    );
    const prompt = mockCopy.mock.calls[0][0] as string;
    expect(prompt).toMatch(/^Fix these 2 security issues/);
    expect(prompt).toContain("compose.yml:4");
    expect(prompt).toContain("Dockerfile:3");
    expect(prompt).not.toContain("k8s/api.yaml");
});

it("says when the repository has more credential places than the list, and keeps test files out of Fix first", () => {
    const risk = (path: string, severity: "high" | "medium") => ({
        rule: "repository-secret",
        severity,
        path,
        line: 1,
        facts: ["GitHub token"],
    });
    render(
        <SecretChecks
            sources={[
                {
                    ...(source([]) as object),
                    secretRisks: [
                        risk("src/config.ts", "high"),
                        risk("internal/a_test.go", "medium"),
                    ],
                    secretsMore: true,
                } as never,
            ]}
        />,
    );
    expect(
        screen.getByText(
            "1 to fix, 1 looks like a development or sample value (more not listed)",
        ),
    ).toBeTruthy();
    expect(screen.getByText(/more than the 2 places listed/)).toBeTruthy();
    const fixFirst = screen.getByRole("region", { name: "Fix first" });
    expect(fixFirst.textContent).toContain(
        "Credential written in the repository",
    );
    expect(fixFirst.textContent).not.toContain("development or sample");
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
    render(
        <AcceptedChecksProvider teamId="t" repositoryId="1">
            <ImageChecks sources={images} />
        </AcceptedChecksProvider>,
    );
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
    fireEvent.click(row.getByText(mongo.title));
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
    const renderSecrets = (paths: string[]) =>
        render(
            <AcceptedChecksProvider teamId="t" repositoryId="1">
                <SecretChecks sources={secrets(paths)} />
            </AcceptedChecksProvider>,
        );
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
        expect(screen.getByText("1 place")).toBeTruthy();
        expect(screen.queryByText("src/a.ts:1")).toBeNull();
        unmount();
        renderSecrets(["src/a.ts", "src/b.ts", "src/c.ts"]);
        expect(screen.getByText("2 places")).toBeTruthy();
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
        expect(screen.getByText("2 places")).toBeTruthy();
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

describe("AgentChecks", () => {
    const withAgents = (extra: object) =>
        ({
            repository: { id: "1", fullName: "acme/api" },
            packages: [],
            resources: [],
            partial: false,
            ...extra,
        }) as never;

    it("shows what was read and says no risks were found, never an empty section", () => {
        const { container } = render(
            <AgentChecks
                sources={[
                    withAgents({
                        agents: [],
                        agentCoverage: {
                            workflows: { found: 55, read: 55 },
                            instructions: { found: 189, read: 20 },
                        },
                        agentsIncomplete: true,
                    }),
                ]}
            />,
        );
        expect(container.textContent).toContain("AI agents and CI workflows");
        expect(container.textContent).toContain(
            "Read 75 of 244 agent files: workflows 55 of 55, instructions 20 of 189.",
        );
        expect(container.textContent).toContain(
            "Instruction files: 20 of 189 read. Not read: 169.",
        );
        expect(container.textContent).toContain(
            "No risks found in what was read. Instructions were read only in part, so risks in the other 169 may be missing.",
        );
    });

    it("says a repository has no agent files, without a no-risks claim", () => {
        const { container } = render(
            <AgentChecks sources={[withAgents({ agents: [] })]} />,
        );
        expect(container.textContent).toContain("No agent files found");
        expect(container.textContent).not.toContain("No risks found");
    });

    it("tells an old scan apart: it did not record how many files exist", () => {
        const { container } = render(
            <AgentChecks
                sources={[
                    withAgents({
                        agents: Array.from({ length: 40 }, (_, i) => ({
                            kind: "instructions",
                            path: "a/" + i + "/AGENTS.md",
                        })),
                        agentsIncomplete: true,
                    }),
                ]}
            />,
        );
        expect(container.textContent).toContain(
            "Read 40 agent files (instructions 40). This scan did not record how many exist, and it read no workflows or skills. Run a new scan to see them.",
        );
    });
});

it("lists development and test files apart, out of Fix first, and build-context names with nothing to pin", () => {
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
    render(
        <>
            <ContainerChecks sources={[found]} />
            <ImageChecks sources={[found]} />
        </>,
    );
    expect(screen.getByText("1 issue")).toBeTruthy();
    expect(
        screen.getByText(
            ": 2 places in development or test files, not in Fix first",
        ),
    ).toBeTruthy();
    expect(screen.getByText("Development and test files")).toBeTruthy();
    expect(
        screen.getByText("1 name passed in by the build, nothing to pin"),
    ).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Fix first" })).toBeNull();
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
        <SecretChecks
            sources={[
                { ...(source([]) as object), secretRisks: rows } as never,
            ]}
        />,
    );
    expect(
        screen.getByText(
            "Development or sample values: 30 places in 10 files (GitHub token x30).",
        ),
    ).toBeTruthy();
    const folded = screen.getByText("Show the 30 places").closest("details");
    expect(folded?.hasAttribute("open")).toBe(false);
});
