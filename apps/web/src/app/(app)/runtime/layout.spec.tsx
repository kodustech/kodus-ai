import { notFound, redirect } from "next/navigation";
import { isKodyRuntimeReleased } from "src/core/feature-gate/kody-runtime";

import KodyRuntimeRepositoryRoute from "../settings/code-review/[repositoryId]/kody-runtime/page";
import RuntimeLayout from "./layout";

jest.mock("next/navigation", () => ({
    notFound: jest.fn(() => {
        throw new Error("NEXT_NOT_FOUND");
    }),
    redirect: jest.fn(() => {
        throw new Error("NEXT_REDIRECT");
    }),
}));
jest.mock("src/core/feature-gate/kody-runtime", () => ({
    isKodyRuntimeReleased: jest.fn(),
}));

describe("the Kody Runtime routes", () => {
    beforeEach(() => jest.clearAllMocks());

    it("are not found for an org Kody Runtime is not released to", async () => {
        (isKodyRuntimeReleased as jest.Mock).mockResolvedValue(false);
        await expect(RuntimeLayout({ children: null })).rejects.toThrow(
            "NEXT_NOT_FOUND",
        );
        expect(notFound).toHaveBeenCalledTimes(1);
    });

    it("render for an org it is released to", async () => {
        (isKodyRuntimeReleased as jest.Mock).mockResolvedValue(true);
        await expect(RuntimeLayout({ children: null })).resolves.toBeTruthy();
        expect(notFound).not.toHaveBeenCalled();
    });

    it("send the old repository settings page to the routing section", async () => {
        await expect(
            KodyRuntimeRepositoryRoute({
                params: Promise.resolve({ repositoryId: "repo/1" }),
            }),
        ).rejects.toThrow("NEXT_REDIRECT");
        expect(redirect).toHaveBeenCalledWith(
            "/settings/code-review/repo%2F1/routing#runtime-routing",
        );
    });
});
