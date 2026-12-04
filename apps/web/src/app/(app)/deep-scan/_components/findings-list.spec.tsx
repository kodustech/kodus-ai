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
