import {
    revalidateServerSidePath,
    revalidateServerSideTag,
} from "./revalidate-server-side";

const revalidatePath = jest.fn();
const updateTag = jest.fn();
const auth = jest.fn();

jest.mock("next/cache", () => ({
    revalidatePath: (...a: unknown[]) => revalidatePath(...a),
    updateTag: (...a: unknown[]) => updateTag(...a),
}));
jest.mock("src/core/config/auth", () => ({ auth: () => auth() }));

describe("clearing the server cache", () => {
    beforeEach(() => jest.clearAllMocks());

    it("does nothing for a caller without a session", async () => {
        auth.mockResolvedValue(null);
        await revalidateServerSidePath("/" as any);
        await revalidateServerSideTag("team-dependent");
        expect(revalidatePath).not.toHaveBeenCalled();
        expect(updateTag).not.toHaveBeenCalled();
    });

    it("clears it for a signed-in user", async () => {
        auth.mockResolvedValue({ user: { userId: "u-1" } });
        await revalidateServerSidePath("/settings" as any, "page");
        await revalidateServerSideTag("team-dependent");
        expect(revalidatePath).toHaveBeenCalledWith("/settings", "page");
        expect(updateTag).toHaveBeenCalledWith("team-dependent");
    });
});
