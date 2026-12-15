import { getRuntimeEntitlement } from "@services/runtime/entitlement";

import { getKodyRuntimeAccess, isKodyRuntimeReleased } from "./kody-runtime";

jest.mock("@services/runtime/entitlement", () => ({
    getRuntimeEntitlement: jest.fn(),
}));

describe("whether the web shows Kody Runtime to the org", () => {
    beforeEach(() => jest.clearAllMocks());

    it("shows it when the API's gate says the org may use it", async () => {
        (getRuntimeEntitlement as jest.Mock).mockResolvedValue({ enabled: true, released: true });
        await expect(isKodyRuntimeReleased()).resolves.toBe(true);
        await expect(getKodyRuntimeAccess()).resolves.toBe("enabled");
    });

    it("does not open it when the gate says no (not released, or released without a license)", async () => {
        (getRuntimeEntitlement as jest.Mock).mockResolvedValue({ enabled: false, released: true });
        await expect(isKodyRuntimeReleased()).resolves.toBe(false);
        (getRuntimeEntitlement as jest.Mock).mockResolvedValue({ enabled: false });
        await expect(isKodyRuntimeReleased()).resolves.toBe(false);
    });

    it("shows it locked when it is released to the org without a license", async () => {
        (getRuntimeEntitlement as jest.Mock).mockResolvedValue({ enabled: false, released: true });
        await expect(getKodyRuntimeAccess()).resolves.toBe("locked");
    });

    it("hides it when it is not released to the org", async () => {
        (getRuntimeEntitlement as jest.Mock).mockResolvedValue({ enabled: false, released: false });
        await expect(getKodyRuntimeAccess()).resolves.toBe("hidden");
        // An API from before `released`: not released.
        (getRuntimeEntitlement as jest.Mock).mockResolvedValue({ enabled: false });
        await expect(getKodyRuntimeAccess()).resolves.toBe("hidden");
    });

    it("hides it when the answer cannot be read", async () => {
        (getRuntimeEntitlement as jest.Mock).mockRejectedValue(new Error("down"));
        await expect(isKodyRuntimeReleased()).resolves.toBe(false);
        await expect(getKodyRuntimeAccess()).resolves.toBe("hidden");
        for (const odd of [null, undefined, {}, { enabled: "true" }, { enabled: false, released: "true" }]) {
            (getRuntimeEntitlement as jest.Mock).mockResolvedValue(odd);
            await expect(isKodyRuntimeReleased()).resolves.toBe(false);
            await expect(getKodyRuntimeAccess()).resolves.toBe("hidden");
        }
    });
});
