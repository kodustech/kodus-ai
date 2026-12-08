import { getOrganizationReleaseTrack } from "@services/organizations/release-track";
import { getRuntimeEntitlement } from "@services/runtime/entitlement";
import { isFeatureEnabled } from "src/core/feature-gate/resolver";

import { getLayoutData } from "./get-layout-data";

jest.mock("react", () => ({ ...jest.requireActual("react"), cache: (fn: unknown) => fn }));
// The deep scan's gate reads the session; next-auth is ESM and never loads here.
jest.mock("src/core/config/auth", () => ({ auth: jest.fn(async () => null) }));
jest.mock("@services/organizationParameters/fetch", () => ({ getLLMConfigStatus: jest.fn(async () => ({})) }));
jest.mock("@services/organizations/fetch", () => ({ getOrganizationName: jest.fn(async () => "Org") }));
jest.mock("@services/organizations/release-track", () => ({ getOrganizationReleaseTrack: jest.fn() }));
jest.mock("@services/runtime/entitlement", () => ({ getRuntimeEntitlement: jest.fn() }));
jest.mock("@services/permissions/fetch", () => ({ getPermissions: jest.fn(async () => ({})) }));
jest.mock("@services/teams/fetch", () => ({ getTeams: jest.fn(async () => []) }));
jest.mock("src/core/feature-gate/resolver", () => ({ isFeatureEnabled: jest.fn(async () => false) }));
jest.mock("src/features/ee/subscription/_services/billing/fetch", () => ({
    getUsersWithLicense: jest.fn(async () => []),
    validateOrganizationLicense: jest.fn(async () => ({})),
}));
jest.mock("src/features/ee/subscription/_utils/held-seats", () => ({ heldSeats: jest.fn(() => 0) }));

describe("the app layout's Kody Runtime flag", () => {
    beforeEach(() => jest.clearAllMocks());

    it.each([
        [{ enabled: true, released: true }, true, false],
        [{ enabled: false, released: true }, false, true],
        [{ enabled: false, released: false }, false, false],
        [{ enabled: false }, false, false],
    ])("comes from the API's entitlement answer, whatever the track: %j is open %s, locked %s", async (answer, shown, locked) => {
        (getOrganizationReleaseTrack as jest.Mock).mockResolvedValue("alpha");
        (getRuntimeEntitlement as jest.Mock).mockResolvedValue(answer);
        const data = await getLayoutData("team-1");
        expect(data.featureFlags.kodyRuntime).toBe(shown);
        expect(data.featureFlags.kodyRuntimeLocked).toBe(locked);
        expect(isFeatureEnabled).not.toHaveBeenCalledWith(expect.objectContaining({ feature: "kody-runtime" }));
    });

    it("is hidden when the entitlement cannot be read, and the rest of the layout still loads", async () => {
        (getOrganizationReleaseTrack as jest.Mock).mockResolvedValue("alpha");
        (getRuntimeEntitlement as jest.Mock).mockRejectedValue(new Error("down"));
        const data = await getLayoutData("team-1");
        expect(data.featureFlags.kodyRuntime).toBe(false);
        expect(data.featureFlags.kodyRuntimeLocked).toBe(false);
        expect(data.organizationName).toBe("Org");
    });

    it("asks the entitlement without waiting for the release track", async () => {
        (getOrganizationReleaseTrack as jest.Mock).mockReturnValue(new Promise(() => {}));
        (getRuntimeEntitlement as jest.Mock).mockResolvedValue({ enabled: true });
        void getLayoutData("team-1");
        await Promise.resolve();
        expect(getRuntimeEntitlement).toHaveBeenCalledTimes(1);
    });
});
