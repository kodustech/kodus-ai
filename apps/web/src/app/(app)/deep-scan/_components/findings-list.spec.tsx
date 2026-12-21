/** @jest-environment jsdom */
import { render, screen } from "@testing-library/react";

import { FindingsList } from "./findings-list";

jest.mock("nuqs", () => ({ useQueryState: () => [null, jest.fn()] }));
jest.mock("../../issues/_components/copy-fix-prompt-button", () => ({
    CopyFixPromptButton: ({ ids }: { ids: string[] }) => (
        <button type="button">Copy {ids.join(",")}</button>
    ),
}));
jest.mock("../../issues/_components/status-badge", () => ({
    StatusBadge: () => null,
}));
jest.mock("@components/system/issue-severity-level-badge", () => ({
    IssueSeverityLevelBadge: () => null,
}));

const finding = (
    uuid: string,
    repoId: string,
    { name = `repo-${repoId}`, platform = "github", host = "github.com" } = {},
) =>
    ({
        uuid,
        title: `Finding ${uuid}`,
        severity: "high",
        status: "open",
        filePath: "src/a.ts",
        repository: { id: repoId, name, platform, host },
        createdAt: new Date().toISOString(),
    }) as any;

const renderList = (shown: any[]) =>
    render(
        <FindingsList
            findings={shown}
            shown={shown}
            loading={false}
            status="open"
            onStatusChange={jest.fn()}
            severity={null}
        />,
    );

describe("FindingsList fix prompt", () => {
    it("copies the findings of one repository", () => {
        renderList([finding("1", "r1"), finding("2", "r1")]);

        expect(screen.getByText("Copy 1,2")).toBeTruthy();
    });

    it("asks for one repository when the list spans several", () => {
        renderList([finding("1", "r1"), finding("2", "r2")]);

        expect(screen.queryByText(/^Copy/)).toBeNull();
        expect(
            screen.getByText("Pick a repository to copy a fix prompt"),
        ).toBeTruthy();
    });

    it("tells apart two repositories that share an id", () => {
        renderList([
            finding("1", "7"),
            finding("2", "7", { platform: "gitlab", host: "gitlab.com" }),
        ]);

        expect(screen.queryByText(/^Copy/)).toBeNull();
    });

    it("keeps a renamed repository as one", () => {
        renderList([
            finding("1", "42", { name: "shop" }),
            finding("2", "42", { name: "storefront" }),
        ]);

        expect(screen.getByText("Copy 1,2")).toBeTruthy();
    });
});

describe("FindingsList readiness tier", () => {
    const tierOf = () =>
        document.querySelector("[data-tier]")!.getAttribute("data-tier");

    it("shows a proven finding under its title", () => {
        renderList([{ ...finding("1", "r1"), evidence: { verified: true } }]);

        expect(tierOf()).toBe("proven");
        expect(screen.getByText("Proven")).toBeTruthy();
        expect(screen.getByTestId("finding-title").textContent).toBe(
            "Finding 1",
        );
    });

    it("shows the one assumption a finding holds under", () => {
        renderList([
            {
                ...finding("1", "r1"),
                evidence: {
                    verified: true,
                    assumption: "The export route is public.",
                },
            },
        ]);

        expect(tierOf()).toBe("assumes");
        expect(screen.getByText("Holds if")).toBeTruthy();
        expect(screen.getByTestId("finding-assumption").textContent).toBe(
            "If: The export route is public.",
        );
    });

    it("asks to check again a finding proven on code that changed since", () => {
        const provenAt = {
            commitSha: "c1",
            files: [{ path: "src/a.ts", blob: "b1" }],
        };
        renderList([
            {
                ...finding("1", "r1"),
                evidence: {
                    verified: true,
                    provenAt,
                    seenAt: {
                        commitSha: "c2",
                        files: [{ path: "src/a.ts", blob: "b2" }],
                    },
                },
            },
        ]);

        expect(tierOf()).toBe("recheck");
        expect(screen.getByText("Check again")).toBeTruthy();
        expect(screen.getByTestId("finding-title").textContent).toBe(
            "Finding 1",
        );
        expect(screen.getByTestId("finding-recheck").textContent).toBe(
            "This was proven on an older version of src/a.ts. The code has changed since, so the proof may no longer hold: check again that the problem is still there before acting on it.",
        );
    });

    it("shows only the open question of a finding with no evidence, never its title", () => {
        renderList([
            {
                ...finding("1", "r1"),
                title: "SQL injection in order search",
                vulnerabilityClass: "injection",
                startLine: 42,
                evidence: { verified: false },
            },
            // Stored before the check was recorded: never proven.
            { ...finding("2", "r1"), title: "Old report" },
        ]);

        const titles = screen
            .getAllByTestId("finding-title")
            .map((t) => t.textContent);
        expect(titles).toEqual([
            "Open question: at src/a.ts:42, can input run as code or as part of a query (injection)? The independent check could not judge it.",
            "Open question: at src/a.ts, is there a real security issue? The scan holds no independent check of it.",
        ]);
        expect(document.body.textContent).not.toMatch(
            /SQL injection|Old report/,
        );
        expect(screen.getAllByText("Open question")).toHaveLength(2);
    });
});
