import { axiosAuthorized } from "src/core/utils/axios";

import { createOrUpdateRepositoriesInChunks } from "./fetch";

jest.mock("src/core/utils/axios", () => ({
    axiosAuthorized: { post: jest.fn(), fetcher: jest.fn() },
}));
jest.mock("@services/fetch", () => ({ authorizedFetch: jest.fn() }));

const post = jest.mocked(axiosAuthorized.post);

/**
 * The API's rule (CreateRepositoriesUseCase.asTheConnectionListsThem): an
 * entry not already stored must be listed by the connection, otherwise the
 * whole request is refused; `append` merges by id, `replace` overwrites.
 */
const api = (options: {
    stored: string[];
    listed: string[];
    listingFails?: boolean;
}) => {
    const state = { stored: [...options.stored] };
    post.mockImplementation(async (_url: string, body: any) => {
        const ids: string[] = body.repositories.map((r: any) => r.id);
        const fresh = ids.filter((id) => !state.stored.includes(id));
        if (fresh.length && options.listingFails) {
            throw new Error("provider listing failed");
        }
        if (fresh.some((id) => !options.listed.includes(id))) {
            throw Object.assign(new Error("Request failed"), {
                response: {
                    status: 400,
                    data: {
                        error_key: "REPOSITORIES_NOT_LISTED_BY_CONNECTION",
                    },
                },
            });
        }
        state.stored =
            body.type === "append"
                ? [
                      ...state.stored,
                      ...ids.filter((id) => !state.stored.includes(id)),
                  ]
                : ids;
        return { data: {} } as any;
    });
    return state;
};

const repos = (ids: string[]) =>
    ids.map((id) => ({ id, name: `r${id}` }) as any);
const range = (from: number, to: number) =>
    Array.from({ length: to - from }, (_, i) => String(from + i));

describe("createOrUpdateRepositoriesInChunks", () => {
    beforeEach(() => post.mockReset());

    it("keeps a stored repository the connection no longer lists when the selection spans several chunks", async () => {
        // 60 stored, 55 is no longer listed; the user deselects 0 and adds 60-69.
        const state = api({
            stored: range(0, 60),
            listed: range(0, 70).filter((id) => id !== "55"),
        });
        const selection = [...range(1, 60), ...range(60, 70)];

        const result = await createOrUpdateRepositoriesInChunks(
            repos(selection),
            "team-1",
        );

        expect(result).toMatchObject({ success: 69, failed: 0, errors: [] });
        expect(state.stored).toEqual(selection);
        // Webhooks are set up once, by the final request, against the whole selection.
        const last = post.mock.calls.at(-1)?.[1] as any;
        expect(last.type).toBe("replace");
        expect(last.deferWebhooks).toBeUndefined();
        expect(last.repositories).toHaveLength(69);
    });

    it("leaves the stored selection whole when the provider listing fails on a later chunk", async () => {
        const stored = range(0, 60);
        const state = api({ stored, listed: range(0, 80), listingFails: true });
        // The first chunk holds only stored repositories; the second adds new ones.
        const selection = [...range(0, 50), ...range(60, 75)];

        const result = await createOrUpdateRepositoriesInChunks(
            repos(selection),
            "team-1",
        );

        expect(result.failed).toBeGreaterThan(0);
        expect(state.stored).toEqual(expect.arrayContaining(stored));
        expect(post.mock.calls.some(([, b]: any) => b.type === "replace")).toBe(
            false,
        );
    });

    it("sets the webhooks up for what was stored when a chunk fails, without dropping anything", async () => {
        const stored = range(0, 60);
        const state = api({ stored, listed: range(0, 80), listingFails: true });
        const selection = [...range(0, 50), ...range(60, 75)];

        await createOrUpdateRepositoriesInChunks(repos(selection), "team-1");

        const last = post.mock.calls.at(-1)?.[1] as any;
        expect(last.type).toBe("append");
        expect(last.deferWebhooks).toBeUndefined();
        expect(last.repositories.map((r: any) => r.id)).toEqual(range(0, 50));
        expect(state.stored).toEqual(stored);
    });

    it("sets the webhooks up for what was stored when the final replace fails", async () => {
        const state = api({ stored: [], listed: range(0, 70) });
        const base = post.getMockImplementation()!;
        post.mockImplementation(async (url: string, body: any) => {
            if (body.type === "replace") throw new Error("network");
            return base(url, body);
        });

        const result = await createOrUpdateRepositoriesInChunks(
            repos(range(0, 70)),
            "team-1",
        );

        expect(result.failed).toBe(70);
        const last = post.mock.calls.at(-1)?.[1] as any;
        expect(last.type).toBe("append");
        expect(last.deferWebhooks).toBeUndefined();
        expect(state.stored).toEqual(range(0, 70));
    });

    it("saves a selection of one chunk with a single replace", async () => {
        const state = api({ stored: ["1"], listed: ["1", "2"] });
        await createOrUpdateRepositoriesInChunks(repos(["2"]), "team-1");
        expect(post).toHaveBeenCalledTimes(1);
        expect((post.mock.calls[0][1] as any).type).toBe("replace");
        expect(state.stored).toEqual(["2"]);
    });
});
