import { getIssuesFixPrompt } from "@services/issues/fetch";

import { rowsFixPrompt } from "./list-prompt";
import type { SecurityRow } from "./security-rows";

jest.mock("@services/issues/fetch", () => ({
    ...jest.requireActual("@services/issues/fetch"),
    getIssuesFixPrompt: jest.fn(async (ids: string[]) => ({
        prompt: ids.includes("hidden") ? "" : `CODE ${ids.join(",")}`,
        included: ids.filter((id) => id !== "hidden"),
        skipped: ids.filter((id) => id === "hidden"),
    })),
}));
jest.mock("src/core/utils/axios", () => ({ axiosAuthorized: {} }));

const repo = (id: string) => ({
    id,
    platform: "GITHUB",
    host: "github.com",
    name: id,
    fullName: `org/${id}`,
});
const row = (
    id: string,
    { code, repository }: { code?: boolean; repository?: string } = {},
) =>
    ({
        id,
        status: "open",
        found: "2026-12-22",
        ...(repository ? { repository: repo(repository) } : {}),
        item: {
            key: id,
            title: `Problem ${id}`,
            severity: "high",
            fix: "Fix it",
            ...(code ? { issueId: id } : {}),
        },
    }) as unknown as SecurityRow;

it("puts the code and the checks of one repository in one prompt, with no parts", async () => {
    const { prompt, included } = await rowsFixPrompt([
        row("a", { code: true, repository: "app" }),
        row("pkg", { repository: "app" }),
        row("b", { code: true, repository: "app" }),
    ]);
    expect(prompt).toContain("CODE a,b");
    expect(prompt).toContain("problem: Problem pkg");
    expect(prompt).toContain("repository: org/app");
    expect(prompt).not.toContain("# Repository");
    expect(included).toEqual(["a", "b", "pkg"]);
});

it("keeps each repository apart and cloud last, and says to do only the open one", async () => {
    const { prompt } = await rowsFixPrompt([
        row("bucket"),
        row("a", { code: true, repository: "app" }),
        row("w", { code: true, repository: "web" }),
    ]);
    const at = [
        "work only on its part",
        "# Repository org/app",
        "CODE a",
        "# Repository org/web",
        "CODE w",
        "# Cloud accounts",
        "Do not change the account",
        "Problem bucket",
    ].map((t) => prompt.indexOf(t));
    expect(at).not.toContain(-1);
    expect(at).toEqual([...at].sort((x, y) => x - y));
    expect(getIssuesFixPrompt).toHaveBeenCalledWith(["a"]);
    expect(getIssuesFixPrompt).toHaveBeenCalledWith(["w"]);
});

it("reports what the reader may not see, and leaves its repository out", async () => {
    const result = await rowsFixPrompt([
        row("hidden", { code: true, repository: "secret-repo" }),
        row("a", { code: true, repository: "app" }),
    ]);
    expect(result.skipped).toEqual(["hidden"]);
    expect(result.included).toEqual(["a"]);
    expect(result.prompt).not.toContain("secret-repo");
});

it("refuses more than an agent can follow, checks and cloud counted", async () => {
    await expect(
        rowsFixPrompt(Array.from({ length: 101 }, (_, i) => row(`c${i}`))),
    ).rejects.toThrow("Select at most 100");
});

it("asks for a few repositories at a time and keeps their order", async () => {
    let under = 0;
    let most = 0;
    const real = jest.mocked(getIssuesFixPrompt).getMockImplementation()!;
    jest.mocked(getIssuesFixPrompt).mockImplementation(async (ids) => {
        most = Math.max(most, ++under);
        await new Promise((done) => setTimeout(done, 1));
        under--;
        return real(ids);
    });
    const names = Array.from({ length: 12 }, (_, i) => `r${i}`);
    const { included } = await rowsFixPrompt(
        names.map((n) => row(n, { code: true, repository: n })),
    );
    jest.mocked(getIssuesFixPrompt).mockImplementation(real);
    expect(included).toEqual(names);
    expect(most).toBe(4);
});
