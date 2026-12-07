import { axiosAuthorized } from "src/core/utils/axios";

import {
    FIX_PROMPT_MAX_SELECTION,
    FixPromptSelectionTooLarge,
    getIssuesFixPrompt,
} from "./fetch";

jest.mock("src/core/utils/axios", () => ({
    axiosAuthorized: { post: jest.fn() },
}));
jest.mock("src/core/utils/helpers", () => ({
    pathToApiUrl: (path: string) => path,
}));

const post = axiosAuthorized.post as jest.Mock;
const ids = Array.from({ length: 40 }, (_, index) => String(index));

beforeEach(() => post.mockReset());

it("collects whole sections in batches, with the server's one header for the selection", async () => {
    post.mockImplementation(async (_url, body) => {
        const included = body.ids.filter((id: string) => id !== "25");
        return {
            data: {
                prompt: included.join("\n"),
                included,
                skipped: body.ids.filter((id: string) => id === "25"),
                facts: {
                    anyTest: body.ids.includes("3"),
                    repositories: [body.ids.includes("30") ? "b/api" : "a/web"],
                },
                ...(body.header && { header: "HEADER" }),
            },
        };
    });
    const result = await getIssuesFixPrompt([...ids, ids[0]]);
    expect(post.mock.calls.map(([, body]) => body)).toEqual([
        { ids: ids.slice(0, 25), remediationSections: true },
        {
            ids: ids.slice(25),
            remediationSections: true,
            header: { included: 25, anyTest: true, repositories: ["a/web"] },
        },
    ]);
    expect(result).toEqual({
        prompt: [
            "HEADER",
            ids.slice(0, 25).join("\n"),
            ids.slice(26).join("\n"),
        ].join("\n\n---\n\n"),
        included: ids.filter((id) => id !== "25"),
        skipped: ["25"],
    });
});

it("rejects the copy if a later batch fails", async () => {
    post.mockResolvedValueOnce({
        data: { prompt: "first", included: ids.slice(0, 25), skipped: [] },
    });
    post.mockRejectedValueOnce(new Error("offline"));
    await expect(getIssuesFixPrompt(ids)).rejects.toThrow("offline");
});

it("keeps the existing prompt for a small selection", async () => {
    const data = { prompt: "single", included: ["1"], skipped: [] };
    post.mockResolvedValueOnce({ data });
    await expect(getIssuesFixPrompt(["1"])).resolves.toEqual(data);
    expect(post).toHaveBeenCalledWith("/issues/fix-prompt", { ids: ["1"] });
});

it.each([1, 24, 25, 26, 49, 50, 51, 100])(
    "preserves ordering and membership for %i selected findings",
    async (count) => {
        const selection = Array.from({ length: count }, (_, i) => `issue-${i}`);
        post.mockImplementation(async (_path, { ids: batch }) => ({
            data: { included: batch, skipped: [], prompt: batch.join("\n") },
        }));
        const result = await getIssuesFixPrompt([...selection, ...selection]);
        expect(result.included).toEqual(selection);
        expect(post).toHaveBeenCalledTimes(Math.ceil(count / 25));
        expect(result.prompt.match(/^issue-\d+$/gm) ?? []).toEqual(selection);
    },
);

it("refuses a selection past the cap, without a request", async () => {
    const selection = Array.from(
        { length: FIX_PROMPT_MAX_SELECTION + 1 },
        (_, i) => `issue-${i}`,
    );
    await expect(getIssuesFixPrompt(selection)).rejects.toEqual(
        new FixPromptSelectionTooLarge(FIX_PROMPT_MAX_SELECTION + 1),
    );
    expect(post).not.toHaveBeenCalled();
});

it("returns an empty prompt if every batch loses access", async () => {
    post.mockImplementation(async (_path, { ids: batch }) => ({
        data: { included: [], skipped: batch, prompt: "" },
    }));
    await expect(getIssuesFixPrompt(ids)).resolves.toEqual({
        included: [],
        skipped: ids,
        prompt: "",
    });
});
