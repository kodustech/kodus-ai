import { axiosAuthorized } from "src/core/utils/axios";

import { getIssuesFixPrompt } from "./fetch";

jest.mock("src/core/utils/axios", () => ({
    axiosAuthorized: { post: jest.fn() },
}));
jest.mock("src/core/utils/helpers", () => ({
    pathToApiUrl: (path: string) => path,
}));

const post = axiosAuthorized.post as jest.Mock;
const ids = Array.from({ length: 40 }, (_, index) => String(index));

beforeEach(() => post.mockReset());

it("collects all batches once, with one introduction and accurate omissions", async () => {
    post.mockImplementation(async (_url, { ids: batch }) => {
        const included = batch.filter((id: string) => id !== "25");
        return {
            data: {
                prompt: included.join("\n"),
                included,
                skipped: batch.filter((id: string) => id === "25"),
            },
        };
    });
    const result = await getIssuesFixPrompt([...ids, ids[0]]);
    expect(post.mock.calls.map(([, body]) => body)).toEqual([
        { ids: ids.slice(0, 25), remediationSections: true },
        { ids: ids.slice(25), remediationSections: true },
    ]);
    expect(result.skipped).toEqual(["25"]);
    expect(result.included).toEqual(ids.filter((id) => id !== "25"));
    expect(result.prompt.split("---")).toHaveLength(3);
    expect(result.prompt).toContain("39 findings");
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

it.each([0, 1, 24, 25, 26, 49, 50, 51, 1001])(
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
