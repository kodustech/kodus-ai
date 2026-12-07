import { getRuntimeEntitlement } from "@services/runtime/entitlement";

import { isKodyRuntimeReleased } from "./kody-runtime";

jest.mock("@services/runtime/entitlement", () => ({
    getRuntimeEntitlement: jest.fn(),
}));

describe("whether the web shows Kody Runtime to the org", () => {
    beforeEach(() => jest.clearAllMocks());

    it("shows it when the API's gate says the org may use it", async () => {
        (getRuntimeEntitlement as jest.Mock).mockResolvedValue({ enabled: true });
        await expect(isKodyRuntimeReleased()).resolves.toBe(true);
        expect(getRuntimeEntitlement).toHaveBeenCalledTimes(1);
    });

    it("hides it when the gate says no (not released, or released without a license)", async () => {
        (getRuntimeEntitlement as jest.Mock).mockResolvedValue({ enabled: false });
        await expect(isKodyRuntimeReleased()).resolves.toBe(false);
    });

    it("hides it when the answer cannot be read", async () => {
        (getRuntimeEntitlement as jest.Mock).mockRejectedValue(new Error("down"));
        await expect(isKodyRuntimeReleased()).resolves.toBe(false);
        for (const odd of [null, undefined, {}, { enabled: "true" }]) {
            (getRuntimeEntitlement as jest.Mock).mockResolvedValue(odd);
            await expect(isKodyRuntimeReleased()).resolves.toBe(false);
        }
    });
});
